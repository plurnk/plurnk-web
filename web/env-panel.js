import { EFFORTS } from "@plurnk/plurnk-contracts";
import { $, the } from "on_the_money";
import { isRecord } from "./session-translator.js";

/** @typedef {import("./session-models.js").ConfigEntryView} ConfigEntryView */
/** @typedef {"service" | "workspace" | "session"} EnvScope */
/** @typedef {"session" | "workspace" | "service" | "host" | "default"} EnvOrigin */

/**
 * @typedef {{
 *   readonly alias: string,
 *   readonly kind: "config" | "subprocess",
 * }} EnvEditTarget
 */

const SCOPE_GROUPS = /** @type {const} */ ([
    { origin: "session", label: "Session" },
    { origin: "workspace", label: "Workspace" },
    { origin: "service", label: "Service" },
    { origin: "host", label: "Host environment" },
    { origin: "default", label: "Defaults" },
]);

/** @type {ReadonlyMap<string, readonly string[]>} */
export const CONFIG_ENUM_OPTIONS = new Map(/** @type {readonly (readonly [string, readonly string[]])[]} */ ([
    ["PLURNK_SERVICE_PROPOSALS", ["review", "accept", "reject"]],
    ["PLURNK_SERVICE_GIT_ALLOWED", ["1", "0"]],
    ["PLURNK_SERVICE_GIT_AUTO", ["1", "0"]],
    ["PLURNK_MEMBERS_AUTO_ADD", ["1", "0"]],
    ["PLURNK_SERVICE_FILE_CREATE_SCOPE", ["none", "root", "namespace"]],
    ["PLURNK_SERVICE_MEMBERS_MODEL_SCOPE", ["none", "root", "namespace"]],
    ["PLURNK_SERVICE_EMISSION_HISTORY", ["none", "latest", "all"]],
    ["PLURNK_PROVIDERS_EFFORT", [...EFFORTS]],
    ["PLURNK_SERVICE_IDLE_SCHEDULE_MODE", ["ignore", "horizon", "block"]],
]));

/**
 * {§web-session-commands} {§web-workspace-settings} Extracts effective subprocess environment entries without exposing secret values.
 * @param {unknown} res
 * @param {EnvScope} fallbackOrigin
 */
export function extractEnvEntries(res, fallbackOrigin) {
    if (!isRecord(res)) return [];
    const list = Array.isArray(res.definitions) ? res.definitions : [];
    return list.flatMap((item) => {
        if (!isRecord(item)) return [];
        const alias = typeof item.alias === "string" ? item.alias : "";
        if (!alias) return [];
        /** @type {"session" | "workspace" | "service" | "host"} */
        const origin = item.origin === "session" || item.origin === "workspace" || item.origin === "service" || item.origin === "host"
            ? item.origin
            : fallbackOrigin;
        const state = typeof item.state === "string" ? item.state : "active";
        const source = isRecord(item.provenance) && typeof item.provenance.source === "string" && item.provenance.source.length > 0
            ? item.provenance.source
            : "";
        return [{ alias, origin, state, source }];
    });
}

/**
 * @param {ConfigEntryView} entry
 * @returns {string}
 */
function formatConfigDisplayValue(entry) {
    if (entry.secret) {
        return entry.value ? "••••••••" : "—";
    }
    return entry.value !== "" ? entry.value : "—";
}

/**
 * @param {ConfigEntryView} entry
 * @returns {string}
 */
function formatConfigRowStatus(entry) {
    if (!entry.editable) {
        return entry.origin === "host" ? "locked (host)" : `read-only (${entry.origin})`;
    }
    if (entry.shadows) {
        const shadowedVal = entry.shadows.value === "<redacted>"
            ? "••••••••"
            : (entry.shadows.value || "unset");
        return `active (shadows ${entry.shadows.origin}: ${shadowedVal})`;
    }
    if (entry.origin === "default") return "default";
    if (entry.origin === "host") return "active (host)";
    return "active";
}

/**
 * {§web-session-commands} {§web-workspace-settings} Reconciles a scope-grouped `#command-env` cascade panel in place.
 * @param {Element} panel
 * @param {unknown} res
 * @param {EnvScope} listScope
 * @param {{
 *   readonly configEntries?: ReadonlyMap<string, ConfigEntryView> | null,
 *   readonly filterQuery?: string,
 *   readonly editingTarget?: EnvEditTarget | null,
 * }} [options]
 */
