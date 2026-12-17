// {§web-workspace-settings} Service-scope Providers & API keys disclosure controller inside `/settings/models`.

import { $, on, the } from "on_the_money";
import { setServiceConfig, unsetServiceConfig } from "./config-actions.js";
import { isImeComposing } from "./ime.js";

/** @typedef {import("./config-actions.js").ModelProviderSummary} ModelProviderSummary */
/** @typedef {import("./config-actions.js").ProviderCredentialKey} ProviderCredentialKey */

/**
 * @param {ModelProviderSummary} provider
 * @returns {boolean}
 */
function isProviderConfigured(provider) {
    if (provider.ready) return true;
    if (provider.credentialKeys.some((item) => item.configured && item.origin !== "default")) return true;
    return Boolean(provider.baseUrlKey?.configured && provider.baseUrlKey.origin !== "default");
}

/**
 * @param {ModelProviderSummary} provider
 * @returns {readonly ProviderCredentialKey[]}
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
 * @param {ProviderCredentialKey} keyInfo
 * @returns {string}
 */
function formatProviderKeySource(keyInfo) {
    if (keyInfo.configured && keyInfo.origin === "host") {
        const label = keyInfo.editable ? "Set in host environment" : "Set in host environment (locked)";
        return !keyInfo.secret && keyInfo.value ? `${keyInfo.value} · ${label}` : label;
    }
    if (!keyInfo.editable) {
        return keyInfo.configured ? `(locked · ${keyInfo.origin ?? "host"})` : "(read-only)";
    }
    if (!keyInfo.configured) return "";
    const originTag = keyInfo.origin ? `(${keyInfo.origin})` : "(configured)";
    return !keyInfo.secret && keyInfo.value ? `${keyInfo.value} ${originTag}` : originTag;
}

/**
 * Mount the `Providers & API keys` disclosure inside `#workspace-settings`.
 *
 * @param {HTMLElement} article
 * @param {{
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly invalidateModelCache: () => void,
 *   readonly onRefreshModels: () => Promise<void>,
 * }} host
 */
export function mountModelProvidersPanel(article, {
    invoke,
    runMutation,
    setFeedback,
    invalidateModelCache,
    onRefreshModels,
}) {
    /** @type {readonly ModelProviderSummary[] | null} */
    let lastProviders = null;
    let providersFilterQuery = "";
    let providersShowUnconfigured = false;
    /** @type {{ provider: string, key: string } | null} */
    let editingProviderKey = null;
    let autoOpenedProviders = false;
    let userToggledProviders = false;
    let applyingAutoOpen = false;

    /**
     * @param {readonly ModelProviderSummary[] | null} providers
     * @param {boolean} [focusEdited]
     */
    function renderProvidersList(providers, focusEdited = false) {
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
                : "No ready providers configured.",
            "providers-count": visible.length,
            "providers-empty": visible.length === 0,
        });
        if (!autoOpenedProviders && !userToggledProviders) {
            autoOpenedProviders = true;
            if (readyCount === 0) {
                applyingAutoOpen = true;
                disclosure.open = true;
            }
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
                "provider-ready": provider.ready,
                "provider-show-id": showId,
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
                const clearable = keyInfo.configured && keyInfo.origin === "service" && keyInfo.editable;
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
                    "provider-key-action-label": keyInfo.configured ? "Change" : "Set",
                    "provider-key-aria": `${provider.providerName} ${keyInfo.key}`,
                    "provider-key-placeholder": placeholder,
                    "key-configured": keyInfo.configured,
                    "key-editable": keyInfo.editable,
                    "key-clearable": clearable,
                    "key-editing": isEditing,
                    "key-actions-visible": keyInfo.editable && !isEditing,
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

    const offs = [
        on(article, "toggle", "details[data-providers-disclosure]", () => {
            if (applyingAutoOpen) {
                applyingAutoOpen = false;
                return;
            }
            userToggledProviders = true;
        }),
        on(article, "input", "input[data-providers-filter]", (_event, input) => {
            if (!(input instanceof HTMLInputElement)) return;
            providersFilterQuery = input.value;
            editingProviderKey = null;
            renderProvidersList(lastProviders);
        }),
        on(article, "change", "input[data-providers-show-unconfigured]", (_event, input) => {
            if (!(input instanceof HTMLInputElement)) return;
            providersShowUnconfigured = input.checked;
            editingProviderKey = null;
            renderProvidersList(lastProviders);
        }),
        on(article, "submit", "[data-provider-key-actions]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement)) return;
            const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
            const operation = submitter?.value ?? "set";
            const data = new FormData(form);
            const provider = String(data.get("provider") ?? "").trim();
            const key = String(data.get("key") ?? "").trim();
            if (!provider || !key) return;
            if (operation === "set") {
                editingProviderKey = { provider, key };
                renderProvidersList(lastProviders, true);
                return;
            }
            if (operation === "unset") {
                void runMutation(async () => {
                    const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
                    await unsetServiceConfig(callDaemon, key);
                    editingProviderKey = null;
                    invalidateModelCache();
                    await onRefreshModels();
                    return `Cleared ${key}.`;
                });
            }
        }),
        on(article, "click", "[data-provider-key-cancel]", () => {
            if (editingProviderKey === null) return;
            editingProviderKey = null;
            renderProvidersList(lastProviders);
        }),
        on(article, "keydown", "input[data-provider-key-input]", (event) => {
            if (event instanceof KeyboardEvent && !isImeComposing(event) && event.key === "Escape" && editingProviderKey !== null) {
                event.preventDefault();
                editingProviderKey = null;
                renderProvidersList(lastProviders);
            }
        }),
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
                invalidateModelCache();
                await onRefreshModels();
                return `Saved ${key}.`;
            });
        }),
    ];

    return {
        renderProvidersList,
        dispose() {
            for (const off of offs) off();
        },
    };
}
