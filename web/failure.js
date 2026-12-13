import { isRecord } from "./session-translator.js";

/**
 * @typedef {{
 *   message: string,
 *   detail: string,
 *   diagnostic: string,
 *   recovery: string,
 *   retryable: boolean | null,
 *   status: number | null,
 * }} FailureDescription
 */

/** @param {unknown} raw */
export function parseJsonObjectIfString(raw) {
    if (isRecord(raw)) return raw;
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
        const parsed = JSON.parse(trimmed);
        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Extract trimmed `detail` (falling back to `title`), distinct `diagnostic` (deduplicated case-insensitively
 * against `title` and `detail`), single-line banner `message`, `recovery`, `retryable`, and `status`
 * from a `ProblemDetails`-shaped record.
 * @param {Record<string, unknown>} problem
 * @param {{ readonly fallbackRecovery?: string }} [options]
 * @returns {FailureDescription}
 */
export function formatProblemRecord(problem, options = {}) {
    const title = typeof problem.title === "string" ? problem.title.trim() : "";
    const rawDetail = typeof problem.detail === "string" ? problem.detail.trim() : "";
    const head = rawDetail || title;
    const rawDiagnostic = typeof problem.diagnostic === "string" ? problem.diagnostic.trim() : "";
    const diagnostic = rawDiagnostic.length > 0
        && rawDiagnostic.toLowerCase() !== title.toLowerCase()
        && !head.toLowerCase().includes(rawDiagnostic.toLowerCase())
        ? rawDiagnostic
        : "";
    const inlineDiagnostic = diagnostic.replace(/\s+/gu, " ");
    const message = head && inlineDiagnostic
        ? `${head} — ${inlineDiagnostic}`
        : (head || inlineDiagnostic);
    const recovery = typeof problem.recovery === "string" && problem.recovery.trim().length > 0
        ? problem.recovery.trim()
        : (options.fallbackRecovery?.trim() ?? "");
    const retryable = typeof problem.retryable === "boolean" ? problem.retryable : null;
    const status = typeof problem.status === "number" ? problem.status : null;
    return {
        message,
        detail: head,
        diagnostic,
        recovery,
        retryable,
        status,
    };
}

/**
 * Prepare a candidate `ProblemDetails` record for `Validator.assertProblemDetails`, substituting
 * trimmed `title` when `detail` is empty or whitespace-only while retaining `rawDetail`.
 * @param {unknown} candidate
 * @returns {{ readonly rawDetail: string, readonly validationInput: Record<string, unknown> } | null}
 */
export function normalizeProblemCandidate(candidate) {
    if (!isRecord(candidate)) return null;
    if (typeof candidate.type !== "string" || typeof candidate.status !== "number" || typeof candidate.title !== "string") {
        return null;
    }
    const title = candidate.title.trim();
    if (!title) return null;
    const rawDetail = typeof candidate.detail === "string" ? candidate.detail.trim() : "";
    const validationInput = rawDetail.length > 0
        ? candidate
        : { ...candidate, title, detail: title };
    return { rawDetail, validationInput };
}

/**
 * Collect candidate `ProblemDetails` records across all supported error/envelope carriers.
 * @param {unknown} error
 * @returns {Record<string, unknown>[]}
 */
export function extractProblemCandidates(error) {
    /** @type {Record<string, unknown>[]} */
    const candidates = [];
    /** @type {Set<unknown>} */
    const seen = new Set();
    /** @param {unknown} value */
    const pushIfRecord = (value) => {
        if (isRecord(value) && !seen.has(value)) {
            seen.add(value);
            candidates.push(value);
        }
    };

    /** @type {unknown} */
    let current = error;
    for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
        if (current instanceof Error && isRecord(current.cause)) {
            pushIfRecord(current.cause);
        }
        if (isRecord(current) || current instanceof Error) {
            const obj = /** @type {Record<string, unknown>} */ (Object(current));
            pushIfRecord(obj.problem);
            if (isRecord(obj.result)) {
                pushIfRecord(obj.result.problem);
            }
            pushIfRecord(parseJsonObjectIfString(obj.body));
            if (isRecord(obj.data)) {
                if (isRecord(obj.data.plurnk)) {
                    pushIfRecord(obj.data.plurnk.problem);
                }
                pushIfRecord(obj.data.problem);
                pushIfRecord(parseJsonObjectIfString(obj.data.body));
                pushIfRecord(obj.data);
            }
            if (!(current instanceof Error)) {
                pushIfRecord(current);
            }
        }
        current = current instanceof Error ? current.cause : undefined;
    }
    return candidates;
}

/**
 * Find the first candidate record carrying `ProblemDetails` identity (`type` and `status`).
 * @param {unknown} error
 * @returns {Record<string, unknown> | undefined}
 */
export function extractProblemRecord(error) {
    return extractProblemCandidates(error).find(
        (cand) => typeof cand.type === "string" && typeof cand.status === "number",
    );
}

/**
 * {§web-session-commands} {§web-workspace-settings} Unwrap a failed daemon or HTTP action into a normalized
 * `FailureDescription` (`message`, `detail`, `diagnostic`, `recovery`, `retryable`, `status`).
 * @param {unknown} error
 * @returns {Promise<FailureDescription>}
 */
export default async function describeFailure(error) {
    const fallbackMessage = error instanceof Error
        ? error.message
        : (isRecord(error) && typeof error.message === "string" && error.message.trim().length > 0
            ? error.message
            : String(error));
    const fallbackStatus = typeof Reflect.get(Object(error), "status") === "number"
        ? /** @type {number} */ (Reflect.get(Object(error), "status"))
        : null;
    const directRecovery = typeof Reflect.get(Object(error), "recovery") === "string"
        ? /** @type {string} */ (Reflect.get(Object(error), "recovery")).trim()
        : "";
    const directRetryable = typeof Reflect.get(Object(error), "retryable") === "boolean"
        ? /** @type {boolean} */ (Reflect.get(Object(error), "retryable"))
        : null;

    const candidates = extractProblemCandidates(error);
    if (candidates.length === 0) {
        return {
            message: fallbackMessage,
            detail: fallbackMessage,
            diagnostic: "",
            recovery: directRecovery,
            retryable: directRetryable,
            status: fallbackStatus,
        };
    }

    try {
        const { Validator } = await import("@plurnk/plurnk-contracts");
        for (const candidate of candidates) {
            const normalized = normalizeProblemCandidate(candidate);
            if (!normalized) continue;
            try {
                const problem = Validator.assertProblemDetails(normalized.validationInput);
                const formatted = formatProblemRecord(
                    { ...problem, detail: normalized.rawDetail },
                    { fallbackRecovery: directRecovery },
                );
                return {
                    ...formatted,
                    status: problem.status,
                };
            } catch {
                // Continue inspecting outer/inner carrier candidates.
            }
        }
    } catch {
        // Fall back if contracts validator cannot load.
    }

    return {
        message: fallbackMessage,
        detail: fallbackMessage,
        diagnostic: "",
        recovery: directRecovery,
        retryable: directRetryable,
        status: fallbackStatus,
    };
}
