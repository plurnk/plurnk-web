import { $, $$, on, the } from "on_the_money";
import { EFFORTS } from "@plurnk/plurnk-contracts";
import { attachModelCombobox } from "./combobox.js";
import { createModelEffortSync } from "./effort-select.js";
import { customAboutLinks, onServiceVersion, serviceVersion, webVersion } from "./endpoints.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { primaryModifierLabel } from "./session-commands.js";
import {
    createModelSearchCache,
    flattenSelectOptions,
    formatConfigOrigin,
    formatContextExact,
    formatModelPrice,
    formatModelPriceDetail,
    listAliases,
    listConfigEntries,
    listModelProviders,
    listModels,
    modelLabel,
    sessionConfigOption,
    sessionEffort,
    sessionModel,
    setServiceConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetWorkspaceConfig,
} from "./session-models.js";
import { isRecord } from "./session-translator.js";
import { COLLECTION_PAGE_SIZE } from "./workspace-collection.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */
/** @typedef {import("./session-models.js").ConfigEntryView} ConfigEntryView */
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
 * {§web-workspace-settings} Mount `models` across `service`, `workspace`, and `session` scopes alongside `help` and `about`.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getScope?: () => SettingsScope,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly invokeModelSearch: (kind: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
 *   readonly initialQuery?: string,
 *   readonly initialHelpFilter?: string,
 *   readonly onRefreshModels: () => Promise<void>,
 * }} host
 */
