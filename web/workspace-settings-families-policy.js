import { $, $$ } from "on_the_money";
import { parsePersonaScopesInput } from "@plurnk/plurnk-client-kit";
import { SESSION_VISIBILITIES } from "@plurnk/plurnk-contracts";
import { isRecord } from "./session-translator.js";
import { MCP_SAVE_SPEC, parseActivationPosture } from "./settings-mcp.js";

export { parseActivationPosture };

/** @typedef {"mcp" | "skills" | "schedule" | "personas" | "members"} WorkspaceFamily */
/** @typedef {WorkspaceFamily | "env"} BrowsableFamily */
/** @typedef {"mcp" | "skills" | "personas"} DiscoverableFamily */
/** @typedef {"service" | "workspace" | "session"} FamilyScope */

export const FAMILIES = /** @type {const} */ (["mcp", "skills", "schedule", "personas", "members"]);
export const DISCOVERABLE_FAMILIES = /** @type {const} */ (["mcp", "skills", "personas"]);
export const DEFAULT_FAMILY_SCOPES = /** @type {Readonly<Record<BrowsableFamily, readonly FamilyScope[]>>} */ ({
    mcp: ["service", "workspace", "session"],
    skills: ["service", "workspace", "session"],
    personas: ["service", "workspace", "session"],
    env: ["service", "workspace", "session"],
    schedule: ["workspace"],
    members: ["workspace"],
});
export const COLLECTION_LABELS = /** @type {Readonly<Record<WorkspaceFamily, string>>} */ ({
    mcp: "MCP servers",
    skills: "skills",
    schedule: "schedules",
    personas: "personas",
    members: "member rules",
});

/** @param {unknown} value @returns {value is WorkspaceFamily} */
export const isWorkspaceFamily = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (FAMILIES).includes(value);

/** @param {unknown} value @returns {value is DiscoverableFamily} */
export const isDiscoverableFamily = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (DISCOVERABLE_FAMILIES).includes(value);

