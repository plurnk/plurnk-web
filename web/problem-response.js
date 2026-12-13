import { readBodyBounded } from "./deadline.js";
import { formatProblemRecord, normalizeProblemCandidate } from "./failure.js";

const PROBLEM_BODY_TIMEOUT_MS = 5_000;

/**
 * {§web-session-observer} {§web-workspace-files} A refusal the daemon explains is its Problem:
 * the Error carries it as its cause, with distinct diagnostic in `message` and HTTP `status`.
 * @param {Response} response
 * @param {{ readonly allowJson?: boolean, readonly timeoutMs?: number, readonly signals?: readonly AbortSignal[] }} [options]
 * @returns {Promise<(Error & { status: number, recovery?: string }) | null>}
 */
export default async function refusal(response, options = {}) {
    if (response.ok) return null;
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/problem+json" && !(options.allowJson === true && mediaType === "application/json")) {
        return null;
    }
    try {
        const [{ Validator }, body] = await Promise.all([
            import("@plurnk/plurnk-contracts"),
            readBodyBounded(() => response.json(), {
                timeoutMs: options.timeoutMs ?? PROBLEM_BODY_TIMEOUT_MS,
                ...(options.signals ? { signals: [...options.signals] } : {}),
            }),
        ]);
        const normalized = normalizeProblemCandidate(body);
        if (!normalized) return null;
        const problem = Validator.assertProblemDetails(normalized.validationInput);
        const formatted = formatProblemRecord({ ...problem, detail: normalized.rawDetail });
        return Object.assign(
            new Error(formatted.message || problem.title, { cause: problem }),
            {
                status: problem.status,
                ...(formatted.recovery ? { recovery: formatted.recovery } : {}),
            },
        );
    } catch {
        return null;
    }
}