export function populateEnvPanel(panel, res, listScope, {
    configEntries = null,
    filterQuery = "",
    editingTarget = null,
} = {}) {
    const groupsBox = $(panel, "[data-env-groups]");
    if (!groupsBox) throw new Error("Environment panel template is incomplete.");

    const subprocessEntries = extractEnvEntries(res, listScope);

    /**
     * @typedef {{
     *   readonly alias: string,
     *   readonly kind: "config" | "subprocess",
     *   readonly origin: EnvOrigin,
     *   readonly displayValue: string,
     *   readonly rawValue: string,
     *   readonly secret: boolean,
     *   readonly statusText: string,
     *   readonly overridable: boolean,
     *   readonly editableHere: boolean,
     *   readonly resettable: boolean,
     *   readonly removable: boolean,
     *   readonly enabled: boolean,
     * }} UnifiedEnvRow
     */

    /** @type {UnifiedEnvRow[]} */
    const combined = [];

    if (configEntries !== null) {
        for (const entry of configEntries.values()) {
            const origin = entry.origin;
            const atCurrentScope = origin === listScope;
            combined.push({
                alias: entry.key,
                kind: "config",
                origin,
                displayValue: formatConfigDisplayValue(entry),
                rawValue: entry.secret ? "" : entry.value,
                secret: entry.secret,
                statusText: formatConfigRowStatus(entry),
                overridable: !atCurrentScope && entry.editable,
                editableHere: atCurrentScope && entry.editable,
                resettable: atCurrentScope && entry.editable,
                removable: false,
                enabled: true,
            });
        }
    }

    for (const entry of subprocessEntries) {
        if (entry.origin === "host" && configEntries?.has(entry.alias)) {
            continue;
        }
        const atCurrentScope = entry.origin === listScope;
        combined.push({
            alias: entry.alias,
            kind: "subprocess",
            origin: entry.origin,
            displayValue: "••••••••",
            rawValue: "",
            secret: true,
            statusText: entry.source ? `${entry.state} (${entry.source})` : entry.state,
            overridable: !atCurrentScope,
            editableHere: atCurrentScope,
            resettable: false,
            removable: atCurrentScope,
            enabled: entry.state !== "disabled",
        });
    }

    const needle = filterQuery.trim().toLowerCase();
    const filtered = needle
        ? combined.filter((row) =>
            row.alias.toLowerCase().includes(needle)
            || row.displayValue.toLowerCase().includes(needle)
            || row.statusText.toLowerCase().includes(needle)
            || row.origin.toLowerCase().includes(needle))
        : combined;

    const nonEmptyGroups = SCOPE_GROUPS
        .map((group) => ({
            ...group,
            rows: filtered
                .filter((row) => row.origin === group.origin)
                .toSorted((a, b) => a.alias.localeCompare(b.alias)),
        }))
        .filter((group) => group.rows.length > 0);

    $.cloneEach(groupsBox, "#command-env-group", nonEmptyGroups, (groupEl, group) => {
        groupEl.setAttribute("data-env-scope-group", group.origin);
        the(groupEl, {
            "env-group-heading": group.label,
            "env-group-count": `(${group.rows.length})`,
        });
        const tbody = $(groupEl, "[data-env-group-rows]");
        if (!tbody) return;
        $.cloneEach(tbody, "#command-env-row", group.rows, (tr, row) => {
            const isEditing = editingTarget !== null
                && editingTarget.alias === row.alias
                && editingTarget.kind === row.kind;
            const enumChoices = row.kind === "config" ? CONFIG_ENUM_OPTIONS.get(row.alias) : undefined;
            const inputMode = enumChoices !== undefined ? "enum" : "text";
            the(tr, {
                "env-alias": row.alias,
                "env-kind": row.kind,
                "env-origin": row.origin,
                "env-value": row.displayValue,
                "env-status": row.statusText,
                "env-overridable": row.overridable ? "true" : "false",
                "env-editable-here": row.editableHere ? "true" : "false",
                "env-resettable": row.resettable ? "true" : "false",
                "env-removable": row.removable ? "true" : "false",
                "env-enabled": row.enabled ? "true" : "false",
                "env-editing": isEditing ? "true" : "false",
                "env-input-mode": inputMode,
            });
            if (isEditing) {
                const inlineSelect = $(tr, "select[data-env-inline-select]");
                const inlineInput = $(tr, "input[data-env-inline-input]");
                if (enumChoices !== undefined && inlineSelect instanceof HTMLSelectElement) {
                    $.cloneEach(inlineSelect, "#setting-option", enumChoices, (optEl, val) => {
                        the(optEl, { "option-value": val, "option-label": val, "option-disabled": null });
                    });
                    inlineSelect.value = enumChoices.includes(row.rawValue) ? row.rawValue : (enumChoices[0] ?? "");
                } else if (inlineInput instanceof HTMLInputElement) {
                    inlineInput.type = row.secret ? "password" : "text";
                    inlineInput.value = row.rawValue;
                    inlineInput.placeholder = row.secret ? "New value" : "Value";
                }
            }
        });
    });

    the(panel, { "env-count": filtered.length, "env-busy": null });
    return filtered.length;
}
