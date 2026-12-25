import { on } from "on_the_money";
import accessHeaders from "./access-headers.js";
import {
    ACP_POST_OPEN_TIMEOUT_MS,
    ACP_SSE_OPEN_TIMEOUT_MS,
    ACP_UPLOAD_POST_TIMEOUT_MS,
    executeAcpDelete,
    unwrapAcpFailure,
} from "./acp-http.js";
import {
    PROTOCOL_VERSION,
    classifyPreFlightDisconnect,
    client,
    createHttpStream,
    methods,
} from "./acp-sdk.js";
import {
    abortReasonAsError,
    boundedFetch,
    createDeadline,
    raceAbort,
    readBodyBounded,
    settleAcceptedResponse,
} from "./deadline.js";
import { acpOrigin, acpUrl, recordDaemonPolicy, recordDaemonSurfaces, recordServiceVersion, webVersion } from "./endpoints.js";
import { recoverFromUnauthorized } from "./oidc.js";
import { isPageUnloading, onPageSuspend, visitSignal } from "./page-lifetime.js";
import { HEADER_ASSUME_SCOPE } from "./role-preview.js";
import { executeAgentAction } from "./session-rpc.js";
import { isRecord } from "./session-translator.js";

const ACP_INIT_TIMEOUT_MS = 8_000;
const ACP_READ_RPC_TIMEOUT_MS = 6_000;
const ACP_MUTATION_RPC_TIMEOUT_MS = 30_000;
const ACP_LONG_MUTATION_RPC_TIMEOUT_MS = 120_000;
const ACP_ERROR_BODY_TIMEOUT_MS = 5_000;
const CROSS_TAB_POOL_SLOTS = 2;
const POOL_SLOT_RELEASE_MS = 250;

const DAEMON_SCOPED_ACTIONS = new Set([
    "models.list",
    "models.providers",
    "service.update",
    "workspace.list",
    "workspace.create",
    "workspace.attach",
]);

const IDEMPOTENT_READ_ACTIONS = new Set([
    "providers/list",
    "session/list",
    "session/options",
    "models.providers",
    "workspace.sessions",
    "service.quiescence",
]);

/** @param {string} kind */
const isDaemonScopedAction = (kind) => DAEMON_SCOPED_ACTIONS.has(kind) || kind.startsWith("service.");

/** @param {string} kind */
export const isIdempotentReadAction = (kind) =>
    IDEMPOTENT_READ_ACTIONS.has(kind)
    || kind.endsWith(".list")
    || kind.endsWith(".read")
    || kind.endsWith(".status")
    || kind.endsWith(".search");

/** @param {string} kind */
function resolveActionTimeoutMs(kind) {
    if (isIdempotentReadAction(kind)) return ACP_READ_RPC_TIMEOUT_MS;
    if (
        kind === "op.exec"
        || kind === "service.update"
        || kind === "workspace.share"
        || kind.endsWith(".mcp.replace")
        || kind.endsWith(".skills.replace")
        || kind.endsWith(".schedule.run")
    ) {
        return ACP_LONG_MUTATION_RPC_TIMEOUT_MS;
    }
    return ACP_MUTATION_RPC_TIMEOUT_MS;
}

/**
 * Drain a non-2xx HTTP response body into an in-memory `Response` under a bounded timeout
 * so `@agentclientprotocol/sdk`'s error reader never stalls on a half-open socket.
 * @param {Response} response
 * @param {AbortSignal} signal
 * @returns {Promise<Response>}
 */
