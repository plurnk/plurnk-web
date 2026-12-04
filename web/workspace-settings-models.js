import { $, $$, on, the } from "on_the_money";
import { EFFORTS } from "@plurnk/plurnk-contracts";
import { attachModelCombobox } from "./combobox.js";
import {
    formatConfigOrigin,
    listConfigEntries,
    listModelProviders,
    setServiceConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { createDeadline } from "./deadline.js";
import { createModelEffortSync } from "./effort-select.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import {
    createModelSearchCache,
    formatContextExact,
    formatModelPrice,
    formatModelPriceDetail,
    listAliases,
    listModels,
    modelLabel,
    readSessionConfigOptions,
    sessionConfigOption,
    sessionEffort,
    sessionModel,
} from "./session-models.js";
import { isRecord } from "./session-translator.js";
import { mountModelProvidersPanel } from "./settings-model-providers.js";
import { COLLECTION_PAGE_SIZE } from "./workspace-collection.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */
/** @typedef {import("./config-actions.js").ConfigEntryView} ConfigEntryView */
/** @typedef {import("./session-models.js").ModelCatalogSort} ModelCatalogSort */

const CATALOG_SEARCH_DEBOUNCE_MS = 180;
const VALID_SORTS = new Set(["selector", "cost-asc", "cost-desc", "context-desc"]);
const MODEL_DEFAULT_KEYS = /** @type {const} */ ([
    { key: "PLURNK_MODEL", field: "model", label: "Default model" },
    { key: "PLURNK_PROVIDERS_EFFORT", field: "effort", label: "Reasoning effort" },
    { key: "PLURNK_MODEL_CHILD", field: "childModel", label: "Child model" },
]);

/**
 * Parse a non-negative USD/1M price input field into a number or `undefined` when blank/invalid.
 * @param {string} raw
 * @returns {number | undefined}
 */
