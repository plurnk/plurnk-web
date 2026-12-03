import { on } from "on_the_money";
import { PROTOCOL_VERSION, client, createHttpStream, methods } from "./session-agent.js";
import accessHeaders from "./access-headers.js";
import { acpUrl, recordDaemonPolicy, recordDaemonSurfaces, recordServiceVersion, webVersion } from "./endpoints.js";
import { recoverFromUnauthorized } from "./oidc.js";
import problemFromResponse from "./problem-response.js";

// Firefox delays resolving fetch() on chunked text/event-stream responses until the first body byte arrives.
const SSE_HEADERS_FLUSH_MS = 25;

const DAEMON_SCOPED_ACTIONS = new Set([
    "models.list",
    "models.providers",
    "service.update",
    "workspace.list",
    "workspace.create",
    "workspace.attach",
]);

/** @param {string} kind */
const isDaemonScopedAction = (kind) => DAEMON_SCOPED_ACTIONS.has(kind) || kind.startsWith("service.");

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Race an async promise against a per-caller `AbortSignal` without tearing down shared transport state.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function raceWithSignal(promise, signal) {
    if (signal.aborted) {
        return Promise.reject(signal.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError"));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(signal.reason instanceof Error
                ? signal.reason
                : new DOMException("The operation was aborted.", "AbortError"));
        };
        const offAbort = on.target(signal, "abort", onAbort, { once: true });
        promise.then(
            (value) => {
                offAbort();
                resolve(value);
            },
            (error) => {
                offAbort();
                reject(error);
            },
        );
    });
}

/**
 * @typedef {{
 *   readonly poolKey: string,
 *   readonly conn: ReturnType<ReturnType<typeof client>["connect"]>,
 *   initPromise: Promise<void>,
 *   inFlight: number,
 *   connected: boolean,
 *   closing: boolean,
 *   broken: boolean,
 *   httpFailure: (Error & { status?: number }) | undefined,
 *   invalidate: () => void,
 *   release: () => void,
 * }} ManagedAcpPool
 */

/** @type {Map<string, ManagedAcpPool>} */
const activePools = new Map();

/**
 * Create a ref-counted pooled HTTP ACP session for `(endpoint, headers, streamSessionKey)` so
 * concurrent management actions multiplex over one `initialize` + one `GET /acp` SSE socket and
 * close immediately (`DELETE /acp`) once all in-flight actions settle.
 * @param {string} poolKey
 * @param {string} endpoint
 * @param {Record<string, string>} headers
 * @param {boolean} needsConnSse
 * @returns {ManagedAcpPool}
 */
