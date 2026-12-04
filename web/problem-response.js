import { readBodyBounded } from "./deadline.js";

const PROBLEM_BODY_TIMEOUT_MS = 5_000;

/** {§web-session-observer} A refusal the daemon explains is its Problem: the Error carries it as its cause, and its status.
 * @param {Response} response
 * @returns {Promise<(Error & { status: number }) | null>}
 */
export default async function refusal(response) {
    if (response.ok || response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/problem+json") return null;
    try {
        const [{ Validator }, body] = await Promise.all([
            import("@plurnk/plurnk-contracts"),
            readBodyBounded(() => response.json(), { timeoutMs: PROBLEM_BODY_TIMEOUT_MS }),
        ]);
        const problem = Validator.assertProblemDetails(body);
        return Object.assign(new Error(problem.detail ?? problem.title, { cause: problem }), { status: problem.status });
    } catch {
        return null;
    }
}
