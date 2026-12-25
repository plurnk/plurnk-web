// {§web-configuration} {§web-page-shell} Tab-ephemeral monotonic request capability attenuation (`Plurnk-Assume-Scope` / `?assume_scope=`) triggered via `?view=read|write|session|admin|off`.

import { $, on, the } from "on_the_money";
import { directoryPath, filesPath, parseDirectory, parseFilesDirectory } from "../src/directory-addresses.js";
import { resetDaemonPolicy } from "./endpoints.js";
import { navigateTo } from "./page-lifetime.js";

export const ASSUME_SCOPE_KEY = "plurnk_assume_scope";
export const HEADER_ASSUME_SCOPE = "Plurnk-Assume-Scope";
export const QUERY_ASSUME_SCOPE = "assume_scope";
export const QUERY_VIEW_ROLE = "view";

/**
 * @typedef {"workspace-admin" | "session-user" | "files-write" | "files-read"} RolePreviewId
 * @typedef {{
 *   readonly role: RolePreviewId,
 *   readonly label: string,
 *   readonly scope: string,
 *   readonly workspaceName: string,
 *   readonly workspaceId: number,
 *   readonly hasProjectRoot?: boolean,
 * }} AssumedRoleState
 * @typedef {{
 *   readonly role: RolePreviewId,
 *   readonly label: string,
 *   readonly scope: string,
 *   readonly landing: "chat" | "files",
 * }} RolePreviewChoice
 */

const SCOPE_TOKEN_CHAR_RE = /^[\x21\x23-\x39\x3b-\x5b\x5d-\x7e]{1,128}$/u;

/** @type {Readonly<Record<string, RolePreviewId | "off">>} */
const VIEW_PARAM_MAP = Object.freeze({
    read: "files-read",
    "files-read": "files-read",
    write: "files-write",
    "files-write": "files-write",
    session: "session-user",
    "session-user": "session-user",
    admin: "workspace-admin",
    "workspace-admin": "workspace-admin",
    off: "off",
    none: "off",
    full: "off",
    exit: "off",
});

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @type {Set<(assumed: AssumedRoleState | null) => void>} */
const assumedScopeListeners = new Set();

/** @type {{ workspaceName: string, workspaceId: number, hasProjectRoot: boolean, sessionName: string | null }} */
let activeRoleContext = {
    workspaceName: "",
    workspaceId: 0,
    hasProjectRoot: false,
    sessionName: null,
};
/** @type {{ readonly role: RolePreviewId, readonly workspaceName: string } | null} */
let pendingNonSymbolicView = null;
let chromeWired = false;

/** @returns {Storage | null} */
function resolveSessionStorage() {
    try {
        if (typeof window === "undefined") {
            const desc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
            if (!desc || !("value" in desc)) return null;
            return /** @type {Storage | null} */ (desc.value ?? null);
        }
        return globalThis.sessionStorage ?? null;
    } catch {
        return null;
    }
}

/**
 * True when `workspaceName` can serve directly as a symbolic workspace qualifier inside an RFC 6749 scope token.
 * Falls back to numeric `workspaceId` when the name contains spaces, colons, quotes, backslashes, or non-ASCII characters.
 * @param {string} workspaceName
 * @returns {boolean}
 */
export function isSymbolicScopeQualifier(workspaceName) {
    if (
        !workspaceName
        || workspaceName.includes(":")
        || workspaceName.startsWith("/")
        || workspaceName.endsWith("/")
        || workspaceName.includes("//")
        || !SCOPE_TOKEN_CHAR_RE.test(workspaceName)
    ) {
        return false;
    }
    return !workspaceName.split("/").some((segment) => segment === "." || segment === "..");
}

/**
 * Format the scope qualifier (`<workspaceName>` or `<workspaceId>`) for role-preview attenuation tokens.
 * @param {string} workspaceName
 * @param {number} workspaceId
 * @returns {string}
 */
export function formatWorkspaceScopeQualifier(workspaceName, workspaceId) {
    return isSymbolicScopeQualifier(workspaceName) ? workspaceName : String(workspaceId);
}

/**
 * Parse a `?view=<role>` query value into a canonical `RolePreviewId`, `"off"`, or `null` when unrecognized.
 * @param {string | null | undefined} raw
 * @returns {RolePreviewId | "off" | null}
 */
