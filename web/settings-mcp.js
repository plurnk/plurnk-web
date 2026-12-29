// {§web-workspace-settings} MCP server configuration, repeatable write-only secrets, and OAuth controller.

import { tokenizeSlashArgs } from "@plurnk/plurnk-client-kit";
import { $, $$, on, the } from "on_the_money";
import { isRecord } from "./session-translator.js";

const SHELL_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
export const MCP_ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
export const DEFAULT_BEARER_PLACEHOLDER = "Paste token or ${ENV_VAR}";
export const DEFAULT_APIKEY_PLACEHOLDER = "Paste API key or ${ENV_VAR}";

/**
 * Parse optional activation posture (`"opt-in"` -> `"opt-in"`; default/`"active"`/`""` -> `undefined` so `"active"` calls omit `posture`).
 * @param {unknown} raw
 * @returns {"opt-in" | undefined}
 */
export function parseActivationPosture(raw) {
    return String(raw ?? "").trim() === "opt-in" ? "opt-in" : undefined;
}

/**
 * Parse repeatable `(secretName, secretValue)` rows from a form.
 * @param {HTMLFormElement} form
 * @returns {{ readonly secretNames: readonly string[], readonly secrets: Readonly<Record<string, string>> }}
 */
export function parseMcpSecretRows(form) {
    const data = new FormData(form);
    const names = data.getAll("secretName").map((v) => String(v).trim());
    const values = data.getAll("secretValue").map((v) => String(v));
    /** @type {string[]} */
    const secretNames = [];
    /** @type {Record<string, string>} */
    const secrets = {};
    const count = Math.max(names.length, values.length);
    for (let i = 0; i < count; i += 1) {
        const name = names[i] ?? "";
        const value = values[i] ?? "";
        if (!name && !value) continue;
        if (value && !name) {
            throw new Error("Enter a secret key variable name alongside the secret value.");
        }
        if (!SHELL_VAR_NAME.test(name)) {
            throw new Error(`'${name}' is not a valid environment variable name.`);
        }
        if (!secretNames.includes(name)) secretNames.push(name);
        if (value !== "") secrets[name] = value;
    }
    return { secretNames, secrets };
}

/**
 * Reset a `[data-mcp-secret-rows]` container to one blank input row.
 * @param {ParentNode} root
 */
export function resetMcpSecretRows(root) {
    const rowsBox = $(root, "[data-mcp-secret-rows]");
    if (!rowsBox) return;
    rowsBox.replaceChildren();
    $.clone(rowsBox, "#mcp-secret-input-row");
}

/**
 * Parse repeatable `(headerName, headerValue)` rows from a `streamable-http` MCP form.
 * @param {HTMLFormElement} form
 * @param {string} authMode
 * @returns {Readonly<Record<string, string>> | undefined}
 */
