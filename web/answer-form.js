import { $, on, the } from "on_the_money";
import {
    parseElicitationSchema,
    resolveLocalSchemaRef,
} from "@plurnk/plurnk-client-kit";
import {
    Validator,
    isRecord as object,
} from "@plurnk/plurnk-contracts";

/** @typedef {Record<string, unknown>} Schema */
/** @typedef {import("@plurnk/plurnk-client-kit").ParsedElicitationField} ParsedField */
const OBJECT_KEYS = new Set(["$schema", "$defs", "definitions", "type", "properties", "required", "additionalProperties", "title", "description"]);
const FIELD_KEYS = new Set([
    "$ref", "type", "title", "description", "enum", "enumNames", "oneOf", "anyOf", "items", "minItems", "maxItems", "uniqueItems",
    "default", "examples", "format", "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "_meta",
]);

/** {§web-session-questions} This selects controls, not a second JSON Schema validator.
 * @param {Schema} schema @returns {readonly ParsedField[] | null}
 */
function fieldsOf(schema) {
    if ((schema.type !== undefined && schema.type !== "object") || !object(schema.properties)
        || Object.keys(schema).some((key) => !OBJECT_KEYS.has(key))
        || (schema.required !== undefined && (!Array.isArray(schema.required)
            || schema.required.some((key) => typeof key !== "string" || !Object.hasOwn(/** @type {object} */ (schema.properties), key))))) return null;
    const defs = object(schema.$defs) ? schema.$defs : object(schema.definitions) ? schema.definitions : null;
    for (const rawField of Object.values(schema.properties)) {
        if (!object(rawField)) return null;
        const resolved = resolveLocalSchemaRef(rawField, defs);
        if (Object.keys(resolved).some((key) => !FIELD_KEYS.has(key))) return null;
        if (Array.isArray(resolved.type) && resolved.type.includes("null")) return null;
    }
    return parseElicitationSchema(schema)?.fields ?? null;
}

/** @param {Element} parent @param {ParsedField} field @param {boolean} hasDefault */
function fieldControl(parent, field, hasDefault) {
    const { name, title, description = "", required, kind, choices = [], defaultValue } = field;
    const row = $.clone(parent, "#answer-field");
    const value = $(row, "[data-answer-value]");
    const include = $(row, "[data-answer-include]");
    if (!(value instanceof HTMLFieldSetElement) || !(include instanceof HTMLInputElement)) throw new Error("Answer field template is incomplete.");
    the(row, { "field-name": name, "field-title": title, "field-description": description, "field-optional": !required });
    include.checked = required || hasDefault;
    value.disabled = !include.checked;
    on(row, "change", "[data-answer-include]", () => { value.disabled = !include.checked; });
    /** @type {(() => unknown)} */
    let read;
    if (kind === "multi-select") {
        const defaults = new Set(Array.isArray(defaultValue) ? defaultValue : []);
        const inputs = choices.map((item, index) => {
            const choice = $.clone(value, "#answer-choice");
            const input = $(choice, "[data-answer-choice]");
            if (!(input instanceof HTMLInputElement)) throw new Error("Answer choice template is incomplete.");
            the(choice, { "option-value": String(index), "option-label": item.label });
            input.checked = defaults.has(item.value);
            return /** @type {const} */ ([item.value, input]);
        });
        read = () => inputs.filter(([, input]) => input.checked).map(([val]) => val);
    } else if (kind === "single-select" || kind === "boolean") {
        const select = $.clone(value, kind === "single-select" ? "#answer-select" : "#answer-boolean");
        if (!(select instanceof HTMLSelectElement)) throw new Error("Answer select template is incomplete.");
        if (kind === "single-select") {
            for (const [index, item] of choices.entries()) {
                the($.clone(select, "#answer-option"), { "option-value": String(index), "option-label": item.label });
            }
            const selected = choices.findIndex((item) => item.value === defaultValue);
            if (selected !== -1) select.value = String(selected);
            read = () => choices[Number(select.value)]?.value;
        } else {
            if (typeof defaultValue === "boolean") select.value = String(defaultValue);
            read = () => select.value === "true";
        }
    } else if (kind === "string") {
        const text = $.clone(value, "#answer-text");
        if (!(text instanceof HTMLTextAreaElement)) throw new Error("Answer text template is incomplete.");
        if (typeof defaultValue === "string") text.value = defaultValue;
        read = () => text.value;
    } else {
        const number = $.clone(value, "#answer-number");
        if (!(number instanceof HTMLInputElement)) throw new Error("Answer number template is incomplete.");
        if (typeof defaultValue === "number") number.value = String(defaultValue);
        read = () => number.valueAsNumber;
    }
    the(row, "answer-label", title);
    return () => include.checked ? [[name, read()]] : [];
}

/** @param {Element} row @param {Schema} schema */
export default function answerForm(row, schema) {
    const cancel = $(row, "[data-answer-cancel]");
    const fields = $(row, "[data-answer-fields]");
    if (!(cancel instanceof HTMLInputElement) || !(fields instanceof HTMLFieldSetElement)) throw new Error("Question template is incomplete.");
    on(row, "change", "[data-answer-cancel]", () => { fields.disabled = cancel.checked; });
    const simple = fieldsOf(schema);
    const props = object(schema.properties) ? schema.properties : {};
    const defs = object(schema.$defs) ? schema.$defs : object(schema.definitions) ? schema.definitions : null;
    const readers = simple?.map((field) => {
        const fieldProp = props[field.name];
        const rawProp = object(fieldProp) ? resolveLocalSchemaRef(fieldProp, defs) : {};
        return fieldControl(fields, field, Object.hasOwn(rawProp, "default"));
    });
    const jsonLabel = simple === null ? $.clone(fields, "#answer-json") : null;
    const json = jsonLabel && $(jsonLabel, "textarea");
    if (jsonLabel && !(json instanceof HTMLTextAreaElement)) throw new Error("JSON answer template is incomplete.");
    return {
        /** @returns {Promise<{status: "cancelled"} | {status: "resolved", payload: unknown} | undefined>} */
        async read() {
            the(row, "response-error", "");
            if (cancel.checked) return { status: "cancelled" };
            let payload;
            if (json instanceof HTMLTextAreaElement) {
                try { payload = JSON.parse(json.value); }
                catch { the(row, "response-error", "Enter valid JSON."); return; }
            } else payload = Object.fromEntries(readers?.flatMap((read) => read()) ?? []);
            try {
                const result = Validator.validateJsonSchemaInstance(schema, payload);
                if (!result.valid) {
                    the(row, "response-error", `Answer does not satisfy the requested schema: ${result.errors.map(({ instanceLocation, error }) => `${instanceLocation}: ${error}`).join("; ")}`);
                    return;
                }
            } catch (cause) {
                the(row, "response-error", `Answer validation failed: ${cause instanceof Error ? cause.message : String(cause)}`);
                return;
            }
            return { status: "resolved", payload };
        },
    };
}
