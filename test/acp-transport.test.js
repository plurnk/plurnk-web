import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import daemonRead from "../web/daemon-read.js";
import managementAction, { isIdempotentReadAction } from "../web/management-action.js";
import { refreshOidcGrant, writeOidcGrant, clearOidcState } from "../web/oidc.js";
import SessionAgent from "../web/session-agent.js";
import { SessionGateBook } from "../web/session-gates.js";
import { buildMonitoredWebSocketConfig } from "../web/session-rpc.js";
import { createAcpServerFixture } from "./acp-server-fixture.js";

/**
 * Install minimal `location` + `document` globals pointing `acpOrigin()` to `origin`.
 * @param {import("node:test").TestContext} t
 * @param {string} origin
 */
function withDaemonOrigin(t, origin) {
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
            documentElement: {
                dataset: {},
                hasAttribute: () => false,
                getAttribute: () => null,
            },
        },
    });
    Object.defineProperty(globalThis, "location", {
        configurable: true,
        writable: true,
        value: {
            origin,
            pathname: "/",
            search: "",
            hash: "",
            href: `${origin}/`,
        },
    });
    t.after(() => {
        if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
        else Reflect.deleteProperty(globalThis, "document");
        if (prevLoc) Object.defineProperty(globalThis, "location", prevLoc);
        else Reflect.deleteProperty(globalThis, "location");
    });
}

