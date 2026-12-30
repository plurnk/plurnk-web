import { settingsPath } from "../src/directory-addresses.js";

const DEFAULT_ACP_PATH = "/acp";
const DEFAULT_APP_NAME = "Plurnk";
const DEFAULT_OVERVIEW_SESSIONS = 200;
const DEFAULT_OVERVIEW_EXCERPT_CHARS = 160;
const DEFAULT_WEB_VERSION = "14.6.0";

/**
 * @typedef {"unrestricted" | "confined" | "none"} ProjectRootPolicyMode
 * @typedef {"service" | "workspace" | "session"} FunctionalityScope
 * @typedef {"none" | "read" | "write"} FileAccessLevel
 * @typedef {"none" | "read" | "write"} ScheduleAccessLevel
 * @typedef {"files:read" | "files:write"} GrantedFileCapability
 * @typedef {"acp" | "session" | "actor" | "files:read" | "files:write" | "schedule:read" | "schedule:write"} GrantedWorkspaceCapability
 * @typedef {{
 *   readonly acp?: boolean,
 *   readonly session?: boolean,
 *   readonly actor?: boolean,
 *   readonly files?: FileAccessLevel,
 *   readonly schedule?: ScheduleAccessLevel,
 * }} DaemonPolicyCapabilities
 * @typedef {{
 *   readonly workspaceTransports: readonly ("stdio" | "streamable-http")[],
 *   readonly publicOnly: boolean,
 *   readonly httpsOnly?: boolean,
 *   readonly hosts?: readonly string[],
 * }} McpDaemonPolicy
 * @typedef {{
 *   readonly workspaceSources: readonly ("mcp" | "git" | "local")[],
 *   readonly publicOnly: boolean,
 *   readonly httpsOnly?: boolean,
 *   readonly hosts?: readonly string[],
 * }} SkillsDaemonPolicy
 * @typedef {{
 *   readonly publicOnly: boolean,
 *   readonly httpsOnly: boolean,
 *   readonly hosts?: readonly string[],
 * }} ProvidersDaemonPolicy
 * @typedef {{
 *   readonly id: string,
 *   readonly path: string,
 *   readonly label: string,
 *   readonly glyph?: string,
 * }} DaemonHttpSurface
 * @typedef {{
 *   readonly projectRoot?: ProjectRootPolicyMode,
 *   readonly capabilities?: DaemonPolicyCapabilities,
 *   readonly families?: readonly string[],
 *   readonly familyScopes?: Readonly<Record<string, readonly FunctionalityScope[]>>,
 *   readonly providers?: ProvidersDaemonPolicy,
 *   readonly mcp?: McpDaemonPolicy,
 *   readonly skills?: SkillsDaemonPolicy,
 * }} DaemonPolicy
 */

/** @type {string | null} */
let cachedServiceVersion = null;
/** @type {Set<(version: string) => void>} */
const serviceVersionListeners = new Set();

/** @type {DaemonPolicy | null} */
let cachedDaemonPolicy = null;
let cachedDaemonPolicyKey = "";
/** @type {Set<(policy: DaemonPolicy | null) => void>} */
const daemonPolicyListeners = new Set();

/** @type {readonly DaemonHttpSurface[]} */
let cachedDaemonSurfaces = Object.freeze([]);
let cachedDaemonSurfacesKey = "[]";
/** @type {Set<(surfaces: readonly DaemonHttpSurface[]) => void>} */
const daemonSurfacesListeners = new Set();

const SURFACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const SURFACE_PATH_RE = /^\/(?!\/)(?!.*\\)[^?#\p{Cc}]*$/u;
const SURFACE_TEXT_CONTROL_RE = /\p{Cc}/u;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {unknown} rawHosts
 * @returns {readonly string[] | undefined}
 */
function parsePolicyHosts(rawHosts) {
    if (!Array.isArray(rawHosts)) return undefined;
    const hosts = rawHosts
        .filter(/** @returns {item is string} */ (item) => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim());
    return Object.freeze([...new Set(hosts)]);
}

/**
 * {§web-workspace-settings} {§web-workspace-creation} Normalize `_meta.plurnk.policy` advertised by `/acp` `initialize`.
 * @param {unknown} raw
 * @returns {DaemonPolicy | null}
 */
export function parseDaemonPolicy(raw) {
    if (!isRecord(raw)) return null;
    /** @type {{
     *   projectRoot?: ProjectRootPolicyMode,
     *   capabilities?: DaemonPolicyCapabilities,
     *   families?: readonly string[],
     *   familyScopes?: Readonly<Record<string, readonly FunctionalityScope[]>>,
     *   providers?: ProvidersDaemonPolicy,
     *   mcp?: McpDaemonPolicy,
     *   skills?: SkillsDaemonPolicy,
     * }} */
    const next = {};
    if (raw.projectRoot === "unrestricted" || raw.projectRoot === "confined" || raw.projectRoot === "none") {
        next.projectRoot = raw.projectRoot;
    }
    if (isRecord(raw.capabilities)) {
        /** @type {{ acp?: boolean, session?: boolean, actor?: boolean, files?: FileAccessLevel, schedule?: ScheduleAccessLevel }} */
        const caps = {};
        if (typeof raw.capabilities.acp === "boolean") {
            caps.acp = raw.capabilities.acp;
        }
        if (typeof raw.capabilities.session === "boolean") {
            caps.session = raw.capabilities.session;
        }
        if (typeof raw.capabilities.actor === "boolean") {
            caps.actor = raw.capabilities.actor;
        }
        if (
            raw.capabilities.files === "none"
            || raw.capabilities.files === "read"
            || raw.capabilities.files === "write"
        ) {
            caps.files = raw.capabilities.files;
        }
        if (
            raw.capabilities.schedule === "none"
            || raw.capabilities.schedule === "read"
            || raw.capabilities.schedule === "write"
        ) {
            caps.schedule = raw.capabilities.schedule;
        }
        if (Object.keys(caps).length > 0) {
            next.capabilities = Object.freeze(caps);
        }
    }
    if (Array.isArray(raw.families)) {
        const families = raw.families.filter((item) => typeof item === "string" && item.length > 0);
        next.families = Object.freeze([...new Set(families)]);
    }
    if (isRecord(raw.familyScopes)) {
        /** @type {Record<string, readonly FunctionalityScope[]>} */
        const parsedScopes = {};
        for (const [family, scopes] of Object.entries(raw.familyScopes)) {
            if (!family || !Array.isArray(scopes)) continue;
            const valid = scopes.filter(
                /** @returns {value is FunctionalityScope} */
                (value) => value === "service" || value === "workspace" || value === "session",
            );
            if (valid.length > 0) parsedScopes[family] = Object.freeze([...new Set(valid)]);
        }
        if (Object.keys(parsedScopes).length > 0) next.familyScopes = Object.freeze(parsedScopes);
    }
    if (
        isRecord(raw.providers)
        && (
            typeof raw.providers.publicOnly === "boolean"
            || typeof raw.providers.httpsOnly === "boolean"
            || Array.isArray(raw.providers.hosts)
        )
    ) {
        const hosts = parsePolicyHosts(raw.providers.hosts);
        next.providers = Object.freeze({
            publicOnly: raw.providers.publicOnly === true,
            httpsOnly: raw.providers.httpsOnly === true,
            ...(hosts !== undefined ? { hosts } : {}),
        });
    }
    if (isRecord(raw.mcp) && Array.isArray(raw.mcp.workspaceTransports)) {
        const workspaceTransports = raw.mcp.workspaceTransports.filter(
            /** @returns {value is "stdio" | "streamable-http"} */
            (value) => value === "stdio" || value === "streamable-http",
        );
        const hosts = parsePolicyHosts(raw.mcp.hosts);
        next.mcp = Object.freeze({
            workspaceTransports: Object.freeze([...new Set(workspaceTransports)]),
            publicOnly: raw.mcp.publicOnly === true,
            ...(typeof raw.mcp.httpsOnly === "boolean" ? { httpsOnly: raw.mcp.httpsOnly } : {}),
            ...(hosts !== undefined ? { hosts } : {}),
        });
    }
    if (isRecord(raw.skills) && Array.isArray(raw.skills.workspaceSources)) {
        const workspaceSources = raw.skills.workspaceSources.filter(
            /** @returns {value is "mcp" | "git" | "local"} */
            (value) => value === "mcp" || value === "git" || value === "local",
        );
        const hosts = parsePolicyHosts(raw.skills.hosts);
        next.skills = Object.freeze({
            workspaceSources: Object.freeze([...new Set(workspaceSources)]),
            publicOnly: raw.skills.publicOnly === true,
            ...(typeof raw.skills.httpsOnly === "boolean" ? { httpsOnly: raw.skills.httpsOnly } : {}),
            ...(hosts !== undefined ? { hosts } : {}),
        });
    }
    return Object.keys(next).length > 0 ? Object.freeze(next) : null;
}

function currentOrigin() {
    const raw = globalThis.location?.origin;
    return typeof raw === "string" && raw !== "" && raw !== "null" ? raw : "http://127.0.0.1";
}

function rootDataset() {
    return globalThis.document?.documentElement?.dataset ?? null;
}

/**
 * {§web-configuration} {§web-arrival} True when the HTML shell was stamped by the Node module (rather than standalone loopback dev).
 */
export function isModuleDocument() {
    const el = globalThis.document?.documentElement;
    return Boolean(el && (el.hasAttribute("data-web-version") || el.hasAttribute("data-acp-url")));
}

/**
 * {§web-configuration} Full `http(s):` URL to `/acp` resolved from `data-acp-url` (default same-origin `/acp`).
 */
export function acpUrl() {
    const raw = (rootDataset()?.acpUrl ?? "").trim();
    const target = raw === "" || raw === "invalid" ? DEFAULT_ACP_PATH : raw;
    return new URL(target, currentOrigin()).href;
}

/**
 * {§web-configuration} Origin of the configured `/acp` endpoint.
 */
export function acpOrigin() {
    return new URL(acpUrl()).origin;
}

/**
 * {§web-configuration} Full `http(s):` URL to `/notifications` (plus optional suffix such as `/${workspaceId}`) on `acpOrigin()`.
 * @param {string} [suffix]
 */
export function notificationsUrl(suffix = "") {
    return `${acpOrigin()}/notifications${suffix}`;
}

/**
 * {§web-browser-security} Per-response cryptographic CSP style nonce stamped on `<html>` (`data-style-nonce`), or `""`.
 */
export function styleNonce() {
    return (rootDataset()?.styleNonce ?? "").trim();
}

/**
 * {§web-workspace-files} Full `http(s):` URL to `/acp/:workspaceId/files?path=<rel>[&download=1]` on the configured ACP endpoint.
 * @param {number} workspaceId
 * @param {string} path
 * @param {{ readonly download?: boolean }} [options]
 */
export function workspaceFileUrl(workspaceId, path, { download = false } = {}) {
    const base = acpUrl().replace(/\/+$/u, "");
    const url = new URL(`${base}/${encodeURIComponent(String(workspaceId))}/files`);
    url.searchParams.set("path", path);
    if (download) url.searchParams.set("download", "1");
    return url.href;
}

/**
 * {§web-workspace-files} Full `http(s):` URL to `/acp/:workspaceId/files/live?path=<rel>` on the configured ACP endpoint.
 * @param {number} workspaceId
 * @param {string} path
 */
export function workspaceLiveFileUrl(workspaceId, path) {
    const base = acpUrl().replace(/\/+$/u, "");
    const url = new URL(`${base}/${encodeURIComponent(String(workspaceId))}/files/live`);
    url.searchParams.set("path", path);
    return url.href;
}

/**
 * {§web-workspace-settings} Full `http(s):` URL to `/share` on the configured ACP endpoint.
 * @param {{ readonly format?: "sqlite" | "digest-tar", readonly workspaceId?: number, readonly workspace?: string }} [options]
 */
export function shareUrl({ format, workspaceId, workspace } = {}) {
    const parsed = new URL(acpUrl());
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = /\/acp\/?$/u.test(parsed.pathname)
        ? parsed.pathname.replace(/\/acp\/?$/u, "/share")
        : "/share";
    if (format) parsed.searchParams.set("format", format);
    if (typeof workspaceId === "number" && Number.isSafeInteger(workspaceId) && workspaceId > 0) {
        parsed.searchParams.set("workspaceId", String(workspaceId));
    } else if (typeof workspace === "string" && workspace.trim() !== "") {
        parsed.searchParams.set("workspace", workspace.trim());
    }
    return parsed.href;
}

/**
 * {§web-diagram-service} Same-origin `/render/mermaid` endpoint on the web document host.
 */
export function mermaidUrl() {
    return new URL("/render/mermaid", currentOrigin()).href;
}

/**
 * {§web-search} Configured `PLURNK_WEB_OVERVIEW_SESSIONS` limit stamped on the HTML shell.
 */
export function overviewSessionsLimit() {
    const parsed = Number.parseInt(rootDataset()?.overviewSessions ?? "", 10);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_OVERVIEW_SESSIONS;
}

/**
 * {§web-search} Configured `PLURNK_WEB_OVERVIEW_EXCERPT_CHARS` limit stamped on the HTML shell.
 */
export function overviewExcerptCharsLimit() {
    const parsed = Number.parseInt(rootDataset()?.overviewExcerptChars ?? "", 10);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_OVERVIEW_EXCERPT_CHARS;
}

/**
 * {§web-workspace-settings} `@plurnk/plurnk-web` package version stamped on the HTML shell.
 */
export function webVersion() {
    const raw = (rootDataset()?.webVersion ?? "").trim();
    return raw !== "" ? raw : DEFAULT_WEB_VERSION;
}

/**
 * {§web-brand} Custom `PLURNK_WEB_ABOUT_LINKS` stamped on the HTML shell (`null` when using the default About links).
 * @returns {readonly { readonly label: string, readonly url: string }[] | null}
 */
export function customAboutLinks() {
    const raw = rootDataset()?.aboutLinks;
    if (typeof raw !== "string" || raw.trim() === "") return null;
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return null;
        return parsed.filter((item) => isRecord(item) && typeof item.label === "string" && typeof item.url === "string");
    } catch {
        return null;
    }
}

