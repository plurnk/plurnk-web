import { $, the } from "on_the_money";
import { EFFORTS } from "@plurnk/plurnk-contracts";
import { extractPrimaryType, isSchemaRecord as isRecord, resolveLocalSchemaRef } from "./schema-fields.js";

const TURN_ONLY_PLURNK_TOOLS = new Set(["done", "fail", "wait", "question"]);

/**
 * @typedef {{
 *   readonly name: string,
 *   readonly type: "string" | "number" | "integer" | "boolean" | "enum" | "textarea" | "string-list",
 *   readonly required: boolean,
 *   readonly description: string,
 *   readonly enumValues?: readonly string[],
 * }} GuidedArgField
 */

/**
 * @typedef {{
 *   readonly name: string,
 *   readonly description: string,
 *   readonly inputSchema?: Record<string, unknown>,
 * }} ToolCatalogEntry
 */

/**
 * @typedef {{
 *   readonly alias: string,
 *   readonly description: string,
 *   readonly kind: "builtin" | "mcp",
 *   readonly tools: readonly ToolCatalogEntry[],
 *   readonly hydrated: boolean,
 * }} ServerCatalogEntry
 */

/**
 * @typedef {{
 *   readonly server: string,
 *   readonly tool: string,
 *   readonly arguments?: Record<string, unknown>,
 *   readonly aside?: string,
 * }} ScheduledToolCall
 */

/**
 * @param {string} description
 * @param {Record<string, unknown>} [extra]
 */
const strProp = (description, extra = {}) => ({ type: "string", description, ...extra });
/** @param {string} description */
const boolProp = (description) => ({ type: "boolean", description });
/**
 * @param {string} name
 * @param {string} description
 * @param {readonly string[]} required
 * @param {Record<string, Record<string, unknown>>} properties
 * @returns {ToolCatalogEntry}
 */
const builtinTool = (name, description, required, properties) => ({
    name,
    description,
    inputSchema: {
        type: "object",
        ...(required.length > 0 ? { required } : {}),
        properties,
    },
});

const DELEGATION_PROPS = {
    target: strProp("Child session URI (e.g. session://worker)."),
    text: strProp("Complete task prompt."),
    persona: strProp("Optional workspace persona."),
    model: strProp("Optional model selector."),
    effort: strProp("Optional reasoning effort.", { enum: [...EFFORTS] }),
};

/**
 * Compact fallback catalog for schedule-safe `plurnk` tools before live `mcp:///plurnk.json` hydration resolves.
 * @type {readonly ToolCatalogEntry[]}
 */
export const BUILTIN_PLURNK_TOOLS = Object.freeze([
    builtinTool("sh", "Run shell code in the workspace.", ["text"], { text: strProp("Shell command or script to run."), cwd: strProp("Optional working directory.") }),
    builtinTool("js", "Run JavaScript code in the workspace.", ["text"], { text: strProp("JavaScript code to run."), cwd: strProp("Optional working directory.") }),
    builtinTool("python3", "Run Python 3 code in the workspace.", ["text"], { text: strProp("Python 3 code to run."), cwd: strProp("Optional working directory.") }),
    builtinTool("read", "Read files, workspace entries, streams, or matching lines.", ["path"], { path: strProp("Project path or URI (e.g. workspace:///notes.md)."), range: strProp("Optional line range (e.g. 1,100)."), pattern: strProp("Optional content matcher.") }),
    builtinTool("find", "List matching paths or search pattern locations.", ["path"], { path: strProp("Glob or URI (e.g. src/**/*.ts)."), pattern: strProp("Optional content matcher."), range: strProp("Optional result page range.") }),
    builtinTool("edit", "Create or edit a file or workspace entry.", ["path"], { path: strProp("Project path or URI (e.g. workspace:///notes.md)."), range: strProp("Optional line range (e.g. 1,-1, 0, -1)."), pattern: strProp("Optional pattern to replace."), text: strProp("Replacement or file text.") }),
    builtinTool("copy", "Copy files, entries, streams, or text regions.", ["from", "to"], { from: strProp("Source path or URI."), to: strProp("Destination path or URI.") }),
    builtinTool("move", "Move files, entries, streams, or text regions.", ["from", "to"], { from: strProp("Source path or URI."), to: strProp("Destination path or URI.") }),
    builtinTool("kill", "Delete an entry or stop a live stream or child session.", ["path"], { path: strProp("Target path, stream URI, or session URI."), range: strProp("Optional range to delete."), pattern: strProp("Optional pattern to delete."), remote: boolProp("Issue HTTP DELETE for http(s):// URLs.") }),
    builtinTool("note", "Record a durable note in working memory.", ["text"], { text: strProp("Note text to record.") }),
    builtinTool("send", "Send a message to a session://<name> or stream target.", ["text"], { target: strProp("Recipient URI (e.g. session://session1)."), text: strProp("Message text to deliver.") }),
    builtinTool("work", "Delegate a task to a child session with a fresh log.", ["text"], DELEGATION_PROPS),
    builtinTool("fork", "Delegate a task to a forked child session.", ["text"], DELEGATION_PROPS),
    builtinTool("bare", "Run a single stateless, toolless model call.", ["text"], { text: strProp("Self-contained prompt.") }),
    builtinTool("schedule", "Trigger, inspect, or update another workspace schedule.", [], { alias: strProp("Target schedule alias."), trigger: boolProp("Set true to trigger immediately."), status: strProp("Optional lifecycle status.", { enum: ["open", "done", "fail"] }) }),
    builtinTool("env", "Inspect or update workspace environment variables.", [], { alias: strProp("Environment variable name."), value: strProp("Variable value.") }),
    builtinTool("mcp", "Inspect or toggle workspace MCP servers.", [], { alias: strProp("MCP server alias."), enabled: boolProp("Enable or disable.") }),
    builtinTool("skills", "Inspect or toggle workspace skills.", [], { alias: strProp("Skill alias."), enabled: boolProp("Enable or disable.") }),
    builtinTool("personas", "Inspect or toggle workspace personas.", [], { alias: strProp("Persona alias."), enabled: boolProp("Enable or disable.") }),
    builtinTool("members", "Inspect or manage workspace file member rules.", [], { path: strProp("Path or glob pattern.") }),
]);

