import { boundedFetch, settleAcceptedResponse } from "./deadline.js";
import { isPageUnloading } from "./page-lifetime.js";
import { isRecord } from "./session-translator.js";

export const ACP_DELETE_TIMEOUT_MS = 1_000;
export const ACP_SSE_OPEN_TIMEOUT_MS = 10_000;
export const ACP_POST_OPEN_TIMEOUT_MS = 10_000;
export const ACP_UPLOAD_POST_TIMEOUT_MS = 20_000;

/** @param {unknown} raw */
function parseJsonIfString(raw) {
    if (typeof raw !== "string") return raw;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
        return JSON.parse(trimmed);
    } catch {
        return undefined;
    }
}

/**
 * Extract a candidate `ProblemDetails` object and HTTP status from an SDK `HttpResponseError`,
 * JSON-RPC `RequestError`, or pre-wrapped `Error`.
 * @param {unknown} error
 * @returns {{ candidate: Record<string, unknown> | undefined, status: number | undefined, message: string }}
 */
export function inspectAcpError(error) {
    const fallbackMessage = error instanceof Error ? error.message : String(error);
    if (!isRecord(error) && !(error instanceof Error)) {
        return { candidate: undefined, status: undefined, message: fallbackMessage };
    }
    const obj = /** @type {Record<string, unknown>} */ (Object(error));
    const directStatus = typeof obj.status === "number" ? obj.status : undefined;
    const cause = error instanceof Error && isRecord(error.cause) ? error.cause : undefined;
    if (cause && typeof cause.type === "string" && typeof cause.status === "number") {
        return {
            candidate: cause,
            status: cause.status,
            message: typeof cause.detail === "string"
                ? cause.detail
                : (typeof cause.title === "string" ? cause.title : fallbackMessage),
        };
    }

    const bodyParsed = parseJsonIfString(obj.body);
    if (isRecord(bodyParsed) && typeof bodyParsed.type === "string" && typeof bodyParsed.status === "number") {
        return {
            candidate: bodyParsed,
            status: bodyParsed.status,
            message: typeof bodyParsed.detail === "string"
                ? bodyParsed.detail
                : (typeof bodyParsed.title === "string" ? bodyParsed.title : fallbackMessage),
        };
    }

    const data = isRecord(obj.data) ? obj.data : undefined;
    const dataStatus = typeof data?.status === "number" ? data.status : undefined;
    const dataBody = parseJsonIfString(data?.body);
    const plurnk = data && isRecord(data.plurnk) ? data.plurnk : undefined;
    const rawCandidate = data && isRecord(data.problem)
        ? data.problem
        : (plurnk && isRecord(plurnk.problem)
            ? plurnk.problem
            : (isRecord(dataBody) ? dataBody : data));
    if (rawCandidate && typeof rawCandidate.type === "string" && typeof rawCandidate.status === "number") {
        return {
            candidate: rawCandidate,
            status: rawCandidate.status,
            message: typeof rawCandidate.detail === "string"
                ? rawCandidate.detail
                : (typeof rawCandidate.title === "string" ? rawCandidate.title : fallbackMessage),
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
    if (candidate !== undefined) {
        try {
            const { Validator } = await import("@plurnk/plurnk-contracts");
            const problem = Validator.assertProblemDetails(candidate);
            return Object.assign(new Error(problem.detail ?? problem.title, { cause: problem }), {
                status: problem.status,
            });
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
