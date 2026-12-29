// {§web-workspace-settings} Service- and workspace-scope Providers & API keys and custom endpoint disclosure controller inside `/settings/models`.

import { $, $$, on, the } from "on_the_money";
import {
    setServiceConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { daemonPolicy } from "./endpoints.js";
import { isImeComposing } from "./ime.js";
import { formatHttpEgressPolicyNote } from "./workspace-settings-families-policy.js";

/** @typedef {import("./config-actions.js").ModelProviderSummary} ModelProviderSummary */
/** @typedef {import("./config-actions.js").ProviderCredentialKey} ProviderCredentialKey */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */

const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const ENV_KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ALIAS_NAME_RE = /^[a-zA-Z0-9_-]+$/u;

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
 * Whether `provider` has at least one client-editable key already configured above `"default"`.
 * @param {ModelProviderSummary} provider
 * @returns {boolean}
 */
function isProviderEditableConfigured(provider) {
    if (provider.credentialKeys.some((item) => item.configured && item.origin !== "default" && item.editable)) {
        return true;
    }
    return Boolean(provider.baseUrlKey?.configured && provider.baseUrlKey.origin !== "default" && provider.baseUrlKey.editable);
}

/**
 * Whether `provider` is currently unconfigured and exposes at least one client-editable key for BYOK setup.
 * @param {ModelProviderSummary} provider
 * @returns {boolean}
 */
function isProviderEditableUnconfigured(provider) {
    if (isProviderConfigured(provider)) return false;
    return provider.credentialKeys.some((item) => item.editable) || Boolean(provider.baseUrlKey?.editable);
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
 * @param {"service" | "workspace"} [activeScope]
 * @returns {string}
 */
function formatProviderKeySource(keyInfo, activeScope = "service") {
    if (keyInfo.configured && keyInfo.origin === "host") {
        const label = keyInfo.editable ? "Set in host environment" : "Set in host environment (locked)";
        return !keyInfo.secret && keyInfo.value ? `${keyInfo.value} · ${label}` : label;
    }
    if (activeScope === "workspace" && keyInfo.configured && keyInfo.origin === "service") {
        const label = keyInfo.editable ? "inherited (service)" : "inherited (service · locked)";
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
 *   readonly getScope?: () => SettingsScope,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly invalidateModelCache: () => void,
 *   readonly onRefreshModels: () => Promise<void>,
 * }} host
 */
export function mountModelProvidersPanel(article, {
    getScope = () => "service",
    invoke,
    runMutation,
    setFeedback,
    invalidateModelCache,
    onRefreshModels,
}) {
    /** @type {readonly ModelProviderSummary[] | null} */
    let lastProviders = null;
    let providersFilterQuery = "";
    let providersShowUnconfigured = true;
    let userToggledUnconfigured = false;
    /** @type {{ provider: string, key: string } | null} */
    let editingProviderKey = null;
    let autoOpenedProviders = false;
    let userToggledProviders = false;
    let applyingAutoOpen = false;
    /** @type {"service" | "workspace"} */
    let lastRenderedScope = "service";

    function activeDefinitionScope() {
        return getScope() === "workspace" ? "workspace" : "service";
    }

    /**
     * Reflect `policy.providers` (`publicOnly`, `httpsOnly`, `hosts`) onto custom provider endpoint controls across `service` and `workspace` scopes.
     * @param {import("./endpoints.js").DaemonPolicy | null} [policy]
     */
    function applyDaemonPolicy(policy = daemonPolicy()) {
        const providersNote = $(article, '[data-policy-note="providers"]');
        const noteText = getScope() === "session" ? "" : formatHttpEgressPolicyNote(policy?.providers, "provider endpoints");
        if (providersNote instanceof HTMLElement) {
            providersNote.hidden = noteText.length === 0;
            providersNote.textContent = noteText;
        }
    }

    /**
     * @param {readonly ModelProviderSummary[] | null} providers
     * @param {boolean} [focusEdited]
     */
    function renderProvidersList(providers, focusEdited = false) {
        applyDaemonPolicy();
        const activeScope = activeDefinitionScope();
        if (activeScope !== lastRenderedScope) {
            lastRenderedScope = activeScope;
            autoOpenedProviders = false;
            editingProviderKey = null;
        }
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
        const hasEditableConfigured = providers.some(isProviderEditableConfigured);
        const hasEditableUnconfigured = providers.some(isProviderEditableUnconfigured);
        const needsByokOnboarding = readyCount === 0 || (!hasEditableConfigured && hasEditableUnconfigured);
        if (!autoOpenedProviders && !userToggledProviders) {
            autoOpenedProviders = true;
            if (needsByokOnboarding) {
                if (!userToggledUnconfigured && hasEditableUnconfigured) {
                    providersShowUnconfigured = true;
                    const showToggle = $(disclosure, "input[data-providers-show-unconfigured]");
                    if (showToggle instanceof HTMLInputElement) showToggle.checked = true;
                }
                if (!disclosure.open) {
                    applyingAutoOpen = true;
                    disclosure.open = true;
                }
            }
        }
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
        const openProviders = new Set(
            $$(tbody, "li[data-provider-id]")
                .filter((el) => $(el, "details[data-entity-disclosure]")?.hasAttribute("open"))
                .map((el) => el.getAttribute("data-provider-id") ?? "")
                .filter(Boolean),
        );
        const autoExpandFiltered = needle !== "" && visible.length <= 3;
        $.cloneEach(tbody, "#provider-credential-row", visible, (row, provider) => {
            const statusText = provider.ready ? "Ready" : (provider.readiness || "Not configured");
            const showId = provider.providerName.trim().toLowerCase() !== provider.provider.trim().toLowerCase();
            const keys = visibleKeysForProvider(provider);
            const keysSummary = keys.map((keyInfo) => {
                const src = formatProviderKeySource(keyInfo, activeScope);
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
                const clearable = keyInfo.configured && keyInfo.origin === activeScope && keyInfo.editable;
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
                    "provider-key-source": formatProviderKeySource(keyInfo, activeScope),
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
            userToggledUnconfigured = true;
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
                const scope = activeDefinitionScope();
                void runMutation(async () => {
                    const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
                    const unsetFn = scope === "workspace" ? unsetWorkspaceConfig : unsetServiceConfig;
                    await unsetFn(callDaemon, key);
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
            const scope = activeDefinitionScope();
            void runMutation(async () => {
                const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
                const setFn = scope === "workspace" ? setWorkspaceConfig : setServiceConfig;
                await setFn(callDaemon, key, value);
                editingProviderKey = null;
                invalidateModelCache();
                await onRefreshModels();
                return `Saved ${key}.`;
            });
        }),
        on(article, "submit", "form[data-custom-provider-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement)) return;
            const data = new FormData(form);
            const providerId = String(data.get("providerId") ?? "").trim().toLowerCase();
            const adapter = String(data.get("adapter") ?? "openai-compatible").trim() === "llama-server"
                ? "llama-server"
                : "openai-compatible";
            const baseUrl = String(data.get("baseUrl") ?? "").trim();
            const apiKey = String(data.get("apiKey") ?? "").trim();
            const rawApiKeyEnv = String(data.get("apiKeyEnv") ?? "").trim();
            const modelId = String(data.get("modelId") ?? "").trim();
            const rawAlias = String(data.get("alias") ?? "").trim();

            if (!CUSTOM_PROVIDER_ID_RE.test(providerId)) {
                setFeedback(false, "Provider ID must use lowercase letters, digits, and single hyphens (e.g. my-vllm).", "", "error");
                return;
            }
            let parsedUrl;
            try {
                parsedUrl = new URL(baseUrl);
            } catch {
                parsedUrl = null;
            }
            if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
                setFeedback(false, "Enter an HTTP or HTTPS Base URL (e.g. https://llm.example.com/v1).", "", "error");
                return;
            }
            if (daemonPolicy()?.providers?.httpsOnly === true && parsedUrl.protocol !== "https:") {
                setFeedback(false, "Enter an HTTPS Base URL (plain HTTP is refused by daemon policy).", "", "error");
                return;
            }
            const prefix = providerId.replaceAll(/[^a-zA-Z0-9]/gu, "_").toUpperCase();
            const resolvedKeyEnv = rawApiKeyEnv || (apiKey ? `${prefix}_API_KEY` : "");
            if (resolvedKeyEnv && (!ENV_KEY_NAME_RE.test(resolvedKeyEnv) || resolvedKeyEnv.startsWith("PLURNK_SERVICE_"))) {
                setFeedback(false, "Key variable must be a valid environment variable name outside PLURNK_SERVICE_*.", "", "error");
                return;
            }
            if (rawAlias && !modelId) {
                setFeedback(false, "Enter a Model ID for the alias, or leave Alias name blank.", "", "error");
                return;
            }
            const resolvedAlias = modelId ? (rawAlias || providerId) : "";
            if (resolvedAlias && !ALIAS_NAME_RE.test(resolvedAlias)) {
                setFeedback(false, "Alias names use letters, digits, hyphens, or underscores.", "", "error");
                return;
            }

            const scope = activeDefinitionScope();
            void runMutation(async () => {
                const callDaemon = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
                const setFn = scope === "workspace" ? setWorkspaceConfig : setServiceConfig;
                await setFn(callDaemon, `PLURNK_PROVIDERS_PROVIDER_${prefix}_BASE_URL`, baseUrl);
                await setFn(callDaemon, `PLURNK_PROVIDERS_PROVIDER_${prefix}_ADAPTER`, adapter);
                if (apiKey && resolvedKeyEnv) {
                    await setFn(callDaemon, resolvedKeyEnv, apiKey, { secret: true });
                }
                if (resolvedKeyEnv) {
                    await setFn(callDaemon, `PLURNK_PROVIDERS_PROVIDER_${prefix}_API_KEY_ENV`, resolvedKeyEnv);
                }
                if (resolvedAlias && modelId) {
                    await setFn(callDaemon, `PLURNK_MODEL_${resolvedAlias}`, `${providerId}/${modelId}`);
                }
                form.reset();
                const customDisc = form.closest("details[data-custom-provider-disclosure]");
                if (customDisc instanceof HTMLDetailsElement) customDisc.open = false;
                invalidateModelCache();
                await onRefreshModels();
                return resolvedAlias
                    ? `Saved endpoint ${providerId} (${baseUrl}) with alias ${resolvedAlias} → ${providerId}/${modelId}.`
                    : `Saved endpoint ${providerId} (${baseUrl}).`;
            });
        }),
    ];

    applyDaemonPolicy();

    return {
        applyDaemonPolicy,
        renderProvidersList,
        dispose() {
            for (const off of offs) off();
        },
    };
}