test("{§web-workspace-settings} {§web-session-commands} managementAction multiplexes over official AcpServer, sends DELETE /acp, routes targetSessionId, isolates caller aborts, and retries only idempotent read timeouts", { timeout: 20_000 }, async (t) => {
    const acp = createAcpServerFixture();
    let deleteCount = 0;
    let initCount = 0;
    /** @type {string[]} */
    const seenMethods = [];

    const server = createServer((req, res) => {
        if (req.url === "/acp") {
            if (req.method === "DELETE") deleteCount += 1;
            acp.handleHttp(req, res);
            return;
        }
        if (req.url === "/acp/7/9/entry?target=ok") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("entry-ok");
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    withDaemonOrigin(t, origin);
    t.after(async () => {
        await acp.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve(undefined)));
    });

    let stallNextWorkspaceList = false;
    let mutationCalls = 0;

    acp.onAcp(async (msg) => {
        seenMethods.push(`${msg.method}:${msg.params?.kind ?? ""}`);
        if (msg.method === "session/options") {
            return {
                result: {
                    configOptions: [],
                    _meta: { plurnk: { receivedSessionId: msg.params?.sessionId ?? null } },
                },
            };
        }
        if (msg.method === "_plurnk/action" && msg.params?.kind === "workspace.list") {
            if (stallNextWorkspaceList) {
                stallNextWorkspaceList = false;
                await new Promise((r) => {
                    const timer = setTimeout(r, 400);
                    void timer;
                });
            }
            return { result: { workspaces: [{ id: 7, name: "alpha", projectRoot: null, archivedAt: null }] } };
        }
        if (msg.method === "_plurnk/action" && msg.params?.kind === "workspace.create") {
            mutationCalls += 1;
            await new Promise((r) => {
                const timer = setTimeout(r, 400);
                void timer;
            });
            return { result: { workspaceId: 99 } };
        }
        if (msg.method === "_plurnk/action" && msg.params?.kind === "slow.search.list") {
            await new Promise((r) => {
                const timer = setTimeout(r, 80);
                void timer;
            });
            return { result: { items: ["ok"] } };
        }
        if (msg.method === "_plurnk/action" && msg.params?.kind === "refused.action") {
            return {
                error: {
                    code: -32000,
                    message: "Conflict",
                    data: {
                        type: "https://problems.plurnk.xyz/workspace/conflict",
                        title: "Workspace conflict",
                        status: 409,
                        detail: "Workspace already exists.",
                        recovery: "Choose another name.",
                    },
                },
            };
        }
        return { result: { ok: true } };
    });

    // Track initialize POST count on server
    server.on("request", (req) => {
        if (req.method === "POST" && req.url === "/acp" && !req.headers["acp-connection-id"]) {
            initCount += 1;
        }
    });

    const sig = new AbortController().signal;

    // 1. Concurrent daemon + session/options calls multiplex over 1 initialize and send 1 DELETE /acp when idle.
    const [wsOut, optOut] = await Promise.all([
        managementAction("workspace.list", {}, "", sig),
        managementAction("session/options", { sessionId: "7#user" }, "", sig, { workspaceId: 7 }),
    ]);
    assert.equal(/** @type {any} */ (wsOut).workspaces[0].name, "alpha");
    assert.equal(/** @type {any} */ (optOut)._meta?.plurnk?.receivedSessionId, "7#user", "targetSessionId is forwarded on session/options even when wireSessionId is empty");
    assert.equal(initCount, 1, "concurrent calls share one ACP HTTP pool");
    // Allow DELETE /acp async teardown to settle.
    await new Promise((r) => {
        const timer = setTimeout(r, 30);
        void timer;
    });
    assert.equal(deleteCount, 1, "pool sends DELETE /acp when inFlight returns to 0");

    // 2. Caller AbortSignal cancellation on one caller does NOT poison the shared pool for a concurrent caller.
    const abortable = new AbortController();
    const pCancelled = managementAction("slow.search.list", {}, "", abortable.signal);
    const pHealthy = managementAction("slow.search.list", {}, "", sig);
    const cancelTimer = setTimeout(() => abortable.abort(), 15);
    void cancelTimer;
    await assert.rejects(pCancelled, (err) => err instanceof DOMException && err.name === "AbortError");
    const healthyOut = await pHealthy;
    assert.deepEqual(healthyOut, { items: ["ok"] });
    await new Promise((r) => {
        const timer = setTimeout(r, 30);
        void timer;
    });

    // 3. session/cancel sends DELETE /acp so daemon ConnectionRegistry never leaks.
    const deletesBeforeCancel = deleteCount;
    await managementAction("session/cancel", {}, "7#user", sig);
    await new Promise((r) => {
        const timer = setTimeout(r, 30);
        void timer;
    });
    assert.equal(deleteCount, deletesBeforeCancel + 1, "session/cancel cleans up its ACP connection via DELETE /acp");

    // 4. Domain ProblemDetails refusal unwraps cleanly without retrying.
    const beforeRefusedCount = seenMethods.length;
    await assert.rejects(
        managementAction("refused.action", {}, "", sig),
        (err) => err instanceof Error && err.message === "Workspace already exists." && Reflect.get(err, "status") === 409,
    );
    assert.equal(seenMethods.length, beforeRefusedCount + 1, "409 refusal is never retried");

    // 5. Idempotent read action retries once on RPC timeout; mutating action NEVER retries on RPC timeout.
    assert.equal(isIdempotentReadAction("workspace.list"), true);
    assert.equal(isIdempotentReadAction("workspace.create"), false);
    stallNextWorkspaceList = true;
    const recoveredWs = await managementAction("workspace.list", {}, "", sig, { rpcTimeoutMs: 60 });
    assert.equal(/** @type {any} */ (recoveredWs).workspaces[0].name, "alpha");

    mutationCalls = 0;
    await assert.rejects(
        managementAction("workspace.create", { name: "beta" }, "", sig, { rpcTimeoutMs: 60 }),
        (err) => err instanceof DOMException && err.name === "TimeoutError",
    );
    assert.equal(mutationCalls, 1, "mutating action is never retried after RPC timeout");

    // 6. daemonRead enforces same-origin perimeter and reads successfully.
    const readRes = await daemonRead("/acp/7/9/entry?target=ok", sig);
    assert.equal(await readRes.text(), "entry-ok");
    await assert.rejects(
        daemonRead("http://evil.example/secret", sig),
        /must be on this daemon's origin/u,
    );
});

