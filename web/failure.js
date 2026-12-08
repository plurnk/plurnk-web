/** {§web-session-commands} A failed daemon action's diagnostic, with the recovery and status of the Problem that caused it.
 * @param {unknown} error
 * @returns {Promise<{ message: string, recovery: string, diagnostic: string, status: number | null }>}
 */
export default async function describeFailure(error) {
    const message = error instanceof Error ? error.message : String(error);
    const fallbackStatus = typeof Reflect.get(Object(error), "status") === "number"
        ? /** @type {number} */ (Reflect.get(Object(error), "status"))
        : null;
    const directRecovery = typeof Reflect.get(Object(error), "recovery") === "string"
        ? /** @type {string} */ (Reflect.get(Object(error), "recovery"))
        : "";
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause === null || typeof cause !== "object" || cause instanceof Error) {
        return { message, recovery: directRecovery, diagnostic: "", status: fallbackStatus };
    }
    try {
        const { Validator } = await import("@plurnk/plurnk-contracts");
        const problem = Validator.assertProblemDetails(cause);
        const rawDiagnostic = typeof problem.diagnostic === "string" ? problem.diagnostic.trim() : "";
        const diagnostic = rawDiagnostic
            && rawDiagnostic !== problem.title
            && !message.toLowerCase().includes(rawDiagnostic.toLowerCase())
            ? rawDiagnostic
            : "";
        return {
            message: diagnostic ? `${message} — ${diagnostic}` : message,
            recovery: typeof problem.recovery === "string" ? problem.recovery : directRecovery,
            diagnostic,
            status: problem.status,
        };
    } catch {
        return { message, recovery: directRecovery, diagnostic: "", status: fallbackStatus };
    }
}
