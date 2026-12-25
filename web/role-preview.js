// {§web-configuration} {§web-page-shell} Tab-ephemeral monotonic request capability attenuation (`Plurnk-Assume-Scope` / `?assume_scope=`) and operator `View as…` preview controls.

import { $, on, the } from "on_the_money";
import { directoryPath, filesPath } from "../src/directory-addresses.js";
import { hasGlobalAcp, resetDaemonPolicy } from "./endpoints.js";
import { navigateTo } from "./page-lifetime.js";

export const ASSUME_SCOPE_KEY = "plurnk_assume_scope";
export const HEADER_ASSUME_SCOPE = "Plurnk-Assume-Scope";
export const QUERY_ASSUME_SCOPE = "assume_scope";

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
 * Format the scope qualifier (`<workspaceName>` or `<workspaceId>`) for `View as…` attenuation tokens.
 * @param {string} workspaceName
 * @param {number} workspaceId
 * @returns {string}
 */
export function formatWorkspaceScopeQualifier(workspaceName, workspaceId) {
    return isSymbolicScopeQualifier(workspaceName) ? workspaceName : String(workspaceId);
}

/**
 * Build the available `View as…` role choices for a workspace.
 * @param {{
 *   readonly workspaceName: string,
 *   readonly workspaceId: number,
 *   readonly hasProjectRoot: boolean,
 * }} context
 * @returns {readonly RolePreviewChoice[]}
 */