test("{§web-session-observer} SessionAgent bounds wedged handshakes, delivers sessionless notifications over HTTP, and flushes SessionGateBook coalesce waiters on reset", { timeout: 15_000 }, async (t) => {
    // 1. SessionGateBook.reset() flushes all pending settledWaiters instead of hanging forever.
    const book = new SessionGateBook();
    let waiterFlushed = false;
    book.settledWaiters.add(() => { waiterFlushed = true; });
    book.reset();
    assert.equal(waiterFlushed, true);

    // 2. SessionAgent bounds wedged initialize handshakes with connectTimeoutMs.
    const hungAgent = new SessionAgent({
        url: "http://127.0.0.1:4321/acp",
        sessionId: "7#session1",
        transport: "http",
        connectTimeoutMs: 40,
        fetch: () => new Promise(() => {}),
    });
    await assert.rejects(
        hungAgent.resume(),
        (err) => err instanceof DOMException && err.name === "TimeoutError",
    );

    // 3. SessionAgent over HTTP receives sessionless elicitation/complete over Connection SSE on official AcpServer.
    const acp = createAcpServerFixture();
    const server = createServer((req, res) => acp.handleHttp(req, res));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    withDaemonOrigin(t, origin);
    t.after(async () => {
        await acp.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve(undefined)));
    });

    acp.onAcp((msg) => {
        if (msg.method === "session/resume") {
            const pushTimer = setTimeout(() => {
                acp.pushFrame({
                    jsonrpc: "2.0",
                    id: "elic-1",
                    method: "elicitation/create",
                    params: {
                        scope: "session",
                        sessionId: "7#session1",
                        toolCallId: "interaction-1",
                        elicitationId: "elic-id-1",
                        mode: "url",
                        url: "https://auth.example/authorize",
                        message: "Authorize MCP server",
                    },
                });
            }, 10);
            void pushTimer;
            return {
                updates: [{ sessionUpdate: "replay_complete" }],
                result: { configOptions: [], availableCommands: [] },
            };
        }
        return { result: {} };
    });

    const liveAgent = new SessionAgent({
        url: `${origin}/acp`,
        sessionId: "7#session1",
        transport: "http",
    });
    t.after(() => liveAgent.close());

    const interruptOut = await liveAgent.resume();
    assert.equal(interruptOut.stopReason, "interrupt");
    assert.equal(liveAgent.pendingGates.length, 1);

    // Push sessionless elicitation/complete (no params.sessionId -> routed via Connection SSE!).
    const completePromise = liveAgent.resume({ gates: [liveAgent.pendingGates[0].id] });
    const clearTimer = setTimeout(() => {
        acp.pushFrame({
            jsonrpc: "2.0",
            method: "elicitation/complete",
            params: { elicitationId: "elic-id-1" },
        });
    }, 15);
    void clearTimer;
    const settledAfterComplete = await completePromise;
    assert.equal(settledAfterComplete.stopReason, "end_turn");
    assert.equal(liveAgent.pendingGates.length, 0, "sessionless elicitation/complete over Connection SSE clears pending gate");
});

test("{§web-oidc} refreshOidcGrant decouples individual caller AbortSignal cancellation from shared single-flight refresh and bounds hung IdP sockets", { timeout: 10_000 }, async (t) => {
    const store = new Map();
    const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: {
            get length() { return store.size; },
            clear() { store.clear(); },
            getItem: (k) => store.get(String(k)) ?? null,
            setItem: (k, v) => { store.set(String(k), String(v)); },
            removeItem: (k) => { store.delete(String(k)); },
            key: (i) => [...store.keys()][i] ?? null,
        },
    });
    withDaemonOrigin(t, "http://127.0.0.1:4500");
    t.after(() => {
        clearOidcState();
        if (prevLocal) Object.defineProperty(globalThis, "localStorage", prevLocal);
        else Reflect.deleteProperty(globalThis, "localStorage");
    });

    const initialGrant = {
        acpOrigin: "http://127.0.0.1:4500",
        issuer: "http://127.0.0.1:4600",
        clientId: "plurnk-web",
        tokenEndpoint: "http://127.0.0.1:4600/token",
        accessToken: "expired-token",
        refreshToken: "refresh-tok-1",
        expiresAt: Date.now() - 5_000,
    };
    writeOidcGrant(initialGrant);

    const callerA = new AbortController();
    const callerB = new AbortController();
    const slowFetch = /** @type {typeof globalThis.fetch} */ (async () => {
        await new Promise((r) => {
            const timer = setTimeout(r, 40);
            void timer;
        });
        return Response.json({
            access_token: "fresh-token",
            refresh_token: "refresh-tok-2",
            expires_in: 300,
            token_type: "Bearer",
        });
    });

    const pA = refreshOidcGrant(initialGrant, callerA.signal, slowFetch);
    const pB = refreshOidcGrant(initialGrant, callerB.signal, slowFetch);
    callerA.abort();

    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA, null, "aborted caller A resolves null immediately");
    assert.equal(resB?.accessToken, "fresh-token", "sibling caller B completes single-flight refresh uninterrupted");

    // Hung IdP socket resolves null cleanly within timeoutMs instead of hanging forever.
    const hungGrant = { ...initialGrant, refreshToken: "refresh-hung" };
    writeOidcGrant(hungGrant);
    const hungRes = await refreshOidcGrant(hungGrant, undefined, () => new Promise(() => {}), 35);
    assert.equal(hungRes, null);
});

