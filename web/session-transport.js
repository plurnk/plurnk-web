import { on } from "on_the_money";
import { normalizeAcpUrl } from "./acp-sdk.js";
import {
    ACP_SSE_OPEN_TIMEOUT_MS,
    ACP_UPLOAD_POST_TIMEOUT_MS,
    executeAcpDelete,
    inspectAcpError,
} from "./acp-http.js";
import {
    boundedFetch,
    readBodyBounded,
    settleAcceptedResponse,
} from "./deadline.js";
import { acpOrigin, acpUrl } from "./endpoints.js";
import { formatProblemRecord } from "./failure.js";
import { visitSignal } from "./page-lifetime.js";
import problemFromResponse from "./problem-response.js";
import { isRecord } from "./session-translator.js";

const ACP_ERROR_BODY_TIMEOUT_MS = 5_000;

/**
 * @typedef {{
 *   message: string,
 *   status?: number,
 *   problem?: Record<string, unknown>,
 *   terminal?: unknown,
 *   settled?: boolean,
 * }} SessionErrorPayload
 */

/**
 * @typedef {{
 *   stopReason: string,
 *   meta?: Record<string, unknown>,
 *   error?: SessionErrorPayload,
 *   transportError?: Error,
 * }} LiveOutcome
 */

/**
 * @param {string} [url]
 * @returns {string}
 */
export function resolveAcpUrl(url) {
    if (!url || url.trim() === "") return normalizeAcpUrl(acpUrl());
    return normalizeAcpUrl(new URL(url, acpOrigin()).href);
}

/**
 * @param {{
 *   fetchImpl: typeof globalThis.fetch,
 *   getHeaders: () => Record<string, string>,
 *   getSessionId: () => string | null,
 *   connSignal: AbortSignal,
 *   getNotificationChain: () => Promise<void>,
 *   getStreamProblem: () => SessionErrorPayload | undefined,
 *   setStreamProblem: (problem: SessionErrorPayload) => void,
 *   emitLiveOutcome: (outcome: LiveOutcome) => void,
 *   onPostStart: (promise: Promise<Response>) => void,
 *   onPostEnd: () => void,
 *   sseOpenTimeoutMs?: number,
 *   postOpenTimeoutMs?: number,
 * }} hooks
 * @returns {typeof globalThis.fetch}
 */
