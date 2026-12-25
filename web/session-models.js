import { flattenConfigSelectOptions, parseSessionConfigOptions } from "@plurnk/plurnk-client-kit";
import { isRecord } from "@plurnk/plurnk-contracts";

/**
 * Normalize ACPv2 `configOptions` entries (`configId` -> `id`) before delegating to `parseSessionConfigOptions`.
 * @param {unknown} rawConfigOptions
 */
export function readSessionConfigOptions(rawConfigOptions) {
    const normalized = Array.isArray(rawConfigOptions)
        ? rawConfigOptions.map((item) =>
            isRecord(item) && typeof item.id !== "string" && typeof item.configId === "string"
                ? { ...item, id: item.configId }
                : item)
        : rawConfigOptions;
    return parseSessionConfigOptions(normalized);
}

/** @typedef {(kind: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>} Action */
/** @typedef {import("@plurnk/plurnk-contracts").ModelRoute} ModelRoute */
/** @typedef {import("@plurnk/plurnk-contracts").ModelCatalogCost} ModelCatalogCost */
/** @typedef {import("@plurnk/plurnk-contracts").ModelCatalogEntry} ModelCatalogEntry */
/** @typedef {import("@plurnk/plurnk-contracts").ModelCatalogPage} ModelCatalogPage */
/** @typedef {NonNullable<import("@plurnk/plurnk-contracts").ModelCatalogQuery["sort"]>} ModelCatalogSort */
/** @typedef {ModelRoute & { readonly alias: string, readonly active: boolean }} ModelAliasEntry */
/**
 * @typedef {{
 *   readonly value: string,
 *   readonly kind: "inherit" | "alias" | "catalog",
 *   readonly primary: string,
 *   readonly secondary: string,
 *   readonly efforts: readonly string[],
 *   readonly defaultEffort: string,
 * }} ModelChoice
 */
/**
 * @typedef {{
 *   readonly efforts: readonly string[],
 *   readonly defaultEffort: string,
 * }} ResolvedModelEfforts
 */

const MODEL_SEARCH_CACHE_MAX = 48;
const EXACT_NUMBER_FORMAT = new Intl.NumberFormat("en-US");

/** {§web-workspace-settings} {§web-session-commands} Shared validation for native forms and slash commands.
 * @param {ModelRoute | null} model
 */
export const modelLabel = (model) => model === null ? "Not selected" : `${model.alias ? `${model.alias} — ` : ""}${model.provider}/${model.model}`;

/**
 * Exact comma-grouped context token count (e.g. `200,000`, `1,048,576`).
 * @param {number | null | undefined} tokens
 * @returns {string}
 */
export function formatContextExact(tokens) {
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "—";
    return EXACT_NUMBER_FORMAT.format(Math.trunc(tokens));
}

/**
 * Compact human-readable context size (e.g. `200k`, `1M`).
 * @param {number | null | undefined} tokens
 * @returns {string}
 */
export function formatContextTokens(tokens) {
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "";
    if (tokens >= 1_000_000) {
        const millions = tokens / 1_000_000;
        return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
    }
    if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
    return String(tokens);
}

/**
 * Format a single USD-per-1M rate without trailing noise.
 * @param {number} rate
 * @returns {string}
 */
function formatUsdRate(rate) {
    if (rate === 0) return "$0";
    if (rate >= 1) return `$${Number(rate.toFixed(2))}`;
    if (rate >= 0.01) return `$${Number(rate.toFixed(3))}`;
    return `$${Number(rate.toFixed(4))}`;
}

/**
 * Compact catalog pricing display (`Free`, `$in / $out`, or `—`).
 * @param {ModelCatalogCost | null | undefined} cost
 * @returns {string}
 */
export function formatModelPrice(cost) {
    if (!cost) return "—";
    if (cost.inputPer1M === 0 && cost.outputPer1M === 0) return "Free";
    return `${formatUsdRate(cost.inputPer1M)} / ${formatUsdRate(cost.outputPer1M)}`;
}

/** @type {readonly { readonly id: string, readonly glyph: string, readonly label: string }[]} */
export const INPUT_MODALITY_BADGES = Object.freeze([
    Object.freeze({ id: "image", glyph: "🖼️", label: "Image input" }),
    Object.freeze({ id: "audio", glyph: "🎵", label: "Audio input" }),
    Object.freeze({ id: "pdf", glyph: "📄", label: "PDF input" }),
]);

