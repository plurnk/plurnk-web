import { EFFORTS } from "@plurnk/plurnk-contracts";
import { $, $$, on, the } from "on_the_money";
import {
    listConfigEntries,
    listModelProviders,
    setServiceConfig,
    setSessionConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetSessionConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { isImeComposing } from "./ime.js";
import { isRecord } from "./session-translator.js";

/** @typedef {import("./config-actions.js").ConfigEntryView} ConfigEntryView */
/** @typedef {"service" | "workspace" | "session"} EnvScope */
/** @typedef {"session" | "workspace" | "service" | "host" | "default"} EnvOrigin */
/** @typedef {"service-only" | "workspace-only" | "locked"} ConfigReadOnlyReason */
/** @typedef {ConfigEntryView & { readonly readOnlyReason?: ConfigReadOnlyReason }} EnvConfigEntry */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */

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
const CONFIG_ENUM_OPTIONS = new Map(/** @type {readonly (readonly [string, readonly string[]])[]} */ ([
    ["PLURNK_SERVICE_PROPOSALS", ["review", "accept", "reject"]],
    ["PLURNK_SERVICE_GIT_ALLOWED", ["1", "0"]],
    ["PLURNK_MEMBERS_AUTO_ADD", ["1", "0"]],
    ["PLURNK_SERVICE_FILE_CREATE_SCOPE", ["none", "root", "namespace"]],
    ["PLURNK_SERVICE_EMISSION_HISTORY", ["none", "latest", "all"]],
    ["PLURNK_PROVIDERS_EFFORT", [...EFFORTS]],
    ["PLURNK_SERVICE_IDLE_SCHEDULE_MODE", ["ignore", "horizon", "block"]],
]));

/**
 * {§web-session-commands} {§web-workspace-settings} Extracts effective subprocess environment entries without exposing secret values.
 * @param {unknown} res
 * @param {EnvScope} fallbackOrigin
 */
function extractEnvEntries(res, fallbackOrigin) {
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
        const disabledBy = state === "disabled" && typeof item.disabledBy === "string" ? item.disabledBy : "";
        const source = isRecord(item.provenance) && typeof item.provenance.source === "string" && item.provenance.source.length > 0
            ? item.provenance.source
            : "";
        return [{ alias, origin, state, disabledBy, source }];
    });
}

/**
 * @param {EnvConfigEntry} entry
 * @returns {string}
 */
function formatConfigDisplayValue(entry) {
    if (entry.secret) {
        return entry.value ? "••••••••" : "—";
    }
    return entry.value !== "" ? entry.value : "—";
}

/**
 * @param {EnvConfigEntry} entry
 * @returns {string}
 */
function formatConfigRowStatus(entry) {
    if (!entry.editable) {
        if (entry.readOnlyReason === "service-only") {
            if (entry.origin === "host") return "inherited (host · service-only)";
            if (entry.origin === "service") return "inherited (service)";
            return "default (service-only)";
        }
        if (entry.readOnlyReason === "workspace-only") {
            if (entry.origin === "workspace") return "inherited (workspace)";
            if (entry.origin === "service") return "inherited (service · workspace-only)";
            if (entry.origin === "host") return "inherited (host · workspace-only)";
            return "default (workspace-only)";
        }
        if (entry.origin === "host") return "locked (host)";
        if (entry.origin === "default") return "default (read-only)";
        return `read-only (${entry.origin})`;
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
 *   readonly configEntries?: ReadonlyMap<string, EnvConfigEntry> | null,
 *   readonly filterQuery?: string,
 *   readonly showReadOnly?: boolean,
 *   readonly editingTarget?: EnvEditTarget | null,
 *   readonly busy?: boolean,
 * }} [options]
 */