function parsePriceBound(raw) {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    const value = Number(trimmed);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * @param {string} raw
 * @returns {ModelCatalogSort}
 */
function parseCatalogSort(raw) {
    return VALID_SORTS.has(raw) ? /** @type {ModelCatalogSort} */ (raw) : "selector";
}

/**
 * @param {SettingsScope} scope
 */
function rowActionLabelsForScope(scope) {
    if (scope === "session") {
        return { primary: "Use in session", child: "Use as child" };
    }
    if (scope === "workspace") {
        return { primary: "Use for workspace", child: "Use as child" };
    }
    return { primary: "Set default", child: "Set as child" };
}

/**
 * {§web-workspace-settings} Mount `models` across `service`, `workspace`, and `session` scopes.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getScope?: () => SettingsScope,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly isBusy?: () => boolean,
 *   readonly invokeModelSearch: (kind: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
 *   readonly initialQuery?: string,
 *   readonly onRefreshModels: () => Promise<void>,
 * }} host
 */
export function mountModelsSection(article, {
    getContext,
    getScope = () => "service",
    invoke,
    runMutation,
    setFeedback,
    isBusy = () => false,
    invokeModelSearch,
    initialQuery = "",
    onRefreshModels,
}) {
    const modelSearchCache = createModelSearchCache(invokeModelSearch);
    let modelsSearchQuery = initialQuery;
    let modelsProviderFilter = "";
    /** @type {number | undefined} */
    let modelsMinPrice;
    /** @type {number | undefined} */
    let modelsMaxPrice;
    /** @type {ModelCatalogSort} */
    let modelsSort = "selector";
    let modelsOffset = 0;
    /** @type {number | undefined} */
    let modelsNextOffset;
    /** @type {Set<string>} */
    const knownCatalogProviders = new Set();
    /** @type {AbortController | null} */
    let modelsLookup = null;
    /** @type {AbortController | null} */
    let catalogLookup = null;
    let catalogSeq = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let catalogDebounceTimer = null;
    /** @type {{ model: string, effort: string, childModel: string }} */
    let currentSessionModelValues = { model: "", effort: "", childModel: "inherit" };
    let lastSelectedComboboxModel = "";
    let lastSelectedDefaultModel = "";
    let hasPersistedSessionModel = false;
    let hasHydratedDefaultsForm = false;
    let hasHydratedSessionForm = false;
    /** @type {ReadonlyMap<string, ConfigEntryView> | null} */
    let currentDefaultsEntries = null;
    /** @type {SettingsScope} */
    let lastModelsScope = getScope();
    let lastModelEditable = true;

    const providersPanel = mountModelProvidersPanel(article, {
        invoke,
        runMutation,
        setFeedback,
        invalidateModelCache: () => modelSearchCache.invalidate(),
        onRefreshModels,
    });

    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsSessionCombobox = null;
    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsSessionChildCombobox = null;
    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsDefaultCombobox = null;
    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let modelsDefaultChildCombobox = null;

    function clearCatalogDebounce() {
        if (catalogDebounceTimer !== null) {
            clearTimeout(catalogDebounceTimer);
            catalogDebounceTimer = null;
        }
    }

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

    const modelsSearchInput = $(article, '[data-models-search-form] input[name="q"]');
    if (modelsSearchInput instanceof HTMLInputElement && modelsSearchQuery) {
        modelsSearchInput.value = modelsSearchQuery;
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
     * @param {import("./session-models.js").ModelCatalogPage} catalog
     * @param {readonly string[]} providers
     * @param {SettingsScope} activeScope
     * @param {boolean} modelEditable
     */
    function renderCatalogTable(catalog, providers, activeScope, modelEditable) {
        const ctx = getContext();
        modelSearchCache.recordCatalogItems(catalog.items);
        modelSearchCache.recordProviders(providers);
        for (const name of modelSearchCache.getKnownProviders()) {
            knownCatalogProviders.add(name);
        }
        modelsOffset = catalog.offset;
        modelsNextOffset = catalog.nextOffset;
        const modelsPanel = $(article, '[data-settings-panel="models"]');
        const catalogBody = modelsPanel ? $(modelsPanel, "[data-models-catalog-rows]") : null;
        const providerSelect = modelsPanel ? $(modelsPanel, '[data-models-search-form] select[name="provider"]') : null;
        if (providerSelect instanceof HTMLSelectElement) {
            const providerChoices = [
                { value: "", label: "All providers" },
                ...[...knownCatalogProviders].toSorted().map((name) => ({ value: name, label: name })),
            ];
            const currentValues = [...providerSelect.options].map((opt) => opt.value);
            const sameOptions = currentValues.length === providerChoices.length
                && currentValues.every((val, idx) => val === providerChoices[idx]?.value);
            if (!sameOptions) {
                $.cloneEach(providerSelect, "#setting-option", providerChoices, (optEl, choice) => {
                    the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
                });
            }
            if (providerSelect.value !== modelsProviderFilter) {
                providerSelect.value = modelsProviderFilter;
            }
        }
        if (modelsPanel && catalogBody) {
            const labels = rowActionLabelsForScope(activeScope);
            const rowUsable = activeScope === "session"
                ? ctx.sessionName !== null
                : activeScope === "workspace"
                    ? ctx.workspaceId > 0 && modelEditable
                    : modelEditable;
            const usableFlag = rowUsable ? "true" : "false";
            $.cloneEach(catalogBody, "#command-model", catalog.items, (tr, model) => {
                const modalities = new Set(model.capabilities.inputModalities);
                the(tr, {
                    "model-selector": model.selector,
                    "model-name": model.modelName,
                    "model-input-image": modalities.has("image"),
                    "model-input-audio": modalities.has("audio"),
                    "model-input-pdf": modalities.has("pdf"),
                    "model-context": formatContextExact(model.limits.contextTokens),
                    "model-price": formatModelPrice(model.cost),
                    "model-price-title": formatModelPriceDetail(model.cost),
                    "catalog-primary-label": labels.primary,
                    "catalog-child-label": labels.child,
                    "model-session-usable": usableFlag,
                });
            });
            const prevBtn = $(modelsPanel, "[data-models-prev]");
            const nextBtn = $(modelsPanel, "[data-models-next]");
            const pagerEl = $(modelsPanel, "[data-models-pagination]");
            const canPrev = catalog.offset > 0;
            const canNext = catalog.nextOffset !== undefined;
            if (prevBtn instanceof HTMLButtonElement) prevBtn.disabled = !canPrev;
            if (nextBtn instanceof HTMLButtonElement) nextBtn.disabled = !canNext;
            const hasFilter = Boolean(
                modelsSearchQuery
                || modelsProviderFilter
                || modelsMinPrice !== undefined
                || modelsMaxPrice !== undefined,
            );
            if (pagerEl instanceof HTMLElement) {
                pagerEl.dataset.singlePage = !canPrev && !canNext ? "true" : "false";
                pagerEl.dataset.emptyUnfiltered = catalog.total === 0 && !hasFilter ? "true" : "false";
            }
            const emptyMessage = hasFilter
                ? "No matching configured models."
                : "No configured models available. Set a provider API key in Service › Models or the daemon environment.";
            the(modelsPanel, {
                "catalog-count": catalog.items.length,
                "model-empty": emptyMessage,
                "model-offset": catalog.offset,
                "model-count": catalog.items.length,
                "model-total": catalog.total,
                "model-more": catalog.nextOffset === undefined ? "" : "More matches are available; narrow the search.",
            });
        }
    }

    /**
     * Fetch only the configured catalog page so typing, filtering, sorting, and paging never shake
     * the Aliases table, active model form, or feedback callout above the catalog search bar.
     * @param {number} [targetOffset]
     */
    async function loadCatalogOnly(targetOffset = modelsOffset) {
        const ctx = getContext();
        const seq = ++catalogSeq;
        catalogLookup?.abort();
        const req = catalogLookup = new AbortController();
        const deadline = createDeadline([ctx.signal, req.signal]);
        try {
            const callModels = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) =>
                managementAction(kind, params, ctx.sessionName !== null ? `${ctx.workspaceId}#${ctx.sessionName}` : "", deadline.signal, {
                    workspaceId: ctx.workspaceId,
                });
            const { catalog, providers } = await listModels(callModels, modelsSearchQuery, {
                offset: targetOffset,
                limit: COLLECTION_PAGE_SIZE,
                availability: "configured",
                includeAliases: false,
                ...(modelsProviderFilter ? { provider: modelsProviderFilter } : {}),
                ...(modelsMinPrice !== undefined ? { minInputPer1M: modelsMinPrice } : {}),
                ...(modelsMaxPrice !== undefined ? { maxInputPer1M: modelsMaxPrice } : {}),
                ...(modelsSort !== "selector" ? { sort: modelsSort } : {}),
                signal: deadline.signal,
            });
            deadline.signal.throwIfAborted();
            if (seq === catalogSeq) {
                renderCatalogTable(catalog, providers, lastModelsScope, lastModelEditable);
            }
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) return;
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, ctx.signal.aborted ? "Response not confirmed." : message, recovery, "error");
        } finally {
            deadline.cleanup();
        }
    }

    function scheduleCatalogRefresh() {
        clearCatalogDebounce();
        catalogDebounceTimer = setTimeout(() => {
            catalogDebounceTimer = null;
            if (!getContext().signal.aborted) void loadCatalogOnly(0);
        }, CATALOG_SEARCH_DEBOUNCE_MS);
    }

    /**
     * @returns {Promise<{ abortedByNewerLookup: boolean }>}
     */
    async function loadModelsCatalog() {
        const ctx = getContext();
        const activeScope = getScope();
        lastModelsScope = activeScope;
        const seq = ++catalogSeq;
        clearCatalogDebounce();
        modelsLookup?.abort();
        catalogLookup?.abort();
        const req = modelsLookup = new AbortController();
        const deadline = createDeadline([ctx.signal, req.signal]);
        try {
            /** @type {(kind: string, params?: Record<string, unknown>, sig?: AbortSignal) => Promise<unknown>} */
            const callModels = (kind, params = {}, sig = undefined) =>
                managementAction(kind, params, ctx.sessionName !== null ? `${ctx.workspaceId}#${ctx.sessionName}` : "", sig ?? deadline.signal, {
                    workspaceId: ctx.workspaceId,
                });
            const [aliases, { catalog, providers }, providerStatuses, sessionRes, configEntries] = await Promise.all([
                listAliases(callModels, deadline.signal),
                listModels(callModels, modelsSearchQuery, {
                    offset: modelsOffset,
                    limit: COLLECTION_PAGE_SIZE,
                    availability: "configured",
                    includeAliases: false,
                    ...(modelsProviderFilter ? { provider: modelsProviderFilter } : {}),
                    ...(modelsMinPrice !== undefined ? { minInputPer1M: modelsMinPrice } : {}),
                    ...(modelsMaxPrice !== undefined ? { maxInputPer1M: modelsMaxPrice } : {}),
                    ...(modelsSort !== "selector" ? { sort: modelsSort } : {}),
                    signal: deadline.signal,
                }),
                activeScope === "service" ? listModelProviders(callModels, deadline.signal) : Promise.resolve(null),
                activeScope === "session" && ctx.sessionName !== null ? callModels("session/options") : Promise.resolve(null),
                activeScope === "service" || (activeScope === "workspace" && ctx.workspaceId > 0)
                    ? listConfigEntries(callModels, activeScope, deadline.signal)
                    : Promise.resolve(null),
            ]);
            deadline.signal.throwIfAborted();
            modelSearchCache.recordAliases(aliases);
            modelSearchCache.recordCatalogItems(catalog.items);

            const modelEditable = configEntries === null || configEntries.get("PLURNK_MODEL")?.editable !== false;
            lastModelEditable = modelEditable;

            const modelsPanel = $(article, '[data-settings-panel="models"]');
            if (modelsPanel instanceof HTMLElement) {
                modelsPanel.dataset.panelScope = activeScope;
            }

            if (activeScope === "service") {
                providersPanel.renderProvidersList(providerStatuses, aliases.length > 0 || catalog.total > 0);
            } else {
                providersPanel.renderProvidersList(null, true);
            }
            const preserveActiveEdit = !isBusy();
            if (activeScope === "service" || activeScope === "workspace") {
                renderModelsSessionForm(activeScope, null, aliases);
                renderModelsDefaultsForm(activeScope, configEntries, { preserveActiveEdit });
            } else {
                const defaultsForm = $(article, "form[data-models-defaults-form]");
                if (defaultsForm instanceof HTMLElement) defaultsForm.hidden = true;
                hasHydratedDefaultsForm = false;
                currentDefaultsEntries = null;
                renderModelsSessionForm("session", sessionRes, aliases, { preserveActiveEdit });
            }

            if (seq === catalogSeq) {
                renderCatalogTable(catalog, providers, activeScope, modelEditable);
            }

            const aliasBody = modelsPanel ? $(modelsPanel, "[data-models-alias-rows]") : null;
            if (modelsPanel && aliasBody) {
                const labels = rowActionLabelsForScope(activeScope);
                const rowUsable = activeScope === "session"
                    ? ctx.sessionName !== null
                    : activeScope === "workspace"
                        ? ctx.workspaceId > 0 && modelEditable
                        : modelEditable;
                const usableFlag = rowUsable ? "true" : "false";
                $.cloneEach(aliasBody, "#workspace-model-alias-row", aliases, (itemEl, item) => {
                    const aliasEditable = configEntries === null || configEntries.get(`PLURNK_MODEL_${item.alias}`)?.editable !== false;
                    the(itemEl, {
                        "alias-name": item.alias,
                        "alias-route": `${item.provider}/${item.model}`,
                        "alias-effort": item.effort ?? "Unspecified",
                        "alias-active": item.active ? "Default" : "Configured",
                        "alias-badge": item.active ? "accent" : "muted",
                        "alias-default": item.active ? "true" : "false",
                        "alias-removable": activeScope === "service" && aliasEditable ? "true" : "false",
                        "alias-primary-label": labels.primary,
                        "alias-child-label": labels.child,
                        "model-session-usable": usableFlag,
                    });
                });
                the(modelsPanel, { "alias-count": aliases.length });
            }
            return { abortedByNewerLookup: false };
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) {
                return { abortedByNewerLookup: true };
            }
            throw error;
        } finally {
            deadline.cleanup();
        }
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

    on(article, "submit", "[data-models-search-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        clearCatalogDebounce();
        const data = new FormData(form);
        modelsSearchQuery = String(data.get("q") ?? "").trim();
        modelsProviderFilter = String(data.get("provider") ?? "").trim();
        modelsMinPrice = parsePriceBound(String(data.get("minPrice") ?? ""));
        modelsMaxPrice = parsePriceBound(String(data.get("maxPrice") ?? ""));
        modelsSort = parseCatalogSort(String(data.get("sort") ?? "selector"));
        void loadCatalogOnly(0);
    });

    on(article, "input", '[data-models-search-form] input[name="q"]', (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        modelsSearchQuery = input.value.trim();
        scheduleCatalogRefresh();
    });

    on(article, "input", '[data-models-search-form] input[name="minPrice"]', (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        modelsMinPrice = parsePriceBound(input.value);
        scheduleCatalogRefresh();
    });

    on(article, "input", '[data-models-search-form] input[name="maxPrice"]', (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        modelsMaxPrice = parsePriceBound(input.value);
        scheduleCatalogRefresh();
    });

    on(article, "change", '[data-models-search-form] select[name="provider"]', (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        clearCatalogDebounce();
        modelsProviderFilter = select.value.trim();
        void loadCatalogOnly(0);
    });

    on(article, "change", '[data-models-search-form] select[name="sort"]', (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        clearCatalogDebounce();
        modelsSort = parseCatalogSort(select.value);
        void loadCatalogOnly(0);
    });

    on(article, "click", "[data-models-prev]", () => {
        if (modelsOffset <= 0) return;
        clearCatalogDebounce();
        void loadCatalogOnly(Math.max(0, modelsOffset - COLLECTION_PAGE_SIZE));
    });

    on(article, "click", "[data-models-next]", () => {
        if (modelsNextOffset === undefined) return;
        clearCatalogDebounce();
        void loadCatalogOnly(modelsNextOffset);
    });

    on(article, "submit", "[data-model-alias-save-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const data = new FormData(form);
        const alias = String(data.get("alias") ?? "").trim();
        const route = String(data.get("route") ?? "").trim();
        if (!/^[a-zA-Z0-9_-]+$/u.test(alias)) {
            setFeedback(false, "Alias names use letters, digits, hyphens, or underscores.", "", "error");
            return;
        }
        if (!route.includes("/") || route.startsWith("/") || route.endsWith("/")) {
            setFeedback(false, "Enter a route as provider/model.", "", "error");
            return;
        }
        void runMutation(async () => {
            const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            await setServiceConfig(callDaemon, `PLURNK_MODEL_${alias}`, route);
            modelSearchCache.invalidate();
            await onRefreshModels();
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
            const disclosure = form.closest("details");
            if (disclosure instanceof HTMLDetailsElement) disclosure.open = false;
            return `Saved alias ${alias} → ${route}.`;
        });
    });

    on(article, "submit", "[data-model-alias-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "primary";
        const alias = String(new FormData(form).get("alias") ?? "").trim();
        if (!alias) return;
        const scope = getScope();
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            if (operation === "remove") {
                await unsetServiceConfig(callTarget, `PLURNK_MODEL_${alias}`);
                modelSearchCache.invalidate();
                await onRefreshModels();
                return `Removed alias ${alias}.`;
            }
            if (scope === "service") {
                const key = operation === "child" ? "PLURNK_MODEL_CHILD" : "PLURNK_MODEL";
                await setServiceConfig(callTarget, key, alias);
                modelSearchCache.invalidate();
                await onRefreshModels();
                return operation === "child" ? `Service child model: ${alias}.` : `Default model: ${alias}.`;
            }
            if (scope === "workspace") {
                const key = operation === "child" ? "PLURNK_MODEL_CHILD" : "PLURNK_MODEL";
                await setWorkspaceConfig(callTarget, key, alias);
                modelSearchCache.invalidate();
                await onRefreshModels();
                return operation === "child" ? `Workspace child model: ${alias}.` : `Workspace model: ${alias}.`;
            }
            const callSession = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) =>
                invoke(kind, params, { requireSession: true });
            if (operation === "child") {
                const { currentValue } = await sessionConfigOption(callSession, "child", alias);
                await onRefreshModels();
                return `Child model: ${currentValue || alias}.`;
            }
            const route = await sessionModel(callSession, alias);
            await onRefreshModels();
            return `Model: ${modelLabel(route)}${route?.effort ? ` (${route.effort})` : ""}.`;
        });
    });

    on(article, "submit", "[data-model-catalog-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "select";
        const selector = String(new FormData(form).get("selector") ?? "").trim();
        if (!selector) return;
        const scope = getScope();
        void runMutation(async () => {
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
        });
    });

    return {
        loadModelsCatalog,
        dispose() {
            clearCatalogDebounce();
            modelsLookup?.abort();
            catalogLookup?.abort();
            providersPanel.dispose();
            sessionEffortSync.dispose();
            defaultEffortSync.dispose();
            modelsSessionCombobox?.dispose();
            modelsSessionChildCombobox?.dispose();
            modelsDefaultCombobox?.dispose();
            modelsDefaultChildCombobox?.dispose();
        },
    };
}