export function mountModelsHelpAboutSections(article, {
    getContext,
    getScope = () => "service",
    invoke,
    runMutation,
    setFeedback,
    invokeModelSearch,
    initialQuery = "",
    initialHelpFilter = "",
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
    let helpFilterQuery = initialHelpFilter;
    /** @type {AbortController | null} */
    let modelsLookup = null;
    /** @type {AbortController | null} */
    let catalogLookup = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let catalogDebounceTimer = null;
    /** @type {{ model: string, effort: string, childModel: string }} */
    let currentSessionModelValues = { model: "", effort: "", childModel: "inherit" };
    let lastSelectedComboboxModel = "";
    let lastSelectedDefaultModel = "";
    let hasPersistedSessionModel = false;
    let autoOpenedProviders = false;
    /** @type {readonly import("./session-models.js").ModelProviderSummary[] | null} */
    let lastProviders = null;
    let providersFilterQuery = "";
    let providersShowUnconfigured = false;
    /** @type {{ provider: string, key: string } | null} */
    let editingProviderKey = null;
    /** @type {ReadonlyMap<string, ConfigEntryView> | null} */
    let currentDefaultsEntries = null;
    /** @type {SettingsScope} */
    let lastModelsScope = getScope();
    let lastModelEditable = true;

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

    const shortcutsOutlet = $(article, "[data-help-shortcuts-outlet]");
    if (shortcutsOutlet && shortcutsOutlet.children.length === 0) {
        const shortcuts = $.clone(shortcutsOutlet, "#command-shortcuts");
        the(shortcuts, "shortcut-mod", primaryModifierLabel());
    }
    const commandsOutlet = $(article, "[data-help-commands-outlet]");
    if (commandsOutlet && commandsOutlet.children.length === 0) {
        $.clone(commandsOutlet, "#command-help");
    }
    const helpFilterInput = $(article, "[data-help-filter]");
    if (helpFilterInput instanceof HTMLInputElement && helpFilterQuery) {
        helpFilterInput.value = helpFilterQuery;
    }
    const modelsSearchInput = $(article, '[data-models-search-form] input[name="q"]');
    if (modelsSearchInput instanceof HTMLInputElement && modelsSearchQuery) {
        modelsSearchInput.value = modelsSearchQuery;
    }

    function applyHelpFilter() {
        const helpPanel = $(article, '[data-settings-panel="help"]');
        if (!helpPanel) return;
        const needle = helpFilterQuery.trim().replace(/^\//u, "").toLowerCase();
        for (const item of $$(helpPanel, "[data-command-name]")) {
            if (!(item instanceof HTMLElement)) continue;
            const name = (item.getAttribute("data-command-name") ?? "").toLowerCase();
            const summary = (item.textContent ?? "").toLowerCase();
            item.hidden = needle !== "" && !name.includes(needle) && !summary.includes(needle);
        }
    }

    function syncAboutPanel() {
        const aboutPanel = $(article, "[data-about-section], #about");
        if (!(aboutPanel instanceof HTMLElement)) return;
        the(aboutPanel, "about-web-version", webVersion());
        const svc = serviceVersion();
        const svcTerm = $(aboutPanel, "[data-about-service-term]");
        const svcVal = $(aboutPanel, "[data-about-service-value]");
        if (svc !== null) {
            if (svcTerm instanceof HTMLElement) svcTerm.hidden = false;
            if (svcVal instanceof HTMLElement) svcVal.hidden = false;
            the(aboutPanel, "about-service-version", svc);
        }
        const desktopMatch = /\bplurnk-desktop\/([^\s;()]+)/iu.exec(globalThis.navigator?.userAgent ?? "");
        const desktopTerm = $(aboutPanel, "[data-about-desktop-term]");
        const desktopVal = $(aboutPanel, "[data-about-desktop-value]");
        if (desktopMatch?.[1]) {
            if (desktopTerm instanceof HTMLElement) desktopTerm.hidden = false;
            if (desktopVal instanceof HTMLElement) desktopVal.hidden = false;
            the(aboutPanel, "about-desktop-version", desktopMatch[1]);
        } else {
            if (desktopTerm instanceof HTMLElement) desktopTerm.hidden = true;
            if (desktopVal instanceof HTMLElement) desktopVal.hidden = true;
        }
        const customLinks = customAboutLinks();
        const factsDl = $(aboutPanel, "dl[data-about-facts]");
        if (customLinks !== null && factsDl instanceof HTMLElement && factsDl.dataset.linksHydrated !== "true") {
            factsDl.dataset.linksHydrated = "true";
            for (const old of $$(factsDl, "[data-about-link-term], [data-about-link-value]")) old.remove();
            for (const { label, url } of customLinks) {
                const dt = $.clone(factsDl, "#about-link-term");
                const dd = $.clone(factsDl, "#about-link-value");
                the(dt, "about-link-label", label);
                the(dd, {
                    "about-link-url": url,
                    "about-link-display": url.replace(/^https?:\/\//iu, ""),
                });
            }
        }
    }

    /**
     * @param {"service" | "workspace"} scope
     * @param {ReadonlyMap<string, ConfigEntryView> | null} entries
     */
    function renderModelsDefaultsForm(scope, entries) {
        currentDefaultsEntries = entries;
        const form = $(article, "form[data-models-defaults-form]");
        if (!(form instanceof HTMLFormElement) || !modelsDefaultCombobox || !modelsDefaultChildCombobox) return;
        if (entries === null) {
            form.hidden = true;
            return;
        }
        const modelEntry = entries.get("PLURNK_MODEL");
        const effortEntry = entries.get("PLURNK_PROVIDERS_EFFORT");
        const childEntry = entries.get("PLURNK_MODEL_CHILD");

        const modelVal = modelEntry?.value ?? "";
        const effortVal = effortEntry?.value ?? "";
        const childVal = childEntry?.value ?? "";

        lastSelectedDefaultModel = modelVal;
        modelsDefaultCombobox.setValue(modelVal);
        defaultEffortSync.sync(modelVal, effortVal);
        modelsDefaultChildCombobox.setValue(childVal);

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
     */
    function renderModelsSessionForm(activeScope, sessionRes, aliases) {
        const form = $(article, "form[data-models-session-form]");
        if (!(form instanceof HTMLFormElement) || !modelsSessionCombobox || !modelsSessionChildCombobox) return;
        if (activeScope !== "session" || getContext().sessionName === null || !isRecord(sessionRes) || !Array.isArray(sessionRes.configOptions)) {
            form.hidden = true;
            return;
        }
        const modelOption = sessionRes.configOptions.find((entry) => isRecord(entry) && entry.configId === "model");
        const thoughtOption = sessionRes.configOptions.find((entry) => isRecord(entry) && entry.configId === "thought_level");
        const childOption = sessionRes.configOptions.find((entry) => isRecord(entry) && entry.configId === "child");
        const thoughtSupported = isRecord(thoughtOption)
            ? flattenSelectOptions(thoughtOption.options).flatMap((entry) => typeof entry.value === "string" && entry.value ? [entry.value] : [])
            : [];
        const currentModel = isRecord(modelOption) && typeof modelOption.currentValue === "string" && modelOption.currentValue && modelOption.currentValue !== "none"
            ? modelOption.currentValue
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
        lastSelectedComboboxModel = resolvedModel;
        modelsSessionCombobox.setValue(resolvedModel);

        const currentEffort = isRecord(thoughtOption) && typeof thoughtOption.currentValue === "string" ? thoughtOption.currentValue : "";
        const resolvedEffort = sessionEffortSync.sync(resolvedModel, currentEffort);

        const currentChild = isRecord(childOption) && typeof childOption.currentValue === "string" && childOption.currentValue
            ? childOption.currentValue
            : "inherit";
        modelsSessionChildCombobox.setValue(currentChild);

        currentSessionModelValues = {
            model: resolvedModel,
            effort: resolvedEffort,
            childModel: currentChild,
        };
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
        modelsNextOffset = catalog.nextOffset;
        const modelsPanel = $(article, '[data-settings-panel="models"]');
        const catalogBody = modelsPanel ? $(modelsPanel, "[data-models-catalog-rows]") : null;
        const providerSelect = modelsPanel ? $(modelsPanel, '[data-models-search-form] select[name="provider"]') : null;
        if (providerSelect instanceof HTMLSelectElement) {
            const providerChoices = [
                { value: "", label: "All providers" },
                ...[...knownCatalogProviders].toSorted().map((name) => ({ value: name, label: name })),
            ];
            $.cloneEach(providerSelect, "#setting-option", providerChoices, (optEl, choice) => {
                the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
            });
            providerSelect.value = modelsProviderFilter;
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
     */
    async function loadCatalogOnly() {
        const ctx = getContext();
        catalogLookup?.abort();
        const req = catalogLookup = new AbortController();
        const signal = AbortSignal.any([ctx.signal, req.signal]);
        try {
            const callModels = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) =>
                managementAction(kind, params, ctx.sessionName !== null ? `${ctx.workspaceId}#${ctx.sessionName}` : "", signal, {
                    workspaceId: ctx.workspaceId,
                });
            const { catalog, providers } = await listModels(callModels, modelsSearchQuery, {
                offset: modelsOffset,
                limit: COLLECTION_PAGE_SIZE,
                availability: "configured",
                includeAliases: false,
                ...(modelsProviderFilter ? { provider: modelsProviderFilter } : {}),
                ...(modelsMinPrice !== undefined ? { minInputPer1M: modelsMinPrice } : {}),
                ...(modelsMaxPrice !== undefined ? { maxInputPer1M: modelsMaxPrice } : {}),
                ...(modelsSort !== "selector" ? { sort: modelsSort } : {}),
                signal,
            });
            signal.throwIfAborted();
            renderCatalogTable(catalog, providers, lastModelsScope, lastModelEditable);
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) return;
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, ctx.signal.aborted ? "Response not confirmed." : message, recovery, "error");
        }
    }

    function scheduleCatalogRefresh() {
        clearCatalogDebounce();
        catalogDebounceTimer = setTimeout(() => {
            catalogDebounceTimer = null;
            if (!getContext().signal.aborted) void loadCatalogOnly();
        }, CATALOG_SEARCH_DEBOUNCE_MS);
    }

    /**
     * @param {import("./session-models.js").ModelProviderSummary} provider
     * @returns {boolean}
     */
    function isProviderConfigured(provider) {
        if (provider.ready) return true;
        if (provider.credentialKeys.some((item) => item.configured && item.origin !== "default")) return true;
        return Boolean(provider.baseUrlKey?.configured && provider.baseUrlKey.origin !== "default");
    }

    /**
     * @param {import("./session-models.js").ModelProviderSummary} provider
     * @returns {readonly import("./session-models.js").ProviderCredentialKey[]}
     */
    function visibleKeysForProvider(provider) {
        const sortedCredentials = [...provider.credentialKeys].toSorted(
            (left, right) => Number(right.configured) - Number(left.configured),
        );
        if (provider.baseUrlKey) {
            const baseConfiguredAboveDefault = provider.baseUrlKey.configured && provider.baseUrlKey.origin !== "default";
            const baseRequired = provider.requiredKeys.includes(provider.baseUrlKey.key);
            if (baseConfiguredAboveDefault || baseRequired || sortedCredentials.length === 0) {
                sortedCredentials.push(provider.baseUrlKey);
            }
        }
        return sortedCredentials;
    }

    /**
     * @param {import("./session-models.js").ProviderCredentialKey} keyInfo
     * @returns {string}
     */
    function formatProviderKeySource(keyInfo) {
        if (!keyInfo.editable) {
            return keyInfo.configured ? `(locked · ${keyInfo.origin ?? "host"})` : "(read-only)";
        }
        if (!keyInfo.configured) return "";
        const originTag = keyInfo.origin ? `(${keyInfo.origin})` : "(configured)";
        return !keyInfo.secret && keyInfo.value ? `${keyInfo.value} ${originTag}` : originTag;
    }

    /**
     * @param {readonly import("./session-models.js").ModelProviderSummary[] | null} providers
     * @param {boolean} hasConfiguredModels
     * @param {boolean} [focusEdited]
     */
    function renderProvidersList(providers, hasConfiguredModels, focusEdited = false) {
        lastProviders = providers;
        const modelsPanel = $(article, '[data-settings-panel="models"]');
        const disclosure = modelsPanel ? $(modelsPanel, "details[data-providers-disclosure]") : null;
        const tbody = disclosure ? $(disclosure, "[data-providers-rows]") : null;
        if (!(disclosure instanceof HTMLDetailsElement) || !tbody) return;
        if (providers === null || providers.length === 0) {
            disclosure.hidden = true;
            editingProviderKey = null;
            return;
        }
        disclosure.hidden = false;
        const readyCount = providers.filter((item) => item.ready).length;
        const needle = providersFilterQuery.trim().toLowerCase();
        const visible = providers
            .filter((provider) => {
                if (needle) {
                    const keys = [
                        ...provider.credentialKeys.map((item) => item.key),
                        ...(provider.baseUrlKey ? [provider.baseUrlKey.key] : []),
                    ];
                    return provider.provider.toLowerCase().includes(needle)
                        || provider.providerName.toLowerCase().includes(needle)
                        || provider.readiness.toLowerCase().includes(needle)
                        || keys.some((name) => name.toLowerCase().includes(needle));
                }
                return providersShowUnconfigured || isProviderConfigured(provider);
            })
            .toSorted((left, right) => {
                if (left.ready !== right.ready) return left.ready ? -1 : 1;
                const leftConfigured = isProviderConfigured(left);
                const rightConfigured = isProviderConfigured(right);
                if (leftConfigured !== rightConfigured) return leftConfigured ? -1 : 1;
                return left.providerName.localeCompare(right.providerName);
            });
        the(disclosure, {
            "providers-ready-summary": `(${readyCount} ready)`,
            "providers-filter-placeholder": `Search ${providers.length} providers or env keys…`,
            "providers-empty-message": needle
                ? "No matching providers."
                : "No ready providers yet. Search above or enable Show unconfigured to add an API key.",
            "providers-count": String(visible.length),
        });
        if (!autoOpenedProviders && !hasConfiguredModels) {
            autoOpenedProviders = true;
            disclosure.open = true;
        }
        const openProviders = new Set(
            Array.from(tbody.querySelectorAll("li[data-provider-id]"))
                .filter((el) => el.querySelector("details[data-entity-disclosure]")?.hasAttribute("open"))
                .map((el) => el.getAttribute("data-provider-id") ?? "")
                .filter(Boolean),
        );
        const autoExpandFiltered = needle !== "" && visible.length <= 3;
        $.cloneEach(tbody, "#provider-credential-row", visible, (row, provider) => {
            const statusText = provider.ready ? "Ready" : (provider.readiness || "Not configured");
            const showId = provider.providerName.trim().toLowerCase() !== provider.provider.trim().toLowerCase();
            const keys = visibleKeysForProvider(provider);
            const keysSummary = keys.map((keyInfo) => {
                const src = formatProviderKeySource(keyInfo);
                return src ? `${keyInfo.key} ${src}` : keyInfo.key;
            }).join(" · ");
            the(row, {
                "provider-id": provider.provider,
                "provider-id-label": provider.provider,
                "provider-name": provider.providerName,
                "provider-keys-summary": keysSummary,
                "provider-status": statusText,
                "provider-badge": provider.ready ? "ok" : "muted",
                "provider-ready": provider.ready ? "true" : "false",
                "provider-show-id": showId ? "true" : "false",
            });
            const detailsEl = $(row, "details[data-entity-disclosure]");
            if (detailsEl instanceof HTMLDetailsElement) {
                const isEditingProvider = editingProviderKey !== null && editingProviderKey.provider === provider.provider;
                if (openProviders.has(provider.provider) || isEditingProvider || autoExpandFiltered) {
                    detailsEl.open = true;
                }
            }
            const keysBox = $(row, "[data-provider-keys]");
            if (!keysBox) return;
            $.cloneEach(keysBox, "#provider-key-item", keys, (itemEl, keyInfo) => {
                const atService = keyInfo.configured && keyInfo.origin === "service";
                const settable = !keyInfo.configured && keyInfo.editable;
                const overridable = keyInfo.configured && !atService && keyInfo.editable;
                const editableHere = atService && keyInfo.editable;
                const resettable = atService && keyInfo.editable;
                const isEditing = editingProviderKey !== null
                    && editingProviderKey.provider === provider.provider
                    && editingProviderKey.key === keyInfo.key
                    && keyInfo.editable;
                const placeholder = keyInfo.secret
                    ? (keyInfo.configured ? "New API key…" : "Enter API key…")
                    : "https://…";
                the(itemEl, {
                    "provider-key-provider": provider.provider,
                    "provider-key-name": keyInfo.key,
                    "provider-key-source": formatProviderKeySource(keyInfo),
                    "provider-key-aria": `${provider.providerName} ${keyInfo.key}`,
                    "provider-key-placeholder": placeholder,
                    "key-configured": keyInfo.configured ? "true" : "false",
                    "key-editable": keyInfo.editable ? "true" : "false",
                    "key-settable": settable ? "true" : "false",
                    "key-overridable": overridable ? "true" : "false",
                    "key-editable-here": editableHere ? "true" : "false",
                    "key-resettable": resettable ? "true" : "false",
                    "key-editing": isEditing ? "true" : "false",
                });
                if (isEditing) {
                    const input = $(itemEl, "input[data-provider-key-input]");
                    if (input instanceof HTMLInputElement) {
                        input.type = keyInfo.secret ? "password" : "url";
                        input.value = keyInfo.secret ? "" : (keyInfo.value ?? "");
                        if (focusEdited) input.focus();
                    }
                }
            });
        });
    }

    /**
     * @returns {Promise<{ abortedByNewerLookup: boolean }>}
     */
    async function loadModelsCatalog() {
        const ctx = getContext();
        const activeScope = getScope();
        lastModelsScope = activeScope;
        clearCatalogDebounce();
        modelsLookup?.abort();
        catalogLookup?.abort();
        const req = modelsLookup = new AbortController();
        const signal = AbortSignal.any([ctx.signal, req.signal]);
        try {
            /** @type {(kind: string, params?: Record<string, unknown>, sig?: AbortSignal) => Promise<unknown>} */
            const callModels = (kind, params = {}, sig = undefined) =>
                managementAction(kind, params, ctx.sessionName !== null ? `${ctx.workspaceId}#${ctx.sessionName}` : "", sig ?? signal, {
                    workspaceId: ctx.workspaceId,
                });
            const [aliases, { catalog, providers }, providerStatuses, sessionRes, configEntries] = await Promise.all([
                listAliases(callModels, signal),
                listModels(callModels, modelsSearchQuery, {
                    offset: modelsOffset,
                    limit: COLLECTION_PAGE_SIZE,
                    availability: "configured",
                    includeAliases: false,
                    ...(modelsProviderFilter ? { provider: modelsProviderFilter } : {}),
                    ...(modelsMinPrice !== undefined ? { minInputPer1M: modelsMinPrice } : {}),
                    ...(modelsMaxPrice !== undefined ? { maxInputPer1M: modelsMaxPrice } : {}),
                    ...(modelsSort !== "selector" ? { sort: modelsSort } : {}),
                    signal,
                }),
                activeScope === "service" ? listModelProviders(callModels, signal).catch(() => null) : Promise.resolve(null),
                activeScope === "session" && ctx.sessionName !== null ? callModels("session/options") : Promise.resolve(null),
                activeScope === "service" || (activeScope === "workspace" && ctx.workspaceId > 0)
                    ? listConfigEntries(callModels, activeScope, signal)
                    : Promise.resolve(null),
            ]);
            signal.throwIfAborted();
            modelSearchCache.recordAliases(aliases);
            modelSearchCache.recordCatalogItems(catalog.items);

            const modelEditable = configEntries === null || configEntries.get("PLURNK_MODEL")?.editable !== false;
            lastModelEditable = modelEditable;

            const modelsPanel = $(article, '[data-settings-panel="models"]');
            if (modelsPanel instanceof HTMLElement) {
                modelsPanel.dataset.panelScope = activeScope;
            }

            if (activeScope === "service") {
                renderProvidersList(providerStatuses, aliases.length > 0 || catalog.total > 0);
            } else {
                renderProvidersList(null, true);
            }
            if (activeScope === "service" || activeScope === "workspace") {
                renderModelsSessionForm(activeScope, null, aliases);
                renderModelsDefaultsForm(activeScope, configEntries);
            } else {
                const defaultsForm = $(article, "form[data-models-defaults-form]");
                if (defaultsForm instanceof HTMLElement) defaultsForm.hidden = true;
                currentDefaultsEntries = null;
                renderModelsSessionForm("session", sessionRes, aliases);
            }

            renderCatalogTable(catalog, providers, activeScope, modelEditable);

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
        }
    }

    applyHelpFilter();
    syncAboutPanel();
    const offSvc = onServiceVersion(() => { syncAboutPanel(); });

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
        modelsOffset = 0;
        void loadCatalogOnly();
    });

    on(article, "input", '[data-models-search-form] input[name="q"]', (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        modelsSearchQuery = input.value.trim();
        modelsOffset = 0;
        scheduleCatalogRefresh();
    });

    on(article, "input", '[data-models-search-form] input[name="minPrice"]', (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        modelsMinPrice = parsePriceBound(input.value);
        modelsOffset = 0;
        scheduleCatalogRefresh();
    });

    on(article, "input", '[data-models-search-form] input[name="maxPrice"]', (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        modelsMaxPrice = parsePriceBound(input.value);
        modelsOffset = 0;
        scheduleCatalogRefresh();
    });

    on(article, "change", '[data-models-search-form] select[name="provider"]', (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        clearCatalogDebounce();
        modelsProviderFilter = select.value.trim();
        modelsOffset = 0;
        void loadCatalogOnly();
    });

    on(article, "change", '[data-models-search-form] select[name="sort"]', (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        clearCatalogDebounce();
        modelsSort = parseCatalogSort(select.value);
        modelsOffset = 0;
        void loadCatalogOnly();
    });

    on(article, "click", "[data-models-prev]", () => {
        if (modelsOffset <= 0) return;
        clearCatalogDebounce();
        modelsOffset = Math.max(0, modelsOffset - COLLECTION_PAGE_SIZE);
        void loadCatalogOnly();
    });

    on(article, "click", "[data-models-next]", () => {
        if (modelsNextOffset === undefined) return;
        clearCatalogDebounce();
        modelsOffset = modelsNextOffset;
        void loadCatalogOnly();
    });

    on(article, "input", "input[data-providers-filter]", (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        providersFilterQuery = input.value;
        editingProviderKey = null;
        renderProvidersList(lastProviders, true);
    });

    on(article, "change", "input[data-providers-show-unconfigured]", (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        providersShowUnconfigured = input.checked;
        editingProviderKey = null;
        renderProvidersList(lastProviders, true);
    });

    on(article, "submit", "[data-provider-key-actions]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "set";
        const data = new FormData(form);
        const provider = String(data.get("provider") ?? "").trim();
        const key = String(data.get("key") ?? "").trim();
        if (!provider || !key) return;
        if (operation === "set" || operation === "override" || operation === "edit") {
            editingProviderKey = { provider, key };
            renderProvidersList(lastProviders, true, true);
            return;
        }
        if (operation === "unset") {
            void runMutation(async () => {
                const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
                await unsetServiceConfig(callDaemon, key);
                editingProviderKey = null;
                modelSearchCache.invalidate();
                await onRefreshModels();
                return `Reset ${key}.`;
            });
        }
    });

    on(article, "click", "[data-provider-key-cancel]", () => {
        if (editingProviderKey === null) return;
        editingProviderKey = null;
        renderProvidersList(lastProviders, true);
    });

    on(article, "keydown", "input[data-provider-key-input]", (event) => {
        if (event instanceof KeyboardEvent && event.key === "Escape" && editingProviderKey !== null) {
            event.preventDefault();
            editingProviderKey = null;
            renderProvidersList(lastProviders, true);
        }
    });

    on(article, "submit", "[data-provider-key-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const data = new FormData(form);
        const key = String(data.get("key") ?? "").trim();
        const value = String(data.get("value") ?? "").trim();
        if (!key) return;
        if (!value) {
            setFeedback(false, `Enter a value for ${key}.`, "", "error");
            return;
        }
        void runMutation(async () => {
            const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            await setServiceConfig(callDaemon, key, value);
            editingProviderKey = null;
            modelSearchCache.invalidate();
            await onRefreshModels();
            return `Saved ${key}.`;
        });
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

    on(article, "input", "[data-help-filter]", (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        helpFilterQuery = input.value;
        applyHelpFilter();
    });

    return {
        applyHelpFilter,
        syncAboutPanel,
        loadModelsCatalog,
        dispose() {
            offSvc();
            clearCatalogDebounce();
            modelsLookup?.abort();
            catalogLookup?.abort();
            sessionEffortSync.dispose();
            defaultEffortSync.dispose();
            modelsSessionCombobox?.dispose();
            modelsSessionChildCombobox?.dispose();
            modelsDefaultCombobox?.dispose();
            modelsDefaultChildCombobox?.dispose();
        },
    };
}