export function parseViewRoleParam(raw) {
    if (typeof raw !== "string") return null;
    const normalized = raw.trim().toLowerCase();
    return Object.hasOwn(VIEW_PARAM_MAP, normalized) ? VIEW_PARAM_MAP[normalized] : null;
}

/**
 * Build the available role-preview descriptors for a workspace.
 * @param {{
 *   readonly workspaceName: string,
 *   readonly workspaceId: number,
 *   readonly hasProjectRoot: boolean,
 * }} context
 * @returns {readonly RolePreviewChoice[]}
 */
export function buildRolePreviewChoices({ workspaceName, workspaceId, hasProjectRoot }) {
    const symbolic = isSymbolicScopeQualifier(workspaceName);
    if (!workspaceName || (!symbolic && (!Number.isSafeInteger(workspaceId) || workspaceId <= 0))) {
        return Object.freeze([]);
    }
    const q = symbolic ? workspaceName : String(workspaceId);
    /** @type {RolePreviewChoice[]} */
    const choices = [
        {
            role: "workspace-admin",
            label: "Workspace admin",
            scope: `acp:${q}`,
            landing: "chat",
        },
        {
            role: "session-user",
            label: "Session user",
            scope: hasProjectRoot ? `session:${q} files:read:${q}` : `session:${q}`,
            landing: "chat",
        },
    ];
    if (hasProjectRoot) {
        choices.push(
            {
                role: "files-write",
                label: "File moderator (files:write)",
                scope: `files:write:${q}`,
                landing: "files",
            },
            {
                role: "files-read",
                label: "File reader (files:read)",
                scope: `files:read:${q}`,
                landing: "files",
            },
        );
    }
    return Object.freeze(choices);
}

/**
 * Read the active tab-ephemeral role attenuation from `sessionStorage`, or `null` when inactive.
 * @returns {AssumedRoleState | null}
 */
export function readAssumedScope() {
    try {
        const raw = resolveSessionStorage()?.getItem(ASSUME_SCOPE_KEY) ?? null;
        if (raw === null || raw === "") return null;
        const parsed = JSON.parse(raw);
        if (
            !isRecord(parsed)
            || (parsed.role !== "workspace-admin"
                && parsed.role !== "session-user"
                && parsed.role !== "files-write"
                && parsed.role !== "files-read")
            || typeof parsed.label !== "string" || parsed.label.trim() === ""
            || typeof parsed.scope !== "string" || parsed.scope.trim() === ""
            || typeof parsed.workspaceName !== "string" || parsed.workspaceName.trim() === ""
            || typeof parsed.workspaceId !== "number" || !Number.isSafeInteger(parsed.workspaceId) || parsed.workspaceId < 0
        ) {
            return null;
        }
        return {
            role: parsed.role,
            label: parsed.label.trim(),
            scope: parsed.scope.trim(),
            workspaceName: parsed.workspaceName,
            workspaceId: parsed.workspaceId,
            hasProjectRoot: typeof parsed.hasProjectRoot === "boolean"
                ? parsed.hasProjectRoot
                : parsed.scope.includes("files:"),
        };
    } catch {
        return null;
    }
}

/**
 * Activate or switch tab-ephemeral capability attenuation in `sessionStorage`.
 * @param {AssumedRoleState} next
 */
export function setAssumedScope(next) {
    try {
        resolveSessionStorage()?.setItem(ASSUME_SCOPE_KEY, JSON.stringify(next));
    } catch {
        // Ignore disabled storage.
    }
    resetDaemonPolicy();
    for (const listener of assumedScopeListeners) listener(next);
}

/**
 * Clear tab-ephemeral capability attenuation from `sessionStorage`.
 */
export function clearAssumedScope() {
    pendingNonSymbolicView = null;
    const hadAssumed = readAssumedScope() !== null;
    try {
        resolveSessionStorage()?.removeItem(ASSUME_SCOPE_KEY);
    } catch {
        // Ignore disabled storage.
    }
    if (hadAssumed) {
        resetDaemonPolicy();
        for (const listener of assumedScopeListeners) listener(null);
    }
}

/**
 * @param {(assumed: AssumedRoleState | null) => void} listener
 * @returns {() => void}
 */