/**
 * {§web-brand} Configured brand application name stamped on `<html>` (`data-app-name`, default `"Plurnk"`).
 */
export function appName() {
    const raw = (rootDataset()?.appName ?? "").trim();
    return raw !== "" ? raw : DEFAULT_APP_NAME;
}

/**
 * {§web-brand} Format a browser `<title>` using the configured brand suffix.
 * @param {string} title
 */
export function formatPageTitle(title) {
    return `${title} — ${appName()}`;
}

/**
 * {§web-oidc} {§web-configuration} Configured public OAuth 2.1 PKCE `client_id` (`data-oauth-client-id`), or `null` when unconfigured.
 * @returns {string | null}
 */
export function oauthClientId() {
    const raw = (rootDataset()?.oauthClientId ?? "").trim();
    return raw !== "" && !/\p{Cc}|\s/u.test(raw) ? raw : null;
}

/**
 * {§web-bff-auth} Configured origin-relative BFF login URL (`data-auth-login-url`), or `null` when using browser OIDC PKCE.
 * @returns {string | null}
 */
export function authLoginUrl() {
    const raw = (rootDataset()?.authLoginUrl ?? "").trim();
    return raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") ? raw : null;
}

/**
 * {§web-bff-auth} Configured origin-relative BFF logout URL (`data-auth-logout-url`), or `null`.
 * @returns {string | null}
 */