/**
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
export function formatFamilyDetails(family, item) {
    const def = isRecord(item.definition) ? item.definition : null;
    const provSource = isRecord(item.provenance) && typeof item.provenance.source === "string"
        ? item.provenance.source
        : "";
    if (family === "mcp") {
        let base = provSource;
        if (def?.type === "stdio" && typeof def.command === "string") {
            const args = Array.isArray(def.args) ? def.args.filter((a) => typeof a === "string") : [];
            base = [def.command, ...args].join(" ");
        } else if (def?.type === "streamable-http" && typeof def.url === "string") {
            const authType = isRecord(def.authorization) && typeof def.authorization.type === "string"
                ? ` (${def.authorization.type})`
                : "";
            base = `${def.url}${authType}`;
        }
        const toolCount = isRecord(item.detail) && Array.isArray(item.detail.tools)
            ? ` · ${item.detail.tools.length} tools`
            : "";
        return `${base}${toolCount}`;
    }
    if (family === "skills") {
        if (def && typeof def.source === "string") {
            const ref = typeof def.ref === "string" && def.ref.length > 0 ? `@${def.ref}` : "";
            return `${def.source}${ref}`;
        }
        return provSource;
    }
    if (family === "schedule") {
        if (def) {
            const target = typeof def.target === "string" ? def.target : "";
            const rule = typeof def.rule === "string" ? def.rule : "manual";
            const action = typeof def.prompt === "string"
                ? def.prompt
                : Array.isArray(def.run)
                    ? `${def.run.length} ${def.run.length === 1 ? "step" : "steps"}`
                    : "";
            return [target, rule, action].filter((part) => part.length > 0).join(" · ");
        }
        return provSource;
    }
    if (family === "members") {
        const detail = isRecord(item.detail) ? item.detail : null;
        const effect = detail && typeof detail.effect === "string" ? detail.effect : "";
        const matched = detail && typeof detail.matched === "number" ? `${detail.matched} ${detail.matched === 1 ? "file" : "files"}` : "";
        const ignored = detail && typeof detail.ignored === "number" && detail.ignored > 0 ? `${detail.ignored} ignored` : "";
        return [effect, matched, ignored, provSource].filter((part) => part.length > 0).join(" · ");
    }
    const detail = isRecord(item.detail) ? item.detail : null;
    if (def || detail) {
        const title = typeof def?.title === "string" && def.title.trim()
            ? def.title.trim()
            : typeof detail?.title === "string" && detail.title.trim()
                ? detail.title.trim()
                : "";
        const rawDesc = typeof def?.description === "string" ? def.description
            : typeof detail?.description === "string" && detail.description ? detail.description
                : typeof def?.source === "string" ? def.source : provSource;
        const desc = title && rawDesc ? `${title} — ${rawDesc}` : (title || rawDesc);
        const hasOutputSchema = isRecord(def?.outputSchema) || (detail !== null && isRecord(detail.outputSchema));
        const rawMeta = isRecord(def?.metadata) ? def.metadata : (detail !== null && isRecord(detail.metadata) ? detail.metadata : null);
        const hasMetadata = rawMeta !== null && Object.keys(rawMeta).length > 0;
        const visibility = typeof def?.visibility === "string" ? def.visibility
            : typeof detail?.visibility === "string" ? detail.visibility : "";
        const rawScopes = Array.isArray(def?.scopes) ? def.scopes
            : Array.isArray(detail?.scopes) ? detail.scopes : null;
        const scopesTag = rawScopes !== null
            ? (rawScopes.length === 0
                ? "scopes: []"
                : `scopes: ${rawScopes.filter((s) => typeof s === "string").join(", ")}`)
            : "";
        const rawSkills = Array.isArray(def?.skills) ? def.skills
            : Array.isArray(detail?.skills) ? detail.skills : null;
        const skillsTag = rawSkills !== null
            ? (rawSkills.length === 0
                ? "skills: []"
                : `skills: ${rawSkills.filter((s) => typeof s === "string").join(", ")}`)
            : "";
        const rawMcp = Array.isArray(def?.mcp) ? def.mcp
            : Array.isArray(detail?.mcp) ? detail.mcp : null;
        const mcpTag = rawMcp !== null
            ? (rawMcp.length === 0
                ? "mcp: []"
                : `mcp: ${rawMcp.filter((s) => typeof s === "string").join(", ")}`)
            : "";
        const defaults = [
            typeof def?.model === "string" ? def.model : (typeof detail?.model === "string" ? detail.model : ""),
            typeof def?.effort === "string" ? def.effort : (typeof detail?.effort === "string" ? detail.effort : ""),
            visibility ? `visibility: ${visibility}` : "",
            scopesTag,
            skillsTag,
            mcpTag,
            hasOutputSchema ? "#json" : "",
            hasMetadata ? "#meta" : "",
        ].filter((part) => part.length > 0).join(", ");
        return defaults ? `${desc} [${defaults}]` : desc;
    }
    return provSource;
}

/**
 * Format expanded full details for a Functionality row disclosure panel.
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
export function formatFamilyDetailsFull(family, item) {
    const summary = formatFamilyDetails(family, item);
    const def = isRecord(item.definition) ? item.definition : null;
    const detail = isRecord(item.detail) ? item.detail : null;
    if (family === "mcp") {
        /** @type {string[]} */
        const extra = [];
        if (def?.type === "stdio" && typeof def.cwd === "string" && def.cwd.trim()) {
            extra.push(`cwd: ${def.cwd.trim()}`);
        }
        if (def?.type === "streamable-http" && isRecord(def.authorization) && def.authorization.type === "bearer" && typeof def.authorization.token === "string") {
            extra.push(`bearer: ${def.authorization.token}`);
        }
        if (def?.type === "streamable-http" && isRecord(def.headers)) {
            const headerPairs = Object.entries(def.headers)
                .filter((entry) => typeof entry[1] === "string")
                .map(([k, v]) => `${k}: ${String(v)}`);
            if (headerPairs.length > 0) extra.push(`headers: ${headerPairs.join(", ")}`);
        }
        if (detail && Array.isArray(detail.tools) && detail.tools.length > 0) {
            const names = detail.tools
                .map((t) => (typeof t === "string" ? t : isRecord(t) && typeof t.name === "string" ? t.name : ""))
                .filter(Boolean);
            if (names.length > 0) extra.push(`tools: ${names.join(", ")}`);
        }
        return extra.length > 0 ? `${summary}\n${extra.join("\n")}` : summary;
    }
    if (family === "skills") {
        /** @type {string[]} */
        const extra = [];
        if (detail && typeof detail.description === "string" && detail.description.trim()) {
            extra.push(detail.description.trim());
        }
        if (detail && typeof detail.commit === "string" && detail.commit.trim()) {
            extra.push(`commit: ${detail.commit.trim().slice(0, 12)}`);
        }
        return extra.length > 0 ? `${summary}\n${extra.join(" · ")}` : summary;
    }
    if (family === "personas") {
        /** @type {string[]} */
        const extra = [];
        const title = typeof def?.title === "string" && def.title.trim()
            ? def.title.trim()
            : typeof detail?.title === "string" && detail.title.trim()
                ? detail.title.trim()
                : "";
        if (title) {
            extra.push(`title: ${title}`);
        }
        if (def && typeof def.source === "string" && def.source.trim()) {
            extra.push(`source: ${def.source.trim()}`);
        }
        const visibility = typeof def?.visibility === "string" ? def.visibility
            : typeof detail?.visibility === "string" ? detail.visibility : "";
        if (visibility) {
            extra.push(`visibility: ${visibility}`);
        }
        const rawScopes = Array.isArray(def?.scopes) ? def.scopes
            : Array.isArray(detail?.scopes) ? detail.scopes : null;
        if (rawScopes !== null) {
            const scopeTokens = rawScopes.filter((s) => typeof s === "string");
            extra.push(scopeTokens.length === 0 ? "scopes: [] (zero-I/O)" : `scopes: ${scopeTokens.join(", ")}`);
        }
        const rawSkills = Array.isArray(def?.skills) ? def.skills
            : Array.isArray(detail?.skills) ? detail.skills : null;
        if (rawSkills !== null) {
            const skillTokens = rawSkills.filter((s) => typeof s === "string");
            extra.push(skillTokens.length === 0 ? "skills: []" : `skills: ${skillTokens.join(", ")}`);
        }
        const rawMcp = Array.isArray(def?.mcp) ? def.mcp
            : Array.isArray(detail?.mcp) ? detail.mcp : null;
        if (rawMcp !== null) {
            const mcpTokens = rawMcp.filter((s) => typeof s === "string");
            extra.push(mcpTokens.length === 0 ? "mcp: []" : `mcp: ${mcpTokens.join(", ")}`);
        }
        if (detail && typeof detail.description === "string" && detail.description.trim() && detail.description.trim() !== summary) {
            extra.push(detail.description.trim());
        }
        return extra.length > 0 ? `${summary}\n${extra.join("\n")}` : summary;
    }
    return summary;
}