/**
 * {§web-workspace-settings} Extract compact guided scalar and string-list fields from a JSON Schema object.
 * @param {Record<string, unknown> | undefined} schema
 * @returns {readonly GuidedArgField[]}
 */
export function extractGuidedFields(schema) {
    if (!isRecord(schema) || !isRecord(schema.properties)) return [];
    const defs = isRecord(schema.$defs) ? schema.$defs : null;
    const requiredSet = new Set(
        Array.isArray(schema.required) ? schema.required.filter((k) => typeof k === "string") : [],
    );
    /** @type {GuidedArgField[]} */
    const fields = [];
    for (const [name, rawEntry] of Object.entries(schema.properties)) {
        if (!isRecord(rawEntry)) continue;
        const rawProp = resolveLocalSchemaRef(rawEntry, defs);
        const description = typeof rawProp.description === "string" ? rawProp.description : "";
        const required = requiredSet.has(name);
        if (Array.isArray(rawProp.enum) && rawProp.enum.every((v) => typeof v === "string")) {
            fields.push({ name, type: "enum", required, description, enumValues: rawProp.enum });
            continue;
        }
        const primaryType = extractPrimaryType(rawProp, defs);
        if (primaryType === "boolean") {
            fields.push({ name, type: "boolean", required, description });
        } else if (primaryType === "integer" || primaryType === "number") {
            fields.push({ name, type: primaryType, required, description });
        } else if (primaryType === "string") {
            const multiline = name === "text" || name === "content" || name === "prompt" || name === "body" || name === "command";
            fields.push({ name, type: multiline ? "textarea" : "string", required, description });
        } else if (primaryType === "array") {
            const itemSchema = isRecord(rawProp.items) ? resolveLocalSchemaRef(rawProp.items, defs) : null;
            if (itemSchema && (itemSchema.type === "string" || (Array.isArray(itemSchema.enum) && itemSchema.enum.every((v) => typeof v === "string")))) {
                fields.push({ name, type: "string-list", required, description });
            }
        }
    }
    return fields;
}

/**
 * Parse a JSON tool catalog read from `mcp:///<server>.json`.
 * @param {string} server
 * @param {unknown} readResult
 * @returns {readonly ToolCatalogEntry[] | null}
 */
export function parseToolCatalogEntry(server, readResult) {
    if (!isRecord(readResult) || readResult.status !== 200 || !isRecord(readResult.entry)) return null;
    const channels = isRecord(readResult.entry.channels) ? readResult.entry.channels : null;
    const body = channels && isRecord(channels.body) ? channels.body : null;
    const content = body && typeof body.content === "string" ? body.content : "";
    if (!content) return null;
    try {
        const parsed = /** @type {unknown} */ (JSON.parse(content));
        if (!isRecord(parsed) || !Array.isArray(parsed.tools)) return null;
        /** @type {ToolCatalogEntry[]} */
        const out = [];
        for (const item of parsed.tools) {
            if (!isRecord(item) || typeof item.name !== "string" || !item.name) continue;
            if (server === "plurnk" && TURN_ONLY_PLURNK_TOOLS.has(item.name)) continue;
            const rawDesc = typeof item.description === "string" ? item.description : "";
            const firstLine = rawDesc.split(/\r?\n/u).map((s) => s.trim()).find(Boolean) ?? "";
            out.push({
                name: item.name,
                description: firstLine,
                ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
            });
        }
        return out;
    } catch {
        return null;
    }
}

