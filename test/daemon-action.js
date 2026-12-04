import {
    ACP_POST_OPEN_TIMEOUT_MS,
    executeAcpDelete,
} from "../web/acp-http.js";
import { boundedFetch, createDeadline, settleAcceptedResponse } from "../web/deadline.js";
import SessionAgent, {
    PROTOCOL_VERSION,
    client,
    createHttpStream,
    methods,
} from "../web/session-agent.js";
import { executeAgentAction } from "../web/session-rpc.js";
import { applyResponseState } from "../web/session-state-projection.js";
import { isRecord } from "../web/session-translator.js";
import { resolveAcpUrl } from "../web/session-transport.js";

const TEST_ACP_OPEN_TIMEOUT_MS = 20_000;
const TEST_ACP_ACTION_TIMEOUT_MS = 30_000;

/**
 * Test-only ACP client wrapping `SessionAgent` for live session streams (`resume`, `message`, `resolutions`)
 * and official `createHttpStream` + `executeAgentAction` for one-shot setup/management actions (`action`),
 * keeping production `SessionAgent` strictly focused on live session lifecycles.
 */
export class DaemonTestAgent {
    /** @type {SessionAgent} */
    #agent;
    /** @type {string} */
    #url;
    /** @type {Record<string, string>} */
    #headers;
    /** @type {typeof globalThis.fetch} */
    #fetch;
    /** @type {{ conn: ReturnType<ReturnType<typeof client>["connect"]>, initPromise: Promise<unknown>, abort: AbortController } | null} */
    #actionPool = null;

    /**
     * @param {{
     *   url?: string,
     *   sessionId?: string | null,
     *   headers?: Record<string, string>,
     *   state?: Record<string, unknown>,
     *   fetch?: typeof globalThis.fetch,
     * }} [options]
     */
    constructor(options = {}) {
        this.#url = resolveAcpUrl(options.url ?? "/acp");
        this.#headers = { ...(options.headers ?? {}) };
        this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.#agent = new SessionAgent(options);
    }

    get sessionId() {
        return this.#agent.sessionId;
    }

    set sessionId(value) {
        this.#agent.sessionId = value;
    }

    get state() {
        return this.#agent.state;
    }

    get messages() {
        return this.#agent.messages;
    }

    get isRunning() {
        return this.#agent.isRunning;
    }

    get pendingGates() {
        return this.#agent.pendingGates;
    }

    get abortController() {
        return this.#agent.abortController;
    }

    get serviceVersion() {
        return this.#agent.serviceVersion;
    }

    abortRun() {
        this.#agent.abortRun();
    }

    /**
     * @param {import("../web/session-agent.js").SessionRunOptions} [options]
     * @param {import("../web/session-agent.js").SessionSubscriber} [subscriber]
     */
    async resume(options = {}, subscriber = {}) {
        return await this.#agent.resume(options, subscriber);
    }

    /**
     * @param {import("../web/session-agent.js").SessionRunOptions & { action?: Record<string, unknown> }} [options]
     * @param {import("../web/session-agent.js").SessionSubscriber} [subscriber]
     */
    async send(options = {}, subscriber = {}) {
        if (options.action) {
            return await this.#executeAction(options.action, options, subscriber);
        }
        return await this.#agent.send(options, subscriber);
    }

