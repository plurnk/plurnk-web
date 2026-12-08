// {§web-workspace-settings} MCP server configuration, repeatable write-only secrets, and OAuth controller.

import { tokenizeSlashArgs } from "@plurnk/plurnk-contracts";
import { $, $$, on, the } from "on_the_money";
import { isRecord } from "./session-translator.js";

const SHELL_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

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
        if (name.toLowerCase() === "authorization" && authMode !== "none") {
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
        if (!alias) throw new Error("Enter a server alias.");
        const { secretNames, secrets } = parseMcpSecretRows(form);
        const hasSecrets = Object.keys(secrets).length > 0 ? secrets : undefined;
        if (transport === "streamable-http") {
            const url = String(data.get("url") ?? "").trim();
            if (!url) throw new Error("Enter an HTTP(S) endpoint URL.");
            const authMode = String(data.get("authMode") ?? "none");
            const rawBearerToken = String(data.get("bearerToken") ?? "").trim();
            const autoToken = secretNames.length === 1 ? `\${${secretNames[0]}}` : "";
            const bearerToken = rawBearerToken || autoToken;
            if (authMode === "bearer" && !bearerToken) {
                throw new Error("Enter a bearer token reference such as ${TOKEN_NAME}.");
            }
            const headers = parseMcpHeaderRows(form, authMode);
            return {
                label: alias,
                payload: {
                    alias,
                    type: "streamable-http",
                    url,
                    ...(headers ? { headers } : {}),
                    ...(authMode === "bearer"
                        ? { authorization: { type: "bearer", token: bearerToken } }
                        : authMode === "oauth"
                            ? { authorization: { type: "oauth" } }
                            : {}),
                    ...(hasSecrets ? { secrets: hasSecrets } : {}),
                },
            };
        }
        const command = String(data.get("command") ?? "").trim();
        if (!command) throw new Error("Enter a server command.");
        const rawArgs = String(data.get("args") ?? "").trim();
        const args = rawArgs ? tokenizeSlashArgs(rawArgs) : [];
        const cwd = String(data.get("cwd") ?? "").trim();
        return {
            label: alias,
            payload: {
                alias,
                type: "stdio",
                command,
                ...(args.length > 0 ? { args } : {}),
                ...(cwd ? { cwd } : {}),
                ...(hasSecrets ? { secrets: hasSecrets } : {}),
            },
        };
    },
    /** @param {HTMLFormElement} form */
    clear(form) {
        for (const input of $$(form, "input")) {
            if (input instanceof HTMLInputElement) input.value = "";
        }
        resetMcpSecretRows(form);
        resetMcpHeaderRows(form);
    },
});

/**
 * Mount MCP secret-drawer and OAuth continuation controls inside `#workspace-settings`.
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
    /** @type {{ alias: string, scope: "service" | "workspace" } | null} */
    let openMcpSecretsTarget = null;
    /** @type {Map<string, { keys: readonly string[], inheritedKeys: readonly string[] }>} */
    let mcpSecretsByServer = new Map();

    const mcpSaveForm = $(article, "form[data-mcp-save-form]");
    if (mcpSaveForm) {
        resetMcpSecretRows(mcpSaveForm);
        resetMcpHeaderRows(mcpSaveForm);
    }
    const mcpSecretsSetForm = $(article, "form[data-mcp-secrets-set-form]");
    if (mcpSecretsSetForm) resetMcpSecretRows(mcpSecretsSetForm);

    function renderOpenSecretsBox() {
        const box = $(article, "[data-mcp-secrets-box]");
        if (!(box instanceof HTMLElement)) return;
        const currentMcpScope = getMcpScope();
        if (openMcpSecretsTarget === null || openMcpSecretsTarget.scope !== currentMcpScope) {
            openMcpSecretsTarget = null;
            box.hidden = true;
            return;
        }
        const { alias, scope } = openMcpSecretsTarget;
        const info = mcpSecretsByServer.get(alias) ?? { keys: [], inheritedKeys: [] };
        box.hidden = false;
        box.dataset.mcpSecretsEmpty = info.keys.length === 0 ? "true" : "false";
        the(box, {
            "mcp-secrets-alias": alias,
            "mcp-secrets-scope": scope === "service" ? "🐹 Service" : "🗂️ Workspace",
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

    /** @param {string} alias */
    function toggleSecretsDrawer(alias) {
        const mcpScope = getMcpScope();
        if (openMcpSecretsTarget?.alias === alias && openMcpSecretsTarget.scope === mcpScope) {
            openMcpSecretsTarget = null;
        } else {
            openMcpSecretsTarget = { alias, scope: mcpScope };
            const setForm = $(article, "form[data-mcp-secrets-set-form]");
            if (setForm) resetMcpSecretRows(setForm);
        }
        renderOpenSecretsBox();
        if (openMcpSecretsTarget !== null) {
            const box = $(article, "[data-mcp-secrets-box]");
            if (box instanceof HTMLElement && !box.hidden) {
                box.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
            }
        }
    }

    /** @param {string} alias */
    function clearSecretsTargetIfMatching(alias) {
        if (openMcpSecretsTarget?.alias === alias) {
            openMcpSecretsTarget = null;
        }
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
        on(article, "click", "[data-mcp-secrets-close]", () => {
            openMcpSecretsTarget = null;
            renderOpenSecretsBox();
        }),
        on(article, "submit", "[data-mcp-secrets-set-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || isBusy() || openMcpSecretsTarget === null) return;
            const { alias, scope } = openMcpSecretsTarget;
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
            if (!(form instanceof HTMLFormElement) || isBusy() || openMcpSecretsTarget === null) return;
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const key = String(data.get("key") ?? "").trim();
            const { scope } = openMcpSecretsTarget;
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
        hasOpenSecretsTarget: () => openMcpSecretsTarget !== null,
        loadSecretsMap,
        renderOpenSecretsBox,
        toggleSecretsDrawer,
        clearSecretsTargetIfMatching,
        beginOAuth,
        dispose() {
            for (const off of offs) off();
        },
    };
}