export function populateEnvPanel(panel, res, listScope, {
    configEntries = null,
    filterQuery = "",
    showReadOnly = false,
    editingTarget = null,
    busy = false,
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
     *   readonly readOnly: boolean,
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
            const readOnly = !entry.editable;
            if (readOnly && !atCurrentScope && !showReadOnly) {
                continue;
            }
            combined.push({
                alias: entry.key,
                kind: "config",
                origin,
                displayValue: formatConfigDisplayValue(entry),
                rawValue: entry.secret ? "" : entry.value,
                secret: entry.secret,
                statusText: formatConfigRowStatus(entry),
                readOnly,
                overridable: !atCurrentScope && entry.editable,
                editableHere: atCurrentScope && entry.editable,
                resettable: atCurrentScope && entry.editable,
                removable: false,
                enabled: true,
            });
        }
    }

    for (const entry of subprocessEntries) {
        if (entry.origin === "host" && configEntries?.has(entry.alias) === true) {
            continue;
        }
        const atCurrentScope = entry.origin === listScope;
        const lockedByOuter = entry.disabledBy === "host" || entry.disabledBy === "service" || entry.disabledBy === "workspace";
        const statusText = lockedByOuter
            ? `disabled (${entry.disabledBy})`
            : entry.source
                ? `${entry.state} (${entry.source})`
                : entry.state;
        combined.push({
            alias: entry.alias,
            kind: "subprocess",
            origin: entry.origin,
            displayValue: "••••••••",
            rawValue: "",
            secret: true,
            statusText,
            readOnly: lockedByOuter,
            overridable: !lockedByOuter && !atCurrentScope,
            editableHere: !lockedByOuter && atCurrentScope,
            resettable: false,
            removable: !lockedByOuter && atCurrentScope,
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
        const list = $(groupEl, "[data-env-group-rows]");
        if (!list) return;
        $.cloneEach(list, "#command-env-row", group.rows, (item, row) => {
            const isEditing = editingTarget !== null
                && editingTarget.alias === row.alias
                && editingTarget.kind === row.kind;
            const enumChoices = row.kind === "config" ? CONFIG_ENUM_OPTIONS.get(row.alias) : undefined;
            const inputMode = enumChoices !== undefined ? "enum" : "text";
            const badgeTone = row.readOnly || !row.enabled || row.origin === "default"
                ? "muted"
                : row.statusText.startsWith("active")
                    ? "ok"
                    : "muted";
            the(item, {
                "env-alias": row.alias,
                "env-kind": row.kind,
                "env-origin": row.origin,
                "env-readonly": row.readOnly,
                "env-value": row.displayValue,
                "env-status": row.statusText,
                "env-status-title": row.statusText,
                "env-badge": badgeTone,
                "env-overridable": row.overridable,
                "env-editable-here": row.editableHere,
                "env-resettable": row.resettable,
                "env-removable": row.removable,
                "env-enabled": row.enabled,
                "env-can-enable": row.kind === "subprocess" && !row.enabled && !row.readOnly,
                "env-can-disable": row.kind === "subprocess" && row.enabled,
                "env-editing": isEditing,
                "env-input-mode": inputMode,
                "env-is-enum": enumChoices !== undefined,
            });
            if (isEditing) {
                const inlineSelect = $(item, "select[data-env-inline-select]");
                const inlineInput = $(item, "input[data-env-inline-input]");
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

    the(panel, {
        "env-count": filtered.length,
        "env-empty": filtered.length === 0,
        "env-busy": busy,
    });
    return filtered.length;
}

/**
 * {§web-workspace-settings} Mount the `#env` (`Environment`) section controller inside `#workspace-settings`.
 *
 * @param {HTMLElement} article
 * @param {{
 *   readonly envPanel: Element | null,
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getScope: () => EnvScope,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly isBusy: () => boolean,
 *   readonly onRefreshEnv: () => Promise<void>,
 * }} host
 */
export function mountEnvSectionController(article, {
    envPanel,
    getContext,
    getScope,
    invoke,
    runMutation,
    isBusy,
    onRefreshEnv,
}) {
    /** @type {AbortController | null} */
    let envLookup = null;
    /** @type {unknown} */
    let lastEnvRes = null;
    /** @type {ReadonlyMap<string, EnvConfigEntry> | null} */
    let lastEnvConfigEntries = null;
    /** @type {ReadonlySet<string>} */
    let lastEditableConfigKeys = new Set();
    /** @type {ReadonlySet<string>} */
    let lastConfigAllowlist = new Set();
    /** @type {ReadonlySet<string>} */
    let lastProviderCredentialKeys = new Set();
    let envFilterQuery = "";
    let showReadOnlyEnv = false;
    /** @type {EnvScope | null} */
    let loadedReadOnlyScope = null;
    /** @type {EnvEditTarget | null} */
    let editingEnvTarget = null;
    let envSetSecretManual = false;

    /**
     * @param {string} trimmed
     * @param {EnvScope} targetScope
     * @returns {boolean}
     */
    function isConfigVariableWrite(trimmed, targetScope) {
        if (!trimmed) return false;
        return trimmed.startsWith("PLURNK_")
            || trimmed.startsWith("OTEL_")
            || lastConfigAllowlist.has(trimmed)
            || lastEditableConfigKeys.has(trimmed)
            || ((targetScope === "service" || targetScope === "workspace") && lastProviderCredentialKeys.has(trimmed));
    }

    /**
     * Synchronize the explicit `Secret (encrypted)` checkbox and `value` input masking on `form[data-env-set-form]`.
     * @param {HTMLFormElement} form
     */
    function syncEnvSetSecretControl(form) {
        const aliasInput = $(form, 'input[name="alias"]');
        const valueInput = $(form, 'input[name="value"]');
        const secretBox = $(form, "input[data-env-set-secret]");
        if (!(aliasInput instanceof HTMLInputElement) || !(valueInput instanceof HTMLInputElement)) return;
        const trimmed = aliasInput.value.trim();
        if (!trimmed) {
            if (secretBox instanceof HTMLInputElement) {
                secretBox.disabled = false;
                if (!envSetSecretManual) secretBox.checked = true;
            }
            valueInput.type = secretBox instanceof HTMLInputElement && !secretBox.checked ? "text" : "password";
            return;
        }
        const targetScope = getScope();
        const isConfigWrite = isConfigVariableWrite(trimmed, targetScope);
        if (!isConfigWrite) {
            if (secretBox instanceof HTMLInputElement) {
                secretBox.checked = true;
                secretBox.disabled = true;
            }
            valueInput.type = "password";
            return;
        }
        const knownEntry = lastEnvConfigEntries?.get(trimmed);
        const fixedNonSecretKnob = trimmed.startsWith("PLURNK_SERVICE_") || trimmed === "PLURNK_MEMBERS_AUTO_ADD";
        if (targetScope === "session" || fixedNonSecretKnob || knownEntry?.secret === true) {
            const forcedSecret = knownEntry?.secret === true;
            if (secretBox instanceof HTMLInputElement) {
                secretBox.checked = forcedSecret;
                secretBox.disabled = true;
            }
            valueInput.type = forcedSecret ? "password" : "text";
            return;
        }
        const defaultSecret = knownEntry !== undefined
            ? knownEntry.secret
            : !((trimmed.startsWith("PLURNK_") || trimmed.startsWith("OTEL_"))
                && !trimmed.includes("_SECRET")
                && !trimmed.includes("_TOKEN")
                && !trimmed.endsWith("_KEY")
                && !trimmed.endsWith("_BEARER")
                && !trimmed.includes("HEADERS"));
        if (secretBox instanceof HTMLInputElement) {
            secretBox.disabled = false;
            if (!envSetSecretManual) {
                secretBox.checked = defaultSecret;
            }
            valueInput.type = secretBox.checked ? "password" : "text";
        } else {
            valueInput.type = defaultSecret ? "password" : "text";
        }
    }

    /** @param {Element} form */
    function collapseDisclosure(form) {
        const disclosure = form.closest("details[data-family-disclosure]");
        if (disclosure instanceof HTMLDetailsElement) {
            disclosure.open = false;
        }
    }

    /** @param {boolean} [focusEditor] */
    function rerenderEnvPanel(focusEditor = false) {
        if (!envPanel) return;
        const scope = getScope();
        const count = populateEnvPanel(envPanel, lastEnvRes, scope, {
            configEntries: lastEnvConfigEntries,
            filterQuery: envFilterQuery,
            showReadOnly: showReadOnlyEnv,
            editingTarget: editingEnvTarget,
            busy: isBusy(),
        });
        const envSection = $(article, '[data-settings-panel="env"]');
        if (envSection instanceof HTMLElement) {
            const emptyMsg = envFilterQuery.trim()
                ? "No matching environment variables."
                : !showReadOnlyEnv
                    ? "No editable overrides at this scope."
                    : "No environment variables configured at this scope.";
            the(envSection, {
                "env-empty": count === 0,
                "env-empty-message": emptyMsg,
            });
        }
        if (focusEditor && editingEnvTarget !== null) {
            for (const rowEl of $$(envPanel, 'li[data-env-editing="true"]')) {
                if (!(rowEl instanceof HTMLElement)) continue;
                const control = rowEl.dataset.envInputMode === "enum"
                    ? $(rowEl, "select[data-env-inline-select]")
                    : $(rowEl, "input[data-env-inline-input]");
                if (control instanceof HTMLElement) control.focus();
                break;
            }
        }
    }

    /**
     * @param {EnvScope} scope
     * @param {AbortSignal} signal
     */
    async function fetchAllEnvDefinitions(scope, signal) {
        /** @type {unknown[]} */
        const definitions = [];
        let offset = 0;
        /** @type {Record<string, unknown> | null} */
        let firstPage = null;
        for (let page = 0; page < 25; page += 1) {
            const raw = await invoke(
                `${scope}.env.list`,
                { limit: 100, ...(offset > 0 ? { offset } : {}) },
                { requireSession: scope === "session", signal },
            );
            if (!isRecord(raw)) return raw;
            if (firstPage === null) firstPage = raw;
            if (Array.isArray(raw.definitions)) {
                definitions.push(...raw.definitions);
            }
            const nextOffset = typeof raw.nextOffset === "number" && raw.nextOffset > offset ? raw.nextOffset : undefined;
            if (nextOffset === undefined) break;
            offset = nextOffset;
        }
        return firstPage ? { ...firstPage, definitions } : { definitions };
    }

    async function loadEnvSection() {
        const scope = getScope();
        const ctx = getContext();
        const includeReadOnly = showReadOnlyEnv;
        envLookup?.abort();
        const req = envLookup = new AbortController();
        try {
            /** @type {import("./config-actions.js").Action} */
            const callCfg = (kind, params = {}, sig = req.signal) =>
                invoke(kind, params, { signal: sig });
            /** @type {import("./config-actions.js").Action} */
            const callSessionCfg = (kind, params = {}, sig = req.signal) =>
                invoke(kind, params, { requireSession: true, signal: sig });

            const [res, svcCfg, wsCfg, sessCfg, providers] = await Promise.all([
                fetchAllEnvDefinitions(scope, req.signal),
                scope === "service" || includeReadOnly
                    ? listConfigEntries(callCfg, "service", req.signal)
                    : Promise.resolve(null),
                (scope === "workspace" || (scope === "session" && includeReadOnly)) && ctx.workspaceId > 0
                    ? listConfigEntries(callCfg, "workspace", req.signal)
                    : Promise.resolve(null),
                scope === "session" && ctx.sessionName !== null && ctx.workspaceId > 0
                    ? listConfigEntries(callSessionCfg, "session", req.signal)
                    : Promise.resolve(null),
                scope === "service" || (scope === "workspace" && ctx.workspaceId > 0)
                    ? listModelProviders(callCfg, req.signal, scope === "workspace" ? { workspaceId: ctx.workspaceId } : {})
                    : Promise.resolve(null),
            ]);
            if (req.signal.aborted || ctx.signal.aborted) return;

            /** @type {Map<string, EnvConfigEntry> | null} */
            let mergedCfg = null;
            /** @type {Set<string>} */
            const editableKeys = new Set();
            const activeCfg = scope === "session" ? sessCfg : scope === "workspace" ? wsCfg : svcCfg;
            /** @type {Set<string>} */
            const allowlist = new Set(activeCfg?.allowlist ?? []);

            if (scope === "service") {
                if (svcCfg !== null) {
                    mergedCfg = new Map();
                    for (const [key, entry] of svcCfg) {
                        mergedCfg.set(key, entry.editable ? entry : { ...entry, readOnlyReason: "locked" });
                        if (entry.editable) editableKeys.add(key);
                    }
                }
            } else if (scope === "workspace") {
                if (svcCfg !== null || wsCfg !== null) {
                    mergedCfg = new Map();
                    for (const [key, entry] of svcCfg ?? []) {
                        mergedCfg.set(key, {
                            ...entry,
                            editable: false,
                            readOnlyReason: entry.editable ? "service-only" : "locked",
                        });
                    }
                    for (const [key, entry] of wsCfg ?? []) {
                        mergedCfg.set(key, entry.editable ? entry : { ...entry, readOnlyReason: "locked" });
                        if (entry.editable) editableKeys.add(key);
                    }
                }
            } else if (svcCfg !== null || wsCfg !== null || sessCfg !== null) {
                mergedCfg = new Map();
                for (const [key, entry] of svcCfg ?? []) {
                    mergedCfg.set(key, {
                        ...entry,
                        editable: false,
                        readOnlyReason: entry.editable ? "service-only" : "locked",
                    });
                }
                for (const [key, entry] of wsCfg ?? []) {
                    mergedCfg.set(key, {
                        ...entry,
                        editable: false,
                        readOnlyReason: entry.editable ? "workspace-only" : "locked",
                    });
                }
                for (const [key, entry] of sessCfg ?? []) {
                    mergedCfg.set(key, entry.editable ? entry : { ...entry, readOnlyReason: "locked" });
                    if (entry.editable) editableKeys.add(key);
                }
            }

            /** @type {Set<string>} */
            const credKeys = new Set();
            if (Array.isArray(providers)) {
                for (const provider of providers) {
                    for (const ck of provider.credentialKeys) {
                        if (ck.editable) credKeys.add(ck.key);
                    }
                    if (provider.baseUrlKey?.editable) credKeys.add(provider.baseUrlKey.key);
                }
            }

            lastEnvRes = res;
            lastEnvConfigEntries = mergedCfg;
            lastEditableConfigKeys = editableKeys;
            lastConfigAllowlist = allowlist;
            lastProviderCredentialKeys = credKeys;
            loadedReadOnlyScope = includeReadOnly || scope === "service" ? scope : null;
            rerenderEnvPanel(false);
            const envSectionEl = $(article, '[data-settings-panel="env"]');
            if (envSectionEl instanceof HTMLElement) envSectionEl.dataset.panelScope = scope;
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) return;
            throw error;
        }
    }

    const offs = [
        on(article, "input", "input[data-env-filter]", (_event, input) => {
            if (!(input instanceof HTMLInputElement)) return;
            envFilterQuery = input.value;
            rerenderEnvPanel(false);
        }),
        on(article, "change", "input[data-env-show-readonly]", (_event, checkbox) => {
            if (!(checkbox instanceof HTMLInputElement)) return;
            showReadOnlyEnv = checkbox.checked;
            const scope = getScope();
            if (showReadOnlyEnv && scope !== "service" && loadedReadOnlyScope !== scope) {
                void onRefreshEnv();
                return;
            }
            rerenderEnvPanel(false);
        }),
        on(article, "click", "[data-env-inline-cancel]", () => {
            editingEnvTarget = null;
            rerenderEnvPanel(false);
        }),
        on(article, "keydown", "[data-env-inline-form]", (event) => {
            if (event instanceof KeyboardEvent && !isImeComposing(event) && event.key === "Escape") {
                event.preventDefault();
                editingEnvTarget = null;
                rerenderEnvPanel(false);
            }
        }),
        on(article, "submit", "[data-env-row-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || !envPanel) return;
            const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
            const operation = submitter?.value ?? "";
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const kind = data.get("kind") === "config" ? "config" : "subprocess";
            if (!alias) return;

            if (operation === "override" || operation === "edit") {
                editingEnvTarget = { alias, kind };
                rerenderEnvPanel(true);
                return;
            }

            const listScope = getScope();
            if (operation === "reset" && kind === "config") {
                void runMutation(async () => {
                    const callTarget = (/** @type {string} */ action, /** @type {Record<string, unknown>} */ params = {}) =>
                        invoke(action, params, { requireSession: listScope === "session" });
                    const unsetFn = listScope === "session"
                        ? unsetSessionConfig
                        : listScope === "workspace"
                            ? unsetWorkspaceConfig
                            : unsetServiceConfig;
                    await unsetFn(callTarget, alias);
                    if (editingEnvTarget?.alias === alias && editingEnvTarget.kind === "config") {
                        editingEnvTarget = null;
                    }
                    await loadEnvSection();
                    return `${alias}  reset`;
                });
                return;
            }

            if (operation !== "enable" && operation !== "disable" && operation !== "remove") return;
            void runMutation(async () => {
                await invoke(`${listScope}.env.${operation}`, { alias }, {
                    requireSession: listScope === "session",
                });
                if (editingEnvTarget?.alias === alias && editingEnvTarget.kind === "subprocess") {
                    editingEnvTarget = null;
                }
                await loadEnvSection();
                const verbLabel = operation === "remove" ? "unset" : `${operation}d`;
                return `${alias}  ${verbLabel}`;
            });
        }),
        on(article, "submit", "[data-env-inline-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || !envPanel || isBusy()) return;
            const rowEl = form.closest("[data-env-alias]");
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const kind = data.get("kind") === "config" ? "config" : "subprocess";
            if (!alias) return;
            const isEnum = rowEl instanceof HTMLElement && rowEl.dataset.envInputMode === "enum";
            const value = isEnum
                ? String(data.get("enumValue") ?? "").trim()
                : String(data.get("value") ?? "");
            const targetScope = getScope();
            void runMutation(async () => {
                if (kind === "config") {
                    const callTarget = (/** @type {string} */ action, /** @type {Record<string, unknown>} */ params = {}) =>
                        invoke(action, params, { requireSession: targetScope === "session" });
                    const setFn = targetScope === "session"
                        ? setSessionConfig
                        : targetScope === "workspace"
                            ? setWorkspaceConfig
                            : setServiceConfig;
                    await setFn(callTarget, alias, value.trim());
                    editingEnvTarget = null;
                    await loadEnvSection();
                    const isSecret = lastEnvConfigEntries?.get(alias)?.secret === true;
                    return isSecret ? `${alias}  saved` : `${alias}: ${value.trim()}.`;
                }
                await invoke(`${targetScope}.env.replace`, { alias, value }, {
                    requireSession: targetScope === "session",
                });
                editingEnvTarget = null;
                await loadEnvSection();
                return `${alias}  active`;
            });
        }),
        on(article, "submit", "[data-env-set-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || !envPanel) return;
            const aliasInput = $(form, 'input[name="alias"]');
            const valueInput = $(form, 'input[name="value"]');
            if (!(aliasInput instanceof HTMLInputElement) || !(valueInput instanceof HTMLInputElement)) return;
            const alias = aliasInput.value.trim();
            if (!alias) {
                aliasInput.setCustomValidity("Enter a variable name.");
                aliasInput.reportValidity();
                return;
            }
            const value = valueInput.value;
            const targetScope = getScope();
            const isConfigWrite = isConfigVariableWrite(alias, targetScope);
            const secretBox = $(form, "input[data-env-set-secret]");
            const secretOption = secretBox instanceof HTMLInputElement && !secretBox.disabled
                ? { secret: secretBox.checked }
                : undefined;
            void runMutation(async () => {
                if (isConfigWrite) {
                    const callTarget = (/** @type {string} */ action, /** @type {Record<string, unknown>} */ params = {}) =>
                        invoke(action, params, { requireSession: targetScope === "session" });
                    if (targetScope === "session") {
                        await setSessionConfig(callTarget, alias, value.trim());
                    } else if (targetScope === "workspace") {
                        await setWorkspaceConfig(callTarget, alias, value.trim(), secretOption);
                    } else {
                        await setServiceConfig(callTarget, alias, value.trim(), secretOption);
                    }
                } else {
                    await invoke(`${targetScope}.env.replace`, { alias, value }, {
                        requireSession: targetScope === "session",
                    });
                }
                await loadEnvSection();
                aliasInput.value = "";
                valueInput.value = "";
                envSetSecretManual = false;
                syncEnvSetSecretControl(form);
                collapseDisclosure(form);
                return `${alias}  active`;
            });
        }),
        on(article, "input", '[data-env-set-form] input[name="alias"]', (_event, target) => {
            if (!(target instanceof HTMLInputElement)) return;
            target.setCustomValidity("");
            if (!target.value.trim()) {
                envSetSecretManual = false;
            }
            const form = target.closest("form[data-env-set-form]");
            if (form instanceof HTMLFormElement) {
                syncEnvSetSecretControl(form);
            }
        }),
        on(article, "change", "[data-env-set-form] input[data-env-set-secret]", (_event, checkbox) => {
            if (!(checkbox instanceof HTMLInputElement)) return;
            envSetSecretManual = true;
            const form = checkbox.closest("form[data-env-set-form]");
            const valueInput = form ? $(form, 'input[name="value"]') : null;
            if (valueInput instanceof HTMLInputElement) {
                valueInput.type = checkbox.checked ? "password" : "text";
            }
        }),
    ];

    return {
        loadEnvSection,
        dispose() {
            envLookup?.abort();
            for (const off of offs) off();
        },
    };
}