    #ensureActionPool() {
        if (this.#actionPool) return this.#actionPool;
        const abort = new AbortController();
        let connected = false;
        let deleteSent = false;
        /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
        let connSseController = null;
        /** @type {RequestInfo | URL | null} */
        let connSseInput = null;
        /** @type {RequestInit | undefined} */
        let connSseInit;
        /** @type {Promise<Response | null> | null} */
        let connSseReady = null;

        const closeConnSseController = () => {
            if (connSseController !== null) {
                try { connSseController.close(); } catch { /* already settled */ }
                connSseController = null;
            }
        };

        const ensureConnectionSse = () => {
            if (connSseReady !== null) return connSseReady;
            if (connSseInput === null) return Promise.resolve(null);
            const input = connSseInput;
            const init = connSseInit;
            connSseReady = (async () => {
                const fetched = await boundedFetch(input, init, {
                    fetchImpl: this.#fetch,
                    signals: [abort.signal],
                    openTimeoutMs: TEST_ACP_OPEN_TIMEOUT_MS,
                });
                if (!fetched.response.ok) {
                    fetched.cleanup();
                    closeConnSseController();
                    return fetched.response;
                }
                const rawBody = fetched.response.body;
                if (!rawBody) {
                    fetched.cleanup();
                    closeConnSseController();
                    return null;
                }
                const reader = rawBody.getReader();
                const stopSse = () => {
                    fetched.cleanup();
                    void reader.cancel().catch(() => {});
                    closeConnSseController();
                };
                abort.signal.addEventListener("abort", stopSse, { once: true });
                void (async () => {
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done || connSseController === null) {
                                stopSse();
                                return;
                            }
                            connSseController.enqueue(value);
                        }
                    } catch {
                        stopSse();
                    }
                })();
                return null;
            })();
            return connSseReady;
        };

        /** @type {typeof globalThis.fetch} */
        const trackedFetch = async (input, init) => {
            const method = (init?.method ?? "GET").toUpperCase();
            if (method === "DELETE") {
                if (deleteSent || !connected) {
                    abort.abort();
                    return new Response(null, { status: 204 });
                }
                deleteSent = true;
                try {
                    return await executeAcpDelete(input, init, { fetchImpl: this.#fetch });
                } finally {
                    abort.abort();
                }
            }
            const reqHeaders = new Headers(init?.headers);
            if (method === "GET") {
                if (!reqHeaders.has("acp-session-id")) {
                    connSseInput = input;
                    connSseInit = init;
                    return new Response(new ReadableStream({
                        start(controller) {
                            connSseController = controller;
                            if (abort.signal.aborted || init?.signal?.aborted) {
                                closeConnSseController();
                                return;
                            }
                            abort.signal.addEventListener("abort", closeConnSseController, { once: true });
                            init?.signal?.addEventListener("abort", closeConnSseController, { once: true });
                        },
                        cancel() {
                            connSseController = null;
                        },
                    }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
                }
                const fetched = await boundedFetch(input, init, {
                    fetchImpl: this.#fetch,
                    signals: [abort.signal],
                    openTimeoutMs: TEST_ACP_OPEN_TIMEOUT_MS,
                });
                abort.signal.addEventListener("abort", () => {
                    fetched.cleanup();
                    void fetched.response.body?.cancel().catch(() => {});
                }, { once: true });
                return fetched.response;
            }
            if (reqHeaders.has("acp-connection-id") && !reqHeaders.has("acp-session-id")) {
                const sseErr = await ensureConnectionSse();
                if (sseErr !== null) return sseErr;
            }
            const fetched = await boundedFetch(input, init, {
                fetchImpl: this.#fetch,
                signals: [abort.signal],
                openTimeoutMs: TEST_ACP_OPEN_TIMEOUT_MS,
            });
            try {
                return await settleAcceptedResponse(fetched.response);
            } finally {
                fetched.cleanup();
            }
        };

        const stream = createHttpStream(this.#url, {
            headers: { ...this.#headers },
            fetch: trackedFetch,
            cookies: "omit",
        });
        const app = client({ name: "@plurnk/plurnk-web-test" });
        app.onNotification(methods.client.session.update, () => {});
        const conn = app.connect(stream);
        const entry = {
            conn,
            abort,
            initPromise: conn.agent.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                info: { name: "@plurnk/plurnk-web-test", version: "0.0.0" },
                capabilities: { session: { commands: { skill: {} }, promptSuggestions: {} } },
            }).then((res) => {
                connected = true;
                return res;
            }),
        };
        this.#actionPool = entry;
        void conn.closed.then(() => {
            if (this.#actionPool === entry) this.#actionPool = null;
        }).catch(() => {
            if (this.#actionPool === entry) this.#actionPool = null;
        });
        void entry.initPromise.catch(() => {
            if (this.#actionPool === entry) this.#closeActionPool();
        });
        return entry;
    }

    #closeActionPool() {
        const current = this.#actionPool;
        if (!current) return;
        this.#actionPool = null;
        current.conn.close();
        current.abort.abort();
    }

    /**
     * @param {Record<string, unknown>} rawAction
     * @param {import("../web/session-agent.js").SessionRunOptions} options
     * @param {import("../web/session-agent.js").SessionSubscriber} subscriber
     */
    async #executeAction(rawAction, options, subscriber) {
        const { kind, workspaceId: topWorkspaceId, params: nestedParams, ...rest } = rawAction;
        const actionParams = isRecord(nestedParams) ? nestedParams : rest;
        const actionKind = typeof kind === "string" ? kind : "";
        const resolvedWorkspaceId = typeof topWorkspaceId === "number"
            ? topWorkspaceId
            : (typeof actionParams.workspaceId === "number" ? actionParams.workspaceId : undefined);

        if (actionKind === "session/cancel") {
            const abortController = new AbortController();
            let connected = false;
            let deleteSent = false;
            const stream = createHttpStream(this.#url, {
                headers: { ...this.#headers },
                cookies: "omit",
                fetch: async (input, init) => {
                    const method = (init?.method ?? "GET").toUpperCase();
                    if (method === "DELETE") {
                        if (deleteSent || !connected) return new Response(null, { status: 204 });
                        deleteSent = true;
                        return await executeAcpDelete(input, init, { fetchImpl: this.#fetch });
                    }
                    if (method === "GET") {
                        return new Response(new ReadableStream({
                            start(controller) {
                                if (init?.signal) {
                                    const closeStream = () => { try { controller.close(); } catch { /* ignore */ } };
                                    if (init.signal.aborted) closeStream();
                                    else init.signal.addEventListener("abort", closeStream, { once: true });
                                }
                            },
                        }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
                    }
                    const fetched = await boundedFetch(input, init, {
                        fetchImpl: this.#fetch,
                        signals: [abortController.signal],
                        openTimeoutMs: ACP_POST_OPEN_TIMEOUT_MS,
                    });
                    try {
                        return await settleAcceptedResponse(fetched.response);
                    } finally {
                        fetched.cleanup();
                    }
                },
            });
            const app = client({ name: "@plurnk/plurnk-web-test" });
            app.onNotification(methods.client.session.update, () => {});
            const conn = app.connect(stream);
            try {
                await conn.agent.request(methods.agent.initialize, {
                    protocolVersion: PROTOCOL_VERSION,
                    info: { name: "@plurnk/plurnk-web-test", version: "0.0.0" },
                });
                connected = true;
                const cancelSessionId = typeof actionParams.sessionId === "string" && actionParams.sessionId
                    ? actionParams.sessionId
                    : (this.#agent.sessionId ?? "");
                await conn.agent.notify(methods.agent.session.cancel, {
                    sessionId: cancelSessionId,
                    ...(typeof actionParams.reason === "string"
                        ? { _meta: { plurnk: { reason: actionParams.reason } } }
                        : {}),
                });
                await stream.writable.close().catch(() => {});
                const result = { kind: actionKind, ok: true, result: {} };
                await subscriber.onSettled?.({ stopReason: "end_turn", meta: undefined, result });
                return { result, stopReason: /** @type {const} */ ("end_turn"), meta: undefined };
            } finally {
                conn.close();
                abortController.abort();
                await conn.closed.catch(() => {});
            }
        }

        const pool = this.#ensureActionPool();
        const deadline = createDeadline([options.abortController?.signal], TEST_ACP_ACTION_TIMEOUT_MS);
        try {
            await pool.initPromise;
            deadline.signal.throwIfAborted();
            const response = await executeAgentAction(
                {
                    request: (method, params) => pool.conn.agent.request(method, params),
                    notify: (method, params) => pool.conn.agent.notify(method, params),
                },
                methods.agent,
                {
                    sessionId: this.#agent.sessionId,
                    actionKind,
                    actionParams,
                    workspaceId: resolvedWorkspaceId,
                    workspace: options.workspace,
                    projectRoot: options.projectRoot,
                },
            );
            const rawResult = isRecord(response) ? response : {};
            const metaPlurnk = isRecord(rawResult._meta) && isRecord(rawResult._meta.plurnk)
                ? rawResult._meta.plurnk
                : undefined;
            const projected = applyResponseState(this.#agent.state, rawResult, metaPlurnk, () => {});
            this.#agent.state = projected.state;
            if (Object.keys(this.#agent.state).length > 0) {
                await subscriber.onStateChanged?.({ state: this.#agent.state });
            }
            const result = Object.hasOwn(rawResult, "ok")
                ? rawResult
                : { kind: actionKind, ok: true, result: response };
            await subscriber.onSettled?.({ stopReason: "end_turn", meta: metaPlurnk, result });
            return { result, stopReason: /** @type {const} */ ("end_turn"), meta: metaPlurnk };
        } finally {
            deadline.cleanup();
            this.#closeActionPool();
        }
    }

    close() {
        this.#closeActionPool();
        this.#agent.close();
    }
}

/**
 * @param {{
 *   url?: string,
 *   sessionId?: string | null,
 *   headers?: Record<string, string>,
 *   state?: Record<string, unknown>,
 *   fetch?: typeof globalThis.fetch,
 * }} [options]
 */
export default function createDaemonTestAgent(options = {}) {
    return new DaemonTestAgent(options);
}