/**
 * Compact space-joined modality glyphs for non-text `capabilities.inputModalities` (`""` for text-only).
 * @param {readonly string[] | null | undefined} inputModalities
 * @returns {string}
 */
export function formatInputModalityGlyphs(inputModalities) {
    if (!Array.isArray(inputModalities) || inputModalities.length === 0) return "";
    const supported = new Set(inputModalities);
    return INPUT_MODALITY_BADGES.filter(({ id }) => supported.has(id)).map(({ glyph }) => glyph).join(" ");
}

/**
 * Detailed pricing breakdown for cell tooltips.
 * @param {ModelCatalogCost | null | undefined} cost
 * @returns {string}
 */
export function formatModelPriceDetail(cost) {
    if (!cost) return "Pricing unavailable";
    if (cost.inputPer1M === 0 && cost.outputPer1M === 0) return "Free ($0 / 1M tokens)";
    const parts = [
        `Input: ${formatUsdRate(cost.inputPer1M)}/1M`,
        `Output: ${formatUsdRate(cost.outputPer1M)}/1M`,
    ];
    if (typeof cost.cacheReadPer1M === "number") parts.push(`Cache read: ${formatUsdRate(cost.cacheReadPer1M)}/1M`);
    if (typeof cost.cacheWritePer1M === "number") parts.push(`Cache write: ${formatUsdRate(cost.cacheWritePer1M)}/1M`);
    if (typeof cost.reasoningPer1M === "number") parts.push(`Reasoning: ${formatUsdRate(cost.reasoningPer1M)}/1M`);
    return parts.join(" · ");
}

/**
 * @param {Action} call
 * @param {AbortSignal} [signal]
 * @param {{ readonly workspaceId?: number }} [options]
 * @returns {Promise<ModelAliasEntry[]>}
 */
export async function listAliases(call, signal, options) {
    const { Validator } = await import("@plurnk/plurnk-contracts");
    const params = typeof options?.workspaceId === "number" && options.workspaceId > 0
        ? { _meta: { plurnk: { workspaceId: options.workspaceId } } }
        : {};
    const result = /** @type {{providers?: Array<{_meta?: {plurnk?: ModelRoute & {active: boolean}}}>}} */ (
        await call("providers/list", params, signal)
    );
    if (!Array.isArray(result?.providers)) throw new Error("Alias listing is invalid.");
    return result.providers.map((entry) => {
        const alias = entry?._meta?.plurnk;
        if (typeof alias?.alias !== "string" || typeof alias?.active !== "boolean") {
            throw new Error("Alias listing is invalid.");
        }
        return {
            ...alias,
            ...Validator.assertModelRoute({
                alias: alias.alias,
                provider: alias.provider,
                model: alias.model,
                ...(alias.effort === undefined ? {} : { effort: alias.effort, effortSource: alias.effortSource }),
            }),
            alias: alias.alias,
            active: alias.active,
        };
    });
}

/**
 * @param {Action} call
 * @param {string} [search]
 * @param {{
 *   readonly offset?: number,
 *   readonly limit?: number,
 *   readonly provider?: string,
 *   readonly availability?: "configured" | "all",
 *   readonly minInputPer1M?: number,
 *   readonly maxInputPer1M?: number,
 *   readonly sort?: ModelCatalogSort,
 *   readonly includeAliases?: boolean,
 *   readonly workspaceId?: number,
 *   readonly signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{ aliases: ModelAliasEntry[], catalog: ModelCatalogPage, providers: readonly string[] }>}
 */