async function materializeErrorResponse(response, signal) {
    const bodyText = await readBodyBounded(() => response.text(), {
        timeoutMs: ACP_ERROR_BODY_TIMEOUT_MS,
        signals: [signal],
        onAbort: (reason) => { void response.body?.cancel(reason).catch(() => {}); },
    }).catch(() => "");
    return new Response(bodyText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

/**
 * @typedef {{
 *   readonly poolKey: string,
 *   readonly conn: ReturnType<ReturnType<typeof client>["connect"]>,
 *   initPromise: Promise<void>,
 *   inFlight: number,
 *   closing: boolean,
 *   broken: boolean,
 *   httpTimedOut: boolean,
 *   acquire: () => void,
 *   invalidate: () => void,
 *   abortNow: () => void,
 *   release: () => void,
 * }} ManagedAcpPool
 */

/** @type {Map<string, ManagedAcpPool>} */
const activePools = new Map();

onPageSuspend(() => {
    for (const pool of [...activePools.values()]) {
        pool.abortNow();
    }
    activePools.clear();
});

/**
 * {§web-workspace-settings} {§web-workspace-tabs} Acquire one of `CROSS_TAB_POOL_SLOTS` browser-wide Web Lock permits
 * for `origin` so concurrent tabs sharing an HTTP/1.1 connection pool never open enough simultaneous `GET /acp` SSE
 * streams (`<= 1 /notifications + 2 * 2 /acp = 5 < 6`) to starve `POST /acp` and `DELETE /acp` requests.
 * @param {string} origin
 * @param {AbortSignal} signal
 * @returns {Promise<() => void>}
 */
async function acquireCrossTabPoolSlot(origin, signal) {
    if (typeof navigator !== "object" || typeof navigator.locks?.request !== "function") {
        return () => {};
    }
    signal.throwIfAborted();
    const slotNames = Array.from(
        { length: CROSS_TAB_POOL_SLOTS },
        (_, index) => `plurnk:acp-pool:v1:${origin}:${index}`,
    );

    for (const slotName of slotNames) {
        /** @type {(() => void) | null} */
        let releaseFast = null;
        const { promise: fastGranted, resolve: markFastResolved } = Promise.withResolvers();
        void navigator.locks.request(slotName, { ifAvailable: true }, async (lock) => {
            if (!lock || signal.aborted) {
                markFastResolved(false);
                return;
            }
            const { promise: hold, resolve: release } = Promise.withResolvers();
            releaseFast = () => release(undefined);
            markFastResolved(true);
            await hold;
        }).catch(() => {
            markFastResolved(false);
        });
        if (await fastGranted && releaseFast !== null) {
            const release = /** @type {() => void} */ (releaseFast);
            if (signal.aborted) {
                release();
                signal.throwIfAborted();
            }
            return release;
        }
    }
    signal.throwIfAborted();

    return await new Promise((resolve, reject) => {
        let settled = false;
        const slotAborts = slotNames.map(() => new AbortController());
        const abortAll = () => {
            for (const ctrl of slotAborts) ctrl.abort();
        };
        const offCaller = on.target(signal, "abort", () => {
            if (settled) return;
            settled = true;
            abortAll();
            reject(abortReasonAsError(signal));
        }, { once: true });

        let pendingSlots = slotNames.length;
        for (let i = 0; i < slotNames.length; i += 1) {
            const ctrl = slotAborts[i];
            void navigator.locks.request(slotNames[i], { signal: ctrl.signal }, async () => {
                if (settled || signal.aborted) return;
                settled = true;
                offCaller();
                for (let j = 0; j < slotAborts.length; j += 1) {
                    if (j !== i) slotAborts[j].abort();
                }
                const { promise: hold, resolve: release } = Promise.withResolvers();
                resolve(() => release(undefined));
                await hold;
            }).catch((err) => {
                pendingSlots -= 1;
                if (!settled && (signal.aborted || pendingSlots === 0)) {
                    settled = true;
                    offCaller();
                    reject(signal.aborted ? abortReasonAsError(signal) : err);
                }
            });
        }
    });
}

/**
 * Create a ref-counted pooled HTTP ACP session for `(endpoint, authKey)`.
 * Concurrent management actions multiplex over one `initialize` + SDK-managed SSE receiver(s)
 * and close immediately (`conn.close()` -> abort `GET /acp` + `DELETE /acp`) when `inFlight` hits `0`.
 *
 * @param {string} poolKey
 * @param {string} endpoint
 * @param {Record<string, string>} headers
 * @param {{
 *   fetchImpl: typeof globalThis.fetch,
 *   sharePool: boolean,
 *   useCrossTabLocks: boolean,
 *   sseOpenTimeoutMs: number,
 *   postOpenTimeoutMs: number,
 * }} config
 * @returns {ManagedAcpPool}
 */
function createPooledConnection(poolKey, endpoint, headers, config) {
    const { fetchImpl, sharePool, useCrossTabLocks, sseOpenTimeoutMs, postOpenTimeoutMs } = config;
    const poolOrigin = new URL(endpoint, acpOrigin()).origin;
    const poolAbort = new AbortController();
    let connected = false;
    let deleteSent = false;
    let transportDead = false;
    /** @type {(() => void) | null} */
    let releaseCrossTabSlot = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let slotReleaseTimer = null;
    let slotReleased = false;
    /** @type {ReturnType<typeof createHttpStream> | null} */
    let activeStream = null;
    /** @type {ReturnType<ReturnType<typeof client>["connect"]> | null} */
    let activeConn = null;
    /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
    let connSseController = null;
    /** @type {RequestInfo | URL | null} */
    let connSseInput = null;
    /** @type {RequestInit | undefined} */
    let connSseInit;
    /** @type {Promise<Response | null> | null} */
    let connSseReady = null;

    const releaseSlotOnce = () => {
        if (slotReleased) return;
        slotReleased = true;
        if (slotReleaseTimer !== null) {
            clearTimeout(slotReleaseTimer);
            slotReleaseTimer = null;
        }
        const release = releaseCrossTabSlot;
        releaseCrossTabSlot = null;
        release?.();
    };

    const closeConnSseController = () => {
        if (connSseController !== null) {
            const ctrl = connSseController;
            connSseController = null;
            try { ctrl.close(); } catch { /* already settled */ }
        }
    };

    const abortConnSseController = () => {
        if (connSseController !== null) {
            const ctrl = connSseController;
            connSseController = null;
            try { ctrl.error(new DOMException("ACP SSE stream aborted.", "AbortError")); } catch { /* already settled */ }
        }
    };

    const closePoolNow = () => {
        if (sharePool && activePools.get(poolKey) === pool) {
            activePools.delete(poolKey);
        }
        if (!pool.closing) {
            pool.closing = true;
            const awaitingDelete = connected && !deleteSent && !transportDead;
            void activeStream?.writable.abort().catch(() => {});
            activeConn?.close();
            poolAbort.abort();
            abortConnSseController();
            if (awaitingDelete) {
                slotReleaseTimer = setTimeout(releaseSlotOnce, POOL_SLOT_RELEASE_MS);
            } else {
                releaseSlotOnce();
            }
        }
    };

    /** @type {ManagedAcpPool} */
    const pool = {
        poolKey,
        get conn() {
            if (activeConn === null) throw new Error("ACP connection not initialized.");
            return activeConn;
        },
        initPromise: Promise.resolve(),
        inFlight: 0,
        closing: false,
        broken: false,
        httpTimedOut: false,
        acquire() {
            pool.inFlight += 1;
        },
        invalidate() {
            pool.broken = true;
            if (sharePool && activePools.get(poolKey) === pool) {
                activePools.delete(poolKey);
            }
        },
        abortNow() {
            pool.invalidate();
            closePoolNow();
        },
        release() {
            pool.inFlight = Math.max(0, pool.inFlight - 1);
            if (pool.inFlight === 0) {
                closePoolNow();
            }
        },
    };

    /**
     * Open a bounded SSE `GET /acp` stream and return either an error `Response` (`!ok`)
     * or `{ ok: true, response, cleanup }`.
     * @param {RequestInfo | URL} input
     * @param {RequestInit | undefined} init
     */
    const openBoundedSse = async (input, init) => {
        /** @type {Awaited<ReturnType<typeof boundedFetch>>} */
        let fetched;
        try {
            fetched = await boundedFetch(
                input,
                { ...init, credentials: "same-origin", cache: "no-store" },
                {
                    fetchImpl,
                    signals: [poolAbort.signal],
                    openTimeoutMs: sseOpenTimeoutMs,
                    onTimeout: () => { pool.httpTimedOut = true; },
                },
            );
        } catch (error) {
            if (!pool.closing && !init?.signal?.aborted) {
                transportDead = true;
                pool.invalidate();
            }
            throw error;
        }
        if (!fetched.response.ok) {
            try {
                if (
                    fetched.response.status === 401
                    || fetched.response.status === 403
                    || fetched.response.status === 404
                    || fetched.response.status === 410
                ) {
                    transportDead = true;
                    pool.invalidate();
                }
                const errorResponse = await materializeErrorResponse(fetched.response, fetched.signal);
                return { ok: /** @type {const} */ (false), errorResponse };
            } finally {
                fetched.cleanup();
            }
        }
        return { ok: /** @type {const} */ (true), fetched };
    };

    /**
     * Lazily open the connection-scoped `GET /acp` SSE stream only when a sessionless `POST /acp`
     * actually needs it, avoiding duplicate SSE sockets on session-scoped actions and avoiding
     * stray `GET /acp` calls when `initialize` returned a JSON-RPC error.
     * @returns {Promise<Response | null>}
     */
    const ensureConnectionSse = () => {
        if (connSseReady !== null) return connSseReady;
        if (connSseInput === null) return Promise.resolve(null);
        const input = connSseInput;
        const init = connSseInit;
        connSseReady = (async () => {
            const opened = await openBoundedSse(input, init);
            if (!opened.ok) {
                pool.invalidate();
                closeConnSseController();
                return opened.errorResponse;
            }
            const { fetched } = opened;
            const rawBody = fetched.response.body;
            if (!rawBody) {
                fetched.cleanup();
                closeConnSseController();
                return null;
            }
            const reader = rawBody.getReader();
            let cleaned = false;
            const cleanupSse = () => {
                if (cleaned) return;
                cleaned = true;
                fetched.cleanup();
            };
            const offDone = on.target(fetched.signal, "abort", () => {
                cleanupSse();
                void reader.cancel().catch(() => {});
                abortConnSseController();
            }, { once: true });
            void (async () => {
                try {
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (done) {
                            offDone();
                            cleanupSse();
                            closeConnSseController();
                            return;
                        }
                        if (connSseController === null) {
                            offDone();
                            cleanupSse();
                            void reader.cancel().catch(() => {});
                            return;
                        }
                        connSseController.enqueue(value);
                    }
                } catch (err) {
                    offDone();
                    cleanupSse();
                    if (pool.closing || poolAbort.signal.aborted || init?.signal?.aborted || isPageUnloading()) {
                        abortConnSseController();
                    } else if (connSseController !== null) {
                        const ctrl = connSseController;
                        connSseController = null;
                        try { ctrl.error(err); } catch { /* already settled */ }
                    }
                }
            })();
            return null;
        })();
        return connSseReady;
    };

    /** @type {typeof globalThis.fetch} */
    const acpFetch = async (input, init) => {
        if (init?.method === "DELETE") {
            if (deleteSent || !connected || transportDead) {
                poolAbort.abort();
                releaseSlotOnce();
                return new Response(null, { status: 204 });
            }
            deleteSent = true;
            try {
                return await executeAcpDelete(input, init, { fetchImpl });
            } finally {
                poolAbort.abort();
                releaseSlotOnce();
            }
        }
        const reqHeaders = new Headers(init?.headers);
        if (init?.method === "GET") {
            if (!reqHeaders.has("acp-session-id")) {
                connSseInput = input;
                connSseInit = init;
                return new Response(new ReadableStream({
                    start(controller) {
                        connSseController = controller;
                        const onAbort = () => abortConnSseController();
                        if (pool.closing || poolAbort.signal.aborted || init.signal?.aborted) {
                            onAbort();
                            return;
                        }
                        const offPool = on.target(poolAbort.signal, "abort", () => {
                            offInit();
                            onAbort();
                        }, { once: true });
                        const offInit = init.signal
                            ? on.target(init.signal, "abort", () => {
                                offPool();
                                onAbort();
                            }, { once: true })
                            : () => {};
                    },
                    cancel() {
                        connSseController = null;
                    },
                }), {
                    status: 200,
                    headers: { "Content-Type": "text/event-stream" },
                });
            }

            const opened = await openBoundedSse(input, init);
            if (!opened.ok) {
                return opened.errorResponse;
            }
            const { fetched } = opened;
            const rawBody = fetched.response.body;
            if (!rawBody) {
                fetched.cleanup();
                return fetched.response;
            }
            const reader = rawBody.getReader();
            let cleaned = false;
            /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
            let streamCtrl = null;
            const closeSessionSseCtrl = () => {
                if (streamCtrl !== null) {
                    const ctrl = streamCtrl;
                    streamCtrl = null;
                    try { ctrl.close(); } catch { /* already settled */ }
                }
            };
            const abortSessionSseCtrl = () => {
                if (streamCtrl !== null) {
                    const ctrl = streamCtrl;
                    streamCtrl = null;
                    try { ctrl.error(new DOMException("ACP SSE stream aborted.", "AbortError")); } catch { /* already settled */ }
                }
            };
            const abortReader = () => {
                cleanupSse();
                void reader.cancel().catch(() => {});
                abortSessionSseCtrl();
            };
            const offDone = on.target(fetched.signal, "abort", abortReader, { once: true });
            const offPool = on.target(poolAbort.signal, "abort", abortReader, { once: true });
            function cleanupSse() {
                if (cleaned) return;
                cleaned = true;
                offDone();
                offPool();
                fetched.cleanup();
            }
            const wrappedBody = new ReadableStream({
                start(controller) {
                    streamCtrl = controller;
                    if (pool.closing || poolAbort.signal.aborted || init.signal?.aborted) {
                        abortReader();
                    }
                },
                async pull(controller) {
                    try {
                        const { done, value } = await reader.read();
                        if (done) {
                            cleanupSse();
                            closeSessionSseCtrl();
                            return;
                        }
                        if (streamCtrl === null) return;
                        controller.enqueue(value);
                    } catch (err) {
                        cleanupSse();
                        if (pool.closing || poolAbort.signal.aborted || init.signal?.aborted || isPageUnloading()) {
                            abortSessionSseCtrl();
                        } else if (streamCtrl !== null) {
                            streamCtrl = null;
                            try { controller.error(err); } catch { /* already settled */ }
                        }
                    }
                },
                cancel(reason) {
                    streamCtrl = null;
                    cleanupSse();
                    return reader.cancel(reason).catch(() => {});
                },
            });
            return new Response(wrappedBody, {
                status: fetched.response.status,
                statusText: fetched.response.statusText,
                headers: fetched.response.headers,
            });
        }

        if (reqHeaders.has("acp-connection-id") && !reqHeaders.has("acp-session-id")) {
            const sseErrorResponse = await ensureConnectionSse();
            if (sseErrorResponse !== null) {
                return sseErrorResponse;
            }
        }

        // {§web-bff-auth} Keep same-origin browser cookies on HTTP /acp while leaving SDK cookie-jar emulation disabled (`cookies: "omit"`).
        const bodyLen = typeof init?.body === "string" ? init.body.length : 0;
        const effectivePostTimeout = bodyLen > 65_536 ? Math.max(postOpenTimeoutMs, ACP_UPLOAD_POST_TIMEOUT_MS) : postOpenTimeoutMs;
        /** @type {Awaited<ReturnType<typeof boundedFetch>>} */
        let fetched;
        try {
            fetched = await boundedFetch(
                input,
                { ...init, credentials: "same-origin", cache: "no-store" },
                {
                    fetchImpl,
                    signals: [poolAbort.signal],
                    openTimeoutMs: effectivePostTimeout,
                    onTimeout: () => { pool.httpTimedOut = true; },
                },
            );
        } catch (error) {
            if (!pool.closing && !init?.signal?.aborted) {
                transportDead = true;
                pool.invalidate();
            }
            throw error;
        }
        let keepPostAlive = false;
        try {
            if (!fetched.response.ok) {
                if (
                    fetched.response.status === 401
                    || fetched.response.status === 403
                    || fetched.response.status === 404
                    || fetched.response.status === 410
                ) {
                    transportDead = true;
                    pool.invalidate();
                }
                return await materializeErrorResponse(fetched.response, fetched.signal);
            }
            if (fetched.response.status === 202 || fetched.response.status === 204) {
                return await settleAcceptedResponse(fetched.response);
            }
            const contentType = (fetched.response.headers.get("content-type") ?? "").toLowerCase();
            if (contentType.includes("application/json")) {
                const jsonText = await readBodyBounded(() => fetched.response.text(), {
                    timeoutMs: ACP_ERROR_BODY_TIMEOUT_MS,
                    signals: [fetched.signal],
                    onAbort: (reason) => { void fetched.response.body?.cancel(reason).catch(() => {}); },
                });
                return new Response(jsonText, {
                    status: fetched.response.status,
                    statusText: fetched.response.statusText,
                    headers: fetched.response.headers,
                });
            }
            keepPostAlive = true;
            on.target(poolAbort.signal, "abort", () => fetched.cleanup(), { once: true });
            return fetched.response;
        } finally {
            if (!keepPostAlive) {
                fetched.cleanup();
            }
        }
    };

    const stream = createHttpStream(endpoint, {
        fetch: acpFetch,
        headers,
        cookies: "omit",
    });
    activeStream = stream;
    const app = client({ name: "@plurnk/plurnk-web" });
    const conn = app.connect(stream);
    activeConn = conn;
    if (sharePool) {
        activePools.set(poolKey, pool);
    }
    void conn.closed.then(() => {
        if (!pool.closing) {
            pool.invalidate();
            if (pool.inFlight === 0) pool.release();
        }
    }).catch(() => {});

    pool.initPromise = (async () => {
        if (useCrossTabLocks) {
            const acquiredRelease = await acquireCrossTabPoolSlot(poolOrigin, poolAbort.signal);
            if (pool.closing || poolAbort.signal.aborted || slotReleased) {
                acquiredRelease();
                throw abortReasonAsError(poolAbort.signal);
            }
            releaseCrossTabSlot = acquiredRelease;
        }
        const initRes = /** @type {unknown} */ (await conn.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-web", version: webVersion() },
            capabilities: {
                session: {
                    rewind: {},
                },
            },
        }));
        if (isRecord(initRes)) {
            if (isRecord(initRes.info)) recordServiceVersion(initRes.info.version);
            if (isRecord(initRes._meta) && isRecord(initRes._meta.plurnk)) {
                recordDaemonPolicy(initRes._meta.plurnk.policy);
                recordDaemonSurfaces(initRes._meta.plurnk.surfaces);
            } else {
                recordDaemonPolicy(null);
                recordDaemonSurfaces([]);
            }
        }
        connected = true;
    })();
    void pool.initPromise.catch(() => {
        pool.invalidate();
        if (pool.inFlight === 0) closePoolNow();
    });

    return pool;
}