export function onAssumedScopeChange(listener) {
    assumedScopeListeners.add(listener);
    return () => { assumedScopeListeners.delete(listener); };
}

/**
 * Extract the target workspace name from a browser URL (`/~/ws`, `/files/ws`, or `?workspace=ws`),
 * falling back to an already-active assumed workspace.
 * @param {string} pathname
 * @param {URLSearchParams} params
 * @param {AssumedRoleState | null} existing
 * @returns {string}
 */
function resolveWorkspaceFromUrl(pathname, params, existing) {
    const dir = parseDirectory(pathname);
    if (dir !== null && dir.kind !== "daemon") return dir.workspace;
    const filesDir = parseFilesDirectory(pathname);
    if (filesDir !== null && filesDir.kind === "workspace") return filesDir.workspace;
    const queryWs = params.get("workspace")?.trim() ?? "";
    if (queryWs !== "") return queryWs;
    return existing?.workspaceName ?? "";
}

/**
 * Inspect `?view=read|write|session|admin|off` on the current URL before `/acp` boots:
 * - `?view=off` clears `sessionStorage["plurnk_assume_scope"]` and strips `view` via `history.replaceState`.
 * - `?view=read|write|session|admin` latches the workspace-scoped attenuation in `sessionStorage`,
 *   strips `view` from the address bar, and returns a landing redirect path when the current surface
 *   is incompatible with a files-only preview (`/~/ws?view=read` -> `/files/ws`).
 * @param {{ readonly pathname?: string, readonly search?: string, readonly hash?: string } | null} [loc]
 * @param {{ replaceState?: (data: unknown, unused: string, url: string) => void } | null} [hist]
 * @returns {string | null}
 */
export function applyUrlViewPreview(loc = globalThis.location ?? null, hist = globalThis.history ?? null) {
    if (!loc || typeof loc.search !== "string" || !loc.search.includes(QUERY_VIEW_ROLE)) return null;
    const pathname = typeof loc.pathname === "string" && loc.pathname !== "" ? loc.pathname : "/";
    const hash = typeof loc.hash === "string" ? loc.hash : "";
    const params = new URLSearchParams(loc.search);
    if (!params.has(QUERY_VIEW_ROLE)) return null;

    const parsedRole = parseViewRoleParam(params.get(QUERY_VIEW_ROLE));
    params.delete(QUERY_VIEW_ROLE);
    const nextQuery = params.toString();
    const replaceUrl = (nextHash = hash) => {
        const cleaned = `${pathname}${nextQuery ? `?${nextQuery}` : ""}${nextHash}`;
        try {
            hist?.replaceState?.(null, "", cleaned);
        } catch {
            /* ignore restricted history environments */
        }
    };

    if (parsedRole === null) {
        replaceUrl();
        return null;
    }
    if (parsedRole === "off") {
        clearAssumedScope();
        replaceUrl();
        return null;
    }

    const existing = readAssumedScope();
    const workspaceName = resolveWorkspaceFromUrl(pathname, params, existing);
    if (!workspaceName) {
        replaceUrl();
        return null;
    }

    const knownId = existing?.workspaceName === workspaceName && existing.workspaceId > 0
        ? existing.workspaceId
        : (activeRoleContext.workspaceName === workspaceName && activeRoleContext.workspaceId > 0
            ? activeRoleContext.workspaceId
            : 0);

    if (!isSymbolicScopeQualifier(workspaceName) && knownId <= 0) {
        pendingNonSymbolicView = { role: parsedRole, workspaceName };
        replaceUrl();
        return null;
    }

    pendingNonSymbolicView = null;
    const choices = buildRolePreviewChoices({
        workspaceName,
        workspaceId: knownId,
        hasProjectRoot: true,
    });
    const chosen = choices.find((c) => c.role === parsedRole);
    if (!chosen) {
        replaceUrl();
        return null;
    }

    setAssumedScope({
        role: chosen.role,
        label: chosen.label,
        scope: chosen.scope,
        workspaceName,
        workspaceId: knownId,
        hasProjectRoot: true,
    });

    if (chosen.landing === "files" && !pathname.startsWith("/files/")) {
        return filesPath(workspaceName) ?? "/";
    }
    const nextHash = chosen.role === "session-user" && pathname.startsWith("/~/") ? "" : hash;
    replaceUrl(nextHash);
    return null;
}