export function authLogoutUrl() {
    const raw = (rootDataset()?.authLogoutUrl ?? "").trim();
    return raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") ? raw : null;
}

/**
 * {§web-bff-auth} Configured HTTP method for BFF logout (`"POST"` default, or `"GET"`).
 * @returns {"POST" | "GET"}
 */
export function authLogoutMethod() {
    return (rootDataset()?.authLogoutMethod ?? "").trim().toUpperCase() === "GET" ? "GET" : "POST";
}

/**
 * {§web-workspace-settings} Record `@plurnk/plurnk-service` version observed from `/acp` `initialize` `response.info.version`.
 * @param {unknown} version
 */
export function recordServiceVersion(version) {
    if (typeof version !== "string" || version.trim() === "" || cachedServiceVersion === version.trim()) return;
    cachedServiceVersion = version.trim();
    for (const listener of serviceVersionListeners) listener(cachedServiceVersion);
}

/**
 * {§web-workspace-settings} Read the most recently observed `@plurnk/plurnk-service` version, if any.
 */
export function serviceVersion() {
    return cachedServiceVersion;
}

/**
 * @param {(version: string) => void} listener
 * @returns {() => void}
 */
export function onServiceVersion(listener) {
    serviceVersionListeners.add(listener);
    if (cachedServiceVersion !== null) listener(cachedServiceVersion);
    return () => { serviceVersionListeners.delete(listener); };
}