/**
 * {§web-session-commands} {§web-workspace-settings} Isolated action delivery never owns observation, conversation or work lifetime.
 * Concurrent calls sharing an endpoint and auth header multiplex over one ref-counted HTTP ACP session.
 * A refusal, before the stream opens or as an ACP error, is the daemon's Problem: the thrown Error carries it as its cause.
 *
 * @param {string} kind
 * @param {Record<string, unknown>} params
 * @param {string} sessionId
 * @param {AbortSignal} signal
 * @param {{
 *   workspaceId?: number,
 *   workspace?: string,
 *   redirectOn401?: boolean,
 *   returnTo?: string,
 *   fetchImpl?: typeof globalThis.fetch,
 *   crossTabLocks?: boolean,
 *   initTimeoutMs?: number,
 *   rpcTimeoutMs?: number,
 *   sseOpenTimeoutMs?: number,
 *   postOpenTimeoutMs?: number,
 * }} [options]
 * @returns {Promise<unknown>}
 */
export default async function managementAction(kind, params, sessionId, signal, options = {}) {
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const sharePool = options.fetchImpl === undefined;
    const useCrossTabLocks = options.crossTabLocks ?? sharePool;
    const initTimeoutMs = options.initTimeoutMs ?? ACP_INIT_TIMEOUT_MS;
    const rpcTimeoutMs = options.rpcTimeoutMs ?? resolveActionTimeoutMs(kind);
    const sseOpenTimeoutMs = options.sseOpenTimeoutMs ?? ACP_SSE_OPEN_TIMEOUT_MS;
    const postOpenTimeoutMs = options.postOpenTimeoutMs ?? ACP_POST_OPEN_TIMEOUT_MS;

    const daemonScoped = isDaemonScopedAction(kind);
    const workspaceOnly = kind.startsWith("workspace.") && typeof options.workspaceId === "number";
    const wireSessionId = daemonScoped || workspaceOnly ? "" : sessionId;
    const targetSessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : wireSessionId;

    const executeCancel = async () => {
        const activeVisit = visitSignal();
        const headers = await accessHeaders(signal);
        signal.throwIfAborted();
        activeVisit.throwIfAborted();

        const cancelDeadline = createDeadline([signal, activeVisit], initTimeoutMs);
        let connected = false;
        let deleteSent = false;
        const stream = createHttpStream(acpUrl(), {
            headers,
            cookies: "omit",
            fetch: async (input, init) => {
                if (init?.method === "DELETE") {
                    if (deleteSent || !connected) return new Response(null, { status: 204 });
                    deleteSent = true;
                    return await executeAcpDelete(input, init, { fetchImpl });
                }
                if (init?.method === "GET") {
                    const sseFetched = await boundedFetch(
                        input,
                        { ...init, credentials: "same-origin", cache: "no-store" },
                        { fetchImpl, signals: [cancelDeadline.signal], openTimeoutMs: sseOpenTimeoutMs },
                    );
                    if (!sseFetched.response.ok) {
                        try {
                            return await materializeErrorResponse(sseFetched.response, sseFetched.signal);
                        } finally {
                            sseFetched.cleanup();
                        }
                    }
                    const cleanupCancelSse = () => {
                        sseFetched.cleanup();
                        void sseFetched.response.body?.cancel().catch(() => {});
                    };
                    on.target(cancelDeadline.signal, "abort", cleanupCancelSse, { once: true });
                    if (init.signal) {
                        on.target(init.signal, "abort", cleanupCancelSse, { once: true });
                    }
                    return sseFetched.response;
                }
                const fetched = await boundedFetch(
                    input,
                    { ...init, credentials: "same-origin", cache: "no-store" },
                    { fetchImpl, signals: [cancelDeadline.signal], openTimeoutMs: postOpenTimeoutMs },
                );
                try {
                    if (!fetched.response.ok) {
                        return await materializeErrorResponse(fetched.response, fetched.signal);
                    }
                    if (fetched.response.status === 202 || fetched.response.status === 204) {
                        return await settleAcceptedResponse(fetched.response);
                    }
                    const contentType = (fetched.response.headers.get("content-type") ?? "").toLowerCase();
                    if (contentType.includes("application/json")) {
                        const jsonText = await readBodyBounded(() => fetched.response.text(), {
                            timeoutMs: ACP_ERROR_BODY_TIMEOUT_MS,
                            signals: [fetched.signal],
                            onAbort: (reason) => { void fetched.response.body?.cancel(reason).catch(() => {}); },
                        });
                        return new Response(jsonText, {
                            status: fetched.response.status,
                            statusText: fetched.response.statusText,
                            headers: fetched.response.headers,
                        });
                    }
                    return fetched.response;
                } finally {
                    fetched.cleanup();
                }
            },
        });
        const conn = client({ name: "@plurnk/plurnk-web" }).connect(stream);
        const offAbort = on.target(cancelDeadline.signal, "abort", () => {
            void stream.writable.abort().catch(() => {});
            conn.close();
        }, { once: true });
        try {
            await raceAbort(conn.agent.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "@plurnk/plurnk-web", version: webVersion() },
            }), cancelDeadline.signal);
            connected = true;
            signal.throwIfAborted();
            activeVisit.throwIfAborted();
            await conn.agent.notify(methods.agent.session.cancel, {
                sessionId: targetSessionId || sessionId,
                ...(typeof params.reason === "string"
                    ? { _meta: { plurnk: { reason: params.reason } } }
                    : {}),
            });
            await raceAbort(stream.writable.close(), cancelDeadline.signal);
            signal.throwIfAborted();
            activeVisit.throwIfAborted();
            return {};
        } catch (error) {
            if (signal.aborted) throw abortReasonAsError(signal);
            if (activeVisit.aborted) throw abortReasonAsError(activeVisit);
            throw await unwrapAcpFailure(error);
        } finally {
            offAbort();
            cancelDeadline.cleanup();
            conn.close();
        }
    };

    /** @param {boolean} allowTimeoutRetry */
    const executeOnce = async (allowTimeoutRetry) => {
        if (kind === "session/cancel") return await executeCancel();
        const activeVisit = visitSignal();
        const headers = await accessHeaders(signal);
        signal.throwIfAborted();
        activeVisit.throwIfAborted();

        const endpoint = acpUrl();
        const authKey = headers.Authorization ?? headers.authorization ?? "";
        const assumeKey = headers[HEADER_ASSUME_SCOPE] ?? "";
        const poolKey = assumeKey ? `${endpoint}\n${authKey}\n${assumeKey}` : `${endpoint}\n${authKey}`;
        let pool = sharePool ? activePools.get(poolKey) : undefined;
        if (!pool || pool.closing || pool.broken) {
            pool = createPooledConnection(poolKey, endpoint, headers, {
                fetchImpl,
                sharePool,
                useCrossTabLocks: useCrossTabLocks && assumeKey === "",
                sseOpenTimeoutMs,
                postOpenTimeoutMs,
            });
        }
        pool.acquire();

        const initDeadline = createDeadline([signal, activeVisit], initTimeoutMs);
        /** @type {ReturnType<typeof createDeadline> | undefined} */
        let rpcDeadline;
        let rpcDispatched = false;

        try {
            await raceAbort(pool.initPromise, initDeadline.signal);
            initDeadline.cleanup();
            signal.throwIfAborted();
            activeVisit.throwIfAborted();

            rpcDispatched = true;
            rpcDeadline = createDeadline([signal, activeVisit], rpcTimeoutMs);
            const conn = pool.conn;
            const pending = executeAgentAction(
                {
                    request: (method, rpcParams) => conn.agent.request(/** @type {never} */ (method), /** @type {never} */ (rpcParams)),
                    notify: (method, rpcParams) => conn.agent.notify(/** @type {never} */ (method), /** @type {never} */ (rpcParams)),
                },
                methods.agent,
                {
                    sessionId: wireSessionId || null,
                    targetSessionId,
                    actionKind: kind,
                    actionParams: params,
                    ...(typeof options.workspaceId === "number" && !daemonScoped ? { workspaceId: options.workspaceId } : {}),
                    ...(typeof options.workspace === "string" && options.workspace !== "" && !daemonScoped ? { workspace: options.workspace } : {}),
                    resumeLinks: true,
                },
            );
            const outcome = await raceAbort(pending, rpcDeadline.signal);
            signal.throwIfAborted();
            activeVisit.throwIfAborted();
            if (outcome === undefined || outcome === null || typeof outcome !== "object") {
                throw new Error(`${kind} returned no matching action outcome.`);
            }
            return outcome;
        } catch (error) {
            const callerAborted = signal.aborted || activeVisit.aborted;
            const timedOut = !callerAborted && (initDeadline.timedOut || Boolean(rpcDeadline?.timedOut) || pool.httpTimedOut);
            const classified = !callerAborted && !rpcDispatched
                ? classifyPreFlightDisconnect(error)
                : { staleConnection: false, credentialInvalid: false };
            const preFlight = classified.staleConnection && !classified.credentialInvalid;
            if (timedOut || preFlight) {
                pool.abortNow();
                if (allowTimeoutRetry && (!rpcDispatched || isIdempotentReadAction(kind))) {
                    return await executeOnce(false);
                }
            }
            if (signal.aborted) throw abortReasonAsError(signal);
            if (activeVisit.aborted) throw abortReasonAsError(activeVisit);
            throw await unwrapAcpFailure(error);
        } finally {
            initDeadline.cleanup();
            rpcDeadline?.cleanup();
            pool.release();
        }
    };

    try {
        return await executeOnce(true);
    } catch (error) {
        if (Reflect.get(Object(error), "status") === 401 && !signal.aborted && !visitSignal().aborted) {
            const recovery = await recoverFromUnauthorized({
                signal,
                fetchImpl,
                returnTo: options.returnTo,
                redirectOnDiscovery: options.redirectOn401 !== false,
            });
            if (recovery.status === "refreshed") {
                return await executeOnce(true);
            }
            if (recovery.status === "redirecting" && typeof error === "object" && error !== null) {
                Reflect.set(error, "oidcRedirecting", true);
            }
        }
        throw error;
    }
}