/**
 * Extract full instruction text for display inside an expanded disclosure row (currently Personas).
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
export function extractFamilyBody(family, item) {
    if (family !== "personas") return "";
    const def = isRecord(item.definition) ? item.definition : null;
    if (def && typeof def.body === "string" && def.body.trim().length > 0) {
        return def.body.trim();
    }
    const detail = isRecord(item.detail) ? item.detail : null;
    if (detail && typeof detail.body === "string" && detail.body.trim().length > 0) {
        return detail.body.trim();
    }
    return "";
}

/**
 * Extract formatted `outputSchema` JSON for display inside an expanded Persona disclosure row.
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
export function extractFamilyOutputSchema(family, item) {
    if (family !== "personas") return "";
    const def = isRecord(item.definition) ? item.definition : null;
    if (def && isRecord(def.outputSchema)) {
        return JSON.stringify(def.outputSchema, null, 2);
    }
    const detail = isRecord(item.detail) ? item.detail : null;
    if (detail && isRecord(detail.outputSchema)) {
        return JSON.stringify(detail.outputSchema, null, 2);
    }
    return "";
}

/**
 * Extract formatted `metadata` JSON for display inside an expanded Persona disclosure row.
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
export function extractFamilyMetadata(family, item) {
    if (family !== "personas") return "";
    const def = isRecord(item.definition) ? item.definition : null;
    if (def && isRecord(def.metadata)) {
        return JSON.stringify(def.metadata, null, 2);
    }
    const detail = isRecord(item.detail) ? item.detail : null;
    if (detail && isRecord(detail.metadata)) {
        return JSON.stringify(detail.metadata, null, 2);
    }
    return "";
}

/**
 * Parse and validate optional Persona `title` input (`""` -> omitted; `1..128` Unicode code points, single-line, no control characters).
 * @param {string} raw
 * @returns {string | undefined}
 */