export function parseMcpHeaderRows(form, authMode) {
    const data = new FormData(form);
    const names = data.getAll("headerName").map((v) => String(v).trim());
    const values = data.getAll("headerValue").map((v) => String(v));
    /** @type {Record<string, string>} */
    const headers = {};
    const count = Math.max(names.length, values.length);
    for (let i = 0; i < count; i += 1) {
        const name = names[i] ?? "";
        const value = values[i] ?? "";
        if (!name && !value) continue;
        if (value && !name) {
            throw new Error("Enter an HTTP header name alongside the header value.");
        }
        if (!HTTP_HEADER_NAME.test(name)) {
            throw new Error(`'${name}' is not a valid HTTP header name.`);
        }
        if (name.toLowerCase() === "authorization" && authMode !== "none" && authMode !== "api-key") {
            throw new Error("Do not set an Authorization header when Bearer or OAuth authentication is selected.");
        }
        headers[name] = value;
    }
    return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Reset a `[data-mcp-header-rows]` container to one blank input row.
 * @param {ParentNode} root
 */
export function resetMcpHeaderRows(root) {
    const rowsBox = $(root, "[data-mcp-header-rows]");
    if (!rowsBox) return;
    rowsBox.replaceChildren();
    $.clone(rowsBox, "#mcp-header-input-row");
}

/**
 * Populate `[data-mcp-header-rows]` from a saved `streamable-http` headers map (or one blank row when empty).
 * @param {ParentNode} root
 * @param {unknown} rawHeaders
 */
export function populateMcpHeaderRows(root, rawHeaders) {
    const rowsBox = $(root, "[data-mcp-header-rows]");
    if (!rowsBox) return;
    const entries = isRecord(rawHeaders)
        ? Object.entries(rawHeaders).filter((entry) => typeof entry[1] === "string")
        : [];
    if (entries.length === 0) {
        resetMcpHeaderRows(root);
        return;
    }
    rowsBox.replaceChildren();
    for (const [name, value] of entries) {
        const row = $.clone(rowsBox, "#mcp-header-input-row");
        const nameInput = row ? $(row, 'input[name="headerName"]') : null;
        const valueInput = row ? $(row, 'input[name="headerValue"]') : null;
        if (nameInput instanceof HTMLInputElement) nameInput.value = name;
        if (valueInput instanceof HTMLInputElement) valueInput.value = String(value);
    }
}

/**
 * Clear inline edit state and reset `[data-mcp-save-form]` auth/header/secret controls to defaults.
 * @param {HTMLFormElement} form
 * @param {{ readonly clearInputs?: boolean }} [options]
 */
export function resetMcpSaveFormState(form, { clearInputs = true } = {}) {
    delete form.dataset.editingAlias;
    delete form.dataset.editingBearerRef;
    delete form.dataset.editingBearerVar;
    delete form.dataset.editingApiKeyRef;
    delete form.dataset.editingApiKeyVar;
    delete form.dataset.editingApiKeyHeader;
    if (clearInputs) {
        for (const input of $$(form, "input")) {
            if (input instanceof HTMLInputElement) input.value = "";
        }
    }
    const authSelect = $(form, 'select[name="authMode"]');
    if (authSelect instanceof HTMLSelectElement) authSelect.value = "none";
    form.dataset.mcpAuth = "none";
    const postureSelect = $(form, 'select[name="posture"]');
    if (postureSelect instanceof HTMLSelectElement) postureSelect.value = "active";
    const transportSelect = $(form, 'select[name="transport"]');
    if (transportSelect instanceof HTMLSelectElement) {
        form.dataset.mcpTransport = transportSelect.value || "stdio";
    }
    const bearerInput = $(form, 'input[name="bearerToken"]');
    if (bearerInput instanceof HTMLInputElement) {
        bearerInput.placeholder = DEFAULT_BEARER_PLACEHOLDER;
    }
    const apiKeyHeaderInput = $(form, 'input[name="apiKeyHeader"]');
    if (apiKeyHeaderInput instanceof HTMLInputElement) {
        apiKeyHeaderInput.value = "X-API-Key";
    }
    const apiKeyValueInput = $(form, 'input[name="apiKeyValue"]');
    if (apiKeyValueInput instanceof HTMLInputElement) {
        apiKeyValueInput.placeholder = DEFAULT_APIKEY_PLACEHOLDER;
    }
    resetMcpSecretRows(form);
    resetMcpHeaderRows(form);
}

/**
 * Build the `[data-mcp-save-form]` save spec entry.
 */
export const MCP_SAVE_SPEC = /** @type {const} */ ({
    family: "mcp",
    selector: "[data-mcp-save-form]",
    verb: "replace",
    /** @param {HTMLFormElement} form */
    build(form) {
        const data = new FormData(form);
        const transport = String(data.get("transport") ?? "stdio");
        const alias = String(data.get("alias") ?? "").trim();
        const posture = parseActivationPosture(data.get("posture"));
        if (!alias) throw new Error("Enter a server alias.");
        const isEditingSameAlias = form.dataset.editingAlias === alias;
        const { secretNames, secrets: rowSecrets } = parseMcpSecretRows(form);
        /** @type {Record<string, string>} */
        const mergedSecrets = { ...rowSecrets };
        if (transport === "streamable-http") {
            const url = String(data.get("url") ?? "").trim();
            if (!url) throw new Error("Enter an HTTP(S) endpoint URL.");
            const authMode = String(data.get("authMode") ?? "none");
            const extraHeaders = parseMcpHeaderRows(form, authMode);
            /** @type {Record<string, string>} */
            const headers = extraHeaders ? { ...extraHeaders } : {};
            let bearerTokenRef = "";

            if (authMode === "bearer") {
                const rawBearer = String(data.get("bearerToken") ?? "").trim();
                if (MCP_ENV_REF_RE.test(rawBearer)) {
                    bearerTokenRef = rawBearer;
                } else if (rawBearer !== "") {
                    const targetVar = isEditingSameAlias && form.dataset.editingBearerVar && SHELL_VAR_NAME.test(form.dataset.editingBearerVar)
                        ? form.dataset.editingBearerVar
                        : "MCP_BEARER_TOKEN";
                    mergedSecrets[targetVar] = rawBearer;
                    bearerTokenRef = `\${${targetVar}}`;
                } else if (isEditingSameAlias && form.dataset.editingBearerRef) {
                    bearerTokenRef = form.dataset.editingBearerRef;
                } else if (secretNames.length === 1) {
                    bearerTokenRef = `\${${secretNames[0]}}`;
                } else {
                    throw new Error("Enter a bearer token or ${ENV_VAR} reference.");
                }
            } else if (authMode === "api-key") {
                const headerName = String(data.get("apiKeyHeader") ?? "").trim() || "X-API-Key";
                if (!HTTP_HEADER_NAME.test(headerName)) {
                    throw new Error(`'${headerName}' is not a valid HTTP header name.`);
                }
                if (headerName.toLowerCase() === "authorization") {
                    throw new Error("Use Bearer token authentication for the Authorization header.");
                }
                const rawApiKey = String(data.get("apiKeyValue") ?? "").trim();
                let apiKeyRef;
                if (MCP_ENV_REF_RE.test(rawApiKey)) {
                    apiKeyRef = rawApiKey;
                } else if (rawApiKey !== "") {
                    const targetVar = isEditingSameAlias && form.dataset.editingApiKeyVar && SHELL_VAR_NAME.test(form.dataset.editingApiKeyVar)
                        ? form.dataset.editingApiKeyVar
                        : "MCP_API_KEY";
                    mergedSecrets[targetVar] = rawApiKey;
                    apiKeyRef = `\${${targetVar}}`;
                } else if (isEditingSameAlias && form.dataset.editingApiKeyRef) {
                    apiKeyRef = form.dataset.editingApiKeyRef;
                } else if (secretNames.length === 1) {
                    apiKeyRef = `\${${secretNames[0]}}`;
                } else {
                    throw new Error("Enter an API key or ${ENV_VAR} reference.");
                }
                headers[headerName] = apiKeyRef;
            }

            const hasHeaders = Object.keys(headers).length > 0 ? headers : undefined;
            const hasSecrets = Object.keys(mergedSecrets).length > 0 ? mergedSecrets : undefined;
            return {
                label: alias,
                payload: {
                    alias,
                    type: "streamable-http",
                    url,
                    ...(hasHeaders ? { headers: hasHeaders } : {}),
                    ...(authMode === "bearer"
                        ? { authorization: { type: "bearer", token: bearerTokenRef } }
                        : authMode === "oauth"
                            ? { authorization: { type: "oauth" } }
                            : {}),
                    ...(hasSecrets ? { secrets: hasSecrets } : {}),
                    ...(posture !== undefined ? { posture } : {}),
                },
            };
        }
        const command = String(data.get("command") ?? "").trim();
        if (!command) throw new Error("Enter a server command.");
        const rawArgs = String(data.get("args") ?? "").trim();
        const args = rawArgs ? tokenizeSlashArgs(rawArgs) : [];
        const cwd = String(data.get("cwd") ?? "").trim();
        const hasSecrets = Object.keys(mergedSecrets).length > 0 ? mergedSecrets : undefined;
        return {
            label: alias,
            payload: {
                alias,
                type: "stdio",
                command,
                ...(args.length > 0 ? { args } : {}),
                ...(cwd ? { cwd } : {}),
                ...(hasSecrets ? { secrets: hasSecrets } : {}),
                ...(posture !== undefined ? { posture } : {}),
            },
        };
    },
    /** @param {HTMLFormElement} form */
    clear(form) {
        resetMcpSaveFormState(form, { clearInputs: true });
    },
});

/**
 * Mount inline per-server MCP secret controls and OAuth continuation inside `#workspace-settings`.
 *
 * @param {HTMLElement} article
 * @param {{
 *   readonly getMcpScope: () => "service" | "workspace",
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly isBusy: () => boolean,
 *   readonly reloadMcpSection: () => Promise<void>,
 * }} host
 */
export function mountMcpSettingsController(article, {
    getMcpScope,
    invoke,
    runMutation,
    setFeedback,
    isBusy,
    reloadMcpSection,
}) {
    /** @type {"service" | "workspace"} */
    let mcpOAuthScope = "workspace";
    /** @type {Map<string, { keys: readonly string[], inheritedKeys: readonly string[] }>} */
    let mcpSecretsByServer = new Map();

    const mcpSaveForm = $(article, "form[data-mcp-save-form]");
    if (mcpSaveForm instanceof HTMLFormElement) {
        resetMcpSaveFormState(mcpSaveForm, { clearInputs: false });
    }

    /**
     * Populate the inline `[data-mcp-inline-secrets]` disclosure section inside one `#workspace-family-row`.
     * @param {Element} rowEl
     * @param {string} alias
     * @param {"service" | "workspace"} scope
     */
    function populateInlineSecretsRow(rowEl, alias, scope) {
        const box = $(rowEl, "[data-mcp-inline-secrets]");
        if (!(box instanceof HTMLElement)) return;
        const info = mcpSecretsByServer.get(alias) ?? { keys: [], inheritedKeys: [] };
        box.hidden = false;
        the(box, {
            "mcp-secrets-empty": info.keys.length === 0,
            "mcp-secrets-alias": alias,
        });
        const inheritedNote = $(box, "[data-mcp-secrets-inherited]");
        if (inheritedNote instanceof HTMLElement) {
            if (scope === "workspace" && info.inheritedKeys.length > 0) {
                inheritedNote.hidden = false;
                the(box, "mcp-secrets-inherited", `Inherited from Service: ${info.inheritedKeys.join(", ")} (save a key with the same name below to override in this workspace).`);
            } else {
                inheritedNote.hidden = true;
                the(box, "mcp-secrets-inherited", "");
            }
        }
        const keysList = $(box, "[data-mcp-configured-keys]");
        if (keysList) {
            $.cloneEach(keysList, "#mcp-configured-key-row", info.keys, (li, keyName) => {
                the(li, {
                    "secret-key-alias": alias,
                    "secret-key-name": keyName,
                });
            });
        }
        resetMcpSecretRows(box);
    }

    /**
     * @param {"service" | "workspace"} scope
     * @param {AbortSignal} signal
     */
    async function loadSecretsMap(scope, signal) {
        /** @type {Map<string, { keys: readonly string[], inheritedKeys: readonly string[] }>} */
        const next = new Map();
        try {
            const raw = await invoke(`${scope}.mcp.secrets.list`, {}, { signal });
            if (isRecord(raw) && isRecord(raw.byServer)) {
                for (const [alias, entry] of Object.entries(raw.byServer)) {
                    if (Array.isArray(entry)) {
                        const keys = entry.filter((k) => typeof k === "string");
                        next.set(alias, { keys, inheritedKeys: [] });
                    } else if (isRecord(entry)) {
                        const keys = Array.isArray(entry.keys) ? entry.keys.filter((k) => typeof k === "string") : [];
                        const inheritedKeys = Array.isArray(entry.inheritedKeys) ? entry.inheritedKeys.filter((k) => typeof k === "string") : [];
                        next.set(alias, { keys, inheritedKeys });
                    }
                }
            }
        } catch (error) {
            const status = Reflect.get(Object(error), "status");
            if (status !== 404 && status !== 400 && status !== 501) {
                throw error;
            }
        }
        mcpSecretsByServer = next;
    }

    /** @param {string} alias @param {"service" | "workspace"} oauthScope */
    async function beginOAuth(alias, oauthScope) {
        mcpOAuthScope = oauthScope;
        let redirectUrl = "http://127.0.0.1/callback";
        const listed = await invoke(`${oauthScope}.mcp.list`, {});
        if (isRecord(listed) && Array.isArray(listed.definitions)) {
            const found = listed.definitions.find((entry) => isRecord(entry) && entry.alias === alias);
            const def = isRecord(found) && isRecord(found.definition) ? found.definition : null;
            const auth = def?.type === "streamable-http" && isRecord(def.authorization) ? def.authorization : null;
            if (auth?.type === "oauth" && typeof auth.redirectUrl === "string" && auth.redirectUrl.length > 0) {
                redirectUrl = auth.redirectUrl;
            }
        }
        const beginRes = await invoke(`${oauthScope}.mcp.oauth.begin`, { alias, redirectUrl });
        const oauthBox = $(article, "[data-mcp-oauth-box]");
        if (isRecord(beginRes) && isRecord(beginRes.authorization) && typeof beginRes.authorization.url === "string") {
            const url = beginRes.authorization.url;
            if (oauthBox instanceof HTMLElement && /^https?:\/\//iu.test(url)) {
                the(oauthBox, { "mcp-oauth-url": url, "mcp-oauth-alias": alias });
                oauthBox.hidden = false;
                oauthBox.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
            }
            return `${alias}: open authorization link and submit the callback URL.`;
        }
        await reloadMcpSection();
        return `${alias}  active`;
    }

    const offs = [
        on(article, "change", '[data-mcp-save-form] select[name="transport"]', (_event, select) => {
            const form = select.closest("form[data-mcp-save-form]");
            if (form instanceof HTMLFormElement && select instanceof HTMLSelectElement) {
                form.dataset.mcpTransport = select.value;
            }
        }),
        on(article, "change", '[data-mcp-save-form] select[name="authMode"]', (_event, select) => {
            const form = select.closest("form[data-mcp-save-form]");
            if (form instanceof HTMLFormElement && select instanceof HTMLSelectElement) {
                form.dataset.mcpAuth = select.value;
            }
        }),
        on(article, "reset", "[data-mcp-save-form]", (_event, form) => {
            if (!(form instanceof HTMLFormElement)) return;
            queueMicrotask(() => {
                resetMcpSaveFormState(form, { clearInputs: false });
            });
        }),
        on(article, "click", "[data-mcp-add-secret-row]", (_event, btn) => {
            const form = btn.closest("form");
            const rowsBox = form ? $(form, "[data-mcp-secret-rows]") : null;
            if (!rowsBox) return;
            const row = $.clone(rowsBox, "#mcp-secret-input-row");
            const nameInput = row ? $(row, 'input[name="secretName"]') : null;
            if (nameInput instanceof HTMLInputElement) nameInput.focus();
        }),
        on(article, "click", "[data-mcp-remove-secret-row]", (_event, btn) => {
            const row = btn.closest("[data-mcp-secret-row]");
            const rowsBox = row?.parentElement;
            if (!row || !rowsBox) return;
            if (rowsBox.querySelectorAll("[data-mcp-secret-row]").length > 1) {
                row.remove();
                return;
            }
            for (const input of $$(row, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        }),
        on(article, "click", "[data-mcp-add-header-row]", (_event, btn) => {
            const form = btn.closest("form");
            const rowsBox = form ? $(form, "[data-mcp-header-rows]") : null;
            if (!rowsBox) return;
            const row = $.clone(rowsBox, "#mcp-header-input-row");
            const nameInput = row ? $(row, 'input[name="headerName"]') : null;
            if (nameInput instanceof HTMLInputElement) nameInput.focus();
        }),
        on(article, "click", "[data-mcp-remove-header-row]", (_event, btn) => {
            const row = btn.closest("[data-mcp-header-row]");
            const rowsBox = row?.parentElement;
            if (!row || !rowsBox) return;
            if (rowsBox.querySelectorAll("[data-mcp-header-row]").length > 1) {
                row.remove();
                return;
            }
            for (const input of $$(row, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        }),
        on(article, "submit", "[data-mcp-secrets-set-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || isBusy()) return;
            const alias = String(new FormData(form).get("alias") ?? "").trim();
            if (!alias) return;
            const scope = getMcpScope();
            let parsed;
            try {
                parsed = parseMcpSecretRows(form);
            } catch (error) {
                setFeedback(false, error instanceof Error ? error.message : String(error), "", "error");
                return;
            }
            const keys = Object.keys(parsed.secrets);
            if (keys.length === 0) {
                setFeedback(false, "Enter at least one secret key name and value.", "", "error");
                return;
            }
            void runMutation(async () => {
                await invoke(`${scope}.mcp.secrets.set`, { alias, secrets: parsed.secrets });
                resetMcpSecretRows(form);
                await reloadMcpSection();
                return `Saved ${keys.join(", ")} for ${alias}.`;
            });
        }),
        on(article, "submit", "[data-mcp-secret-unset-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || isBusy()) return;
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const key = String(data.get("key") ?? "").trim();
            const scope = getMcpScope();
            if (!alias || !key) return;
            void runMutation(async () => {
                await invoke(`${scope}.mcp.secrets.unset`, { alias, keys: [key] });
                await reloadMcpSection();
                return `Removed ${key} from ${alias}.`;
            });
        }),
        on(article, "submit", "[data-mcp-oauth-complete-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement)) return;
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const callbackUrl = String(data.get("callbackUrl") ?? "").trim();
            if (!alias || !callbackUrl) return;
            void runMutation(async () => {
                await invoke(`${mcpOAuthScope}.mcp.oauth.complete`, { alias, callbackUrl });
                await reloadMcpSection();
                const oauthBox = $(article, "[data-mcp-oauth-box]");
                if (oauthBox instanceof HTMLElement) oauthBox.hidden = true;
                const cbInput = $(form, 'input[name="callbackUrl"]');
                if (cbInput instanceof HTMLInputElement) cbInput.value = "";
                return `${alias}  active`;
            });
        }),
    ];

    return {
        getServerSecretInfo: (/** @type {string} */ alias) => mcpSecretsByServer.get(alias),
        loadSecretsMap,
        populateInlineSecretsRow,
        beginOAuth,
        dispose() {
            for (const off of offs) off();
        },
    };
}
