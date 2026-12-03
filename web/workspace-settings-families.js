import { $, $$, on, the } from "on_the_money";
import { EFFORTS, tokenizeSlashArgs } from "@plurnk/plurnk-contracts";
import { resolveSettingsScope } from "../src/directory-addresses.js";
import { attachModelCombobox } from "./combobox.js";
import { createModelEffortSync } from "./effort-select.js";
import { daemonPolicy } from "./endpoints.js";
import { populateEnvPanel } from "./env-panel.js";
import {
    createModelSearchCache,
    listConfigEntries,
    listModelProviders,
    readSessionConfigOptions,
    sessionConfigOption,
    setServiceConfig,
    setSessionConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetSessionConfig,
    unsetWorkspaceConfig,
} from "./session-models.js";
import { isRecord } from "./session-translator.js";
import {
    mountCandidatePager,
    mountCollectionBar,
    mountMembersLivePreview,
} from "./workspace-collection.js";

/** @typedef {"mcp" | "skills" | "schedule" | "personas" | "members"} WorkspaceFamily */
/** @typedef {WorkspaceFamily | "env"} BrowsableFamily */
/** @typedef {"mcp" | "skills" | "personas" | "env"} DiscoverableFamily */
/** @typedef {"service" | "workspace" | "session"} FamilyScope */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./env-panel.js").EnvConfigEntry} EnvConfigEntry */
/** @typedef {ReturnType<typeof import("./session-models.js").createModelSearchCache>} ModelSearchCache */

const FAMILIES = /** @type {const} */ (["mcp", "skills", "schedule", "personas", "members"]);
const DISCOVERABLE_FAMILIES = /** @type {const} */ (["mcp", "skills", "personas", "env"]);
const SHELL_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const DEFAULT_FAMILY_SCOPES = /** @type {Readonly<Record<BrowsableFamily, readonly FamilyScope[]>>} */ ({
    mcp: ["service", "workspace"],
    skills: ["service", "workspace"],
    personas: ["service", "workspace", "session"],
    env: ["service", "workspace", "session"],
    schedule: ["workspace"],
    members: ["workspace"],
});
const COLLECTION_LABELS = /** @type {Readonly<Record<WorkspaceFamily, string>>} */ ({
    mcp: "MCP servers",
    skills: "skills",
    schedule: "schedules",
    personas: "personas",
    members: "member rules",
});

/** @param {unknown} value @returns {value is WorkspaceFamily} */
const isWorkspaceFamily = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (FAMILIES).includes(value);

/** @param {unknown} value @returns {value is DiscoverableFamily} */
const isDiscoverableFamily = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (DISCOVERABLE_FAMILIES).includes(value);

/**
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
function formatFamilyDetails(family, item) {
    const def = isRecord(item.definition) ? item.definition : null;
    const provSource = isRecord(item.provenance) && typeof item.provenance.source === "string"
        ? item.provenance.source
        : "";
    if (family === "mcp") {
        let base = provSource;
        if (def?.type === "stdio" && typeof def.command === "string") {
            const args = Array.isArray(def.args) ? def.args.filter((a) => typeof a === "string") : [];
            base = [def.command, ...args].join(" ");
        } else if (def?.type === "streamable-http" && typeof def.url === "string") {
            const authType = isRecord(def.authorization) && typeof def.authorization.type === "string"
                ? ` (${def.authorization.type})`
                : "";
            base = `${def.url}${authType}`;
        }
        const toolCount = isRecord(item.detail) && Array.isArray(item.detail.tools)
            ? ` · ${item.detail.tools.length} tools`
            : "";
        return `${base}${toolCount}`;
    }
    if (family === "skills") {
        if (def && typeof def.source === "string") {
            const ref = typeof def.ref === "string" && def.ref.length > 0 ? `@${def.ref}` : "";
            return `${def.source}${ref}`;
        }
        return provSource;
    }
    if (family === "schedule") {
        if (def) {
            const target = typeof def.target === "string" ? def.target : "";
            const rule = typeof def.rule === "string" ? def.rule : "manual";
            const action = typeof def.prompt === "string"
                ? def.prompt
                : Array.isArray(def.run)
                    ? `${def.run.length} ${def.run.length === 1 ? "step" : "steps"}`
                    : "";
            return [target, rule, action].filter((part) => part.length > 0).join(" · ");
        }
        return provSource;
    }
    if (family === "members") {
        const detail = isRecord(item.detail) ? item.detail : null;
        const effect = detail && typeof detail.effect === "string" ? detail.effect : "";
        const matched = detail && typeof detail.matched === "number" ? `${detail.matched} ${detail.matched === 1 ? "file" : "files"}` : "";
        const ignored = detail && typeof detail.ignored === "number" && detail.ignored > 0 ? `${detail.ignored} ignored` : "";
        return [effect, matched, ignored, provSource].filter((part) => part.length > 0).join(" · ");
    }
    if (def) {
        const desc = typeof def.description === "string" ? def.description
            : typeof def.source === "string" ? def.source : provSource;
        const defaults = [
            typeof def.model === "string" ? def.model : "",
            typeof def.effort === "string" ? def.effort : "",
        ].filter((part) => part.length > 0).join(", ");
        return defaults ? `${desc} [${defaults}]` : desc;
    }
    return provSource;
}

/**
 * Parse repeatable `(secretName, secretValue)` rows from a form.
 * @param {HTMLFormElement} form
 * @returns {{ readonly secretNames: readonly string[], readonly secrets: Readonly<Record<string, string>> }}
 */