export function parsePersonaTitle(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    for (let i = 0; i < trimmed.length; i += 1) {
        const code = trimmed.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            throw new Error("Persona display title must be a single line without control characters.");
        }
    }
    if ([...trimmed].length > 128) {
        throw new Error("Persona display title must be at most 128 characters.");
    }
    return trimmed;
}

/**
 * Parse and validate optional Persona `metadata` textarea input as a non-null, non-array JSON object.
 * @param {string} raw
 * @returns {Record<string, unknown> | undefined}
 */
export function parsePersonaMetadata(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    /** @type {unknown} */
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Extension metadata must be valid JSON: ${detail}`, { cause: error });
    }
    if (!isRecord(parsed)) {
        throw new Error("Extension metadata must be a JSON object.");
    }
    return parsed;
}

/**
 * Parse and validate optional Persona `outputSchema` textarea input as a non-null, non-array JSON object.
 * @param {string} raw
 * @returns {Record<string, unknown> | undefined}
 */
export function parsePersonaOutputSchema(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    /** @type {unknown} */
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Output schema must be valid JSON: ${detail}`, { cause: error });
    }
    if (!isRecord(parsed)) {
        throw new Error("Output schema must be a JSON Schema object.");
    }
    return parsed;
}

/**
 * Parse optional Persona session visibility (`""` -> omitted; `"workspace"` or `"actor"`).
 * @param {string} raw
 * @returns {import("@plurnk/plurnk-contracts").SessionVisibility | undefined}
 */
export function parsePersonaVisibility(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/** @type {readonly string[]} */ (SESSION_VISIBILITIES).includes(trimmed)) {
        return /** @type {import("@plurnk/plurnk-contracts").SessionVisibility} */ (trimmed);
    }
    throw new Error("Persona session visibility must be 'workspace' or 'actor'.");
}

/**
 * Parse optional Persona capability ceiling input (`""` -> omitted; `"[]"` -> `[]` zero-I/O; comma-separated or JSON array -> normalized scopes).
 * @param {string} raw
 * @returns {readonly string[] | undefined}
 */
export function parsePersonaScopes(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = parsePersonaScopesInput(trimmed, "add");
    return parsed === "none" ? undefined : parsed;
}

/**
 * Parse optional Persona `skills` or `mcp` selector bindings (`""` -> `[]` when `hadExisting` is true, else `undefined`;
 * `"[]"` -> `[]`; comma-separated tokens or JSON string array -> deduplicated token list).
 * @param {string} raw
 * @param {string} label
 * @param {{ readonly hadExisting?: boolean }} [options]
 * @returns {readonly string[] | undefined}
 */
export function parsePersonaBindingTokens(raw, label, { hadExisting = false } = {}) {
    const trimmed = raw.trim();
    if (!trimmed) return hadExisting ? [] : undefined;
    if (trimmed === "[]") return [];
    /** @type {string[]} */
    let rawTokens;
    if (trimmed.startsWith("[")) {
        /** @type {unknown} */
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`${label} must be comma-separated tokens or a JSON string array: ${detail}`, { cause: error });
        }
        if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
            throw new Error(`${label} JSON input must be an array of strings.`);
        }
        rawTokens = parsed.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0);
    } else {
        rawTokens = trimmed.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    }
    for (const token of rawTokens) {
        if (/\s|\p{Cc}/u.test(token)) {
            throw new Error(`${label} tokens must be comma-separated without spaces (e.g. *, !noisy, plurnk-book).`);
        }
    }
    return [...new Set(rawTokens)];
}

/**
 * {§web-workspace-settings} Table-driven Functionality save contracts across workspace families.
 * @type {readonly {
 *   readonly family: WorkspaceFamily,
 *   readonly selector: string,
 *   readonly verb: "add" | "replace",
 *   readonly build: (form: HTMLFormElement) => {
 *     readonly label: string,
 *     readonly payload: Record<string, unknown>,
 *     readonly secrets?: Readonly<Record<string, string>>,
 *   },
 *   readonly clear: (form: HTMLFormElement) => void,
 * }[]}
 */