export function buildRolePreviewChoices({ workspaceName, workspaceId, hasProjectRoot }) {
    if (!workspaceName || !Number.isSafeInteger(workspaceId) || workspaceId <= 0) return Object.freeze([]);
    const q = formatWorkspaceScopeQualifier(workspaceName, workspaceId);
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
 * Read the active tab-ephemeral `View as…` role attenuation from `sessionStorage`, or `null` when inactive.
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
            || typeof parsed.workspaceId !== "number" || !Number.isSafeInteger(parsed.workspaceId) || parsed.workspaceId <= 0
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
 * Activate or switch tab-ephemeral `View as…` capability attenuation in `sessionStorage`.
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
 * Clear tab-ephemeral `View as…` capability attenuation from `sessionStorage`.
 */
export function clearAssumedScope() {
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
 * @param {RolePreviewChoice} choice
 * @param {{ readonly workspaceName: string, readonly sessionName?: string | null }} target
 * @returns {string}
 */
function landingHrefForChoice(choice, { workspaceName, sessionName = null }) {
    if (choice.landing === "files") {
        return filesPath(workspaceName) ?? "/";
    }
    if (choice.role === "workspace-admin" && sessionName) {
        return directoryPath({ kind: "session", workspace: workspaceName, session: sessionName })
            ?? directoryPath({ kind: "workspace", workspace: workspaceName })
            ?? "/";
    }
    return directoryPath({ kind: "workspace", workspace: workspaceName }) ?? "/";
}

function ensureRolePreviewListeners() {
    if (chromeWired || typeof document === "undefined" || !document.body) return;
    chromeWired = true;

    on(document.body, "change", "select[data-role-preview-select], select[data-role-preview-banner-select]", (_event, selectEl) => {
        if (!(selectEl instanceof HTMLSelectElement)) return;
        const val = selectEl.value;
        const assumed = readAssumedScope();
        const wsName = activeRoleContext.workspaceName || assumed?.workspaceName || "";
        const wsId = activeRoleContext.workspaceId > 0 ? activeRoleContext.workspaceId : (assumed?.workspaceId ?? 0);
        const hasRoot = activeRoleContext.workspaceName
            ? activeRoleContext.hasProjectRoot
            : Boolean(assumed?.hasProjectRoot);
        if (!val || !wsName || wsId <= 0) {
            selectEl.value = assumed?.role ?? "";
            return;
        }
        const choices = buildRolePreviewChoices({ workspaceName: wsName, workspaceId: wsId, hasProjectRoot: hasRoot });
        const chosen = choices.find((c) => c.role === val);
        if (!chosen) {
            selectEl.value = assumed?.role ?? "";
            return;
        }
        if (assumed?.role === chosen.role && assumed.workspaceId === wsId && assumed.scope === chosen.scope) {
            return;
        }
        setAssumedScope({
            role: chosen.role,
            label: chosen.label,
            scope: chosen.scope,
            workspaceName: wsName,
            workspaceId: wsId,
            hasProjectRoot: hasRoot,
        });
        navigateTo(landingHrefForChoice(chosen, {
            workspaceName: wsName,
            sessionName: activeRoleContext.sessionName,
        }));
    });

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
 * Synchronize the header `View as…` dropdown (when unattenuated under global `acp`)
 * and the persistent `#role-preview-banner` (whenever `readAssumedScope()` is active).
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

    const header = $("body > header");
    const navList = $('header nav[aria-label="Main navigation"] > ul');
    const assumed = readAssumedScope();

    const existingNavItem = navList instanceof HTMLUListElement ? $(navList, "[data-role-preview-item]") : null;
    if (assumed !== null) {
        existingNavItem?.remove();
        let banner = $("body > [data-role-preview-banner]");
        if (!(banner instanceof HTMLElement) && header instanceof HTMLElement) {
            const cloned = $.clone(header, "#role-preview-banner", { position: "afterend" });
            if (cloned instanceof HTMLElement) banner = cloned;
        }
        if (banner instanceof HTMLElement) {
            const wsName = activeRoleContext.workspaceName || assumed.workspaceName;
            const wsId = activeRoleContext.workspaceId > 0 ? activeRoleContext.workspaceId : assumed.workspaceId;
            const hasRoot = activeRoleContext.workspaceName !== ""
                ? activeRoleContext.hasProjectRoot
                : Boolean(assumed.hasProjectRoot);
            const choices = buildRolePreviewChoices({
                workspaceName: wsName,
                workspaceId: wsId,
                hasProjectRoot: hasRoot,
            });
            the(banner, {
                "role-preview-label": `${assumed.label} (${wsName})`,
                "role-preview-scope": assumed.scope,
            });
            const bannerSelect = $(banner, "select[data-role-preview-banner-select]");
            if (bannerSelect instanceof HTMLSelectElement) {
                $.cloneEach(bannerSelect, "#setting-option", choices, (optEl, choice) => {
                    the(optEl, {
                        "option-value": choice.role,
                        "option-label": choice.label,
                        "option-disabled": null,
                    });
                });
                bannerSelect.value = assumed.role;
            }
        }
        return;
    }

    $("body > [data-role-preview-banner]")?.remove();

    const canStartPreview = hasGlobalAcp()
        && activeRoleContext.workspaceName !== ""
        && activeRoleContext.workspaceId > 0;
    if (!canStartPreview || !(navList instanceof HTMLUListElement)) {
        existingNavItem?.remove();
        return;
    }

    const choices = buildRolePreviewChoices(activeRoleContext);
    if (choices.length === 0) {
        existingNavItem?.remove();
        return;
    }

    const item = existingNavItem instanceof HTMLLIElement
        ? existingNavItem
        : $.clone(navList, "#role-preview-nav-item");
    if (!(item instanceof HTMLLIElement)) return;
    const anchor = $(navList, "[data-header-chat], [data-header-files], [data-header-settings], [data-oidc-sign-out]");
    if (anchor instanceof HTMLElement && item.nextElementSibling !== anchor) {
        navList.insertBefore(item, anchor);
    }
    const select = $(item, "select[data-role-preview-select]");
    if (select instanceof HTMLSelectElement) {
        const optionRows = [
            { value: "", label: "View as…", disabled: true },
            ...choices.map((c) => ({ value: c.role, label: c.label, disabled: false })),
        ];
        $.cloneEach(select, "#setting-option", optionRows, (optEl, row) => {
            the(optEl, {
                "option-value": row.value,
                "option-label": row.label,
                "option-disabled": row.disabled ? "" : null,
            });
        });
        select.value = "";
    }
}