function parseMcpSecretRows(form) {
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
function resetMcpSecretRows(root) {
    const rowsBox = $(root, "[data-mcp-secret-rows]");
    if (!rowsBox) return;
    rowsBox.replaceChildren();
    $.clone(rowsBox, "#mcp-secret-input-row");
}

/**
 * {§web-workspace-settings} Table-driven Functionality save contracts across workspace families.
 * @type {readonly {
 *   readonly family: WorkspaceFamily,
 *   readonly selector: string,
 *   readonly verb: "add" | "replace",
 *   readonly build: (form: HTMLFormElement) => {
 *     readonly label: string,
 *     readonly payload: Record<string, unknown>,
 *     readonly secrets?: Readonly<Record<string, string>>,
 *   },
 *   readonly clear: (form: HTMLFormElement) => void,
 * }[]}
 */
const FAMILY_SAVE_SPECS = [
    {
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
                const useBearer = authMode === "bearer" || (authMode === "none" && autoToken.length > 0);
                return {
                    label: alias,
                    secrets: hasSecrets,
                    payload: {
                        alias,
                        type: "streamable-http",
                        url,
                        ...(useBearer
                            ? { authorization: { type: "bearer", token: bearerToken } }
                            : authMode === "oauth"
                                ? { authorization: { type: "oauth" } }
                                : {}),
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
                secrets: hasSecrets,
                payload: {
                    alias,
                    type: "stdio",
                    command,
                    ...(args.length > 0 ? { args } : {}),
                    ...(cwd ? { cwd } : {}),
                },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
            resetMcpSecretRows(form);
        },
    },
    {
        family: "skills",
        selector: "[data-skills-save-form]",
        verb: "replace",
        build(form) {
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const source = String(data.get("source") ?? "").trim();
            const ref = String(data.get("ref") ?? "").trim();
            if (!alias || !source) throw new Error("Enter both a skill name and source.");
            return {
                label: alias,
                payload: { alias, source, ...(ref ? { ref } : {}) },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        },
    },
    {
        family: "personas",
        selector: "[data-personas-save-form]",
        verb: "replace",
        build(form) {
            const data = new FormData(form);
            const mode = String(data.get("personaMode") ?? "inline");
            const alias = String(data.get("alias") ?? "").trim();
            const model = String(data.get("model") ?? "").trim();
            const effort = String(data.get("effort") ?? "").trim();
            if (!alias) throw new Error("Enter a persona name.");
            if (mode === "source") {
                const source = String(data.get("source") ?? "").trim();
                if (!source) throw new Error("Enter a Markdown file path.");
                return {
                    label: alias,
                    payload: {
                        alias,
                        source,
                        ...(model ? { model } : {}),
                        ...(effort ? { effort } : {}),
                    },
                };
            }
            const description = String(data.get("description") ?? "").trim();
            const body = String(data.get("body") ?? "").trim();
            if (!description || !body) {
                throw new Error("Enter both a persona description and instructions.");
            }
            return {
                label: alias,
                payload: {
                    alias,
                    description,
                    body,
                    ...(model ? { model } : {}),
                    ...(effort ? { effort } : {}),
                },
            };
        },
        clear(form) {
            for (const field of $$(form, "input, textarea")) {
                if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = "";
            }
            const effortField = $(form, 'select[name="effort"]');
            if (effortField instanceof HTMLSelectElement) effortField.value = "";
        },
    },
    {
        family: "members",
        selector: "[data-members-save-form]",
        verb: "add",
        build(form) {
            const rawFiles = String(new FormData(form).get("files") ?? "").trim();
            const files = rawFiles.split(/\s+/u).filter((p) => p.length > 0);
            if (files.length === 0) throw new Error("Enter at least one file path or glob pattern.");
            return {
                label: files.join(", "),
                payload: { files },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        },
    },
];

/** @param {Element} form */
function collapseEnclosingDisclosure(form) {
    const disclosure = form.closest("details[data-family-disclosure]");
    if (disclosure instanceof HTMLDetailsElement) {
        disclosure.open = false;
    }
}

/**
 * {§web-workspace-settings} Mount table-driven `#mcp`, `#skills`, `#personas`, `#members`, and `#env` panels.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly isBusy: () => boolean,
 *   readonly invokeModelSearch: (kind: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
 *   readonly envPanel: Element | null,
 *   readonly activeFamily?: string,
 *   readonly onRenderScheduleList: (res: unknown) => void,
 *   readonly onRefreshSection: (section: BrowsableFamily) => Promise<void>,
 * }} host
 */
export function mountFamilyAndEnvSections(article, {
    getContext,
    invoke,
    runMutation,
    setFeedback,
    isBusy,
    invokeModelSearch,
    envPanel,
    activeFamily,
    onRenderScheduleList,
    onRefreshSection,
}) {
    const modelSearchCache = createModelSearchCache(invokeModelSearch);
    /** @type {BrowsableFamily} */
    const boundFamily = activeFamily === "env" || isWorkspaceFamily(activeFamily) ? activeFamily : "env";
    /** @type {"service" | "workspace"} */
    let mcpOAuthScope = "workspace";
    /** @type {{ alias: string, scope: "service" | "workspace" } | null} */
    let openMcpSecretsTarget = null;
    /** @type {Map<string, { keys: readonly string[], inheritedKeys: readonly string[] }>} */
    let mcpSecretsByServer = new Map();
    /** @type {WeakMap<Element, { family: DiscoverableFamily, alias: string, definition: Record<string, unknown> }>} */
    const candidateData = new WeakMap();
    /** @type {Map<BrowsableFamily, AbortController>} */
    const listLookups = new Map();
    /** @type {Map<WorkspaceFamily, ReturnType<typeof mountCollectionBar>>} */
    const collectionBars = new Map();
    /** @type {Map<DiscoverableFamily, ReturnType<typeof mountCandidatePager>>} */
    const candidatePagers = new Map();
    let currentSessionPersona = "none";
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
    /** @type {FamilyScope | null} */
    let loadedReadOnlyScope = null;
    /** @type {import("./env-panel.js").EnvEditTarget | null} */
    let editingEnvTarget = null;

    /** @param {BrowsableFamily} family @returns {readonly FamilyScope[]} */
    function availableScopesFor(family) {
        const ctx = getContext();
        const policyScopes = daemonPolicy()?.familyScopes?.[family];
        const declared = family === "personas" && Array.isArray(policyScopes) && !policyScopes.includes("session")
            ? /** @type {readonly FamilyScope[]} */ ([...policyScopes, "session"])
            : (policyScopes ?? DEFAULT_FAMILY_SCOPES[family]);
        return declared.filter((scope) => {
            if (scope === "session") return ctx.sessionName !== null && ctx.workspaceId > 0;
            if (scope === "workspace") return ctx.workspaceId > 0 || !declared.includes("service");
            return true;
        });
    }

    /** @param {BrowsableFamily} family @returns {FamilyScope} */
    function resolvedScopeFor(family) {
        const ctx = getContext();
        const depthScope = resolveSettingsScope(family, {
            workspace: ctx.workspaceName || null,
            session: ctx.sessionName,
        }) ?? "workspace";
        const allowed = availableScopesFor(family);
        if (allowed.includes(depthScope)) return depthScope;
        if (allowed.includes("workspace")) return "workspace";
        return allowed[0] ?? "workspace";
    }

    const mcpSaveForm = $(article, "form[data-mcp-save-form]");
    if (mcpSaveForm) resetMcpSecretRows(mcpSaveForm);
    const mcpSecretsSetForm = $(article, "form[data-mcp-secrets-set-form]");
    if (mcpSecretsSetForm) resetMcpSecretRows(mcpSecretsSetForm);

    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let personaModelCombobox = null;

    const personaEffortSync = createModelEffortSync({
        getSelect: () => {
            const el = $(article, '[data-personas-save-form] select[name="effort"]');
            return el instanceof HTMLSelectElement ? el : null;
        },
        getCache: () => modelSearchCache,
        getSelectedModel: () => personaModelCombobox?.getValue() ?? "",
        getSignal: () => getContext().signal,
        optionalLabel: "Default effort (optional)",
        fallbackEfforts: EFFORTS,
    });

    const personaModelBox = $(article, '[data-personas-save-form] [data-model-combobox="personaModel"]');
    personaModelCombobox = personaModelBox instanceof HTMLElement
        ? attachModelCombobox(personaModelBox, {
            getCache: () => modelSearchCache,
            signal: getContext().signal,
            onSelect: (selector, choice) => {
                const effortField = $(article, '[data-personas-save-form] select[name="effort"]');
                if (effortField instanceof HTMLSelectElement) {
                    personaEffortSync.sync(selector, effortField.value, choice?.efforts, choice?.defaultEffort);
                }
            },
        })
        : null;
    personaEffortSync.sync("", "");

    const membersSaveForm = $(article, "form[data-members-save-form]");
    const membersPreview = membersSaveForm instanceof HTMLFormElement
        ? mountMembersLivePreview(membersSaveForm, {
            invokeWithSignal: (kind, params, signal) => invoke(kind, params, { signal }),
            signal: getContext().signal,
        })
        : null;

    for (const family of FAMILIES) {
        const panel = $(article, `[data-settings-panel="${family}"]`);
        if (panel instanceof HTMLElement) {
            collectionBars.set(family, mountCollectionBar(panel, {
                label: COLLECTION_LABELS[family],
                onChange: () => {
                    void onRefreshSection(family);
                },
                signal: getContext().signal,
            }));
        }
    }

    /**
     * @param {DiscoverableFamily} family
     * @param {Record<string, unknown>} params
     */
    async function runDiscovery(family, params) {
        const scope = resolvedScopeFor(family);
        const action = `${scope}.${family}.discover`;
        const res = await invoke(action, params, {
            requireSession: scope === "session",
        });
        renderCandidates(family, res);
        candidatePagers.get(family)?.applyResult(res);
        const count = isRecord(res) && Array.isArray(res.candidates) ? res.candidates.length : 0;
        return count === 0 ? `${family} discover: none` : `Found ${count} ${count === 1 ? "result" : "results"}.`;
    }

    for (const family of DISCOVERABLE_FAMILIES) {
        const panel = $(article, `[data-settings-panel="${family}"]`);
        if (panel instanceof HTMLElement) {
            candidatePagers.set(family, mountCandidatePager(panel, {
                onPageChange: (params) => {
                    void runMutation(() => runDiscovery(family, params));
                },
            }));
        }
    }

    /**
     * @param {WorkspaceFamily} family
     * @param {unknown} res
     */
    function renderFamilyList(family, res) {
        if (family === "schedule") {
            onRenderScheduleList(res);
            return;
        }
        const panel = $(article, `[data-settings-panel="${family}"]`);
        const list = panel ? $(panel, "[data-family-rows]") : null;
        if (!panel || !list) return;
        const scope = resolvedScopeFor(family);
        const hasSession = getContext().sessionName !== null;
        const rawItems = isRecord(res) && Array.isArray(res.definitions) ? res.definitions : [];
        const items = rawItems.filter(isRecord);
        const openAliases = new Set(
            Array.from(list.querySelectorAll("li[data-family-alias]"))
                .filter((el) => el.querySelector("details[data-entity-disclosure]")?.hasAttribute("open"))
                .map((el) => el.getAttribute("data-family-alias") ?? "")
                .filter(Boolean),
        );
        $.cloneEach(list, "#workspace-family-row", items, (rowEl, item) => {
            const alias = typeof item.alias === "string" ? item.alias : "";
            const origin = typeof item.origin === "string" ? item.origin : scope;
            const state = typeof item.state === "string" ? item.state : "active";
            const problemDetail = state === "unavailable" && isRecord(item.problem)
                ? (typeof item.problem.detail === "string" ? item.problem.detail
                    : typeof item.problem.title === "string" ? item.problem.title : "")
                : "";
            const isSelectedSessionPersona = family === "personas" && scope === "session" && alias === currentSessionPersona;
            const statusText = isSelectedSessionPersona ? "active (selected)" : state;
            const badgeTone = isSelectedSessionPersona
                ? "accent"
                : state === "active"
                    ? "ok"
                    : state === "authorization-required"
                        ? "warn"
                        : state === "unavailable"
                            ? "danger"
                            : "muted";
            const def = isRecord(item.definition) ? item.definition : null;
            const supportsOAuth = family === "mcp" && (
                state === "authorization-required"
                || (def?.type === "streamable-http" && isRecord(def.authorization) && def.authorization.type === "oauth")
            );
            const rowState = state === "disabled" ? "disabled"
                : (state === "unavailable" || state === "authorization-required") ? "retryable"
                : "active";
            const sessionUsable = family === "personas"
                && scope === "session"
                && hasSession
                && state !== "disabled"
                && !isSelectedSessionPersona;
            const secretInfo = family === "mcp" ? mcpSecretsByServer.get(alias) : undefined;
            const localKeyCount = secretInfo?.keys.length ?? 0;
            const inheritedKeyCount = secretInfo?.inheritedKeys.length ?? 0;
            const secretsLabel = localKeyCount > 0
                ? `Keys (${localKeyCount})`
                : inheritedKeyCount > 0
                    ? `Keys (${inheritedKeyCount} svc)`
                    : "Keys";
            const detailsText = formatFamilyDetails(family, item);
            the(rowEl, {
                "family-alias": alias,
                "family-origin": origin,
                "family-origin-detail": origin,
                "family-summary": detailsText,
                "family-details-full": detailsText || "—",
                "family-has-problem": problemDetail ? "true" : "false",
                "family-problem-detail": problemDetail,
                "family-status": statusText,
                "family-badge": badgeTone,
                "family-removable": scope !== "session" && origin === scope ? "true" : "false",
                "family-state": rowState,
                "family-auth": supportsOAuth ? "true" : "false",
                "family-secrets-capable": family === "mcp" ? "true" : "false",
                "family-secrets-label": secretsLabel,
                "family-session-usable": sessionUsable ? "true" : "false",
            });
            const detailsEl = $(rowEl, "details[data-entity-disclosure]");
            if (detailsEl instanceof HTMLDetailsElement && openAliases.has(alias)) {
                detailsEl.open = true;
            }
        });
        panel.setAttribute("data-panel-scope", scope);
        the(panel, { "family-count": items.length });
        if (family === "mcp" && openMcpSecretsTarget !== null) {
            renderOpenMcpSecretsBox();
        }
    }

    function renderOpenMcpSecretsBox() {
        const box = $(article, "[data-mcp-secrets-box]");
        if (!(box instanceof HTMLElement)) return;
        const currentMcpScope = resolvedScopeFor("mcp") === "service" ? "service" : "workspace";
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
    async function loadMcpSecretsMap(scope, signal) {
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

    /**
     * @param {DiscoverableFamily} family
     * @param {unknown} res
     */
    function renderCandidates(family, res) {
        const panel = $(article, `[data-settings-panel="${family}"]`);
        const list = panel ? $(panel, "ul[data-candidate-rows]") : null;
        if (!panel || !list) return;
        const rawCandidates = isRecord(res) && Array.isArray(res.candidates) ? res.candidates : [];
        const candidates = rawCandidates.filter(isRecord);
        $.cloneEach(list, "#workspace-candidate-row", candidates, (li, item) => {
            const alias = typeof item.alias === "string" ? item.alias : "";
            const summary = typeof item.summary === "string" ? item.summary : "";
            const def = isRecord(item.definition) ? item.definition : null;
            const addable = alias.length > 0 && def !== null;
            the(li, {
                "candidate-alias": alias || family,
                "candidate-summary": summary,
                "candidate-addable": addable ? "true" : "false",
            });
            const form = $(li, "form[data-candidate-add-form]");
            if (addable && form && def) {
                candidateData.set(form, {
                    family,
                    alias,
                    definition: def,
                });
            }
        });
        the(panel, { "candidate-count": candidates.length });
    }

    /** @param {unknown} sessionRes */
    function renderSessionPersonaForm(sessionRes) {
        const form = $(article, "form[data-session-persona-form]");
        const select = form ? $(form, 'select[name="persona"]') : null;
        if (!(form instanceof HTMLFormElement) || !(select instanceof HTMLSelectElement)) return;
        if (resolvedScopeFor("personas") !== "session" || getContext().sessionName === null || !isRecord(sessionRes) || !Array.isArray(sessionRes.configOptions)) {
            form.hidden = true;
            return;
        }
        const personaOption = readSessionConfigOptions(sessionRes.configOptions).persona;
        const rawChoices = personaOption?.options ?? [];
        const choices = rawChoices.length > 0
            ? rawChoices.map((entry) => {
                const desc = entry.description ? ` — ${entry.description}` : "";
                return { value: entry.value, label: `${entry.name}${desc}` };
            })
            : [{ value: "none", label: "None (default)" }];
        const current = typeof personaOption?.currentValue === "string" && personaOption.currentValue
            ? personaOption.currentValue
            : "none";
        $.cloneEach(select, "#setting-option", choices, (optEl, choice) => {
            the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
        });
        currentSessionPersona = choices.some((c) => c.value === current) ? current : "none";
        select.value = currentSessionPersona;
        form.hidden = false;
    }

    /** @param {WorkspaceFamily} family */
    async function loadFamilySection(family) {
        applyDaemonPolicy(daemonPolicy());
        const scope = resolvedScopeFor(family);
        const ctx = getContext();
        listLookups.get(family)?.abort();
        const req = new AbortController();
        listLookups.set(family, req);
        const bar = collectionBars.get(family);
        try {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const params = bar ? bar.getParams() : {};
                const mcpScope = scope === "service" ? "service" : "workspace";
                const listScope = family === "personas" && scope === "session" ? "workspace" : scope;
                const [res, sessionRes] = await Promise.all([
                    invoke(`${listScope}.${family}.list`, params, { signal: req.signal }),
                    family === "personas" && scope === "session" && ctx.sessionName !== null
                        ? invoke("session/options", {}, { requireSession: true, signal: req.signal })
                        : Promise.resolve(null),
                    family === "mcp" ? loadMcpSecretsMap(mcpScope, req.signal) : Promise.resolve(),
                ]);
                if (req.signal.aborted || ctx.signal.aborted) return;
                const applied = bar ? bar.applyResult(res) : { clamped: false };
                if (applied.clamped && attempt === 0) continue;
                if (family === "personas") {
                    renderSessionPersonaForm(sessionRes);
                }
                renderFamilyList(family, res);
                return;
            }
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) return;
            throw error;
        }
    }

    /** @param {boolean} [focusEditor] */
    function rerenderEnvPanel(focusEditor = false) {
        if (!envPanel) return;
        const scope = resolvedScopeFor("env");
        populateEnvPanel(envPanel, lastEnvRes, scope, {
            configEntries: lastEnvConfigEntries,
            filterQuery: envFilterQuery,
            showReadOnly: showReadOnlyEnv,
            editingTarget: editingEnvTarget,
        });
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
     * Paginate `${scope}.env.list` across all pages so large environments never truncate at page 1.
     * @param {FamilyScope} scope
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
        const scope = resolvedScopeFor("env");
        const ctx = getContext();
        const includeReadOnly = showReadOnlyEnv;
        listLookups.get("env")?.abort();
        const req = new AbortController();
        listLookups.set("env", req);
        try {
            /** @type {import("./session-models.js").Action} */
            const callCfg = (kind, params = {}, sig = req.signal) =>
                invoke(kind, params, { signal: sig });
            /** @type {import("./session-models.js").Action} */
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
                scope === "service"
                    ? listModelProviders(callCfg, req.signal)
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

    on(article, "change", '[data-mcp-save-form] select[name="transport"]', (_event, select) => {
        const form = select.closest("form[data-mcp-save-form]");
        if (form instanceof HTMLFormElement && select instanceof HTMLSelectElement) {
            form.dataset.mcpTransport = select.value;
        }
    });
    on(article, "change", '[data-mcp-save-form] select[name="authMode"]', (_event, select) => {
        const form = select.closest("form[data-mcp-save-form]");
        if (form instanceof HTMLFormElement && select instanceof HTMLSelectElement) {
            form.dataset.mcpAuth = select.value;
        }
    });
    on(article, "change", '[data-personas-save-form] select[name="personaMode"]', (_event, select) => {
        const form = select.closest("form[data-personas-save-form]");
        if (form instanceof HTMLFormElement && select instanceof HTMLSelectElement) {
            form.dataset.personaMode = select.value;
        }
    });
    on(article, "click", "[data-mcp-add-secret-row]", (_event, btn) => {
        const form = btn.closest("form");
        const rowsBox = form ? $(form, "[data-mcp-secret-rows]") : null;
        if (!rowsBox) return;
        const row = $.clone(rowsBox, "#mcp-secret-input-row");
        const nameInput = row ? $(row, 'input[name="secretName"]') : null;
        if (nameInput instanceof HTMLInputElement) nameInput.focus();
    });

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
    });

    on(article, "click", "[data-mcp-secrets-close]", () => {
        openMcpSecretsTarget = null;
        renderOpenMcpSecretsBox();
    });

    on(article, "submit", "[data-family-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const panel = form.closest("[data-settings-panel]");
        const rawFamily = panel instanceof HTMLElement ? panel.dataset.settingsPanel : "";
        if (!isWorkspaceFamily(rawFamily)) return;
        const family = rawFamily;
        const scope = resolvedScopeFor(family);
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "";
        const alias = String(new FormData(form).get("alias") ?? "").trim();
        if (!alias || !["enable", "disable", "remove", "oauth", "secrets", "select"].includes(operation)) return;
        if (operation === "secrets" && family === "mcp") {
            const mcpScope = scope === "service" ? "service" : "workspace";
            if (openMcpSecretsTarget?.alias === alias && openMcpSecretsTarget.scope === mcpScope) {
                openMcpSecretsTarget = null;
            } else {
                openMcpSecretsTarget = { alias, scope: mcpScope };
                const setForm = $(article, "form[data-mcp-secrets-set-form]");
                if (setForm) resetMcpSecretRows(setForm);
            }
            renderOpenMcpSecretsBox();
            return;
        }
        void runMutation(async () => {
            if (operation === "select" && family === "personas") {
                const { currentValue } = await sessionConfigOption(
                    (kind, params = {}) => invoke(kind, params, { requireSession: true }),
                    "persona",
                    alias,
                );
                await loadFamilySection("personas");
                return `Persona: ${currentValue || alias}.`;
            }
            if (operation === "oauth" && family === "mcp") {
                const oauthScope = scope === "service" ? "service" : "workspace";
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
                    }
                    return `${alias}: open authorization link and submit the callback URL.`;
                }
                await loadFamilySection("mcp");
                return `${alias}  active`;
            }
            await invoke(`${scope}.${family}.${operation}`, family === "members" ? { file: alias } : { alias });
            if (operation === "remove" && family === "mcp" && openMcpSecretsTarget?.alias === alias) {
                openMcpSecretsTarget = null;
            }
            await loadFamilySection(family);
            const isRetry = submitter?.hasAttribute("data-family-retry") === true;
            const verbLabel = operation === "remove" ? "removed" : isRetry ? "retried" : `${operation}d`;
            return `${alias}  ${verbLabel}`;
        });
    });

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
            await loadFamilySection("mcp");
            return `Saved ${keys.join(", ")} for ${alias}.`;
        });
    });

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
            await loadFamilySection("mcp");
            return `Removed ${key} from ${alias}.`;
        });
    });

    on(article, "submit", "[data-mcp-oauth-complete-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const data = new FormData(form);
        const alias = String(data.get("alias") ?? "").trim();
        const callbackUrl = String(data.get("callbackUrl") ?? "").trim();
        if (!alias || !callbackUrl) return;
        void runMutation(async () => {
            await invoke(`${mcpOAuthScope}.mcp.oauth.complete`, { alias, callbackUrl });
            await loadFamilySection("mcp");
            const oauthBox = $(article, "[data-mcp-oauth-box]");
            if (oauthBox instanceof HTMLElement) oauthBox.hidden = true;
            const cbInput = $(form, 'input[name="callbackUrl"]');
            if (cbInput instanceof HTMLInputElement) cbInput.value = "";
            return `${alias}  active`;
        });
    });

    on(article, "submit", "[data-family-discover-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const rawFamily = form.dataset.family ?? "";
        if (!isDiscoverableFamily(rawFamily)) return;
        const family = rawFamily;
        const data = new FormData(form);
        /** @type {Record<string, unknown>} */
        const baseParams = {};
        if (family === "mcp" || family === "env") {
            const query = String(data.get("query") ?? "").trim();
            if (query) baseParams.query = query;
        } else {
            const source = String(data.get("source") ?? "").trim();
            const query = String(data.get("query") ?? "").trim();
            if (source) baseParams.source = source;
            if (query) baseParams.query = query;
        }
        const pager = candidatePagers.get(family);
        const params = pager ? pager.startSearch(baseParams) : baseParams;
        void runMutation(() => runDiscovery(family, params));
    });

    on(article, "submit", "[data-candidate-add-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const meta = candidateData.get(form);
        if (!meta) return;
        if (meta.family === "env") {
            const envForm = $(article, "form[data-env-set-form]");
            const aliasInput = envForm ? $(envForm, 'input[name="alias"]') : null;
            const valueInput = envForm ? $(envForm, 'input[name="value"]') : null;
            if (aliasInput instanceof HTMLInputElement) {
                aliasInput.value = meta.alias;
                aliasInput.setCustomValidity("");
            }
            if (valueInput instanceof HTMLInputElement) {
                const defaultVal = typeof meta.definition.value === "string" ? meta.definition.value : "";
                valueInput.value = defaultVal;
                valueInput.focus();
            }
            setFeedback(false, `Filled ${meta.alias}; enter a value and click Set.`, "", "info");
            return;
        }
        const targetFamily = meta.family;
        const targetScope = resolvedScopeFor(targetFamily);
        void runMutation(async () => {
            /** @type {Record<string, unknown>} */
            const payload = { alias: meta.alias, ...meta.definition };
            if (targetFamily === "skills") delete payload.commit;
            await invoke(`${targetScope}.${targetFamily}.replace`, payload);
            await loadFamilySection(targetFamily);
            collapseEnclosingDisclosure(form);
            return `${meta.alias}  active`;
        });
    });

    for (const spec of FAMILY_SAVE_SPECS) {
        on(article, "submit", spec.selector, (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || isBusy()) return;
            const scope = resolvedScopeFor(spec.family);
            let built;
            try {
                built = spec.build(form);
            } catch (error) {
                setFeedback(false, error instanceof Error ? error.message : String(error), "", "error");
                return;
            }
            void runMutation(async () => {
                await invoke(`${scope}.${spec.family}.${spec.verb}`, built.payload);
                if (spec.family === "mcp" && built.secrets && Object.keys(built.secrets).length > 0) {
                    const mcpScope = scope === "service" ? "service" : "workspace";
                    await invoke(`${mcpScope}.mcp.secrets.set`, {
                        alias: String(built.payload.alias ?? ""),
                        secrets: built.secrets,
                    });
                }
                await loadFamilySection(spec.family);
                spec.clear(form);
                if (spec.family === "personas") personaEffortSync.sync("", "");
                if (spec.family === "members") membersPreview?.clear();
                collapseEnclosingDisclosure(form);
                return `${built.label}  saved`;
            });
        });
    }

    on(article, "input", "input[data-env-filter]", (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        envFilterQuery = input.value;
        rerenderEnvPanel(false);
    });

    on(article, "change", "input[data-env-show-readonly]", (_event, checkbox) => {
        if (!(checkbox instanceof HTMLInputElement)) return;
        showReadOnlyEnv = checkbox.checked;
        const scope = resolvedScopeFor("env");
        if (showReadOnlyEnv && scope !== "service" && loadedReadOnlyScope !== scope) {
            void onRefreshSection("env");
            return;
        }
        rerenderEnvPanel(false);
    });

    on(article, "click", "[data-env-inline-cancel]", () => {
        editingEnvTarget = null;
        rerenderEnvPanel(false);
    });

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

        const listScope = resolvedScopeFor("env");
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
    });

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
        const targetScope = resolvedScopeFor("env");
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
    });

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
        const targetScope = resolvedScopeFor("env");
        const isConfigWrite = alias.startsWith("PLURNK_")
            || alias.startsWith("OTEL_")
            || lastConfigAllowlist.has(alias)
            || lastEditableConfigKeys.has(alias)
            || (targetScope === "service" && lastProviderCredentialKeys.has(alias));
        void runMutation(async () => {
            if (isConfigWrite) {
                const callTarget = (/** @type {string} */ action, /** @type {Record<string, unknown>} */ params = {}) =>
                    invoke(action, params, { requireSession: targetScope === "session" });
                const setFn = targetScope === "session"
                    ? setSessionConfig
                    : targetScope === "workspace"
                        ? setWorkspaceConfig
                        : setServiceConfig;
                await setFn(callTarget, alias, value.trim());
            } else {
                await invoke(`${targetScope}.env.replace`, { alias, value }, {
                    requireSession: targetScope === "session",
                });
            }
            await loadEnvSection();
            aliasInput.value = "";
            valueInput.value = "";
            valueInput.type = "password";
            collapseEnclosingDisclosure(form);
            return `${alias}  active`;
        });
    });

    on(article, "input", '[data-env-set-form] input[name="alias"]', (_event, target) => {
        if (!(target instanceof HTMLInputElement)) return;
        target.setCustomValidity("");
        const form = target.closest("form[data-env-set-form]");
        const valueInput = form ? $(form, 'input[name="value"]') : null;
        if (valueInput instanceof HTMLInputElement) {
            const trimmed = target.value.trim();
            const knownEntry = lastEnvConfigEntries?.get(trimmed);
            const nonSecret = knownEntry !== undefined
                ? !knownEntry.secret
                : ((trimmed.startsWith("PLURNK_") || trimmed.startsWith("OTEL_"))
                    && !trimmed.includes("_SECRET")
                    && !trimmed.includes("_TOKEN")
                    && !trimmed.endsWith("_KEY")
                    && !trimmed.endsWith("_BEARER")
                    && !trimmed.includes("HEADERS"));
            valueInput.type = nonSecret ? "text" : "password";
        }
    });

    on(article, "submit", "[data-session-persona-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || isBusy()) return;
        const selectedPersona = String(new FormData(form).get("persona") ?? "none").trim() || "none";
        void runMutation(async () => {
            const { currentValue } = await sessionConfigOption(
                (kind, params = {}) => invoke(kind, params, { requireSession: true }),
                "persona",
                selectedPersona,
            );
            await loadFamilySection("personas");
            return `Persona: ${currentValue || selectedPersona}.`;
        });
    });

    /**
     * {§web-workspace-settings} Adapt `#mcp`, `#skills`, and `#personas` creation/discovery forms to daemon policy.
     * @param {import("./endpoints.js").DaemonPolicy | null} policy
     */
    function applyDaemonPolicy(policy) {
        const projectRootMode = policy?.projectRoot ?? "unrestricted";
        const hasProjectRoot = getContext().hasProjectRoot;
        const mcpScope = resolvedScopeFor("mcp");
        const skillsScope = resolvedScopeFor("skills");
        const personasScope = resolvedScopeFor("personas");
        const skillsLocalUsable = projectRootMode !== "none" && !(skillsScope !== "service" && projectRootMode === "confined" && hasProjectRoot === false);
        const personasLocalUsable = projectRootMode !== "none" && !(personasScope !== "service" && projectRootMode === "confined" && hasProjectRoot === false);

        // 1. MCP transport allowlist & publicOnly posture (workspaceTransports governs workspace scope only)
        const mcpDisclosure = $(article, 'details[data-family-disclosure="mcp"]');
        const mcpForm = $(article, "form[data-mcp-save-form]");
        const transportSelect = mcpForm ? $(mcpForm, 'select[name="transport"]') : null;
        const mcpHttpNote = $(article, '[data-policy-note="mcp-http"]');
        const allowedTransports = mcpScope !== "service" && policy?.mcp
            ? policy.mcp.workspaceTransports
            : /** @type {const} */ (["stdio", "streamable-http"]);
        if (allowedTransports.length === 0) {
            if (mcpDisclosure instanceof HTMLDetailsElement) {
                mcpDisclosure.hidden = true;
                mcpDisclosure.open = false;
            }
        } else {
            if (mcpDisclosure instanceof HTMLDetailsElement) mcpDisclosure.hidden = false;
            if (transportSelect instanceof HTMLSelectElement) {
                for (const opt of transportSelect.options) {
                    const admitted = /** @type {readonly string[]} */ (allowedTransports).includes(opt.value);
                    opt.hidden = !admitted;
                    opt.disabled = !admitted;
                }
                if (!/** @type {readonly string[]} */ (allowedTransports).includes(transportSelect.value)) {
                    transportSelect.value = allowedTransports[0];
                }
                if (mcpForm instanceof HTMLFormElement) {
                    mcpForm.dataset.mcpTransport = transportSelect.value;
                }
            }
        }
        if (mcpHttpNote instanceof HTMLElement) {
            const publicOnly = mcpScope !== "service" && policy?.mcp?.publicOnly === true;
            mcpHttpNote.hidden = !publicOnly;
            mcpHttpNote.textContent = publicOnly
                ? "Public HTTP(S) endpoints only (private and loopback addresses are refused)."
                : "";
        }

        // 2. Skills source allowlist, publicOnly posture, and projectRoot local containment
        const admittedSources = skillsScope !== "service" && policy?.skills
            ? policy.skills.workspaceSources
            : /** @type {const} */ (["mcp", "git", "local"]);
        const usableSources = admittedSources.filter((kind) => kind !== "local" || skillsLocalUsable);
        const skillsDisclosure = $(article, 'details[data-family-disclosure="skills"]');
        const skillsNote = $(article, '[data-policy-note="skills"]');
        const skillsDiscoverSource = $(article, '[data-family-discover-form][data-family="skills"] input[name="source"]');
        const skillsSaveSource = $(article, '[data-skills-save-form] input[name="source"]');
        const skillsSaveRef = $(article, '[data-skills-save-form] input[name="ref"]');
        if (usableSources.length === 0) {
            if (skillsDisclosure instanceof HTMLDetailsElement) {
                skillsDisclosure.hidden = true;
                skillsDisclosure.open = false;
            }
        } else {
            if (skillsDisclosure instanceof HTMLDetailsElement) skillsDisclosure.hidden = false;
            const allowGit = usableSources.includes("git");
            const allowLocal = usableSources.includes("local");
            const allowMcp = usableSources.includes("mcp");
            const publicOnly = skillsScope !== "service" && policy?.skills?.publicOnly === true;
            const confinedWorkspace = skillsScope !== "service" && projectRootMode === "confined";
            if (skillsSaveRef instanceof HTMLInputElement) {
                skillsSaveRef.hidden = !allowGit;
                if (!allowGit) skillsSaveRef.value = "";
            }
            const defaultUnrestricted = allowGit && allowLocal && allowMcp && !confinedWorkspace && !publicOnly;
            if (skillsDiscoverSource instanceof HTMLInputElement) {
                if (defaultUnrestricted) {
                    skillsDiscoverSource.placeholder = "Git URL, folder, archive, or server:///skills";
                } else {
                    const parts = [
                        ...(allowGit ? [publicOnly ? "https://git.example/skills.git" : "Git URL"] : []),
                        ...(allowLocal ? [confinedWorkspace ? "./skills/my-skill" : "folder or archive"] : []),
                        ...(allowMcp ? ["server:///skills"] : []),
                    ];
                    skillsDiscoverSource.placeholder = parts.join(" or ");
                }
            }
            if (skillsSaveSource instanceof HTMLInputElement) {
                if (defaultUnrestricted) {
                    skillsSaveSource.placeholder = "https://git.example/skills.git or /path/to/skill";
                } else {
                    const parts = [
                        ...(allowGit ? ["https://git.example/skills.git"] : []),
                        ...(allowLocal ? [confinedWorkspace ? "./skills/my-skill" : "/path/to/skill"] : []),
                        ...(allowMcp ? ["server:///skills"] : []),
                    ];
                    skillsSaveSource.placeholder = parts.join(" or ");
                }
            }
            if (skillsNote instanceof HTMLElement) {
                /** @type {string[]} */
                const notes = [];
                if (allowGit && publicOnly) {
                    notes.push("Public HTTPS Git sources only.");
                }
                if (allowLocal && confinedWorkspace) {
                    notes.push("Local paths must stay inside this workspace's project folder (archives disabled).");
                } else if (!allowLocal && admittedSources.includes("local")) {
                    notes.push("Local filesystem skill sources are unavailable for this workspace.");
                }
                if (skillsScope !== "service" && policy?.skills && usableSources.length < 3) {
                    notes.push(`Allowed skill sources: ${usableSources.join(", ")}.`);
                }
                skillsNote.hidden = notes.length === 0;
                skillsNote.textContent = notes.join(" ");
            }
        }

        // 3. Personas local file-path mode driven by projectRoot confinement
        const personaForm = $(article, "form[data-personas-save-form]");
        const personaModeSelect = personaForm ? $(personaForm, 'select[name="personaMode"]') : null;
        const personaSourceOpt = personaModeSelect ? $(personaModeSelect, 'option[value="source"]') : null;
        const personaDiscoverSource = $(article, '[data-family-discover-form][data-family="personas"] input[name="source"]');
        const personaSourceNote = $(article, '[data-policy-note="personas-source"]');
        const confinedPersonas = personasScope !== "service" && projectRootMode === "confined";
        if (!personasLocalUsable) {
            if (personaSourceOpt instanceof HTMLOptionElement) {
                personaSourceOpt.hidden = true;
                personaSourceOpt.disabled = true;
            }
            if (personaModeSelect instanceof HTMLSelectElement) personaModeSelect.value = "inline";
            if (personaForm instanceof HTMLFormElement) personaForm.dataset.personaMode = "inline";
            if (personaDiscoverSource instanceof HTMLInputElement) {
                personaDiscoverSource.hidden = true;
                personaDiscoverSource.value = "";
            }
            if (personaSourceNote instanceof HTMLElement) {
                personaSourceNote.hidden = true;
                personaSourceNote.textContent = "";
            }
        } else {
            if (personaSourceOpt instanceof HTMLOptionElement) {
                personaSourceOpt.hidden = false;
                personaSourceOpt.disabled = false;
            }
            if (personaDiscoverSource instanceof HTMLInputElement) {
                personaDiscoverSource.hidden = false;
                personaDiscoverSource.placeholder = confinedPersonas
                    ? "Project-relative folder or file (optional)"
                    : "Directory or file path (optional)";
            }
            if (personaSourceNote instanceof HTMLElement) {
                personaSourceNote.hidden = !confinedPersonas;
                personaSourceNote.textContent = confinedPersonas
                    ? "Path must stay inside this workspace's project folder."
                    : "";
            }
        }
    }

    return {
        applyDaemonPolicy,
        currentScope: () => resolvedScopeFor(boundFamily),
        renderFamilyList,
        loadFamilySection,
        loadEnvSection,
        dispose() {
            personaEffortSync.dispose();
            personaModelCombobox?.dispose();
            membersPreview?.dispose();
            for (const controller of listLookups.values()) controller.abort();
            listLookups.clear();
            for (const bar of collectionBars.values()) bar.dispose();
        },
    };
}