/**
 * {§web-workspace-settings} {§web-workspace-creation} Record daemon confinement policy observed from `/acp` `initialize` `response._meta.plurnk.policy`.
 * Passing `null` or `undefined` clears cached policy when full authority omits `_meta.plurnk.policy`.
 * @param {unknown} raw
 */
export function recordDaemonPolicy(raw) {
    const parsed = parseDaemonPolicy(raw);
    const key = parsed === null ? "" : JSON.stringify(parsed);
    if (key === cachedDaemonPolicyKey) return;
    cachedDaemonPolicy = parsed;
    cachedDaemonPolicyKey = key;
    for (const listener of daemonPolicyListeners) listener(parsed);
}

/**
 * Reset cached daemon confinement policy before switching `View as…` role attenuation.
 */
export function resetDaemonPolicy() {
    recordDaemonPolicy(null);
}

/**
 * {§web-workspace-settings} {§web-workspace-creation} Read the most recently observed daemon confinement policy, if any.
 * @returns {DaemonPolicy | null}
 */
export function daemonPolicy() {
    return cachedDaemonPolicy;
}

/**
 * @param {(policy: DaemonPolicy | null) => void} listener
 * @returns {() => void}
 */
export function onDaemonPolicy(listener) {
    daemonPolicyListeners.add(listener);
    if (cachedDaemonPolicy !== null) listener(cachedDaemonPolicy);
    return () => { daemonPolicyListeners.delete(listener); };
}

/**
 * {§web-configuration} True when the principal holds global `acp` (or unconstrained loopback full authority).
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function hasGlobalAcp(policy = cachedDaemonPolicy) {
    return policy?.capabilities?.acp !== false;
}

/**
 * {§web-configuration} True when the principal holds Chat access in at least one workspace (`acp`, `session`, or `actor`).
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function hasAnyChatPolicy(policy = cachedDaemonPolicy) {
    return hasGlobalAcp(policy)
        || policy?.capabilities?.session === true
        || policy?.capabilities?.actor === true;
}

/**
 * {§web-configuration} {§web-search} True when `/search` (`session/list` cross-session directory) is available to this principal.
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function hasAnySearchPolicy(policy = cachedDaemonPolicy) {
    return hasGlobalAcp(policy) || policy?.capabilities?.session === true;
}

/**
 * {§web-configuration} {§web-workspace-settings} True when global Service-scope Settings (`/settings/service`, `/settings/help`, and host extensions) are available.
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function canAccessServiceSettings(policy = cachedDaemonPolicy) {
    return hasGlobalAcp(policy);
}

/**
 * {§web-configuration} {§web-workspace-files} True when daemon policy restricts this principal strictly to files-only access
 * (no global `acp`, no `session`, no `actor`, and no `schedule`).
 * Absent `capabilities` means full authority (`false`).
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function isFilesOnlyPolicy(policy = cachedDaemonPolicy) {
    return !hasAnyChatPolicy(policy) && (policy?.capabilities?.schedule ?? "none") === "none";
}

/**
 * {§web-configuration} {§web-workspace-files} Global files access ceiling advertised by `_meta.plurnk.policy.capabilities.files`, or `null` when unconstrained.
 * @param {DaemonPolicy | null} [policy]
 * @returns {FileAccessLevel | null}
 */
export function policyFilesCeiling(policy = cachedDaemonPolicy) {
    return policy?.capabilities?.files ?? null;
}

