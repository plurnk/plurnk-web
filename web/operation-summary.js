import { $, the } from "on_the_money";

/** @typedef {Record<string, unknown>} RecordValue */
/** @typedef {[string, string]} Field */

export const GLYPH_OPS = new Set([
    "note", "find", "read", "edit", "copy", "move", "kill",
    "work", "fork", "bare", "wait", "send", "done", "fail", "warn", "info", "error",
]);

const SCRIPT_OPS = new Set(["sh", "js", "python3"]);

/** @param {unknown} value @returns {RecordValue | null} */
export function record(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? /** @type {RecordValue} */ (value) : null;
}

/** @param {unknown} value @returns {RecordValue | null} */
export function argumentsOf(value) {
    const direct = record(value);
    if (direct) return direct;
    if (typeof value !== "string") return null;
    try { return record(JSON.parse(value)); }
    catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
}

/** @param {unknown} content @returns {RecordValue | null} */
export function receiptOf(content) {
    const direct = record(content);
    if (direct && Number.isInteger(direct.status)) return direct;
    const texts = typeof content === "string" ? [content]
        : Array.isArray(content)
            ? content.flatMap((part) => {
                if (part?.type === "text" && typeof part.text === "string") return [part.text];
                if (part?.type === "content" && part.content?.type === "text" && typeof part.content.text === "string") return [part.content.text];
                return [];
            })
            : [];
    for (const text of texts) {
        const receipt = argumentsOf(text);
        if (receipt && Number.isInteger(receipt.status)) return receipt;
    }
    return null;
}

/** @param {unknown} value @returns {string} */
const textOf = (value) => typeof value === "string" ? value : "";

/** @param {RecordValue | null} args @param {unknown} op @returns {string} */
export function bodyOf(args, op) {
    return typeof args?.body === "string" ? args.body : op === "note" ? "" : textOf(record(args?.body)?.raw);
}

/** @param {string} op @param {RecordValue | null} args @returns {string} */
function fieldsOf(op, args) {
    if (GLYPH_OPS.has(op) || SCRIPT_OPS.has(op)) return "";
    const rawBody = bodyOf(args, op);
    const bodyArgs = rawBody ? argumentsOf(rawBody) : record(args?.body);
    const keys = bodyArgs ? Object.keys(bodyArgs) : [];
    return keys.length ? keys.join(", ") : "";
}

/** @param {string} op @param {readonly unknown[]} marks @returns {string} */
function formatMarks(op, marks) {
    if (op === "wait" && marks.length === 1) return `${marks[0]}s`;
    const formatBound = (/** @type {unknown} */ m) => m === -1 ? "end" : String(m);
    if (marks.length === 1) return `L${formatBound(marks[0])}`;
    if (marks.length === 2 && marks[0] === marks[1]) return `L${formatBound(marks[0])}`;
    if (marks.length === 2) return `L${formatBound(marks[0])}–${formatBound(marks[1])}`;
    return `L${marks.map(formatBound).join(",")}`;
}

/** @param {string} op @param {RecordValue | null} selection @param {unknown} address @param {string} [fieldsToken] @returns {Field[]} */
function operand(op, selection, address, fieldsToken = "") {
    const path = textOf(record(selection?.target)?.raw) || textOf(address);
    const marks = record(selection?.lineMarker)?.marks;
    const pattern = textOf(record(selection?.matcher)?.raw);
    /** @type {Field[]} */
    const fields = [];
    if (path) fields.push(["path", path]);
    if (Array.isArray(marks) && marks.length) fields.push(["scope", formatMarks(op, marks)]);
    if (pattern) fields.push(["pattern", pattern]);
    if (fieldsToken) fields.push(["fields", fieldsToken]);
    return fields;
}

/** @param {string} op @param {RecordValue | null} receipt @returns {number | null} */
function countOf(op, receipt) {
    if (op !== "read" && op !== "find") return null;
    if (op === "read" && Array.isArray(receipt?.lineOrdinals)) return receipt.lineOrdinals.length;
    const range = record(receipt?.range);
    const returned = range?.returned;
    if (Array.isArray(returned) && returned.length === 2 && returned.every(Number.isSafeInteger)) return Math.max(0, returned[1] - returned[0] + 1);
    return op === "find" && typeof range?.total === "number" ? range.total : null;
}

/** @param {string} op @param {number} count @returns {string} */
function formatCount(op, count) {
    if (op === "read") return `${count} ${count === 1 ? "line" : "lines"}`;
    if (op === "find") return `${count} ${count === 1 ? "match" : "matches"}`;
    return String(count);
}

