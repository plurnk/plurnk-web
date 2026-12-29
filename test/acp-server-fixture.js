import { AsyncLocalStorage } from "node:async_hooks";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk/experimental/v2/unstable";

/**
 * Shared official-SDK `AcpServer` test fixture supporting both Streamable HTTP (`POST`/`GET`/`DELETE /acp`)
 * and WebSocket (`ws://<host>:<port>/acp`) with synchronous initial SSE `: heartbeat\n\n` flush matching `plurnk-acp`.
 *
 * @param {{
 *   privateHeaders?: Record<string, string>,
 *   defaultWorkspaces?: readonly Record<string, unknown>[],
 *   defaultSessions?: readonly Record<string, unknown>[],
 *   capabilities?: Record<string, unknown>,
 *   surfaces?: readonly Record<string, unknown>[] | null,
 *   serviceVersion?: string,
 *   onHttpRequest?: (req: import("node:http").IncomingMessage) => void,
 * }} [options]
 */
export function createAcpServerFixture(options = {}) {
    const {
        privateHeaders = {},
        defaultWorkspaces = [
            { id: 7, name: "conversation", projectRoot: null, projectLabel: null, archivedAt: null },
            { id: 8, name: "sandbox", projectRoot: null, projectLabel: null, archivedAt: null },
        ],
        defaultSessions = [
            { id: 9, name: "session1", origin: "model", kind: "root", lifecycle: "idle", gates: 0, archivedAt: null },
            { id: 10, name: "user", origin: "model", kind: "root", lifecycle: "idle", gates: 0, archivedAt: null },
            { id: 11, name: "ops", origin: "model", kind: "fork", lifecycle: "completed", gates: 0, archivedAt: null },
        ],
        capabilities: initialCapabilities = {},
        surfaces: initialSurfaces = null,
        serviceVersion = "1.0.0",
        onHttpRequest,
    } = options;

    /** @type {((input: any, headers: import("node:http").IncomingHttpHeaders) => any) | null} */
    let acpHandler = null;
    /** @type {Record<string, unknown>} */
    let capabilities = initialCapabilities;
    /** @type {Record<string, unknown> | null} */
    let daemonPolicy = null;
    /** @type {readonly Record<string, unknown>[] | null} */
    let surfaces = initialSurfaces;
    /** @type {Error | null} */
    let unhandledHandlerError = null;
    /** @type {Record<string, unknown>[]} */
    const requests = [];

    /** @type {AsyncLocalStorage<import("node:http").IncomingHttpHeaders>} */
    const headerStore = new AsyncLocalStorage();
    /** @type {Map<string, import("node:http").IncomingHttpHeaders>} */
    const lastHeadersByConn = new Map();
    /** @type {Set<{ write: (msg: Record<string, unknown>) => Promise<void>, close: () => Promise<void> }>} */
    const activePeers = new Set();
    /** @type {Set<import("node:http").ServerResponse>} */
    const sseResponses = new Set();
    /** @type {Map<string, Set<import("node:http").ServerResponse>>} */
    const sseBySession = new Map();
    /** @type {Set<() => void>} */
    const sseReadyWaiters = new Set();
    let httpSeen = false;
    let inFlightPosts = 0;
    let pendingCloseStream = false;

    const notifySseReady = () => {
        for (const wake of sseReadyWaiters) wake();
    };

    const STREAM_CLOSE_SETTLE_MS = 60;

    const waitForPostsSettled = () => {
        if (inFlightPosts === 0) return Promise.resolve();
        return new Promise((resolve) => {
            const check = () => {
                if (inFlightPosts === 0) {
                    clearTimeout(fallbackTimer);
                    sseReadyWaiters.delete(check);
                    resolve(undefined);
                }
            };
            const fallbackTimer = setTimeout(() => {
                sseReadyWaiters.delete(check);
                resolve(undefined);
            }, 1_000);
            sseReadyWaiters.add(check);
        });
    };

    let peerSeq = 0;

    const acpServer = new AcpServer({
        createAgent: () => ({
            connect(stream) {
                const peerId = `peer-${++peerSeq}`;
                const initialHeaders = headerStore.getStore() ?? {};
                lastHeadersByConn.set(peerId, initialHeaders);

                const writer = stream.writable.getWriter();
                const reader = stream.readable.getReader();
                let closed = false;
                let writeChain = Promise.resolve();

                /** @param {Record<string, unknown>} msg */
                const enqueueWrite = (msg) => {
                    if (closed) return Promise.resolve();
                    writeChain = writeChain.then(() => {
                        if (closed) return undefined;
                        return writer.write(/** @type {any} */ (msg));
                    }).catch(() => {});
                    return writeChain;
                };

                const closePeer = async () => {
                    if (closed) return;
                    closed = true;
                    activePeers.delete(peer);
                    lastHeadersByConn.delete(peerId);
                    await writeChain;
                    await writer.close().catch(() => {});
                    await reader.cancel().catch(() => {});
                };

                const peer = {
                    write: enqueueWrite,
                    close: closePeer,
                };
                activePeers.add(peer);

                /**
                 * @param {Record<string, unknown>} msg
                 * @param {import("node:http").IncomingHttpHeaders} currentHeaders
                 */
                const handleMessage = async (msg, currentHeaders) => {
                    if (!acpHandler) {
                        if ("id" in msg && "method" in msg) {
                            await enqueueWrite({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: {},
                            });
                        }
                        return;
                    }

                    // Client response to a server-initiated request (permission / elicitation).
                    if (msg.method === undefined) {
                        try {
                            await acpHandler(msg, currentHeaders);
                        } catch (err) {
                            unhandledHandlerError ??= err instanceof Error ? err : new Error(String(err));
                        }
                        return;
                    }

                    /** @type {any} */
                    let outcome;
                    try {
                        outcome = (await acpHandler(msg, currentHeaders)) ?? {};
                    } catch (err) {
                        const errorObj = err instanceof Error ? err : new Error(String(err));
                        unhandledHandlerError ??= errorObj;
                        if ("id" in msg) {
                            await enqueueWrite({
                                jsonrpc: "2.0",
                                id: msg.id,
                                error: {
                                    code: -32603,
                                    message: errorObj.message,
                                },
                            });
                        }
                        return;
                    }

                    const paramsRec = typeof msg.params === "object" && msg.params !== null
                        ? /** @type {Record<string, unknown>} */ (msg.params)
                        : {};
                    const sessionId = typeof paramsRec.sessionId === "string" ? paramsRec.sessionId : "";

                    let resolvedResult = outcome.result ?? {};
                    if (
                        !outcome.error
                        && msg.method === "_plurnk/action"
                        && Object.keys(resolvedResult).length === 0
                    ) {
                        if (paramsRec.kind === "workspace.list") {
                            resolvedResult = { workspaces: defaultWorkspaces };
                        } else if (paramsRec.kind === "workspace.sessions") {
                            resolvedResult = { sessions: defaultSessions };
                        }
                    }

                    for (const update of outcome.updates ?? []) {
                        await enqueueWrite({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: { sessionId, update },
                        });
                    }

                    if ("id" in msg) {
                        const rpcFrame = outcome.error
                            ? { jsonrpc: "2.0", id: msg.id, error: outcome.error }
                            : { jsonrpc: "2.0", id: msg.id, result: resolvedResult };
                        await enqueueWrite(rpcFrame);
                    }

                    if (outcome.closeStream) {
                        await waitForPostsSettled();
                        await new Promise((resolve) => {
                            const timer = setTimeout(resolve, STREAM_CLOSE_SETTLE_MS);
                            void timer;
                        });
                        if (sseResponses.size === 0) {
                            pendingCloseStream = true;
                        } else {
                            for (const res of sseResponses) {
                                if (!res.writableEnded) res.end();
                            }
                            sseResponses.clear();
                        }
                    }
                };

                const loop = (async () => {
                    try {
                        while (!closed) {
                            const { done, value } = await reader.read();
                            if (done || !value) break;
                            const msg = /** @type {Record<string, unknown>} */ (value);
                            if (typeof msg.method === "string") {
                                requests.push(msg);
                            }
                            const currentHeaders = lastHeadersByConn.get(peerId) ?? initialHeaders;

                            if (msg.method === "initialize" && "id" in msg) {
                                const plurnkMeta = {
                                    ...(daemonPolicy === null ? {} : { policy: daemonPolicy }),
                                    ...(surfaces === null ? {} : { surfaces }),
                                };
                                await enqueueWrite({
                                    jsonrpc: "2.0",
                                    id: msg.id,
                                    result: {
                                        protocolVersion: PROTOCOL_VERSION,
                                        capabilities,
                                        info: { name: "@plurnk/plurnk-service", version: serviceVersion },
                                        ...(Object.keys(plurnkMeta).length === 0 ? {} : { _meta: { plurnk: plurnkMeta } }),
                                    },
                                });
                                continue;
                            }

                            void handleMessage(msg, currentHeaders);
                        }
                    } finally {
                        await closePeer();
                    }
                })();

                return {
                    closed: loop,
                    close() {
                        void closePeer();
                    },
                };
            },
        }),
    });

    const nodeHttpHandler = createNodeHttpHandler(acpServer);

    /**
     * Handle an HTTP `/acp` request with private response headers and immediate `: heartbeat\n\n` SSE flush.
     * @param {import("node:http").IncomingMessage} req
     * @param {import("node:http").ServerResponse} res
     */
    const handleHttp = (req, res) => {
        httpSeen = true;
        req.on("error", () => {});
        res.on("error", () => {});
        if (req.method === "POST") {
            inFlightPosts += 1;
            let settled = false;
            const onPostDone = () => {
                if (settled) return;
                settled = true;
                inFlightPosts = Math.max(0, inFlightPosts - 1);
                notifySseReady();
            };
            res.once("finish", onPostDone);
            res.once("close", onPostDone);
        }
        if (onHttpRequest) {
            try {
                onHttpRequest(req);
            } catch (err) {
                unhandledHandlerError = err instanceof Error ? err : new Error(String(err));
                res.writeHead(500, { "content-type": "text/plain" }).end(unhandledHandlerError.message);
                return;
            }
        }
        for (const [k, v] of Object.entries(privateHeaders)) {
            res.setHeader(k, v);
        }
        // Update stored headers for the active connection on every HTTP request (e.g. refreshed Bearer tokens).
        for (const key of lastHeadersByConn.keys()) {
            lastHeadersByConn.set(key, req.headers);
        }

        const origFlushHeaders = res.flushHeaders.bind(res);
        let heartbeatFlushed = false;
        res.flushHeaders = () => {
            if (!res.headersSent) {
                res.setHeader("cache-control", "no-store");
            }
            const isEventStream = req.method === "GET"
                && res.statusCode === 200
                && String(res.getHeader("content-type") ?? "").toLowerCase().includes("text/event-stream");
            origFlushHeaders();
            if (!heartbeatFlushed && isEventStream && !res.writableEnded && !res.destroyed) {
                heartbeatFlushed = true;
                const sid = typeof req.headers["acp-session-id"] === "string"
                    ? req.headers["acp-session-id"].trim()
                    : "";
                let bucket = sseBySession.get(sid);
                if (!bucket) {
                    bucket = new Set();
                    sseBySession.set(sid, bucket);
                }
                bucket.add(res);
                const removeFromBucket = () => {
                    bucket?.delete(res);
                    if (bucket && bucket.size === 0) sseBySession.delete(sid);
                };
                req.once("close", removeFromBucket);
                res.once("close", removeFromBucket);
                res.write(": heartbeat\n\n");
                if (pendingCloseStream) {
                    pendingCloseStream = false;
                    void waitForPostsSettled().then(() => {
                        const closeTimer = setTimeout(() => {
                            sseResponses.delete(res);
                            removeFromBucket();
                            if (!res.writableEnded && !res.destroyed) res.end();
                        }, STREAM_CLOSE_SETTLE_MS);
                        void closeTimer;
                    });
                } else {
                    setImmediate(notifySseReady);
                }
            }
        };

        if (req.method === "GET") {
            sseResponses.add(res);
            req.on("close", () => sseResponses.delete(res));
        }

        headerStore.run(req.headers, () => {
            nodeHttpHandler(req, res);
        });
    };

    return {
        requests,
        hasHandler: () => acpHandler !== null,
        onAcp: (/** @type {(input: any, headers: import("node:http").IncomingHttpHeaders) => any} */ handler) => {
            acpHandler = handler;
        },
        setCapabilities: (/** @type {Record<string, unknown> | null | undefined} */ next) => {
            capabilities = next ?? {};
        },
        setPolicy: (/** @type {Record<string, unknown> | null | undefined} */ next) => {
            daemonPolicy = next ?? null;
        },
        setSurfaces: (/** @type {readonly Record<string, unknown>[] | null | undefined} */ next) => {
            surfaces = next ?? null;
        },
        assertNoUnhandledError: () => {
            if (unhandledHandlerError !== null) {
                const err = unhandledHandlerError;
                unhandledHandlerError = null;
                throw err;
            }
        },
        handleHttp,
        push: (/** @type {Record<string, unknown>} */ update, sessionId = "7#session1") => {
            const emit = () => {
                for (const peer of activePeers) {
                    void peer.write({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: { sessionId, update },
                    });
                }
            };
            const hasChannel = !httpSeen
                || inFlightPosts > 0
                || (sessionId ? (sseBySession.get(sessionId)?.size ?? 0) > 0 : sseResponses.size > 0);
            if (hasChannel) {
                emit();
                return;
            }
            const check = () => {
                if (inFlightPosts > 0 || (sessionId ? (sseBySession.get(sessionId)?.size ?? 0) > 0 : sseResponses.size > 0)) {
                    clearTimeout(timer);
                    sseReadyWaiters.delete(check);
                    emit();
                }
            };
            const timer = setTimeout(() => {
                sseReadyWaiters.delete(check);
                emit();
            }, 1_500);
            sseReadyWaiters.add(check);
        },
        pushFrame: (/** @type {Record<string, unknown>} */ frame) => {
            const params = typeof frame.params === "object" && frame.params !== null
                ? /** @type {Record<string, unknown>} */ (frame.params)
                : {};
            const sid = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
            const emit = () => {
                for (const peer of activePeers) {
                    void peer.write(frame);
                }
            };
            const isReady = () => !httpSeen
                || inFlightPosts > 0
                || (sid ? (sseBySession.get(sid)?.size ?? 0) > 0 : sseResponses.size > 0);
            if (isReady()) {
                emit();
                return;
            }
            const check = () => {
                if (isReady()) {
                    clearTimeout(timer);
                    sseReadyWaiters.delete(check);
                    emit();
                }
            };
            const timer = setTimeout(() => {
                sseReadyWaiters.delete(check);
                emit();
            }, 1_500);
            sseReadyWaiters.add(check);
        },
        close: async () => {
            for (const res of sseResponses) {
                if (!res.writableEnded) res.end();
            }
            sseResponses.clear();
            sseBySession.clear();
            sseReadyWaiters.clear();
            await acpServer.close();
        },
    };
}