/**
 * {§web-configuration} True when the principal holds full workspace admin (`acp`) authority in `workspace`.
 * @param {{ readonly capabilities?: readonly GrantedWorkspaceCapability[] } | null | undefined} workspace
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function resolveWorkspaceAcp(workspace, policy = cachedDaemonPolicy) {
    if (!workspace) return false;
    if (Array.isArray(workspace.capabilities)) {
        return workspace.capabilities.includes("acp");
    }
    return hasGlobalAcp(policy);
}

/**
 * {§web-configuration} True when the principal holds full session lifecycle (`acp` or `session`) authority in `workspace`.
 * @param {{ readonly capabilities?: readonly GrantedWorkspaceCapability[] } | null | undefined} workspace
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function resolveWorkspaceSessionAccess(workspace, policy = cachedDaemonPolicy) {
    if (!workspace) return false;
    if (resolveWorkspaceAcp(workspace, policy)) return true;
    if (Array.isArray(workspace.capabilities)) {
        return workspace.capabilities.includes("session");
    }
    return policy?.capabilities?.session === true;
}

/**
 * {§web-configuration} True when the principal can open Chat (`/~/workspace`) via `acp`, `session`, or `actor` in `workspace`.
 * @param {{ readonly capabilities?: readonly GrantedWorkspaceCapability[] } | null | undefined} workspace
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function resolveWorkspaceChatAccess(workspace, policy = cachedDaemonPolicy) {
    if (!workspace) return false;
    if (resolveWorkspaceSessionAccess(workspace, policy)) return true;
    if (Array.isArray(workspace.capabilities)) {
        return workspace.capabilities.includes("actor");
    }
    return policy?.capabilities?.actor === true;
}

/**
 * {§web-configuration} Resolve effective schedule access (`"none" | "read" | "write"`) in `workspace`.
 * @param {{ readonly capabilities?: readonly GrantedWorkspaceCapability[] } | null | undefined} workspace
 * @param {DaemonPolicy | null} [policy]
 * @returns {ScheduleAccessLevel}
 */
export function resolveWorkspaceScheduleAccess(workspace, policy = cachedDaemonPolicy) {
    if (!workspace) return "none";
    if (resolveWorkspaceAcp(workspace, policy)) return "write";
    const ceiling = policy?.capabilities?.schedule ?? (hasGlobalAcp(policy) ? "write" : "none");
    if (ceiling === "none") return "none";
    /** @type {ScheduleAccessLevel} */
    let workspaceLevel = ceiling;
    if (Array.isArray(workspace.capabilities)) {
        if (workspace.capabilities.includes("schedule:write")) {
            workspaceLevel = "write";
        } else if (workspace.capabilities.includes("schedule:read")) {
            workspaceLevel = "read";
        } else {
            workspaceLevel = "none";
        }
    }
    if (workspaceLevel === "none") return "none";
    if (ceiling === "read" || workspaceLevel === "read") return "read";
    return "write";
}

/**
 * {§web-configuration} {§web-workspace-files} Resolve effective file access (`"none" | "read" | "write"`) for a workspace by intersecting
 * optional `workspace.list` `.capabilities` with `_meta.plurnk.policy.capabilities.files`.
 * Absent capabilities on both policy and workspace indicate full authority (`"write"`).
 * @param {{ readonly capabilities?: readonly GrantedWorkspaceCapability[] } | null | undefined} workspace
 * @param {DaemonPolicy | null} [policy]
 * @returns {FileAccessLevel}
 */
export function resolveWorkspaceFileAccess(workspace, policy = cachedDaemonPolicy) {
    if (policy?.projectRoot === "none") return "none";
    const ceiling = policy?.capabilities?.files ?? "write";
    if (ceiling === "none") return "none";
    /** @type {FileAccessLevel} */
    let workspaceLevel = "write";
    if (Array.isArray(workspace?.capabilities)) {
        if (workspace.capabilities.includes("files:write")) {
            workspaceLevel = "write";
        } else if (workspace.capabilities.includes("files:read")) {
            workspaceLevel = "read";
        } else {
            workspaceLevel = "none";
        }
    }
    if (workspaceLevel === "none") return "none";
    if (ceiling === "read" || workspaceLevel === "read") return "read";
    return "write";
}

/**
 * {§web-workspace-settings} {§web-workspace-files} True when the principal can manage `workspace.members.*` file rules for `workspace`.
 * @param {{ readonly capabilities?: readonly GrantedWorkspaceCapability[], readonly projectRoot?: string | null } | null | undefined} workspace
 * @param {DaemonPolicy | null} [policy]
 * @returns {boolean}
 */