export function createAcpFetch(hooks) {
    let deleteSent = false;
    let activeServerConnection = false;
    const sseOpenTimeoutMs = hooks.sseOpenTimeoutMs ?? ACP_SSE_OPEN_TIMEOUT_MS;
    const postOpenTimeoutMs = hooks.postOpenTimeoutMs ?? ACP_UPLOAD_POST_TIMEOUT_MS;

    /** @param {Response} response */
    const recordHttpRefusal = async (response) => {
        if (hooks.getStreamProblem() !== undefined) return;
        const refusalError = await problemFromResponse(response.clone());
        if (refusalError) {
            hooks.setStreamProblem({
                message: refusalError.message,
                status: refusalError.status,
                problem: isRecord(refusalError.cause) ? refusalError.cause : undefined,
            });
        } else {
            hooks.setStreamProblem({
                message: response.statusText || `HTTP ${response.status}`,
                status: response.status,
            });
        }
    };

    return async (input, init) => {
        const activeVisit = visitSignal();
        const mergedHeaders = new Headers(init?.headers);
        for (const [key, value] of Object.entries(hooks.getHeaders())) {
            mergedHeaders.set(key, value);
        }

        if (init?.method === "DELETE") {
            if (deleteSent || !activeServerConnection) return new Response(null, { status: 204 });
            deleteSent = true;
            activeServerConnection = false;
            return await executeAcpDelete(input, init, {
                fetchImpl: hooks.fetchImpl,
                headers: mergedHeaders,
            });
        }

        if (init?.method === "GET") {
            const isSessionStream = mergedHeaders.has("acp-session-id");
            const isPrimaryStream = hooks.getSessionId() ? isSessionStream : !isSessionStream;
            let fetched;
            try {
                // {§web-bff-auth} Preserve same-origin browser cookies on HTTP /acp SSE streams.
                fetched = await boundedFetch(
                    input,
                    {
                        ...init,
                        credentials: "same-origin",
                        cache: "no-store",
                        headers: mergedHeaders,
                    },
                    {
                        fetchImpl: hooks.fetchImpl,
                        signals: [hooks.connSignal, activeVisit],
                        openTimeoutMs: sseOpenTimeoutMs,
                    },
                );
            } catch (err) {
                if (!hooks.connSignal.aborted && !init.signal?.aborted && !activeVisit.aborted) {
                    hooks.emitLiveOutcome({
                        stopReason: "transport_error",
                        transportError: err instanceof Error ? err : new Error(String(err)),
                    });
                }
                throw err;
            }

            const { response: initialResponse, signal: streamSignal, cleanup } = fetched;
            const offDone = on.target(streamSignal, "abort", cleanup, { once: true });
            const releaseAll = () => {
                offDone();
                cleanup();
            };

            if (!initialResponse.ok) {
                activeServerConnection = false;
                try {
                    await recordHttpRefusal(initialResponse);
                    const bodyText = await readBodyBounded(() => initialResponse.text(), {
                        timeoutMs: ACP_ERROR_BODY_TIMEOUT_MS,
                        signals: [streamSignal],
                        onAbort: (reason) => { void initialResponse.body?.cancel(reason).catch(() => {}); },
                    }).catch(() => "");
                    return new Response(bodyText, {
                        status: initialResponse.status,
                        statusText: initialResponse.statusText,
                        headers: initialResponse.headers,
                    });
                } finally {
                    releaseAll();
                }
            }

            if (
                !initialResponse.headers.get("content-type")?.toLowerCase().includes("text/event-stream")
                || !initialResponse.body
            ) {
                releaseAll();
                return initialResponse;
            }

            if (isPrimaryStream) {
                activeServerConnection = true;
            }
            const reader = initialResponse.body.getReader();
            /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
            let streamCtrl = null;
            const closeCtrl = () => {
                if (streamCtrl !== null) {
                    const ctrl = streamCtrl;
                    streamCtrl = null;
                    try { ctrl.close(); } catch { /* stream already settled */ }
                }
            };
            const abortCtrl = () => {
                if (streamCtrl !== null) {
                    const ctrl = streamCtrl;
                    streamCtrl = null;
                    try { ctrl.error(new DOMException("ACP SSE stream aborted.", "AbortError")); } catch { /* stream already settled */ }
                }
            };
            const offAbortReader = on.target(streamSignal, "abort", () => {
                releaseAll();
                void reader.cancel().catch(() => {});
                abortCtrl();
            }, { once: true });
            const releaseStream = () => {
                offAbortReader();
                releaseAll();
            };
            const notifyStreamEnd = () => {
                if (!isPrimaryStream) return;
                activeServerConnection = false;
                if (hooks.connSignal.aborted || init.signal?.aborted || activeVisit.aborted) return;
                void hooks.getNotificationChain().then(() => {
                    if (hooks.connSignal.aborted || init.signal?.aborted || activeVisit.aborted) return;
                    const streamProblem = hooks.getStreamProblem();
                    if (streamProblem !== undefined) {
                        hooks.emitLiveOutcome({ stopReason: "error", error: streamProblem });
                    } else {
                        hooks.emitLiveOutcome({ stopReason: "eof" });
                    }
                });
            };

            const wrappedBody = new ReadableStream({
                start(controller) {
                    streamCtrl = controller;
                    if (streamSignal.aborted) {
                        releaseStream();
                        void reader.cancel().catch(() => {});
                        abortCtrl();
                    }
                },
                pull: async (controller) => {
                    try {
                        const { done, value } = await reader.read();
                        if (done) {
                            releaseStream();
                            closeCtrl();
                            notifyStreamEnd();
                            return;
                        }
                        if (streamCtrl === null) return;
                        controller.enqueue(value);
                    } catch (err) {
                        releaseStream();
                        notifyStreamEnd();
                        if (!hooks.connSignal.aborted && !init.signal?.aborted && !activeVisit.aborted) {
                            if (streamCtrl !== null) {
                                streamCtrl = null;
                                try { controller.error(err); } catch { /* stream already settled */ }
                            }
                        } else {
                            abortCtrl();
                        }
                    }
                },
                cancel: (reason) => {
                    streamCtrl = null;
                    releaseStream();
                    return reader.cancel(reason).catch(() => {});
                },
            });

            return new Response(wrappedBody, {
                status: initialResponse.status,
                statusText: initialResponse.statusText,
                headers: initialResponse.headers,
            });
        }

        const isPost = init?.method === "POST";
        /** @type {Awaited<ReturnType<typeof boundedFetch>> | undefined} */
        let fetched;
        const runPost = boundedFetch(
            input,
            {
                ...init,
                credentials: "same-origin",
                cache: "no-store",
                headers: mergedHeaders,
            },
            {
                fetchImpl: hooks.fetchImpl,
                signals: [hooks.connSignal, activeVisit],
                openTimeoutMs: postOpenTimeoutMs,
            },
        );
        if (isPost) {
            hooks.onPostStart(runPost.then((res) => res.response));
        }
        try {
            fetched = await runPost;
            const { response: postResponse, signal: postSignal } = fetched;
            if (!postResponse.ok) {
                if (postResponse.status === 401 || postResponse.status === 404 || postResponse.status >= 500) {
                    activeServerConnection = false;
                }
                await recordHttpRefusal(postResponse);
                const bodyText = await readBodyBounded(() => postResponse.text(), {
                    timeoutMs: ACP_ERROR_BODY_TIMEOUT_MS,
                    signals: [postSignal],
                    onAbort: (reason) => { void postResponse.body?.cancel(reason).catch(() => {}); },
                }).catch(() => "");
                return new Response(bodyText, {
                    status: postResponse.status,
                    statusText: postResponse.statusText,
                    headers: postResponse.headers,
                });
            }
            return await settleAcceptedResponse(postResponse);
        } catch (err) {
            if (!hooks.connSignal.aborted && !init?.signal?.aborted && !activeVisit.aborted) {
                hooks.emitLiveOutcome({
                    stopReason: "transport_error",
                    transportError: err instanceof Error ? err : new Error(String(err)),
                });
            }
            throw err;
        } finally {
            fetched?.cleanup();
            if (isPost) {
                hooks.onPostEnd();
            }
        }
    };
}