test("{§web-workspace-settings} {§web-workspace-tabs} 2-slot Web Locks semaphore prevents HTTP/1.1 socket exhaustion across 6 concurrent tabs", { timeout: 15_000 }, async (t) => {
    const acp = createAcpServerFixture();
    const server = createServer((req, res) => acp.handleHttp(req, res));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    const origin = `http://127.0.0.1:${port}`;
    withDaemonOrigin(t, origin);
    t.after(async () => {
        await acp.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve(undefined)));
    });

    acp.onAcp(async (msg) => {
        await new Promise((r) => {
            const timer = setTimeout(r, 15);
            void timer;
        });
        if (msg.method === "session/options") {
            return { result: { configOptions: [] } };
        }
        return { result: { entries: [{ key: "PLURNK_SERVICE_PROPOSALS", value: "accept", origin: "host", editable: true }] } };
    });

    // W3C Web Locks coordinator supporting `ifAvailable`, FIFO queueing, and `AbortSignal` cancellation.
    /** @type {Map<string, { held: boolean, queue: Array<{ signal?: AbortSignal, grant: () => void, reject: (err: unknown) => void }> }>} */
    const lockTable = new Map();
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            locks: {
                /**
                 * @template T
                 * @param {string} name
                 * @param {{ ifAvailable?: boolean, signal?: AbortSignal } | ((lock: { name: string } | null) => Promise<T>)} optionsOrCb
                 * @param {(lock: { name: string } | null) => Promise<T>} [maybeCb]
                 * @returns {Promise<T>}
                 */
                async request(name, optionsOrCb, maybeCb) {
                    const opts = typeof optionsOrCb === "function" ? {} : optionsOrCb;
                    const cb = typeof optionsOrCb === "function" ? optionsOrCb : /** @type {(lock: { name: string } | null) => Promise<T>} */ (maybeCb);
                    let state = lockTable.get(name);
                    if (!state) {
                        state = { held: false, queue: [] };
                        lockTable.set(name, state);
                    }
                    const entry = state;
                    if (opts.ifAvailable) {
                        if (entry.held) return await cb(null);
                        entry.held = true;
                    } else {
                        opts.signal?.throwIfAborted();
                        if (entry.held) {
                            await new Promise((resolve, reject) => {
                                const waiter = {
                                    signal: opts.signal,
                                    grant: () => {
                                        opts.signal?.removeEventListener("abort", onAbort);
                                        resolve(undefined);
                                    },
                                    reject,
                                };
                                const onAbort = () => {
                                    const idx = entry.queue.indexOf(waiter);
                                    if (idx >= 0) entry.queue.splice(idx, 1);
                                    reject(opts.signal?.reason ?? new DOMException("Aborted", "AbortError"));
                                };
                                opts.signal?.addEventListener("abort", onAbort, { once: true });
                                entry.queue.push(waiter);
                            });
                        } else {
                            entry.held = true;
                        }
                    }
                    try {
                        return await cb({ name });
                    } finally {
                        let handedOff = false;
                        while (entry.queue.length > 0) {
                            const next = entry.queue.shift();
                            if (next && !next.signal?.aborted) {
                                handedOff = true;
                                next.grant();
                                break;
                            }
                        }
                        if (!handedOff) entry.held = false;
                    }
                },
            },
        },
    });
    t.after(() => {
        if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
        else Reflect.deleteProperty(globalThis, "navigator");
    });

    // Strict 5-socket HTTP/1.1 connection pool (6 per origin minus 1 held by the shared /notifications leader).
    const maxHttpSockets = 5;
    let activeSockets = 0;
    let peakSockets = 0;
    /** @type {Array<() => void>} */
    const socketQueue = [];
    const acquireSocket = async (/** @type {AbortSignal | null | undefined} */ sig) => {
        sig?.throwIfAborted();
        if (activeSockets >= maxHttpSockets) {
            await new Promise((resolve, reject) => {
                const wake = () => {
                    sig?.removeEventListener("abort", onAbort);
                    resolve(undefined);
                };
                const onAbort = () => {
                    const idx = socketQueue.indexOf(wake);
                    if (idx >= 0) socketQueue.splice(idx, 1);
                    reject(sig?.reason ?? new DOMException("Aborted", "AbortError"));
                };
                sig?.addEventListener("abort", onAbort, { once: true });
                socketQueue.push(wake);
            });
        }
        activeSockets += 1;
        if (activeSockets > peakSockets) peakSockets = activeSockets;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            activeSockets -= 1;
            const next = socketQueue.shift();
            if (next) next();
        };
    };

    /** @type {typeof globalThis.fetch} */
    const socketBoundedFetch = async (input, init) => {
        const releaseSocket = await acquireSocket(init?.signal);
        init?.signal?.addEventListener("abort", releaseSocket, { once: true });
        try {
            const response = await globalThis.fetch(input, init);
            const ct = (response.headers.get("content-type") ?? "").toLowerCase();
            if (ct.includes("text/event-stream") && response.body) {
                const reader = response.body.getReader();
                const proxied = new ReadableStream({
                    async pull(ctrl) {
                        try {
                            const { done, value } = await reader.read();
                            if (done) {
                                releaseSocket();
                                ctrl.close();
                                return;
                            }
                            ctrl.enqueue(value);
                        } catch (err) {
                            releaseSocket();
                            ctrl.error(err);
                        }
                    },
                    cancel(reason) {
                        releaseSocket();
                        return reader.cancel(reason).catch(() => {});
                    },
                });
                return new Response(proxied, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                });
            }
            const buf = await response.arrayBuffer();
            releaseSocket();
            return new Response(buf, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            });
        } catch (err) {
            releaseSocket();
            throw err;
        }
    };

    const sig = new AbortController().signal;
    // Simulate 6 follower tabs opening simultaneously, each opening both connection-scoped and session-scoped SSE streams.
    const tabResults = await Promise.all(
        Array.from({ length: 6 }, (_, idx) => Promise.all([
            managementAction("service.config.list", {}, "", sig, { fetchImpl: socketBoundedFetch, crossTabLocks: true }),
            managementAction("session.config.list", {}, `7#session${idx + 1}`, sig, {
                workspaceId: 7,
                fetchImpl: socketBoundedFetch,
                crossTabLocks: true,
            }),
        ])),
    );

    assert.equal(tabResults.length, 6);
    for (const [, sessCfg] of tabResults) {
        assert.equal(/** @type {any} */ (sessCfg).entries[0].key, "PLURNK_SERVICE_PROPOSALS");
    }
    assert.ok(peakSockets <= maxHttpSockets, `peak sockets (${peakSockets}) stayed within 5-socket HTTP/1.1 budget`);
});

