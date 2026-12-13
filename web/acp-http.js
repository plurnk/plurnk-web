import { boundedFetch, settleAcceptedResponse } from "./deadline.js";
import {
    extractProblemRecord,
    formatProblemRecord,
    normalizeProblemCandidate,
} from "./failure.js";
import { isPageUnloading } from "./page-lifetime.js";
import { isRecord } from "./session-translator.js";

export const ACP_DELETE_TIMEOUT_MS = 1_000;
export const ACP_SSE_OPEN_TIMEOUT_MS = 10_000;
export const ACP_POST_OPEN_TIMEOUT_MS = 10_000;
export const ACP_UPLOAD_POST_TIMEOUT_MS = 20_000;

/**
 * Extract a candidate `ProblemDetails` object and HTTP status from an SDK `HttpResponseError`,
 * JSON-RPC `RequestError`, or pre-wrapped `Error`.
 * @param {unknown} error
 * @returns {{ candidate: Record<string, unknown> | undefined, status: number | undefined, message: string }}
 */
export function inspectAcpError(error) {
    const fallbackMessage = error instanceof Error
        ? error.message
        : (isRecord(error) && typeof error.message === "string" && error.message.trim().length > 0
            ? error.message
            : String(error));
    if (!isRecord(error) && !(error instanceof Error)) {
        return { candidate: undefined, status: undefined, message: fallbackMessage };
    }
    const obj = /** @type {Record<string, unknown>} */ (Object(error));
    const directStatus = typeof obj.status === "number" ? obj.status : undefined;
    const data = isRecord(obj.data) ? obj.data : undefined;
    const dataStatus = typeof data?.status === "number" ? data.status : undefined;
    const candidate = extractProblemRecord(error);
    if (candidate !== undefined && typeof candidate.status === "number") {
        const formatted = formatProblemRecord(candidate);
        return {
            candidate,
            status: candidate.status,
            message: formatted.message || fallbackMessage,
        };
    }

    return {
        candidate: undefined,
        status: directStatus ?? dataStatus,
        message: fallbackMessage,
    };
}

/**
 * Unwrap an ACP HTTP or JSON-RPC failure into an `Error` carrying validated `ProblemDetails`
 * as `error.cause` and HTTP `error.status` when present.
 * @param {unknown} error
 * @returns {Promise<unknown>}
 */
export async function unwrapAcpFailure(error) {
    const { candidate, status, message } = inspectAcpError(error);
    const normalized = normalizeProblemCandidate(candidate);
    if (normalized !== null) {
        try {
            const { Validator } = await import("@plurnk/plurnk-contracts");
            const problem = Validator.assertProblemDetails(normalized.validationInput);
            const formatted = formatProblemRecord({ ...problem, detail: normalized.rawDetail });
            return Object.assign(
                new Error(formatted.message || problem.title.trim(), { cause: problem }),
                {
                    status: problem.status,
                    ...(formatted.recovery ? { recovery: formatted.recovery } : {}),
                },
            );
        } catch {
            // Fall through if payload is not a valid ProblemDetails record.
        }
    }
    if (status !== undefined && error instanceof Error && Reflect.get(error, "status") !== status) {
        return Object.assign(new Error(message, { cause: error }), { status });
    }
    return error;
}

/**
 * Send a bounded `DELETE /acp` connection cleanup request, using `keepalive: true` during page unload
 * and draining any `202`/`204` acknowledgement body cleanly.
 *
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 * @param {{
 *   fetchImpl?: typeof globalThis.fetch,
 *   headers?: HeadersInit,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function executeAcpDelete(input, init, options = {}) {
    const {
        fetchImpl = globalThis.fetch,
        headers = init?.headers,
        timeoutMs = ACP_DELETE_TIMEOUT_MS,
    } = options;
    /** @type {Awaited<ReturnType<typeof boundedFetch>> | undefined} */
    let fetched;
    try {
        fetched = await boundedFetch(
            input,
            {
                ...init,
                method: "DELETE",
                headers,
                credentials: "same-origin",
                cache: "no-store",
                keepalive: true,
            },
            {
                fetchImpl,
                signals: isPageUnloading() ? [] : [init?.signal],
                openTimeoutMs: timeoutMs,
            },
        );
        await settleAcceptedResponse(fetched.response, timeoutMs);
    } catch {
        // Best-effort connection cleanup; never block caller teardown.
    } finally {
        fetched?.cleanup();
    }
    return new Response(null, { status: 204 });
}