/**
 * @param {Record<string, unknown> | undefined} metaPlurnk
 * @param {string} stopReason
 * @returns {SessionErrorPayload | undefined}
 */
export function extractTerminalFailure(metaPlurnk, stopReason) {
    const terminalResult = isRecord(metaPlurnk?.terminal) && isRecord(metaPlurnk.terminal.result)
        ? metaPlurnk.terminal.result
        : isRecord(metaPlurnk?.result)
            ? metaPlurnk.result
            : undefined;
    const failedTerminal = typeof terminalResult?.status === "number"
        && terminalResult.status >= 400
        && terminalResult.status !== 499;
    if (!failedTerminal && stopReason !== "error" && stopReason !== "refusal") {
        return undefined;
    }
    const problem = isRecord(terminalResult?.problem) ? terminalResult.problem : terminalResult;
    const formatted = isRecord(problem) ? formatProblemRecord(problem) : null;
    const message = [formatted?.message, formatted?.recovery].filter(Boolean).join(" ") || "Session loop failed.";
    return {
        message,
        status: typeof terminalResult?.status === "number" ? terminalResult.status : (formatted?.status ?? undefined),
        problem,
        terminal: metaPlurnk?.terminal ?? terminalResult,
    };
}

/**
 * @param {unknown} error
 * @returns {{ message: string, status?: number, problem?: Record<string, unknown>, terminal?: unknown }}
 */
export function extractRpcFailure(error) {
    const { candidate, status, message } = inspectAcpError(error);
    const data = isRecord(error) && isRecord(error.data) ? error.data : undefined;
    const plurnkData = isRecord(data?.plurnk) ? data.plurnk : data;
    return {
        message,
        status,
        problem: candidate,
        terminal: plurnkData?.terminal,
    };
}