test("{§web-workspace-tabs} {§web-session-archive} MonitoredWebSocket defers close() while CONNECTING until open to prevent browser pre-establishment warnings", (t) => {
    withDaemonOrigin(t, "http://127.0.0.1:44893");
    const prevWs = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    /** @type {Array<{ code?: number, reason?: string, stateAtClose: number }>} */
    const closedCalls = [];

    class FakeBrowserWebSocket {
        /**
         * @param {string | URL} url
         */
        constructor(url) {
            this.url = String(url);
            this.readyState = 0;
            /** @type {(() => void) | null} */
            this.onopen = null;
            /** @type {((event: any) => void) | null} */
            this.onmessage = null;
            /** @type {((event: any) => void) | null} */
            this.onerror = null;
            /** @type {((event: any) => void) | null} */
            this.onclose = null;
        }

        /**
         * @param {number} [code]
         * @param {string} [reason]
         */
        close(code, reason) {
            closedCalls.push({ code, reason, stateAtClose: this.readyState });
            this.readyState = 3;
        }
    }

    Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        writable: true,
        value: FakeBrowserWebSocket,
    });
    t.after(() => {
        if (prevWs) Object.defineProperty(globalThis, "WebSocket", prevWs);
        else Reflect.deleteProperty(globalThis, "WebSocket");
    });

    let openedCallbacks = 0;
    const { WebSocketClass } = buildMonitoredWebSocketConfig({
        baseUrl: "/acp",
        headers: {},
        connSignal: new AbortController().signal,
        getNotificationChain: async () => {},
        getStreamProblem: () => undefined,
        emitLiveOutcome: () => {},
        onOpened: () => { openedCallbacks += 1; },
        onCancelRequest: () => {},
    });

    // 1. Closing while CONNECTING (readyState === 0) defers super.close() until onopen fires.
    const connecting = new WebSocketClass("ws://127.0.0.1:44893/acp");
    connecting.close(1000, "archived");
    assert.equal(closedCalls.length, 0, "does not call native close() while CONNECTING");
    connecting.readyState = 1;
    connecting.onopen?.();
    assert.equal(openedCallbacks, 0, "cancelled socket does not fire onOpened");
    assert.deepEqual(closedCalls, [{ code: 1000, reason: "archived", stateAtClose: 1 }]);

    // 2. Closing while OPEN (readyState === 1) calls super.close() synchronously.
    const established = new WebSocketClass("ws://127.0.0.1:44893/acp");
    established.readyState = 1;
    established.onopen?.();
    assert.equal(openedCallbacks, 1);
    established.close();
    assert.equal(closedCalls.length, 2);
    assert.deepEqual(closedCalls[1], { code: undefined, reason: undefined, stateAtClose: 1 });
});

