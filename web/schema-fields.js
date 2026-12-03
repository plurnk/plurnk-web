// {§web-session-questions} {§web-workspace-settings} Shared JSON Schema control-selection helpers for elicitation and macro step forms.
import { isRecord } from "./session-translator.js";

/** @typedef {Record<string, unknown>} JsonSchemaRecord */
/** @typedef {{ readonly value: unknown, readonly label: string }} SchemaChoiceOption */

export { isRecord as isSchemaRecord };

/**
 * Resolve a local `#/$defs/<name>` `$ref` when present on a property schema.
 * @param {JsonSchemaRecord} rawProp
 * @param {JsonSchemaRecord | null} defs
 * @returns {JsonSchemaRecord}
 */
export function resolveLocalSchemaRef(rawProp, defs) {
    const ref = typeof rawProp.$ref === "string" ? rawProp.$ref : "";
    if (!defs || !ref.startsWith("#/$defs/")) return rawProp;
    const key = ref.slice("#/$defs/".length);
    const target = defs[key];
    return isRecord(target) ? { ...target, ...rawProp } : rawProp;
}

/**
 * Extract titled `{ const, title?, description? }` choices from a `oneOf` / `anyOf` branch list.
 * @param {unknown} list
 * @returns {SchemaChoiceOption[] | null}
 */
export function extractTitledConstChoices(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    /** @type {SchemaChoiceOption[]} */
    const out = [];
    for (const item of list) {
        if (!isRecord(item) || typeof item.const !== "string") return null;
        const title = typeof item.title === "string" && item.title.length > 0 ? item.title : item.const;
        const label = typeof item.description === "string" && item.description.length > 0 ? `${title} — ${item.description}` : title;
        out.push({ value: item.const, label });
    }
    return out;
}

/**
 * Extract single-select `enum` or string `oneOf`/`anyOf` choices for a schema property.
 * Returns `[]` when unconstrained, `[...]` when constrained, or `null` when unsupported.
 * @param {JsonSchemaRecord} field
 * @returns {SchemaChoiceOption[] | null}
 */
export function extractSingleChoices(field) {
    if (field.enum !== undefined) {
        if (
            !Array.isArray(field.enum)
            || field.enum.length === 0
            || field.enum.some((v) => !["string", "number", "boolean"].includes(typeof v))
        ) {
            return null;
        }
        const names = Array.isArray(field.enumNames) ? field.enumNames : [];
        return field.enum.map((value, index) => ({
            value,
            label: typeof names[index] === "string" && names[index].length > 0 ? names[index] : String(value),
        }));
    }
    if (field.oneOf !== undefined || field.anyOf !== undefined) {
        return field.type === "string" ? extractTitledConstChoices(field.oneOf ?? field.anyOf) : null;
    }
    return [];
}

/**
 * Extract multi-select string array `items.enum` or `items.oneOf`/`items.anyOf` choices.
 * @param {JsonSchemaRecord} field
 * @returns {SchemaChoiceOption[] | null}
 */
export function extractMultiChoices(field) {
    if (field.type !== "array" || !isRecord(field.items)) return null;
    const items = field.items;
    if (items.enum !== undefined) {
        if (!Array.isArray(items.enum) || items.enum.length === 0 || items.enum.some((v) => typeof v !== "string")) return null;
        const names = Array.isArray(items.enumNames) ? items.enumNames : [];
        return items.enum.map((value, index) => ({
            value,
            label: typeof names[index] === "string" && names[index].length > 0 ? names[index] : String(value),
        }));
    }
    return extractTitledConstChoices(items.anyOf ?? items.oneOf);
}

/**
 * Resolve the primary non-null JSON Schema type across `type` and `oneOf`/`anyOf` unions.
 * @param {JsonSchemaRecord} prop
 * @param {JsonSchemaRecord | null} defs
 * @returns {string | undefined}
 */
export function extractPrimaryType(prop, defs) {
    const rawType = prop.type;
    if (typeof rawType === "string") return rawType;
    if (Array.isArray(rawType)) {
        return rawType.find((t) => typeof t === "string" && t !== "null");
    }
    const union = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.anyOf) ? prop.anyOf : null;
    if (union) {
        for (const preferred of ["string", "integer", "number", "boolean", "array"]) {
            for (const rawBranch of union) {
                if (!isRecord(rawBranch)) continue;
                const branch = resolveLocalSchemaRef(rawBranch, defs);
                if (branch.type === preferred || (Array.isArray(branch.type) && branch.type.includes(preferred))) {
                    return preferred;
                }
            }
        }
    }
    return undefined;
}