function ensureRolePreviewListeners() {
    if (chromeWired || typeof document === "undefined" || !document.body) return;
    chromeWired = true;

    on(document.body, "click", "[data-role-preview-exit]", () => {
        const assumed = readAssumedScope();
        const wsName = activeRoleContext.workspaceName || assumed?.workspaceName || "";
        const sessName = activeRoleContext.sessionName;
        clearAssumedScope();
        const onFilesPage = typeof location === "object" && location.pathname.startsWith("/files/");
        const dest = onFilesPage && wsName
            ? (filesPath(wsName) ?? "/")
            : (wsName
                ? ((sessName ? directoryPath({ kind: "session", workspace: wsName, session: sessName }) : null)
                    ?? directoryPath({ kind: "workspace", workspace: wsName })
                    ?? "/")
                : "/");
        navigateTo(dest);
    });
}

/**
 * Synchronize the persistent `#role-preview-banner` whenever `readAssumedScope()` is active
 * (rendering zero header or page controls during unattenuated sessions).
 * @param {{
 *   readonly workspaceName?: string,
 *   readonly workspaceId?: number,
 *   readonly hasProjectRoot?: boolean,
 *   readonly sessionName?: string | null,
 * }} [context]
 */
export function syncRolePreviewChrome(context) {
    if (typeof document === "undefined" || !document.body) return;
    ensureRolePreviewListeners();

    if (context !== undefined) {
        activeRoleContext = {
            workspaceName: context.workspaceName ?? "",
            workspaceId: context.workspaceId ?? 0,
            hasProjectRoot: context.hasProjectRoot === true,
            sessionName: context.sessionName ?? null,
        };
    }

    if (
        pendingNonSymbolicView !== null
        && activeRoleContext.workspaceName === pendingNonSymbolicView.workspaceName
        && activeRoleContext.workspaceId > 0
    ) {
        const pending = pendingNonSymbolicView;
        pendingNonSymbolicView = null;
        const choices = buildRolePreviewChoices({
            workspaceName: activeRoleContext.workspaceName,
            workspaceId: activeRoleContext.workspaceId,
            hasProjectRoot: true,
        });
        const chosen = choices.find((c) => c.role === pending.role);
        if (chosen) {
            setAssumedScope({
                role: chosen.role,
                label: chosen.label,
                scope: chosen.scope,
                workspaceName: activeRoleContext.workspaceName,
                workspaceId: activeRoleContext.workspaceId,
                hasProjectRoot: activeRoleContext.hasProjectRoot,
            });
            const onFiles = typeof location === "object" && location.pathname.startsWith("/files/");
            const dest = chosen.landing === "files" && !onFiles
                ? (filesPath(activeRoleContext.workspaceName) ?? "/")
                : (typeof location === "object"
                    ? `${location.pathname}${location.search}${chosen.role === "session-user" && location.pathname.startsWith("/~/") ? "" : location.hash}`
                    : "/");
            navigateTo(dest);
            return;
        }
    }

    const header = $("body > header");
    const assumed = readAssumedScope();
    if (assumed === null) {
        $("body > [data-role-preview-banner]")?.remove();
        return;
    }

    if (assumed.workspaceId === 0 && activeRoleContext.workspaceName === assumed.workspaceName && activeRoleContext.workspaceId > 0) {
        try {
            resolveSessionStorage()?.setItem(ASSUME_SCOPE_KEY, JSON.stringify({
                ...assumed,
                workspaceId: activeRoleContext.workspaceId,
                hasProjectRoot: activeRoleContext.hasProjectRoot,
            }));
        } catch {
            // Ignore disabled storage.
        }
    }

    let banner = $("body > [data-role-preview-banner]");
    if (!(banner instanceof HTMLElement) && header instanceof HTMLElement) {
        const cloned = $.clone(header, "#role-preview-banner", { position: "afterend" });
        if (cloned instanceof HTMLElement) banner = cloned;
    }
    if (banner instanceof HTMLElement) {
        const wsName = activeRoleContext.workspaceName || assumed.workspaceName;
        the(banner, {
            "role-preview-label": `${assumed.label} (${wsName})`,
            "role-preview-scope": assumed.scope,
        });
    }
}