test("{§web-workspace-settings} {§web-session-observer} aborting pooled managementAction or SessionAgent mid-chunk on an >8 KiB SSE frame never flushes truncated JSON as clean EOF (#259)", { timeout: 10_000 }, async (t) => {
    withDaemonOrigin(t, "http://127.0.0.1:44991");
    /** @type {string[]} */
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => {
        warnings.push(args.map((a) => String(a)).join(" "));
    };
    t.after(() => {
        console.warn = origWarn;
    });

    const encoder = new TextEncoder();
    const truncated8308Frame = `: heartbeat\n\ndata: {"jsonrpc":"2.0","method":"_plurnk_telemetry","params":{"blob":"${"x".repeat(8244)}`;
    assert.equal(truncated8308Frame.length - ": heartbeat\n\ndata: ".length, 8308);

    // 1. Pooled managementAction closes when inFlight hits 0 while an 8308-char partial SSE chunk sits in GET /acp.
    /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
    let ssePushCtrl = null;
    /** @type {string | number | null} */
    let pendingRpcId = null;
    /** @type {typeof globalThis.fetch} */
    const mockFetch = async (_input, init) => {
        if (init?.method === "DELETE") {
            return new Response(null, { status: 204 });
        }
        if (init?.method === "GET") {
            return new Response(new ReadableStream({
                start(ctrl) {
                    ssePushCtrl = ctrl;
                    ctrl.enqueue(encoder.encode(": heartbeat\n\n"));
                },
            }), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") {
            return new Response(JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                    protocolVersion: 2,
                    capabilities: {},
                    info: { name: "test", version: "1.0.0" },
                },
            }), {
                status: 200,
                headers: {
                    "content-type": "application/json",
                    "acp-connection-id": "conn-259",
                },
            });
        }
        pendingRpcId = body.id;
        queueMicrotask(() => {
            if (!ssePushCtrl) return;
            const rpcRes = `data: ${JSON.stringify({ jsonrpc: "2.0", id: pendingRpcId, result: { workspaces: [] } })}\n\n`;
            ssePushCtrl.enqueue(encoder.encode(rpcRes + truncated8308Frame));
        });
        return new Response(null, { status: 202 });
    };

    const res = await managementAction("workspace.list", {}, "", new AbortController().signal, {
        fetchImpl: mockFetch,
        crossTabLocks: false,
    });
    assert.deepEqual(res, { workspaces: [] });
    await new Promise((r) => setTimeout(r, 30));

    // 2. SessionAgent HTTP SSE close() while an 8308-char partial SSE chunk sits in GET /acp.
    const agent = new SessionAgent({
        url: "http://127.0.0.1:44991/acp",
        sessionId: "1#session1",
        transport: "http",
        fetch: async (_input, init) => {
            if (init?.method === "DELETE") return new Response(null, { status: 204 });
            if (init?.method === "GET") {
                return new Response(new ReadableStream({
                    start(ctrl) {
                        ctrl.enqueue(encoder.encode(truncated8308Frame));
                    },
                }), {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                });
            }
            const body = JSON.parse(String(init?.body ?? "{}"));
            if (body.method === "initialize") {
                return new Response(JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                        protocolVersion: 2,
                        capabilities: {},
                        info: { name: "test", version: "1.0.0" },
                    },
                }), {
                    status: 200,
                    headers: {
                        "content-type": "application/json",
                        "acp-connection-id": "conn-agent-259",
                    },
                });
            }
            setTimeout(() => agent.close(), 15);
            return new Response(null, { status: 202 });
        },
    });
    await agent.resume().catch(() => {});
    agent.close();
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(
        warnings.filter((w) => w.includes("Failed to parse SSE JSON payload")),
        [],
        `Expected zero truncated SSE JSON warnings, got: ${JSON.stringify(warnings)}`,
    );
});