function createPooledConnection(poolKey, endpoint, headers, needsConnSse) {
    const poolAbort = new AbortController();
    let deleteSent = false;
    let transportFailed = false;

    /** @type {ReturnType<ReturnType<typeof client>["connect"]> | null} */
    let activeConn = null;

    /** @type {ManagedAcpPool} */
    const pool = {
        poolKey,
        get conn() {
            if (activeConn === null) throw new Error("ACP connection not initialized.");
            return activeConn;
        },
        initPromise: Promise.resolve(),
        inFlight: 0,
        connected: false,
        closing: false,
        broken: false,
        httpFailure: undefined,
        invalidate() {
            pool.broken = true;
            if (activePools.get(poolKey) === pool) activePools.delete(poolKey);
        },
        release() {
            pool.inFlight = Math.max(0, pool.inFlight - 1);
            if (pool.inFlight > 0) return;
            if (activePools.get(poolKey) === pool) activePools.delete(poolKey);
            if (!pool.closing) {
                pool.closing = true;
                activeConn?.close();
                poolAbort.abort();
            }
        },
    };

    /** @type {typeof fetch} */
    const acpFetch = async (input, init) => {
        if (init?.method === "DELETE") {
            if (pool.closing && pool.connected && !deleteSent && !transportFailed && pool.httpFailure === undefined) {
                deleteSent = true;
                await fetch(input, { ...init, credentials: "same-origin", cache: "no-store" }).catch(() => {});
            }
            return new Response(null, { status: 204 });
        }
        const reqHeaders = new Headers(init?.headers);
        if (init?.method === "GET" && !needsConnSse && !reqHeaders.has("acp-session-id")) {
            return new Response(new ReadableStream({
                start(controller) {
                    if (init.signal) {
                        const closeStream = () => {
                            try { controller.close(); } catch { /* ignore */ }
                        };
                        if (init.signal.aborted) closeStream();
                        else on.target(init.signal, "abort", closeStream, { once: true });
                    }
                },
            }), {
                status: 200,
                headers: { "Content-Type": "text/event-stream" },
            });
        }
        const fetchSignal = init?.signal ? AbortSignal.any([poolAbort.signal, init.signal]) : poolAbort.signal;
        if (init?.method === "GET" && navigator.userAgent.includes("Firefox")) {
            const fetchPromise = fetch(input, { ...init, credentials: "same-origin", cache: "no-store", signal: fetchSignal }).catch((error) => {
                transportFailed = true;
                pool.invalidate();
                throw error;
            });
            const initial = await Promise.race([
                fetchPromise,
                new Promise((resolve) => setTimeout(() => resolve(null), SSE_HEADERS_FLUSH_MS)),
            ]);
            if (initial !== null) {
                if (!initial.ok && pool.httpFailure === undefined) {
                    const refusalError = await problemFromResponse(initial.clone());
                    pool.httpFailure = refusalError !== null
                        ? refusalError
                        : Object.assign(new Error(initial.statusText || `Request failed (${initial.status}).`), { status: initial.status });
                    pool.invalidate();
                }
                return initial;
            }
            /** @type {ReadableStreamDefaultReader<Uint8Array> | undefined} */
            let reader;
            return new Response(new ReadableStream({
                async pull(controller) {
                    if (!reader) {
                        const resolved = await fetchPromise;
                        if (!resolved.ok && pool.httpFailure === undefined) {
                            const refusalError = await problemFromResponse(resolved.clone());
                            pool.httpFailure = refusalError !== null
                                ? refusalError
                                : Object.assign(new Error(resolved.statusText || `Request failed (${resolved.status}).`), { status: resolved.status });
                            pool.invalidate();
                        }
                        if (!resolved.ok || !resolved.body) {
                            controller.error(pool.httpFailure ?? new Error("ACP SSE stream failed."));
                            return;
                        }
                        reader = resolved.body.getReader();
                    }
                    const { done, value } = await reader.read();
                    if (done) controller.close();
                    else controller.enqueue(value);
                },
                cancel: (reason) => reader ? reader.cancel(reason) : undefined,
            }), {
                status: 200,
                headers: { "Content-Type": "text/event-stream" },
            });
        }
        // {§web-bff-auth} Keep same-origin browser cookies on HTTP /acp while leaving SDK cookie-jar emulation disabled (`cookies: "omit"`).
        let response;
        try {
            response = await fetch(input, {
                ...init,
                credentials: "same-origin",
                cache: "no-store",
                signal: fetchSignal,
            });
        } catch (error) {
            transportFailed = true;
            pool.invalidate();
            throw error;
        }
        if (!response.ok && pool.httpFailure === undefined) {
            const refusalError = await problemFromResponse(response.clone());
            pool.httpFailure = refusalError !== null
                ? refusalError
                : Object.assign(new Error(response.statusText || `Request failed (${response.status}).`), { status: response.status });
            pool.invalidate();
        }
        return response;
    };

    const stream = createHttpStream(endpoint, {
        fetch: acpFetch,
        headers,
        cookies: "omit",
    });
    const app = client({ name: "@plurnk/plurnk-web" });
    const conn = app.connect(stream);
    activeConn = conn;
    activePools.set(poolKey, pool);

    pool.initPromise = (async () => {
        const initRes = /** @type {unknown} */ (await conn.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: { name: "@plurnk/plurnk-web", version: webVersion() },
        }));
        if (isRecord(initRes)) {
            if (isRecord(initRes.info)) recordServiceVersion(initRes.info.version);
            if (isRecord(initRes._meta) && isRecord(initRes._meta.plurnk)) {
                recordDaemonPolicy(initRes._meta.plurnk.policy);
                recordDaemonSurfaces(initRes._meta.plurnk.surfaces);
            }
        }
        pool.connected = true;
    })();
    // Prevent unhandled rejection if initialize fails before a second waiter attaches.
    void pool.initPromise.catch(() => {
        pool.invalidate();
    });

    return pool;
}

/**
 * {§web-session-commands} {§web-workspace-settings} Isolated action delivery never owns observation, conversation or work lifetime.
 * Concurrent calls sharing an endpoint, auth header, and stream scope multiplex over one ref-counted HTTP ACP session.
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
 * }} [options]
 * @returns {Promise<unknown>}
 */