export function canManageWorkspaceMembers(workspace, policy = cachedDaemonPolicy) {
    if (!workspace || policy?.projectRoot === "none") return false;
    if (!resolveWorkspaceAcp(workspace, policy)) return false;
    if (Array.isArray(policy?.families) && !policy.families.includes("members")) return false;
    return true;
}

/**
 * {§web-workspace-settings} Resolve the canonical `[ ⚙ Settings ]` landing href for `workspace` (or `null` when no Settings surface is authorized).
 * @param {{ readonly name: string, readonly capabilities?: readonly GrantedWorkspaceCapability[] } | null | undefined} workspace
 * @param {string | null} [sessionName]
 * @param {DaemonPolicy | null} [policy]
 * @returns {string | null}
 */
export function resolveWorkspaceSettingsHref(workspace, sessionName = null, policy = cachedDaemonPolicy) {
    if (workspace) {
        if (resolveWorkspaceAcp(workspace, policy)) {
            return settingsPath("workspaces", { workspace: workspace.name, session: sessionName });
        }
        if (resolveWorkspaceSessionAccess(workspace, policy)) {
            return settingsPath("sessions", { workspace: workspace.name, session: sessionName });
        }
        if (resolveWorkspaceScheduleAccess(workspace, policy) !== "none") {
            return settingsPath("schedule", { workspace: workspace.name });
        }
    }
    if (canAccessServiceSettings(policy)) {
        return "/settings/service";
    }
    return null;
}

/**
 * {§web-page-shell} Normalize `_meta.plurnk.surfaces` advertised by `/acp` `initialize`.
 * @param {unknown} raw
 * @returns {readonly DaemonHttpSurface[]}
 */
export function parseDaemonSurfaces(raw) {
    if (!Array.isArray(raw)) return Object.freeze([]);
    /** @type {DaemonHttpSurface[]} */
    const surfaces = [];
    const seen = new Set();
    for (const item of raw) {
        if (!isRecord(item)) continue;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const path = typeof item.path === "string" ? item.path : "";
        const label = typeof item.label === "string" ? item.label.trim() : "";
        const glyph = typeof item.glyph === "string" && item.glyph.trim() !== "" ? item.glyph.trim() : undefined;
        if (
            !SURFACE_ID_RE.test(id)
            || seen.has(id)
            || !SURFACE_PATH_RE.test(path)
            || label.length === 0
            || label.length > 80
            || SURFACE_TEXT_CONTROL_RE.test(label)
            || (glyph !== undefined && (glyph.length > 16 || SURFACE_TEXT_CONTROL_RE.test(glyph)))
        ) {
            continue;
        }
        seen.add(id);
        surfaces.push(Object.freeze({
            id,
            path,
            label,
            ...(glyph !== undefined ? { glyph } : {}),
        }));
    }
    return Object.freeze(surfaces);
}

/**
 * {§web-page-shell} Resolve a daemon module surface path to a same-origin path or external `acpOrigin()` URL.
 * @param {string} path
 */
export function resolveSurfaceHref(path) {
    const targetOrigin = acpOrigin();
    return targetOrigin === currentOrigin() ? path : new URL(path, targetOrigin).href;
}

/**
 * {§web-page-shell} Record mounted HTTP module surfaces observed from `/acp` `initialize` `response._meta.plurnk.surfaces`.
 * @param {unknown} raw
 */
export function recordDaemonSurfaces(raw) {
    const parsed = parseDaemonSurfaces(raw);
    const key = JSON.stringify(parsed);
    if (key === cachedDaemonSurfacesKey) return;
    cachedDaemonSurfaces = parsed;
    cachedDaemonSurfacesKey = key;
    for (const listener of daemonSurfacesListeners) listener(parsed);
}

/**
 * {§web-page-shell} Read the most recently observed daemon HTTP module surfaces.
 * @returns {readonly DaemonHttpSurface[]}
 */
export function daemonSurfaces() {
    return cachedDaemonSurfaces;
}

/**
 * @param {(surfaces: readonly DaemonHttpSurface[]) => void} listener
 * @returns {() => void}
 */
export function onDaemonSurfaces(listener) {
    daemonSurfacesListeners.add(listener);
    if (cachedDaemonSurfaces.length > 0) listener(cachedDaemonSurfaces);
    return () => { daemonSurfacesListeners.delete(listener); };
}