export async function listModels(call, search = "", options = {}) {
    const { Validator } = await import("@plurnk/plurnk-contracts");
    const needle = search.trim().toLowerCase();
    const providerFilter = options.provider?.trim().toLowerCase() ?? "";
    const limit = Math.min(100, Math.max(1, options.limit ?? 100));
    const offset = Math.max(0, options.offset ?? 0);
    const availability = options.availability ?? "configured";
    const includeAliases = options.includeAliases !== false;
    const workspaceId = typeof options.workspaceId === "number" && options.workspaceId > 0
        ? options.workspaceId
        : undefined;
    const minInputPer1M = typeof options.minInputPer1M === "number" && Number.isFinite(options.minInputPer1M) && options.minInputPer1M >= 0
        ? options.minInputPer1M
        : undefined;
    const maxInputPer1M = typeof options.maxInputPer1M === "number" && Number.isFinite(options.maxInputPer1M) && options.maxInputPer1M >= 0
        ? options.maxInputPer1M
        : undefined;
    const sort = options.sort && options.sort !== "selector" ? options.sort : undefined;
    const [rawAliases, rawCatalog] = await Promise.all([
        includeAliases
            ? listAliases(call, options.signal, workspaceId !== undefined ? { workspaceId } : undefined)
            : Promise.resolve(/** @type {ModelAliasEntry[]} */ ([])),
        call("models.list", {
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(needle ? { search: needle } : {}),
            ...(providerFilter ? { provider: providerFilter } : {}),
            availability,
            ...(minInputPer1M !== undefined ? { minInputPer1M } : {}),
            ...(maxInputPer1M !== undefined ? { maxInputPer1M } : {}),
            ...(sort !== undefined ? { sort } : {}),
            ...(offset > 0 ? { offset } : {}),
            limit,
        }, options.signal),
    ]);
    const aliases = rawAliases.filter((alias) => {
        if (providerFilter && alias.provider.toLowerCase() !== providerFilter) return false;
        if (!needle) return true;
        return modelLabel(alias).toLowerCase().includes(needle)
            || alias.alias.toLowerCase().includes(needle)
            || `${alias.provider}/${alias.model}`.toLowerCase().includes(needle);
    });
    const catalog = Validator.assertModelCatalogPage(rawCatalog);
    const providers = catalog.providers ?? [];
    return { aliases, catalog, providers };
}

/**
 * Rank and deduplicate `inherit`, declared aliases, and ready catalog entries for combobox and slash completion.
 * @param {{
 *   readonly query?: string,
 *   readonly aliases?: readonly ModelAliasEntry[],
 *   readonly catalogItems?: readonly ModelCatalogEntry[],
 *   readonly includeInherit?: boolean,
 *   readonly effortsBySelector?: ReadonlyMap<string, ResolvedModelEfforts>,
 * }} input
 * @returns {ModelChoice[]}
 */
export function rankModelChoices({
    query = "",
    aliases = [],
    catalogItems = [],
    includeInherit = false,
    effortsBySelector,
}) {
    const needle = query.trim().toLowerCase();
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {ModelChoice[]} */
    const out = [];

    const pushUnique = (/** @type {ModelChoice} */ choice) => {
        if (!choice.value || seen.has(choice.value)) return;
        seen.add(choice.value);
        out.push(choice);
    };

    if (includeInherit && (!needle || "inherit".includes(needle) || "inherit session model".includes(needle))) {
        pushUnique({
            value: "inherit",
            kind: "inherit",
            primary: "inherit",
            secondary: "Inherit session model",
            efforts: [],
            defaultEffort: "",
        });
    }

    /** @type {Map<string, readonly string[]>} */
    const catalogEfforts = new Map();
    for (const item of catalogItems) {
        catalogEfforts.set(item.selector, item.capabilities.efforts);
    }

    /** @type {ModelAliasEntry[]} */
    const aliasPrefix = [];
    /** @type {ModelAliasEntry[]} */
    const aliasSubstring = [];
    for (const alias of aliases) {
        const aliasLower = alias.alias.toLowerCase();
        const routeLower = `${alias.provider}/${alias.model}`.toLowerCase();
        if (!needle || aliasLower.startsWith(needle) || routeLower.startsWith(needle)) {
            aliasPrefix.push(alias);
        } else if (aliasLower.includes(needle) || routeLower.includes(needle)) {
            aliasSubstring.push(alias);
        }
    }
    for (const alias of [...aliasPrefix, ...aliasSubstring]) {
        const route = `${alias.provider}/${alias.model}`;
        const cached = effortsBySelector?.get(alias.alias) ?? effortsBySelector?.get(route);
        const efforts = cached?.efforts.length
            ? cached.efforts
            : (catalogEfforts.get(route) ?? []);
        const secondaryParts = [route];
        if (alias.effort) secondaryParts.push(`effort: ${alias.effort}`);
        if (alias.active) secondaryParts.push("default");
        pushUnique({
            value: alias.alias,
            kind: "alias",
            primary: alias.alias,
            secondary: secondaryParts.join(" · "),
            efforts,
            defaultEffort: alias.effort ?? cached?.defaultEffort ?? "",
        });
    }

    const readyCatalog = catalogItems.filter((item) => item.readiness.ready);
    /** @type {ModelCatalogEntry[]} */
    const catalogExactOrPrefix = [];
    /** @type {ModelCatalogEntry[]} */
    const catalogModelPrefix = [];
    /** @type {ModelCatalogEntry[]} */
    const catalogSubstring = [];
    for (const item of readyCatalog) {
        if (!needle) {
            catalogExactOrPrefix.push(item);
            continue;
        }
        const selectorLower = item.selector.toLowerCase();
        const modelLower = item.model.toLowerCase();
        const nameLower = item.modelName.toLowerCase();
        if (selectorLower === needle || selectorLower.startsWith(needle)) {
            catalogExactOrPrefix.push(item);
        } else if (modelLower.startsWith(needle) || nameLower.startsWith(needle)) {
            catalogModelPrefix.push(item);
        } else if (
            selectorLower.includes(needle)
            || modelLower.includes(needle)
            || nameLower.includes(needle)
            || item.providerName.toLowerCase().includes(needle)
        ) {
            catalogSubstring.push(item);
        }
    }

    for (const item of [...catalogExactOrPrefix, ...catalogModelPrefix, ...catalogSubstring]) {
        const ctxLabel = formatContextTokens(item.limits.contextTokens);
        const priceLabel = item.cost ? formatModelPrice(item.cost) : "";
        const modalityGlyphs = formatInputModalityGlyphs(item.capabilities.inputModalities);
        const secondaryParts = [];
        if (item.modelName && item.modelName !== item.selector && item.modelName !== item.model) {
            secondaryParts.push(item.modelName);
        }
        if (modalityGlyphs) secondaryParts.push(modalityGlyphs);
        if (ctxLabel) secondaryParts.push(ctxLabel);
        if (priceLabel && priceLabel !== "—") secondaryParts.push(priceLabel);
        pushUnique({
            value: item.selector,
            kind: "catalog",
            primary: item.selector,
            secondary: secondaryParts.join(" · "),
            efforts: item.capabilities.efforts,
            defaultEffort: "",
        });
    }

    return out;
}

