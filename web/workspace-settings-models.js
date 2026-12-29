import { $, $$, on, the } from "on_the_money";
import { attachModelCombobox } from "./combobox.js";
import {
    listConfigEntries,
    listModelProviders,
    setServiceConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { createDeadline } from "./deadline.js";
import { canAccessServiceSettings, resolveWorkspaceAcp } from "./endpoints.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import {
    createModelSearchCache,
    formatContextExact,
    formatModelPrice,
    formatModelPriceDetail,
    listAliases,
    listModels,
} from "./session-models.js";
import { mountModelProvidersPanel } from "./settings-model-providers.js";
import { COLLECTION_PAGE_SIZE } from "./workspace-collection.js";
import {
    mountModelsFormsController,
    parseCatalogSort,
    parsePriceBound,
    rowActionLabelsForScope,
} from "./workspace-settings-models-forms.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */
/** @typedef {import("./session-models.js").ModelCatalogSort} ModelCatalogSort */

const CATALOG_SEARCH_DEBOUNCE_MS = 180;

/**
 * {§web-workspace-settings} Mount `models` across `service`, `workspace`, and `session` scopes.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getScope?: () => SettingsScope,
 *   readonly getWorkspace?: () => WorkspaceSummary | null,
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
    getWorkspace = () => null,
    invoke,
    runMutation,
    setFeedback,
    isBusy = () => false,
    invokeModelSearch,
    initialQuery = "",
    onRefreshModels,
}) {
    const modelSearchCache = createModelSearchCache(invokeModelSearch, {
        getWorkspaceId: () => getContext().workspaceId,
    });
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
    /** @type {SettingsScope} */
    let lastModelsScope = getScope();
    let lastModelEditable = true;
    /** @type {Map<string, string>} */
    const aliasRouteByName = new Map();

    const aliasRouteBox = $(article, '[data-model-alias-save-form] [data-model-combobox="aliasRoute"]');
    const aliasRouteCombobox = aliasRouteBox instanceof HTMLElement
        ? attachModelCombobox(aliasRouteBox, {
            getCache: () => modelSearchCache,
            signal: getContext().signal,
        })
        : null;

    const providersPanel = mountModelProvidersPanel(article, {
        getScope,
        invoke,
        runMutation,
        setFeedback,
        invalidateModelCache: () => modelSearchCache.invalidate(),
        onRefreshModels,
    });

    const formsController = mountModelsFormsController(article, {
        getContext,
        getScope,
        invoke,
        runMutation,
        modelSearchCache,
        onRefreshModels,
    });

    function clearCatalogDebounce() {
        if (catalogDebounceTimer !== null) {
            clearTimeout(catalogDebounceTimer);
            catalogDebounceTimer = null;
        }
    }

    const modelsSearchInput = $(article, '[data-models-search-form] input[name="q"]');
    if (modelsSearchInput instanceof HTMLInputElement && modelsSearchQuery) {
        modelsSearchInput.value = modelsSearchQuery;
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
            $.cloneEach(catalogBody, "#command-model", catalog.items, (tr, model) => {
                const modalities = new Set(model.capabilities.inputModalities);
                const hasImage = modalities.has("image");
                const hasAudio = modalities.has("audio");
                const hasPdf = modalities.has("pdf");
                the(tr, {
                    "model-selector": model.selector,
                    "model-name": model.modelName,
                    "model-has-modalities": hasImage || hasAudio || hasPdf,
                    "model-input-image": hasImage,
                    "model-input-audio": hasAudio,
                    "model-input-pdf": hasPdf,
                    "model-context": formatContextExact(model.limits.contextTokens),
                    "model-price": formatModelPrice(model.cost),
                    "model-price-title": formatModelPriceDetail(model.cost),
                    "catalog-primary-label": labels.primary,
                    "catalog-child-label": labels.child,
                    "model-session-usable": rowUsable,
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
            const canManageModels = activeScope === "service" || (activeScope === "workspace" && ctx.workspaceId > 0);
            const activeWs = getWorkspace();
            const canReachService = canAccessServiceSettings();
            const canReachWorkspace = Boolean(ctx.workspaceName) && (activeWs ? resolveWorkspaceAcp(activeWs) : canReachService);
            const workspaceModelsHref = ctx.workspaceName
                ? `/settings/models?workspace=${encodeURIComponent(ctx.workspaceName)}`
                : "/settings/models";
            const emptyMessage = hasFilter
                ? "No matching configured models."
                : canManageModels || (!canReachWorkspace && !canReachService)
                    ? "No models from ready providers."
                    : canReachWorkspace && canReachService
                        ? "No models from ready providers (configure keys in Workspace › Models or Service › Models)."
                        : canReachWorkspace
                            ? "No models from ready providers (configure keys in Workspace › Models)."
                            : "No models from ready providers (configure keys in Service › Models).";
            const rangeStart = catalog.items.length === 0 ? 0 : catalog.offset + 1;
            const rangeEnd = catalog.offset + catalog.items.length;
            const rangeText = catalog.items.length === 0
                ? "Showing 0 of 0"
                : `Showing ${rangeStart}–${rangeEnd} of ${catalog.total}`;
            the(modelsPanel, {
                "models-can-manage": canManageModels,
                "models-note-visible": !canManageModels && (canReachWorkspace || canReachService),
                "models-can-reach-workspace": canReachWorkspace,
                "models-can-reach-service": canReachService,
                "models-note-both-scopes": canReachWorkspace && canReachService,
                "models-workspace-href": workspaceModelsHref,
                "catalog-count": catalog.items.length,
                "models-catalog-empty": catalog.items.length === 0,
                "model-empty": emptyMessage,
                "model-range": rangeText,
                "model-more": catalog.nextOffset === undefined ? "" : "More matches are available; narrow the search.",
            });
            if (isBusy()) the(modelsPanel, "ws-settings-busy", true);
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
                ...(ctx.workspaceId > 0 ? { workspaceId: ctx.workspaceId } : {}),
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
            const canManageModels = activeScope === "service" || (activeScope === "workspace" && ctx.workspaceId > 0);
            const [aliases, { catalog, providers }, providerStatuses, sessionRes, configEntries] = await Promise.all([
                listAliases(callModels, deadline.signal, ctx.workspaceId > 0 ? { workspaceId: ctx.workspaceId } : undefined),
                listModels(callModels, modelsSearchQuery, {
                    ...(ctx.workspaceId > 0 ? { workspaceId: ctx.workspaceId } : {}),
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
                canManageModels
                    ? listModelProviders(callModels, deadline.signal, activeScope === "workspace" ? { workspaceId: ctx.workspaceId } : {})
                    : Promise.resolve(null),
                activeScope === "session" && ctx.sessionName !== null ? callModels("session/options") : Promise.resolve(null),
                canManageModels
                    ? listConfigEntries(callModels, activeScope === "workspace" ? "workspace" : "service", deadline.signal)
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

            if (canManageModels) {
                providersPanel.renderProvidersList(providerStatuses);
            } else {
                providersPanel.renderProvidersList(null);
            }
            const preserveActiveEdit = !isBusy();
            if (activeScope === "service" || activeScope === "workspace") {
                formsController.renderModelsSessionForm(activeScope, null, aliases);
                formsController.renderModelsDefaultsForm(activeScope, configEntries, { preserveActiveEdit });
            } else {
                formsController.hideDefaultsForm();
                formsController.renderModelsSessionForm("session", sessionRes, aliases, { preserveActiveEdit });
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
                aliasRouteByName.clear();
                for (const item of aliases) {
                    aliasRouteByName.set(item.alias, `${item.provider}/${item.model}`);
                }
                const effectiveModelKey = activeScope === "service"
                    ? null
                    : configEntries?.get("PLURNK_MODEL")?.value?.trim() || null;
                const workspaceModelsHref = ctx.workspaceName
                    ? `/settings/models?workspace=${encodeURIComponent(ctx.workspaceName)}`
                    : "/settings/models";
                const activeWs = getWorkspace();
                const canReachService = canAccessServiceSettings();
                const canReachWorkspace = Boolean(ctx.workspaceName) && (activeWs ? resolveWorkspaceAcp(activeWs) : canReachService);
                $.cloneEach(aliasBody, "#workspace-model-alias-row", aliases, (itemEl, item) => {
                    const aliasEntry = configEntries?.get(`PLURNK_MODEL_${item.alias}`);
                    const entryOrigin = aliasEntry?.origin ?? "service";
                    const canWriteAlias = canManageModels && (configEntries === null || aliasEntry?.editable !== false);
                    const aliasEditable = activeScope === "service"
                        ? canWriteAlias
                        : (activeScope === "workspace" && canWriteAlias && entryOrigin === "workspace");
                    const aliasOverridable = activeScope === "workspace" && canWriteAlias && entryOrigin !== "workspace";
                    const aliasRemovable = activeScope === "service"
                        ? (configEntries === null || (aliasEntry?.editable !== false && (aliasEntry === undefined || aliasEntry.origin === "service")))
                        : (activeScope === "workspace" && ctx.workspaceId > 0 && aliasEntry?.origin === "workspace" && aliasEntry.editable !== false);
                    const aliasManageService = activeScope === "workspace" && entryOrigin === "service" && canReachService;
                    const aliasOriginVisible = activeScope === "workspace" || (activeScope === "service" && Boolean(aliasEntry && aliasEntry.origin !== "service"));
                    const isScopedActive = activeScope === "service"
                        ? item.active
                        : effectiveModelKey === item.alias;
                    the(itemEl, {
                        "alias-name": item.alias,
                        "alias-origin": entryOrigin,
                        "alias-origin-visible": aliasOriginVisible,
                        "alias-route": `${item.provider}/${item.model}`,
                        "alias-effort": item.effort ?? "Unspecified",
                        "alias-active": isScopedActive ? "Default" : "Configured",
                        "alias-badge": isScopedActive ? "accent" : "muted",
                        "alias-default": isScopedActive,
                        "alias-editable": aliasEditable,
                        "alias-overridable": aliasOverridable,
                        "alias-manage-service": aliasManageService,
                        "alias-removable": aliasRemovable,
                        "alias-primary-label": labels.primary,
                        "alias-child-label": labels.child,
                        "alias-primary-usable": rowUsable && !(activeScope === "service" && isScopedActive),
                        "model-session-usable": rowUsable,
                    });
                });
                the(modelsPanel, {
                    "models-can-manage": canManageModels,
                    "models-note-visible": !canManageModels && (canReachWorkspace || canReachService),
                    "models-can-reach-workspace": canReachWorkspace,
                    "models-can-reach-service": canReachService,
                    "models-note-both-scopes": canReachWorkspace && canReachService,
                    "models-workspace-href": workspaceModelsHref,
                    "alias-count": aliases.length,
                    "models-aliases-empty": aliases.length === 0,
                    "models-aliases-section-visible": canManageModels || aliases.length > 0,
                    "models-aliases-empty-visible": canManageModels && aliases.length === 0,
                });
                if (isBusy()) the(modelsPanel, "ws-settings-busy", true);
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
        const scope = getScope() === "workspace" ? "workspace" : "service";
        void runMutation(async () => {
            const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            const setFn = scope === "workspace" ? setWorkspaceConfig : setServiceConfig;
            await setFn(callDaemon, `PLURNK_MODEL_${alias}`, route);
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
        if (operation === "edit" || operation === "override") {
            const disclosure = $(article, 'details[data-family-disclosure="model-alias"]');
            const saveForm = $(article, "form[data-model-alias-save-form]");
            if (disclosure instanceof HTMLDetailsElement) disclosure.open = true;
            if (saveForm instanceof HTMLFormElement) {
                const aliasInput = $(saveForm, 'input[name="alias"]');
                const routeInput = $(saveForm, 'input[name="route"]');
                if (aliasInput instanceof HTMLInputElement) aliasInput.value = alias;
                if (routeInput instanceof HTMLInputElement) routeInput.value = aliasRouteByName.get(alias) ?? "";
                saveForm.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
                const focusTarget = routeInput instanceof HTMLElement
                    ? routeInput
                    : aliasInput instanceof HTMLElement ? aliasInput : null;
                focusTarget?.focus();
            }
            return;
        }
        void runMutation(async () => {
            if (operation === "remove") {
                const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
                const unsetFn = scope === "workspace" ? unsetWorkspaceConfig : unsetServiceConfig;
                await unsetFn(callTarget, `PLURNK_MODEL_${alias}`);
                modelSearchCache.invalidate();
                await onRefreshModels();
                return `Removed alias ${alias}.`;
            }
            return await formsController.applyScopedModelSelector(scope, operation, alias);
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
        void runMutation(() => formsController.applyScopedModelSelector(scope, operation, selector));
    });

    return {
        applyDaemonPolicy: (/** @type {import("./endpoints.js").DaemonPolicy | null} */ policy) => {
            providersPanel.applyDaemonPolicy(policy);
        },
        loadModelsCatalog,
        dispose() {
            clearCatalogDebounce();
            modelsLookup?.abort();
            catalogLookup?.abort();
            providersPanel.dispose();
            formsController.dispose();
            aliasRouteCombobox?.dispose();
        },
    };
}