export default async function managementAction(kind, params, sessionId, signal, options = {}) {
    /** @param {unknown} value */
    const refused = async (value) => {
        const { Validator } = await import("@plurnk/plurnk-contracts");
        const problem = Validator.assertProblemDetails(value);
        return Object.assign(new Error(problem.detail ?? problem.title, { cause: problem }), { status: problem.status });
    };

    /** @param {unknown} error */
    const unwrapAcpError = async (error) => {
        if (isRecord(error) && "data" in error) {
            const data = isRecord(error.data) ? error.data : undefined;
            const plurnk = data && isRecord(data.plurnk) ? data.plurnk : undefined;
            const rawProblem = data && "problem" in data ? data.problem : (plurnk && "problem" in plurnk ? plurnk.problem : data);
            if (isRecord(rawProblem) && "type" in rawProblem && "status" in rawProblem) {
                return refused(rawProblem);
            }
        }
        return error;
    };

    const daemonScoped = isDaemonScopedAction(kind);
    const workspaceOnly = kind.startsWith("workspace.") && typeof options.workspaceId === "number";
    const wireSessionId = daemonScoped || workspaceOnly ? "" : sessionId;
    const targetSessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : wireSessionId;
    const streamSessionKey = kind === "providers/list" || kind === "session/new" || kind === "session/list"
        ? ""
        : (kind === "session/options" || kind === "session/fork" || kind === "session/archive" || kind === "session/unarchive"
            || kind === "session/set_title" || kind === "session/delete" || kind === "session/resume"
            || kind === "session/set_config_option"
            ? targetSessionId
            : wireSessionId);

    const executeCancel = async () => {
        const headers = await accessHeaders(signal);
        signal.throwIfAborted();
        /** @type {(Error & { status?: number }) | undefined} */
        let httpFailure;
        const stream = createHttpStream(acpUrl(), {
            headers,
            cookies: "omit",
            fetch: async (input, init) => {
                if (init?.method === "DELETE") return new Response(null, { status: 204 });
                if (init?.method === "GET") {
                    return new Response(new ReadableStream({
                        start(controller) {
                            if (init.signal) {
                                const closeStream = () => { try { controller.close(); } catch { /* ignore */ } };
                                if (init.signal.aborted) closeStream();
                                else on.target(init.signal, "abort", closeStream, { once: true });
                            }
                        },
                    }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
                }
                const fetchSignal = AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]);
                const response = await fetch(input, { ...init, credentials: "same-origin", cache: "no-store", signal: fetchSignal });
                if (!response.ok && httpFailure === undefined) {
                    const refusalError = await problemFromResponse(response.clone());
                    httpFailure = refusalError !== null
                        ? refusalError
                        : Object.assign(new Error(response.statusText || `Request failed (${response.status}).`), { status: response.status });
                }
                return response;
            },
        });
        const conn = client({ name: "@plurnk/plurnk-web" }).connect(stream);
        const offAbort = on.target(signal, "abort", () => { conn.close(); }, { once: true });
        try {
            await conn.agent.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "@plurnk/plurnk-web", version: webVersion() },
            });
            signal.throwIfAborted();
            await conn.agent.notify(methods.agent.session.cancel, { sessionId });
            return {};
        } catch (error) {
            if (httpFailure !== undefined) throw httpFailure;
            if (signal.aborted) {
                throw signal.reason instanceof Error
                    ? signal.reason
                    : new DOMException("The operation was aborted.", "AbortError");
            }
            throw await unwrapAcpError(error);
        } finally {
            offAbort();
            conn.close();
        }
    };

    const executeOnce = async () => {
        if (kind === "session/cancel") return executeCancel();
        const headers = await accessHeaders(signal);
        signal.throwIfAborted();
        const endpoint = acpUrl();
        const authKey = headers.Authorization ?? headers.authorization ?? "";
        const poolKey = `${endpoint}\n${authKey}\n${streamSessionKey}`;
        let pool = activePools.get(poolKey);
        if (!pool || pool.closing || pool.broken) {
            pool = createPooledConnection(poolKey, endpoint, headers, streamSessionKey === "");
        }
        pool.inFlight += 1;
        try {
            await raceWithSignal(pool.initPromise, signal);
            signal.throwIfAborted();
            const conn = pool.conn;
            /** @type {Promise<unknown>} */
            let pending;
            if (kind === "providers/list") {
                pending = conn.agent.request(methods.agent.providers.list, {});
            } else if (kind === "session/list") {
                pending = conn.agent.request(methods.agent.session.list, {
                    ...(typeof params.cwd === "string" && params.cwd ? { cwd: params.cwd } : {}),
                    ...(params.archived === "exclude" || params.archived === "include" || params.archived === "only"
                        ? { archived: params.archived }
                        : {}),
                    ...(isRecord(params._meta) ? { _meta: params._meta } : {}),
                });
            } else if (kind === "session/options") {
                pending = conn.agent.request(methods.agent.session.options, {
                    cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : "/",
                    ...(wireSessionId ? { sessionId: wireSessionId } : {}),
                    ...(typeof options.workspaceId === "number"
                        ? { _meta: { plurnk: { workspaceId: options.workspaceId } } }
                        : {}),
                });
            } else if (kind === "session/new") {
                const rawMeta = isRecord(params._meta) ? params._meta : undefined;
                pending = conn.agent.request(methods.agent.session.new, {
                    cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : "/",
                    ...(rawMeta ? { _meta: rawMeta } : {}),
                });
            } else if (kind === "session/fork") {
                pending = conn.agent.request(methods.agent.session.fork, {
                    sessionId: wireSessionId,
                    cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : "/",
                    ...(typeof params.cursorId === "string" && params.cursorId ? { cursorId: params.cursorId } : {}),
                    ...(typeof params.name === "string" && params.name
                        ? { _meta: { plurnk: { sessionName: params.name } } }
                        : {}),
                });
            } else if (kind === "session/archive") {
                pending = conn.agent.request(methods.agent.session.archive, {
                    sessionId: targetSessionId,
                });
            } else if (kind === "session/unarchive") {
                pending = conn.agent.request(methods.agent.session.unarchive, {
                    sessionId: targetSessionId,
                });
            } else if (kind === "session/set_title") {
                pending = conn.agent.request(methods.agent.session.setTitle, {
                    sessionId: targetSessionId,
                    title: String(params.title ?? ""),
                });
            } else if (kind === "session/delete") {
                pending = conn.agent.request(methods.agent.session.delete, {
                    sessionId: targetSessionId,
                });
            } else if (kind === "session/resume") {
                pending = conn.agent.request(methods.agent.session.resume, {
                    sessionId: wireSessionId,
                    cwd: "/",
                    replayFrom: null,
                    ...params,
                    _meta: {
                        plurnk: {
                            control: false,
                            reasoning: "link",
                            bodies: "link",
                            ...(isRecord(params._meta) && isRecord(params._meta.plurnk) ? params._meta.plurnk : {}),
                        },
                    },
                });
            } else if (kind === "session/set_config_option") {
                pending = conn.agent.request(methods.agent.session.setConfigOption, {
                    sessionId: wireSessionId,
                    ...(typeof params.value === "boolean"
                        ? { type: "boolean", configId: String(params.configId ?? ""), value: params.value }
                        : { type: "id", configId: String(params.configId ?? ""), value: String(params.value ?? "") }),
                });
            } else {
                pending = conn.agent.request("_plurnk/action", {
                    kind,
                    params,
                    ...(wireSessionId ? { sessionId: wireSessionId } : {}),
                    ...(typeof options.workspaceId === "number" && !daemonScoped ? { workspaceId: options.workspaceId } : {}),
                    ...(typeof options.workspace === "string" && options.workspace !== "" && !daemonScoped ? { workspace: options.workspace } : {}),
                });
            }
            const outcome = await raceWithSignal(pending, signal);
            signal.throwIfAborted();
            if (outcome === undefined || outcome === null || typeof outcome !== "object") {
                throw new Error(`${kind} returned no matching action outcome.`);
            }
            return outcome;
        } catch (error) {
            if (pool.httpFailure !== undefined) throw pool.httpFailure;
            if (signal.aborted) {
                throw signal.reason instanceof Error
                    ? signal.reason
                    : new DOMException("The operation was aborted.", "AbortError");
            }
            throw await unwrapAcpError(error);
        } finally {
            pool.release();
        }
    };

    try {
        return await executeOnce();
    } catch (error) {
        if (Reflect.get(Object(error), "status") === 401 && !signal.aborted) {
            const recovery = await recoverFromUnauthorized({
                signal,
                returnTo: options.returnTo,
                redirectOnDiscovery: options.redirectOn401 !== false,
            });
            if (recovery.status === "refreshed") {
                return await executeOnce();
            }
        }
        throw error;
    }
}
