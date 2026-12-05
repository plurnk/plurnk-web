import { $, on, the } from "on_the_money";
import { EFFORTS } from "@plurnk/plurnk-contracts";
import { attachModelCombobox } from "./combobox.js";
import {
    formatConfigOrigin,
    setServiceConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { createModelEffortSync } from "./effort-select.js";
import {
    modelLabel,
    readSessionConfigOptions,
    sessionConfigOption,
    sessionEffort,
    sessionModel,
} from "./session-models.js";
import { isRecord } from "./session-translator.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */
/** @typedef {import("./config-actions.js").ConfigEntryView} ConfigEntryView */
/** @typedef {import("./session-models.js").ModelCatalogSort} ModelCatalogSort */

const VALID_SORTS = new Set(["selector", "cost-asc", "cost-desc", "context-desc"]);

export const MODEL_DEFAULT_KEYS = /** @type {const} */ ([
    { key: "PLURNK_MODEL", field: "model", label: "Default model" },
    { key: "PLURNK_PROVIDERS_EFFORT", field: "effort", label: "Reasoning effort" },
    { key: "PLURNK_MODEL_CHILD", field: "childModel", label: "Child model" },
]);

/**
 * Parse a non-negative USD/1M price input field into a number or `undefined` when blank/invalid.
 * @param {string} raw
 * @returns {number | undefined}
 */
export function parsePriceBound(raw) {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    const value = Number(trimmed);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * @param {string} raw
 * @returns {ModelCatalogSort}
 */
export function parseCatalogSort(raw) {
    return VALID_SORTS.has(raw) ? /** @type {ModelCatalogSort} */ (raw) : "selector";
}

/**
 * @param {SettingsScope} scope
 */
export function rowActionLabelsForScope(scope) {
    if (scope === "session") {
        return { primary: "Use in session", child: "Use as child" };
    }
    if (scope === "workspace") {
        return { primary: "Use for workspace", child: "Use as child" };
    }
    return { primary: "Set default", child: "Set as child" };
}

/**
 * {§web-workspace-settings} Mount the session model form and service/workspace defaults form inside `#models`.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getScope: () => SettingsScope,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly modelSearchCache: ReturnType<typeof import("./session-models.js").createModelSearchCache>,
 *   readonly onRefreshModels: () => Promise<void>,
 * }} host
 */
export function mountModelsFormsController(article, {
    getContext,
    getScope,
    invoke,
    runMutation,
    modelSearchCache,
    onRefreshModels,
}) {
    /** @type {{ model: string, effort: string, childModel: string }} */
    let currentSessionModelValues = { model: "", effort: "", childModel: "inherit" };
    let lastSelectedComboboxModel = "";
    let lastSelectedDefaultModel = "";
    let hasPersistedSessionModel = false;
    let hasHydratedDefaultsForm = false;
    let hasHydratedSessionForm = false;
    /** @type {ReadonlyMap<string, ConfigEntryView> | null} */
    let currentDefaultsEntries = null;

    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsSessionCombobox = null;
    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsSessionChildCombobox = null;
    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsDefaultCombobox = null;
    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsDefaultChildCombobox = null;

    const sessionEffortSync = createModelEffortSync({
        getSelect: () => {
            const el = $(article, '[data-models-session-form] select[name="effort"]');
            return el instanceof HTMLSelectElement ? el : null;
        },
        getCache: () => modelSearchCache,
        getSelectedModel: () => modelsSessionCombobox?.getValue() ?? "",
        getSignal: () => getContext().signal,
    });

    const defaultEffortSync = createModelEffortSync({
        getSelect: () => {
            const el = $(article, '[data-models-defaults-form] select[name="effort"]');
            return el instanceof HTMLSelectElement ? el : null;
        },
        getCache: () => modelSearchCache,
        getSelectedModel: () => modelsDefaultCombobox?.getValue() ?? "",
        getSignal: () => getContext().signal,
        optionalLabel: "Unspecified (model default)",
        fallbackEfforts: EFFORTS,
    });

    const modelsSessionBox = $(article, '[data-models-session-form] [data-model-combobox="modelsSessionModel"]');
    if (modelsSessionBox instanceof HTMLElement) {
        modelsSessionCombobox = attachModelCombobox(modelsSessionBox, {
            getCache: () => modelSearchCache,
            signal: getContext().signal,
            onSelect: (selector, choice) => {
                const effortField = $(article, '[data-models-session-form] select[name="effort"]');
                if (effortField instanceof HTMLSelectElement) {
                    const preferred = selector === lastSelectedComboboxModel ? effortField.value : "";
                    lastSelectedComboboxModel = selector;
                    sessionEffortSync.sync(selector, preferred, choice?.efforts, choice?.defaultEffort);
                }
            },
        });
    }

    const modelsSessionChildBox = $(article, '[data-models-session-form] [data-model-combobox="modelsSessionChild"]');
    if (modelsSessionChildBox instanceof HTMLElement) {
        modelsSessionChildCombobox = attachModelCombobox(modelsSessionChildBox, {
            getCache: () => modelSearchCache,
            includeInherit: true,
            signal: getContext().signal,
        });
    }

    const modelsDefaultBox = $(article, '[data-models-defaults-form] [data-model-combobox="modelsDefaultModel"]');
    if (modelsDefaultBox instanceof HTMLElement) {
        modelsDefaultCombobox = attachModelCombobox(modelsDefaultBox, {
            getCache: () => modelSearchCache,
            signal: getContext().signal,
            onSelect: (selector, choice) => {
                const effortField = $(article, '[data-models-defaults-form] select[name="effort"]');
                if (effortField instanceof HTMLSelectElement) {
                    const preferred = selector === lastSelectedDefaultModel ? effortField.value : "";
                    lastSelectedDefaultModel = selector;
                    defaultEffortSync.sync(selector, preferred, choice?.efforts, choice?.defaultEffort);
                }
            },
        });
    }

    const modelsDefaultChildBox = $(article, '[data-models-defaults-form] [data-model-combobox="modelsDefaultChild"]');
    if (modelsDefaultChildBox instanceof HTMLElement) {
        modelsDefaultChildCombobox = attachModelCombobox(modelsDefaultChildBox, {
            getCache: () => modelSearchCache,
            signal: getContext().signal,
        });
    }

    defaultEffortSync.sync("", "");

    function hideDefaultsForm() {
        const defaultsForm = $(article, "form[data-models-defaults-form]");
        if (defaultsForm instanceof HTMLElement) defaultsForm.hidden = true;
        hasHydratedDefaultsForm = false;
        currentDefaultsEntries = null;
    }

    /**
     * @param {"service" | "workspace"} scope
     * @param {ReadonlyMap<string, ConfigEntryView> | null} entries
     * @param {{ readonly preserveActiveEdit?: boolean }} [options]
     */
    function renderModelsDefaultsForm(scope, entries, { preserveActiveEdit = false } = {}) {
        currentDefaultsEntries = entries;
        const form = $(article, "form[data-models-defaults-form]");
        if (!(form instanceof HTMLFormElement) || !modelsDefaultCombobox || !modelsDefaultChildCombobox) return;
        if (entries === null) {
            form.hidden = true;
            hasHydratedDefaultsForm = false;
            return;
        }
        const modelEntry = entries.get("PLURNK_MODEL");
        const effortEntry = entries.get("PLURNK_PROVIDERS_EFFORT");
        const childEntry = entries.get("PLURNK_MODEL_CHILD");

        const modelVal = modelEntry?.value ?? "";
        const effortVal = effortEntry?.value ?? "";
        const childVal = childEntry?.value ?? "";

        const editingInsideForm = preserveActiveEdit
            && hasHydratedDefaultsForm
            && (
                modelsDefaultCombobox.isOpen()
                || modelsDefaultChildCombobox.isOpen()
                || (typeof document !== "undefined" && document.activeElement instanceof Node && form.contains(document.activeElement))
            );
        if (!editingInsideForm) {
            lastSelectedDefaultModel = modelVal;
            modelsDefaultCombobox.setValue(modelVal);
            defaultEffortSync.sync(modelVal, effortVal);
            modelsDefaultChildCombobox.setValue(childVal);
            hasHydratedDefaultsForm = true;
        }

        const modelInput = $(form, 'input[name="model"]');
        const effortSelect = $(form, 'select[name="effort"]');
        const childInput = $(form, 'input[name="childModel"]');
        const resetBtn = $(form, "[data-models-defaults-reset]");
        const saveBtn = $(form, "[data-models-defaults-save]");

        if (modelInput instanceof HTMLInputElement) modelInput.disabled = modelEntry ? !modelEntry.editable : false;
        if (effortSelect instanceof HTMLSelectElement && effortEntry && !effortEntry.editable) {
            effortSelect.disabled = true;
        }
        if (childInput instanceof HTMLInputElement) childInput.disabled = childEntry ? !childEntry.editable : false;

        const anyEditable = MODEL_DEFAULT_KEYS.some(({ key }) => entries.get(key)?.editable !== false);
        const anyScopedOverride = MODEL_DEFAULT_KEYS.some(({ key }) => {
            const entry = entries.get(key);
            return entry?.origin === scope && entry.editable;
        });

        if (resetBtn instanceof HTMLButtonElement) {
            resetBtn.hidden = !anyScopedOverride;
            resetBtn.disabled = !anyScopedOverride;
        }
        if (saveBtn instanceof HTMLButtonElement) {
            saveBtn.disabled = !anyEditable;
        }

        the(form, {
            "models-defaults-heading": scope === "workspace" ? "Workspace model defaults" : "Service model defaults",
            "models-defaults-save-label": scope === "workspace" ? "Save workspace defaults" : "Save service defaults",
            "models-defaults-reset-label": scope === "workspace" ? "Reset to inherited" : "Reset overrides",
            "origin-default-model": formatConfigOrigin(modelEntry, scope),
            "origin-default-effort": formatConfigOrigin(effortEntry, scope),
            "origin-default-child": formatConfigOrigin(childEntry, scope),
        });
        form.hidden = false;
    }

    /**
     * @param {SettingsScope} activeScope
     * @param {unknown} sessionRes
     * @param {readonly import("./session-models.js").ModelAliasEntry[]} aliases
     * @param {{ readonly preserveActiveEdit?: boolean }} [options]
     */
    function renderModelsSessionForm(activeScope, sessionRes, aliases, { preserveActiveEdit = false } = {}) {
        const form = $(article, "form[data-models-session-form]");
        if (!(form instanceof HTMLFormElement) || !modelsSessionCombobox || !modelsSessionChildCombobox) return;
        if (activeScope !== "session" || getContext().sessionName === null || !isRecord(sessionRes) || !Array.isArray(sessionRes.configOptions)) {
            form.hidden = true;
            hasHydratedSessionForm = false;
            return;
        }
        const parsed = readSessionConfigOptions(sessionRes.configOptions);
        const thoughtSupported = parsed.thoughtLevel?.options.map((entry) => entry.value).filter(Boolean) ?? [];
        const currentModel = typeof parsed.model?.currentValue === "string" && parsed.model.currentValue && parsed.model.currentValue !== "none"
            ? parsed.model.currentValue
            : "";
        if (currentModel && thoughtSupported.length > 0) {
            modelSearchCache.seedEfforts(currentModel, thoughtSupported);
        }
        const plurnkMeta = isRecord(sessionRes._meta) && isRecord(sessionRes._meta.plurnk) ? sessionRes._meta.plurnk : null;
        const metaStatus = isRecord(plurnkMeta?.status) ? plurnkMeta.status : null;
        hasPersistedSessionModel = metaStatus !== null && Object.hasOwn(metaStatus, "model")
            ? metaStatus.model !== null
            : Boolean(currentModel);

        const resolvedModel = currentModel || (aliases.find((a) => a.active)?.alias ?? aliases[0]?.alias ?? "");
        const currentEffort = typeof parsed.thoughtLevel?.currentValue === "string" ? parsed.thoughtLevel.currentValue : "";
        const currentChild = typeof parsed.child?.currentValue === "string" && parsed.child.currentValue
            ? parsed.child.currentValue
            : "inherit";

        const editingInsideForm = preserveActiveEdit
            && hasHydratedSessionForm
            && (
                modelsSessionCombobox.isOpen()
                || modelsSessionChildCombobox.isOpen()
                || (typeof document !== "undefined" && document.activeElement instanceof Node && form.contains(document.activeElement))
            );
        if (!editingInsideForm) {
            lastSelectedComboboxModel = resolvedModel;
            modelsSessionCombobox.setValue(resolvedModel);
            const resolvedEffort = sessionEffortSync.sync(resolvedModel, currentEffort);
            modelsSessionChildCombobox.setValue(currentChild);
            currentSessionModelValues = {
                model: resolvedModel,
                effort: resolvedEffort,
                childModel: currentChild,
            };
            hasHydratedSessionForm = true;
        } else {
            currentSessionModelValues = {
                model: resolvedModel,
                effort: currentEffort || currentSessionModelValues.effort,
                childModel: currentChild,
            };
        }
        form.hidden = false;
    }

    /**
     * Apply a one-click primary or child model selection across `service`, `workspace`, or `session` scope.
     * @param {SettingsScope} scope
     * @param {string} operation
     * @param {string} selector
     */
    async function applyScopedModelSelector(scope, operation, selector) {
        const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
        if (scope === "service") {
            const key = operation === "child" ? "PLURNK_MODEL_CHILD" : "PLURNK_MODEL";
            await setServiceConfig(callTarget, key, selector);
            modelSearchCache.invalidate();
            await onRefreshModels();
            return operation === "child" ? `Service child model: ${selector}.` : `Default model: ${selector}.`;
        }
        if (scope === "workspace") {
            const key = operation === "child" ? "PLURNK_MODEL_CHILD" : "PLURNK_MODEL";
            await setWorkspaceConfig(callTarget, key, selector);
            modelSearchCache.invalidate();
            await onRefreshModels();
            return operation === "child" ? `Workspace child model: ${selector}.` : `Workspace model: ${selector}.`;
        }
        const callSession = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) =>
            invoke(kind, params, { requireSession: true });
        if (operation === "child") {
            const { currentValue } = await sessionConfigOption(callSession, "child", selector);
            await onRefreshModels();
            return `Child model: ${currentValue || selector}.`;
        }
        const route = await sessionModel(callSession, selector);
        await onRefreshModels();
        return `Model: ${modelLabel(route)}${route?.effort ? ` (${route.effort})` : ""}.`;
    }

    on(article, "submit", "[data-models-session-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        modelsSessionCombobox?.close();
        modelsSessionChildCombobox?.close();
        const data = new FormData(form);
        const selectedModel = String(data.get("model") ?? "").trim();
        const selectedEffort = String(data.get("effort") ?? "").trim();
        const selectedChild = String(data.get("childModel") ?? "inherit").trim() || "inherit";
        void runMutation(async () => {
            const callSession = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) =>
                invoke(kind, params, { requireSession: true });
            /** @type {string[]} */
            const summaries = [];
            const modelChanged = Boolean(
                selectedModel
                && selectedModel !== "none"
                && (selectedModel !== currentSessionModelValues.model || !hasPersistedSessionModel),
            );
            const effortChanged = Boolean(selectedEffort && selectedEffort !== currentSessionModelValues.effort);
            if (modelChanged) {
                const route = await sessionModel(callSession, selectedModel, selectedEffort || undefined);
                summaries.push(`Model: ${modelLabel(route)}${route?.effort ? ` (${route.effort})` : ""}`);
            } else if (effortChanged) {
                const effRes = await sessionEffort(callSession, selectedEffort);
                summaries.push(`Effort: ${effRes.effort ?? selectedEffort}`);
            }
            if (selectedChild !== currentSessionModelValues.childModel) {
                const { currentValue } = await sessionConfigOption(callSession, "child", selectedChild);
                summaries.push(`Child model: ${currentValue || selectedChild}`);
            }
            await onRefreshModels();
            return summaries.length > 0 ? `${summaries.join(" · ")}.` : "Session model unchanged.";
        });
    });

    on(article, "submit", "[data-models-defaults-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || currentDefaultsEntries === null) return;
        modelsDefaultCombobox?.close();
        modelsDefaultChildCombobox?.close();
        const scope = getScope() === "workspace" ? "workspace" : "service";
        const data = new FormData(form);
        const entries = currentDefaultsEntries;
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            const setFn = scope === "workspace" ? setWorkspaceConfig : setServiceConfig;
            const unsetFn = scope === "workspace" ? unsetWorkspaceConfig : unsetServiceConfig;
            /** @type {string[]} */
            const summaries = [];
            for (const { key, field, label } of MODEL_DEFAULT_KEYS) {
                const entry = entries.get(key);
                if (entry && !entry.editable) continue;
                const nextVal = String(data.get(field) ?? "").trim();
                const prevVal = entry?.value ?? "";
                if (nextVal === "" || nextVal === "inherit") {
                    if (entry?.origin === scope) {
                        await unsetFn(callTarget, key);
                        summaries.push(`Cleared ${label.toLowerCase()}`);
                    }
                    continue;
                }
                if (nextVal !== prevVal) {
                    await setFn(callTarget, key, nextVal);
                    summaries.push(`${label}: ${nextVal}`);
                }
            }
            modelSearchCache.invalidate();
            await onRefreshModels();
            return summaries.length > 0 ? `${summaries.join(" · ")}.` : "Defaults unchanged.";
        });
    });

    on(article, "click", "[data-models-defaults-reset]", () => {
        if (currentDefaultsEntries === null) return;
        const scope = getScope() === "workspace" ? "workspace" : "service";
        const entries = currentDefaultsEntries;
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            const unsetFn = scope === "workspace" ? unsetWorkspaceConfig : unsetServiceConfig;
            /** @type {string[]} */
            const resetLabels = [];
            for (const { key, label } of MODEL_DEFAULT_KEYS) {
                const entry = entries.get(key);
                if (entry?.origin === scope && entry.editable) {
                    await unsetFn(callTarget, key);
                    resetLabels.push(label.toLowerCase());
                }
            }
            modelSearchCache.invalidate();
            await onRefreshModels();
            return resetLabels.length > 0 ? `Reset ${resetLabels.join(", ")}.` : "Nothing to reset.";
        });
    });

    return {
        hideDefaultsForm,
        renderModelsDefaultsForm,
        renderModelsSessionForm,
        applyScopedModelSelector,
        dispose() {
            sessionEffortSync.dispose();
            defaultEffortSync.dispose();
            modelsSessionCombobox?.dispose();
            modelsSessionChildCombobox?.dispose();
            modelsDefaultCombobox?.dispose();
            modelsDefaultChildCombobox?.dispose();
        },
    };
}