/**
 * Safely parse the step's raw JSON arguments textarea into a plain record.
 * @param {HTMLTextAreaElement} area
 * @returns {Record<string, unknown> | null}
 */
export function readArgsJson(area) {
    const trimmed = area.value.trim();
    if (!trimmed) return {};
    try {
        const parsed = /** @type {unknown} */ (JSON.parse(trimmed));
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Render guided JSON-Schema fields into `guidedHost` for a schedule macro step.
 * @param {HTMLElement} guidedHost
 * @param {readonly GuidedArgField[]} fields
 * @param {Record<string, unknown>} currentArgs
 */
export function renderGuidedFields(guidedHost, fields, currentArgs) {
    guidedHost.replaceChildren();
    guidedHost.hidden = fields.length === 0;
    for (const field of fields) {
        const isSelect = field.type === "boolean" || field.type === "enum";
        const wrapper = isSelect
            ? $.clone(guidedHost, "#schedule-step-arg-select")
            : $.clone(guidedHost, "#schedule-step-arg-field");
        if (!(wrapper instanceof HTMLElement)) continue;
        wrapper.dataset.argName = field.name;
        wrapper.dataset.argType = field.type;
        the(wrapper, {
            "arg-label": field.name,
            "arg-required": field.required ? "required" : "",
        });
        const existing = currentArgs[field.name];
        if (isSelect) {
            const sel = $(wrapper, "select");
            if (sel instanceof HTMLSelectElement) {
                sel.setAttribute("aria-label", `${field.name} argument`);
                const opts = field.type === "boolean"
                    ? [
                        { value: "", label: field.required ? "Choose…" : "(unset)" },
                        { value: "true", label: "true" },
                        { value: "false", label: "false" },
                    ]
                    : [
                        { value: "", label: field.required ? "Choose…" : "(unset)" },
                        ...(field.enumValues ?? []).map((v) => ({ value: v, label: v })),
                    ];
                $.cloneEach(sel, "#setting-option", opts, (optEl, choice) => {
                    the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
                });
                if (typeof existing === "boolean") sel.value = String(existing);
                else if (typeof existing === "string" && opts.some((o) => o.value === existing)) sel.value = existing;
                else sel.value = "";
            }
        } else {
            const input = $(wrapper, "input");
            const area = $(wrapper, "textarea");
            if (field.type === "textarea" || field.type === "string-list") {
                if (input instanceof HTMLElement) input.remove();
                if (area instanceof HTMLTextAreaElement) {
                    area.setAttribute("aria-label", `${field.name} argument`);
                    area.placeholder = field.type === "string-list"
                        ? `${field.description || field.name} (one per line)`
                        : (field.description || field.name);
                    area.value = field.type === "string-list"
                        ? (Array.isArray(existing) ? existing.map(String).join("\n") : typeof existing === "string" ? existing : "")
                        : (typeof existing === "string" ? existing : "");
                }
            } else {
                if (area instanceof HTMLElement) area.remove();
                if (input instanceof HTMLInputElement) {
                    input.type = field.type === "number" || field.type === "integer" ? "number" : "text";
                    if (field.type === "number") input.step = "any";
                    input.setAttribute("aria-label", `${field.name} argument`);
                    input.placeholder = field.description || field.name;
                    input.value = typeof existing === "string" || typeof existing === "number" ? String(existing) : "";
                }
            }
        }
    }
}

/**
 * Synchronize a guided field input/select edit back into the raw JSON arguments `<textarea>`.
 * @param {HTMLTextAreaElement} argsArea
 * @param {HTMLElement} fieldWrap
 * @param {string} rawValue
 */
export function applyGuidedFieldChange(argsArea, fieldWrap, rawValue) {
    const argName = fieldWrap.dataset.argName ?? "";
    const argType = fieldWrap.dataset.argType ?? "string";
    if (!argName) return;
    const nextObj = { ...(readArgsJson(argsArea) ?? {}) };
    if (rawValue === "") {
        delete nextObj[argName];
    } else if (argType === "boolean") {
        nextObj[argName] = rawValue === "true";
    } else if (argType === "integer" || argType === "number") {
        const parsed = Number(rawValue);
        if (Number.isFinite(parsed)) nextObj[argName] = argType === "integer" ? Math.trunc(parsed) : parsed;
    } else if (argType === "string-list") {
        const items = rawValue.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
        if (items.length === 0) delete nextObj[argName];
        else nextObj[argName] = items;
    } else {
        nextObj[argName] = rawValue;
    }
    argsArea.value = Object.keys(nextObj).length === 0 ? "{}" : JSON.stringify(nextObj, null, 2);
    argsArea.removeAttribute("aria-invalid");
}