/**
 * {§web-workspace-settings} {§web-session-commands} Shared live model-search and effort-resolution cache.
 * @param {Action} call
 * @param {{ readonly getWorkspaceId?: () => number }} [cacheOptions]
 */
export function createModelSearchCache(call, { getWorkspaceId } = {}) {
    /** @type {ModelAliasEntry[] | null} */
    let cachedAliases = null;
    let cachedAliasesWsId = 0;
    /** @type {Map<string, ModelCatalogPage>} */
    const catalogPages = new Map();
    /** @type {Map<string, ResolvedModelEfforts>} */
    const effortsBySelector = new Map();
    /** @type {Map<string, string>} */
    const aliasRouteByName = new Map();
    /** @type {Set<string>} */
    const knownProviders = new Set();

    /** @param {readonly string[]} providers */
    function recordProviders(providers) {
        for (const provider of providers) {
            if (provider) knownProviders.add(provider);
        }
    }

    /** @param {readonly ModelCatalogEntry[]} items */
    function recordCatalogItems(items) {
        for (const item of items) {
            if (item.provider) knownProviders.add(item.provider);
            effortsBySelector.set(item.selector, {
                efforts: item.capabilities.efforts,
                defaultEffort: "",
            });
        }
        for (const [aliasName, route] of aliasRouteByName) {
            const routeEntry = effortsBySelector.get(route);
            const existing = effortsBySelector.get(aliasName);
            if (routeEntry && routeEntry.efforts.length > 0 && (!existing || existing.efforts.length === 0)) {
                effortsBySelector.set(aliasName, {
                    efforts: routeEntry.efforts,
                    defaultEffort: existing?.defaultEffort ?? "",
                });
            }
        }
    }

    /** @param {readonly ModelAliasEntry[]} aliases */
    function recordAliases(aliases) {
        cachedAliases = [...aliases];
        cachedAliasesWsId = currentWorkspaceId();
        aliasRouteByName.clear();
        for (const alias of aliases) {
            if (alias.provider) knownProviders.add(alias.provider);
            const route = `${alias.provider}/${alias.model}`;
            aliasRouteByName.set(alias.alias, route);
            const existing = effortsBySelector.get(alias.alias);
            const routeEntry = effortsBySelector.get(route);
            effortsBySelector.set(alias.alias, {
                efforts: existing?.efforts.length ? existing.efforts : (routeEntry?.efforts ?? []),
                defaultEffort: alias.effort ?? existing?.defaultEffort ?? "",
            });
        }
    }

    /**
     * @param {string} selector
     * @param {readonly string[]} efforts
     * @param {string} [defaultEffort]
     */
    function seedEfforts(selector, efforts, defaultEffort = "") {
        if (!selector || efforts.length === 0) return;
        const existing = effortsBySelector.get(selector);
        if (!existing || existing.efforts.length === 0) {
            effortsBySelector.set(selector, {
                efforts: [...efforts],
                defaultEffort: defaultEffort || existing?.defaultEffort || "",
            });
        }
    }

    function currentWorkspaceId() {
        const raw = typeof getWorkspaceId === "function" ? getWorkspaceId() : 0;
        return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0;
    }

    /** @param {AbortSignal} [signal] @param {boolean} [force] */
    async function loadAliases(signal, force = false) {
        const wsId = currentWorkspaceId();
        if (!force && cachedAliases !== null && cachedAliasesWsId === wsId) return cachedAliases;
        const aliases = await listAliases(call, signal);
        cachedAliasesWsId = wsId;
        recordAliases(aliases);
        return aliases;
    }

    /**
     * @param {string} query
     * @param {{ readonly limit?: number, readonly signal?: AbortSignal }} [options]
     * @returns {Promise<ModelCatalogPage>}
     */
    async function fetchCatalogPage(query, options = {}) {
        const { Validator } = await import("@plurnk/plurnk-contracts");
        const needle = query.trim().toLowerCase();
        const limit = Math.min(100, Math.max(1, options.limit ?? 50));
        const wsId = currentWorkspaceId();
        const cacheKey = `${wsId}\x00${limit}\x00${needle}`;
        const cached = catalogPages.get(cacheKey);
        if (cached !== undefined) return cached;
        const raw = await call("models.list", {
            ...(wsId > 0 ? { workspaceId: wsId } : {}),
            ...(needle ? { search: needle } : {}),
            availability: "configured",
            limit,
        }, options.signal);
        const page = Validator.assertModelCatalogPage(raw);
        recordProviders(page.providers ?? []);
        recordCatalogItems(page.items);
        if (catalogPages.size >= MODEL_SEARCH_CACHE_MAX) {
            const oldestKey = catalogPages.keys().next().value;
            if (oldestKey !== undefined) catalogPages.delete(oldestKey);
        }
        catalogPages.set(cacheKey, page);
        return page;
    }

    /**
     * @param {string} query
     * @param {{ readonly includeInherit?: boolean, readonly limit?: number, readonly signal?: AbortSignal }} [options]
     */
    async function search(query, options = {}) {
        const [aliases, page] = await Promise.all([
            loadAliases(options.signal),
            fetchCatalogPage(query, { limit: options.limit ?? 50, signal: options.signal }),
        ]);
        const items = rankModelChoices({
            query,
            aliases,
            catalogItems: page.items,
            includeInherit: options.includeInherit === true,
            effortsBySelector,
        });
        return {
            items,
            total: page.total,
            aliasesCount: aliases.length,
            hasMore: page.nextOffset !== undefined,
        };
    }

    /**
     * Return synchronous alias-only + cached choices before the network round-trip resolves.
     * @param {string} query
     * @param {{ readonly includeInherit?: boolean }} [options]
     */
    function searchCached(query, options = {}) {
        const needle = query.trim().toLowerCase();
        const wsId = currentWorkspaceId();
        const cachedPage = catalogPages.get(`${wsId}\x0050\x00${needle}`) ?? catalogPages.get(`${wsId}\x00100\x00${needle}`);
        return rankModelChoices({
            query,
            aliases: cachedAliases ?? [],
            catalogItems: cachedPage?.items ?? [],
            includeInherit: options.includeInherit === true,
            effortsBySelector,
        });
    }

    /**
     * Resolve exact supported efforts for any alias or catalog selector, querying `models.list` if outside page 1.
     * @param {string} selector
     * @param {AbortSignal} [signal]
     * @returns {Promise<ResolvedModelEfforts>}
     */
    async function resolveEfforts(selector, signal) {
        const trimmed = selector.trim();
        if (!trimmed || trimmed === "none" || trimmed === "inherit") {
            return { efforts: [], defaultEffort: "" };
        }
        if (cachedAliases === null) {
            await loadAliases(signal).catch(() => []);
        }
        const existing = effortsBySelector.get(trimmed);
        if (existing && existing.efforts.length > 0) return existing;
        const route = aliasRouteByName.get(trimmed) ?? trimmed;
        const routeExisting = effortsBySelector.get(route);
        if (routeExisting && routeExisting.efforts.length > 0) {
            const resolved = { efforts: routeExisting.efforts, defaultEffort: existing?.defaultEffort ?? "" };
            effortsBySelector.set(trimmed, resolved);
            return resolved;
        }
        if (route.includes("/")) {
            await fetchCatalogPage(route, { limit: 20, signal }).catch(() => null);
            const afterFetch = effortsBySelector.get(route);
            if (afterFetch && afterFetch.efforts.length > 0) {
                const resolved = { efforts: afterFetch.efforts, defaultEffort: existing?.defaultEffort ?? "" };
                effortsBySelector.set(trimmed, resolved);
                return resolved;
            }
        }
        return existing ?? { efforts: [], defaultEffort: "" };
    }

    /** @param {string} selector */
    function getCachedEfforts(selector) {
        const trimmed = selector.trim();
        if (!trimmed) return undefined;
        const direct = effortsBySelector.get(trimmed);
        if (direct && direct.efforts.length > 0) return direct;
        const route = aliasRouteByName.get(trimmed);
        if (route) {
            const byRoute = effortsBySelector.get(route);
            if (byRoute && byRoute.efforts.length > 0) {
                return { efforts: byRoute.efforts, defaultEffort: direct?.defaultEffort ?? "" };
            }
        }
        return direct;
    }

    function invalidate() {
        cachedAliases = null;
        catalogPages.clear();
    }

    return {
        loadAliases,
        recordAliases,
        recordCatalogItems,
        recordProviders,
        getKnownProviders: () => [...knownProviders].toSorted(),
        seedEfforts,
        search,
        searchCached,
        resolveEfforts,
        getCachedEfforts,
        invalidate,
        effortsBySelector,
    };
}