/** @param {RecordValue | null} receipt @param {unknown} status @param {string} error */
export function outcomeOf(receipt, status, error) {
    const problem = record(receipt?.problem);
    const parts = [error];
    if (typeof status === "number" && status >= 400) {
        const problemHead = textOf(problem?.detail) || textOf(problem?.title);
        const diagnostic = textOf(problem?.diagnostic);
        const receiptDetail = textOf(receipt?.detail);
        parts.push(
            problemHead,
            diagnostic && !diagnostic.includes("\n") && !problemHead.toLowerCase().includes(diagnostic.toLowerCase()) ? diagnostic : "",
            receiptDetail && receiptDetail !== problemHead ? receiptDetail : "",
        );
    } else if (status === 204) parts.push(textOf(receipt?.detail));
    const outcome = [...new Set(parts.filter(Boolean))].join(" — ");
    return outcome || (typeof status === "number" && status >= 400 ? String(status) : "");
}

/** @param {RecordValue | null} receipt @param {unknown} status @param {string} error */
export function problemDisclosureOf(receipt, status, error) {
    if (typeof status !== "number" || status < 400) return "";
    const problem = record(receipt?.problem);
    if (!problem) return "";
    const summary = outcomeOf(receipt, status, error);
    const diagnostic = textOf(problem.diagnostic);
    const recovery = textOf(problem.recovery);
    /** @type {string[]} */
    const parts = [];
    if (diagnostic && !summary.toLowerCase().includes(diagnostic.toLowerCase())) parts.push(diagnostic);
    if (recovery) parts.push(recovery.startsWith("Recovery:") ? recovery : `Recovery: ${recovery}`);
    return parts.join("\n\n");
}

/** @param {Element} outlet @param {Field[]} fields */
function appendFields(outlet, fields) {
    for (const [kind, text] of fields) {
        if (outlet.hasChildNodes()) outlet.append(" · ");
        const field = $.clone(outlet, "#operation-field");
        the(field, "plurnk-field", kind);
        field.textContent = text;
    }
}

// {§web-operation-summary} Only render revisions, not a parallel message collection.
/** @type {WeakMap<Element, string>} */
const painted = new WeakMap();

/** @param {Element} summary @param {string | null} name @param {RecordValue | null} args
 * @param {RecordValue | null} receipt @param {RecordValue | null} facts @param {string} error
 */
export default function operationSummary(summary, name, args, receipt, facts, error) {
    if (name === null) {
        summary.replaceChildren();
        return;
    }
    const op = textOf(facts?.op) || name;
    const aside = textOf(args?.aside ?? facts?.aside);
    const status = receipt?.status ?? facts?.status;
    const count = countOf(op, receipt);
    const outcome = outcomeOf(receipt, status, error);
    /** @type {Field[]} */
    const heading = [];
    if (!GLYPH_OPS.has(name) && name === name.toLowerCase()) heading.push(["runtime", name]);
    if (aside) heading.push(["aside", aside]);
    const paired = record(args?.source) || record(args?.destination);
    const suppressMessageAddress = op === "send" || op === "done";
    const operands = paired
        ? [operand(op, record(args?.source), null), operand(op, record(args?.destination), null)]
        : [operand(op, suppressMessageAddress ? null : args, suppressMessageAddress ? null : (receipt?.path ?? facts?.address), fieldsOf(op, args))];
    /** @type {Field[]} */
    const result = [];
    if (count !== null) result.push(["count", formatCount(op, count)]);

    let header = $(summary, ':scope > [data-plurnk-field="heading"]');
    header ??= $.clone(summary, "#operation-header", { position: "afterbegin" });
    const headingRevision = JSON.stringify(heading);
    if (painted.get(header) !== headingRevision) {
        header.replaceChildren();
        appendFields(header, heading);
        painted.set(header, headingRevision);
    }
    let details = $(summary, ":scope > [data-plurnk-operands]");
    if (!operands.some((fields) => fields.length) && !result.length) {
        details?.remove();
    } else {
        details ??= $.clone(header, "#operation-operands", { position: "afterend" });
        const revision = JSON.stringify([operands, result]);
        if (painted.get(details) !== revision) {
            details.replaceChildren();
            for (const fields of operands) {
                if (!fields.length) continue;
                if (details.hasChildNodes()) details.append(" → ");
                appendFields($.clone(details, "#operation-operand"), fields);
            }
            appendFields(details, result);
            painted.set(details, revision);
        }
    }
    let conclusion = $(summary, ':scope > [data-plurnk-field="outcome"]');
    if (!outcome) { conclusion?.remove(); return; }
    conclusion ??= $.clone(header, "#operation-outcome", { position: "afterend" });
    if (header.nextElementSibling !== conclusion) header.after(conclusion);
    if (conclusion.textContent !== outcome) conclusion.textContent = outcome;
}