export const FAMILY_SAVE_SPECS = [
    MCP_SAVE_SPEC,
    {
        family: "skills",
        selector: "[data-skills-save-form]",
        verb: "replace",
        build(form) {
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const source = String(data.get("source") ?? "").trim();
            const ref = String(data.get("ref") ?? "").trim();
            const posture = parseActivationPosture(data.get("posture"));
            if (!alias || !source) throw new Error("Enter both a skill name and source.");
            return {
                label: alias,
                payload: {
                    alias,
                    source,
                    ...(ref ? { ref } : {}),
                    ...(posture !== undefined ? { posture } : {}),
                },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
            const postureSelect = $(form, 'select[name="posture"]');
            if (postureSelect instanceof HTMLSelectElement) postureSelect.value = "active";
        },
    },
    {
        family: "personas",
        selector: "[data-personas-save-form]",
        verb: "replace",
        build(form) {
            const data = new FormData(form);
            const mode = String(data.get("personaMode") ?? "inline");
            const alias = String(data.get("alias") ?? "").trim();
            const posture = parseActivationPosture(data.get("posture"));
            const title = parsePersonaTitle(String(data.get("title") ?? ""));
            const model = String(data.get("model") ?? "").trim();
            const effort = String(data.get("effort") ?? "").trim();
            const visibility = parsePersonaVisibility(String(data.get("visibility") ?? ""));
            const scopes = parsePersonaScopes(String(data.get("scopes") ?? ""));
            const isEditingSameAlias = Boolean(alias) && form.dataset.editingAlias === alias;
            const skills = parsePersonaBindingTokens(String(data.get("skills") ?? ""), "Skills", {
                hadExisting: isEditingSameAlias && form.dataset.editingHadSkills === "true",
            });
            const mcp = parsePersonaBindingTokens(String(data.get("mcp") ?? ""), "MCP servers", {
                hadExisting: isEditingSameAlias && form.dataset.editingHadMcp === "true",
            });
            const outputSchema = parsePersonaOutputSchema(String(data.get("outputSchema") ?? ""));
            const metadata = parsePersonaMetadata(String(data.get("metadata") ?? ""));
            if (!alias) throw new Error("Enter a persona name.");
            if (mode === "source") {
                const source = String(data.get("source") ?? "").trim();
                if (!source) throw new Error("Enter a Markdown file path.");
                return {
                    label: alias,
                    payload: {
                        alias,
                        source,
                        ...(posture !== undefined ? { posture } : {}),
                        ...(title !== undefined ? { title } : {}),
                        ...(model ? { model } : {}),
                        ...(effort ? { effort } : {}),
                        ...(visibility !== undefined ? { visibility } : {}),
                        ...(scopes !== undefined ? { scopes } : {}),
                        ...(skills !== undefined ? { skills } : {}),
                        ...(mcp !== undefined ? { mcp } : {}),
                        ...(outputSchema !== undefined ? { outputSchema } : {}),
                        ...(metadata !== undefined ? { metadata } : {}),
                    },
                };
            }
            const description = String(data.get("description") ?? "").trim();
            const body = String(data.get("body") ?? "").trim();
            if (!description || !body) {
                throw new Error("Enter both a persona description and instructions.");
            }
            return {
                label: alias,
                payload: {
                    alias,
                    description,
                    body,
                    ...(posture !== undefined ? { posture } : {}),
                    ...(title !== undefined ? { title } : {}),
                    ...(model ? { model } : {}),
                    ...(effort ? { effort } : {}),
                    ...(visibility !== undefined ? { visibility } : {}),
                    ...(scopes !== undefined ? { scopes } : {}),
                    ...(skills !== undefined ? { skills } : {}),
                    ...(mcp !== undefined ? { mcp } : {}),
                    ...(outputSchema !== undefined ? { outputSchema } : {}),
                    ...(metadata !== undefined ? { metadata } : {}),
                },
            };
        },
        clear(form) {
            delete form.dataset.editingAlias;
            delete form.dataset.editingHadSkills;
            delete form.dataset.editingHadMcp;
            for (const field of $$(form, "input, textarea")) {
                if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = "";
            }
            const postureField = $(form, 'select[name="posture"]');
            if (postureField instanceof HTMLSelectElement) postureField.value = "active";
            const effortField = $(form, 'select[name="effort"]');
            if (effortField instanceof HTMLSelectElement) effortField.value = "";
            const visibilityField = $(form, 'select[name="visibility"]');
            if (visibilityField instanceof HTMLSelectElement) visibilityField.value = "";
            const schemaDetails = $(form, "details[data-persona-output-schema-disclosure]");
            if (schemaDetails instanceof HTMLDetailsElement) schemaDetails.open = false;
            const metadataDetails = $(form, "details[data-persona-metadata-disclosure]");
            if (metadataDetails instanceof HTMLDetailsElement) metadataDetails.open = false;
        },
    },
    {
        family: "members",
        selector: "[data-members-save-form]",
        verb: "add",
        build(form) {
            const rawFiles = String(new FormData(form).get("files") ?? "").trim();
            const files = rawFiles.split(/\s+/u).filter((p) => p.length > 0);
            if (files.length === 0) throw new Error("Enter at least one file path or glob pattern.");
            return {
                label: files.join(", "),
                payload: { files },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        },
    },
];

/** @param {Element} form */
export function collapseEnclosingDisclosure(form) {
    const disclosure = form.closest("details[data-family-disclosure]");
    if (disclosure instanceof HTMLDetailsElement) {
        disclosure.open = false;
    }
}

/**
 * Format outbound network confinement notes (`publicOnly`, `httpsOnly`, `hosts`) for MCP HTTP endpoints or custom model providers.
 * @param {{ readonly publicOnly?: boolean, readonly httpsOnly?: boolean, readonly hosts?: readonly string[] } | null | undefined} egress
 * @param {"endpoints" | "provider endpoints"} subject
 * @returns {string}
 */
export function formatHttpEgressPolicyNote(egress, subject) {
    if (!egress) return "";
    /** @type {string[]} */
    const notes = [];
    const publicOnly = egress.publicOnly === true;
    const httpsOnly = egress.httpsOnly === true;
    if (publicOnly && httpsOnly) {
        notes.push(`Public HTTPS ${subject} only (HTTP, private, and loopback addresses are refused).`);
    } else if (publicOnly) {
        notes.push(`Public HTTP(S) ${subject} only (private and loopback addresses are refused).`);
    } else if (httpsOnly) {
        notes.push(`HTTPS ${subject} only (plain HTTP is refused).`);
    }
    if (Array.isArray(egress.hosts)) {
        notes.push(
            egress.hosts.length === 0
                ? `No remote ${subject} hosts are permitted by daemon policy.`
                : `Allowed hosts: ${egress.hosts.join(", ")}.`,
        );
    }
    return notes.join(" ");
}

/**
 * {§web-workspace-settings} Adapt `#mcp`, `#skills`, and `#personas` creation/discovery forms to daemon policy across `service`, `workspace`, and `session` scopes.
 * @param {HTMLElement} article
 * @param {import("./endpoints.js").DaemonPolicy | null} policy
 * @param {{
 *   readonly hasProjectRoot?: boolean | null,
 *   readonly mcpScope: FamilyScope,
 *   readonly skillsScope: FamilyScope,
 *   readonly personasScope: FamilyScope,
 * }} scopes
 */
export function applyFamilyDaemonPolicy(article, policy, {
    hasProjectRoot,
    mcpScope,
    skillsScope,
    personasScope,
}) {
    const projectRootMode = policy?.projectRoot ?? "unrestricted";
    const skillsLocalUsable = projectRootMode !== "none"
        && !(projectRootMode === "confined" && (skillsScope === "service" || hasProjectRoot === false));
    const personasLocalUsable = projectRootMode !== "none"
        && !(projectRootMode === "confined" && (personasScope === "service" || hasProjectRoot === false));

    const mcpDisclosure = $(article, 'details[data-family-disclosure="mcp"]');
    const mcpForm = $(article, "form[data-mcp-save-form]");
    const transportSelect = mcpForm ? $(mcpForm, 'select[name="transport"]') : null;
    const mcpHttpNote = $(article, '[data-policy-note="mcp-http"]');
    const allowedTransports = mcpScope === "session"
        ? /** @type {const} */ ([])
        : (policy?.mcp ? policy.mcp.workspaceTransports : /** @type {const} */ (["stdio", "streamable-http"]));
    if (allowedTransports.length === 0) {
        if (mcpDisclosure instanceof HTMLDetailsElement) {
            mcpDisclosure.hidden = true;
            mcpDisclosure.open = false;
        }
    } else {
        if (mcpDisclosure instanceof HTMLDetailsElement) mcpDisclosure.hidden = false;
        if (transportSelect instanceof HTMLSelectElement) {
            for (const opt of transportSelect.options) {
                const admitted = /** @type {readonly string[]} */ (allowedTransports).includes(opt.value);
                opt.hidden = !admitted;
                opt.disabled = !admitted;
            }
            if (!/** @type {readonly string[]} */ (allowedTransports).includes(transportSelect.value)) {
                transportSelect.value = allowedTransports[0];
            }
            if (mcpForm instanceof HTMLFormElement) {
                mcpForm.dataset.mcpTransport = transportSelect.value;
            }
        }
    }
    if (mcpHttpNote instanceof HTMLElement) {
        const mcpNoteText = mcpScope === "session" ? "" : formatHttpEgressPolicyNote(policy?.mcp, "endpoints");
        mcpHttpNote.hidden = mcpNoteText.length === 0;
        mcpHttpNote.textContent = mcpNoteText;
    }

    const admittedSources = skillsScope === "session"
        ? /** @type {const} */ ([])
        : (policy?.skills ? policy.skills.workspaceSources : /** @type {const} */ (["mcp", "git", "local"]));
    const usableSources = admittedSources.filter((kind) => kind !== "local" || skillsLocalUsable);
    const skillsDisclosure = $(article, 'details[data-family-disclosure="skills"]');
    const skillsNote = $(article, '[data-policy-note="skills"]');
    const skillsDiscoverSource = $(article, '[data-family-discover-form][data-family="skills"] input[name="source"]');
    const skillsSaveSource = $(article, '[data-skills-save-form] input[name="source"]');
    const skillsSaveRef = $(article, '[data-skills-save-form] input[name="ref"]');
    if (usableSources.length === 0) {
        if (skillsDisclosure instanceof HTMLDetailsElement) {
            skillsDisclosure.hidden = true;
            skillsDisclosure.open = false;
        }
    } else {
        if (skillsDisclosure instanceof HTMLDetailsElement) skillsDisclosure.hidden = false;
        const allowGit = usableSources.includes("git");
        const allowLocal = usableSources.includes("local");
        const allowMcp = usableSources.includes("mcp");
        const publicOnly = policy?.skills?.publicOnly === true;
        const httpsOnly = policy?.skills?.httpsOnly === true;
        const skillHosts = policy?.skills?.hosts;
        const confinedWorkspace = skillsScope !== "service" && projectRootMode === "confined";
        if (skillsSaveRef instanceof HTMLInputElement) {
            skillsSaveRef.hidden = !allowGit;
            if (!allowGit) skillsSaveRef.value = "";
        }
        const defaultUnrestricted = allowGit && allowLocal && allowMcp && !confinedWorkspace && !publicOnly && !httpsOnly && skillHosts === undefined;
        if (skillsDiscoverSource instanceof HTMLInputElement) {
            if (defaultUnrestricted) {
                skillsDiscoverSource.placeholder = "Git URL, folder, archive, or server:///skills";
            } else {
                const parts = [
                    ...(allowGit ? [(publicOnly || httpsOnly) ? "https://git.example/skills.git" : "Git URL"] : []),
                    ...(allowLocal ? [confinedWorkspace ? "./skills/my-skill" : "folder or archive"] : []),
                    ...(allowMcp ? ["server:///skills"] : []),
                ];
                skillsDiscoverSource.placeholder = parts.join(" or ");
            }
        }
        if (skillsSaveSource instanceof HTMLInputElement) {
            if (defaultUnrestricted) {
                skillsSaveSource.placeholder = "https://git.example/skills.git or /path/to/skill";
            } else {
                const parts = [
                    ...(allowGit ? ["https://git.example/skills.git"] : []),
                    ...(allowLocal ? [confinedWorkspace ? "./skills/my-skill" : "/path/to/skill"] : []),
                    ...(allowMcp ? ["server:///skills"] : []),
                ];
                skillsSaveSource.placeholder = parts.join(" or ");
            }
        }
        if (skillsNote instanceof HTMLElement) {
            /** @type {string[]} */
            const notes = [];
            if (allowGit) {
                if (publicOnly) {
                    notes.push("Public HTTPS Git sources only.");
                } else if (httpsOnly) {
                    notes.push("HTTPS Git sources only (plain HTTP and SSH/git URLs are refused).");
                }
                if (Array.isArray(skillHosts)) {
                    notes.push(
                        skillHosts.length === 0
                            ? "No remote Git hosts are permitted by daemon policy."
                            : `Allowed Git hosts: ${skillHosts.join(", ")}.`,
                    );
                }
            }
            if (allowLocal && confinedWorkspace) {
                notes.push("Local paths must stay inside this workspace's project folder (archives disabled).");
            } else if (!allowLocal && admittedSources.includes("local")) {
                notes.push(
                    skillsScope === "service" && projectRootMode === "confined"
                        ? "Local filesystem skill sources are disabled at Service scope under confined project-root policy."
                        : "Local filesystem skill sources are unavailable for this workspace.",
                );
            }
            if (policy?.skills && usableSources.length < 3) {
                notes.push(`Allowed skill sources: ${usableSources.join(", ")}.`);
            }
            skillsNote.hidden = notes.length === 0;
            skillsNote.textContent = notes.join(" ");
        }
    }

    const personasDisclosure = $(article, 'details[data-family-disclosure="personas"]');
    const personaForm = $(article, "form[data-personas-save-form]");
    const personaModeSelect = personaForm ? $(personaForm, 'select[name="personaMode"]') : null;
    const personaSourceOpt = personaModeSelect ? $(personaModeSelect, 'option[value="source"]') : null;
    const personaDiscoverSource = $(article, '[data-family-discover-form][data-family="personas"] input[name="source"]');
    const personaPolicyNote = $(article, '[data-policy-note="personas"]');
    const personaSourceNote = $(article, '[data-policy-note="personas-source"]');
    if (personasScope === "session") {
        if (personasDisclosure instanceof HTMLDetailsElement) {
            personasDisclosure.hidden = true;
            personasDisclosure.open = false;
        }
        return;
    }
    if (personasDisclosure instanceof HTMLDetailsElement) {
        personasDisclosure.hidden = false;
    }
    const confinedPersonas = personasScope !== "service" && projectRootMode === "confined";
    if (!personasLocalUsable) {
        if (personaSourceOpt instanceof HTMLOptionElement) {
            personaSourceOpt.hidden = true;
            personaSourceOpt.disabled = true;
        }
        if (personaModeSelect instanceof HTMLSelectElement) personaModeSelect.value = "inline";
        if (personaForm instanceof HTMLFormElement) personaForm.dataset.personaMode = "inline";
        if (personaDiscoverSource instanceof HTMLInputElement) {
            personaDiscoverSource.hidden = true;
            personaDiscoverSource.value = "";
        }
        if (personaSourceNote instanceof HTMLElement) {
            personaSourceNote.hidden = true;
            personaSourceNote.textContent = "";
        }
        if (personaPolicyNote instanceof HTMLElement) {
            personaPolicyNote.hidden = false;
            personaPolicyNote.textContent = projectRootMode === "none"
                ? "Local filesystem persona files are disabled by daemon policy (inline personas only)."
                : personasScope === "service"
                    ? "Local filesystem persona files are disabled at Service scope under confined project-root policy (inline personas only)."
                    : "Local filesystem persona files require a workspace project folder under confined project-root policy (inline personas only).";
        }
    } else {
        if (personaPolicyNote instanceof HTMLElement) {
            personaPolicyNote.hidden = true;
            personaPolicyNote.textContent = "";
        }
        if (personaSourceOpt instanceof HTMLOptionElement) {
            personaSourceOpt.hidden = false;
            personaSourceOpt.disabled = false;
        }
        if (personaDiscoverSource instanceof HTMLInputElement) {
            personaDiscoverSource.hidden = false;
            personaDiscoverSource.placeholder = confinedPersonas
                ? "Project-relative folder or file (optional)"
                : "Directory or file path (optional)";
        }
        if (personaSourceNote instanceof HTMLElement) {
            personaSourceNote.hidden = !confinedPersonas;
            personaSourceNote.textContent = confinedPersonas
                ? "Path must stay inside this workspace's project folder."
                : "";
        }
    }
}