/** @param {Action} call @param {string} selector @param {string} [effort] */
export async function sessionModel(call, selector, effort) {
    const { Validator } = await import("@plurnk/plurnk-contracts");
    let response = await call("session/set_config_option", { configId: "model", value: selector });
    if (effort !== undefined) {
        response = await call("session/set_config_option", { configId: "thought_level", value: effort });
    }
    const status = /** @type {{_meta?: {plurnk?: {status?: Record<string, unknown>}}}} */ (response)?._meta?.plurnk?.status;
    if (!status || !Object.hasOwn(status, "model")) throw new Error("Model result is invalid.");
    return Validator.assertModelRoute(status.model);
}

/** @param {Action} call @param {string} selection */
export async function sessionEffort(call, selection) {
    const { Validator } = await import("@plurnk/plurnk-contracts");
    const response = /** @type {{configOptions?: unknown, _meta?: {plurnk?: {status?: Record<string, unknown>}}}} */ (
        await call("session/set_config_option", { configId: "thought_level", value: selection })
    );
    const status = response?._meta?.plurnk?.status;
    if (!Array.isArray(response?.configOptions) || !status || !Object.hasOwn(status, "model")) {
        throw new Error("Effort result is invalid.");
    }
    const { thoughtLevel } = readSessionConfigOptions(response.configOptions);
    const model = status.model !== null ? Validator.assertModelRoute(status.model) : null;
    const supported = thoughtLevel && model !== null
        ? thoughtLevel.options.map((option) => Validator.assertEffort(option.value))
        : [];
    const rawEffort = model?.effort ?? (typeof thoughtLevel?.currentValue === "string" && thoughtLevel.currentValue ? thoughtLevel.currentValue : undefined);
    if (model === null || rawEffort === undefined) {
        return { effort: null, source: "default", supported };
    }
    return {
        effort: Validator.assertEffort(rawEffort),
        source: model.effortSource ?? "default",
        supported,
    };
}

/** @param {Action} call @param {"persona" | "child" | "mode"} configId @param {string} [selection] */
export async function sessionConfigOption(call, configId, selection) {
    const response = /** @type {{configOptions?: unknown}} */ (
        await call(
            selection === undefined ? "session/options" : "session/set_config_option",
            selection === undefined ? {} : { configId, value: selection },
        )
    );
    if (!Array.isArray(response?.configOptions)) {
        throw new Error("Configuration options result is invalid.");
    }
    const parsed = readSessionConfigOptions(response.configOptions);
    const option = parsed.byId.get(configId);
    const currentValue = typeof option?.currentValue === "string" ? option.currentValue : "";
    const supported = option
        ? flattenConfigSelectOptions(option.options).map((item) => item.value).filter(Boolean)
        : [];
    return { currentValue, supported };
}
