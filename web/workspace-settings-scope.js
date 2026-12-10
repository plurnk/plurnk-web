import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    scopeTargetHref,
    settingsPath,
} from "../src/directory-addresses.js";
import { daemonPolicy, isFilesOnlyPolicy, resolveWorkspaceFileAccess } from "./endpoints.js";
import { navigateTo } from "./page-lifetime.js";
import { isRecord } from "./workspace-records.js";

/**
 * @typedef {"search" | "service" | "workspaces" | "sessions" | "models" | "mcp" | "skills" | "schedule" | "personas" | "members" | "env" | "help"} SettingsSection
 */

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */

export const SECTIONS = /** @type {const} */ ([
    "search",
    "service",
    "workspaces",
    "sessions",
    "models",
    "mcp",
    "skills",
    "schedule",
    "personas",
    "members",
    "env",
    "help",
]);
export const FAMILY_SECTIONS = new Set(["mcp", "skills", "schedule", "personas", "members", "env"]);
export const SUBSYSTEM_TEMPLATE_SECTIONS = new Set(["workspaces", "sessions", "models", "mcp", "skills", "personas", "members", "env", "help"]);
export const SERVICE_CAPABLE_SECTIONS = new Set(["models", "mcp", "skills", "personas", "env"]);

/** @param {unknown} value @returns {value is SettingsSection} */
export const isSettingsSection = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (SECTIONS).includes(value);

/**
 * {§web-workspace-settings} {§web-companion-pane} Check whether a built-in settings section is enabled under `daemonPolicy()`.
 * @param {string} section
 * @param {{ readonly scope?: SettingsScope | null, readonly sessionName?: string | null }} [options]
 * @returns {boolean}
 */
export function isSettingsSectionAvailable(section, { scope = null, sessionName = null } = {}) {
    if (!isSettingsSection(section)) return true;
    const policy = daemonPolicy();
    if (isFilesOnlyPolicy(policy)) {
        if (section === "members") {
            return policy?.projectRoot !== "none" && policy?.capabilities?.files !== "none";
        }
        return false;
    }
    if (FAMILY_SECTIONS.has(section)) {
        if (Array.isArray(policy?.families) && !policy.families.includes(section)) {
            return false;
        }
        const allowedScopes = policy?.familyScopes?.[/** @type {keyof NonNullable<typeof policy.familyScopes>} */ (section)];
        if (scope !== null && Array.isArray(allowedScopes) && !allowedScopes.includes(scope)) {
            if (!(section === "personas" && scope === "session" && sessionName !== null)) {
                return false;
            }
        }
    }
    if (section === "members" && policy?.projectRoot === "none") {
        return false;
    }
    return true;
}

/**
 * {§web-settings-extensions} Collect built-in and server-rendered host Settings section ids inside `#workspace-settings`.
 * @param {HTMLElement} article
 * @returns {Set<string>}
 */
export function declaredSettingsSections(article) {
    /** @type {Set<string>} */
    const sections = new Set(SECTIONS);
    for (const item of $$(article, "[data-settings-section]")) {
        const raw = item.getAttribute("data-settings-section");
        if (raw !== null && raw !== "") sections.add(raw);
    }
    return sections;
}

/**
 * @param {string} activeSection
 * @param {string} familyOrTopic
 * @returns {boolean}
 */
export function topicAffectsActiveSection(activeSection, familyOrTopic) {
    return (
        familyOrTopic === "resync"
        || familyOrTopic === activeSection
        || (familyOrTopic === "config" && (activeSection === "env" || activeSection === "models"))
        || (familyOrTopic === "workspaces" && activeSection === "service")
        || (familyOrTopic === "storage" && activeSection === "service")
        || (familyOrTopic === "sessions" && (activeSection === "workspaces" || activeSection === "sessions"))
        || (familyOrTopic === "policy" && (activeSection === "env" || activeSection === "models" || activeSection === "personas"))
        || (familyOrTopic === "personas" && (activeSection === "personas" || activeSection === "schedule"))
        || (familyOrTopic === "mcp" && activeSection === "schedule")
    );
}

/**
 * @param {HTMLElement} article
 * @param {readonly WorkspaceSummary[]} workspaces
 * @param {{
 *   readonly ctx: WorkspaceSettingsContext,
 *   readonly effectiveScope: SettingsScope | null,
 *   readonly creatingWorkspace: boolean,
 * }} options
 */
export function populateScopeWorkspaceSelect(article, workspaces, { ctx, effectiveScope, creatingWorkspace }) {
    const wsSelect = $(article, "select[data-scope-workspace-select]");
    if (!(wsSelect instanceof HTMLSelectElement)) return;
    const filesOnly = isFilesOnlyPolicy();
    const hasBoundWs = !creatingWorkspace
        && effectiveScope !== "service"
        && ctx.workspaceName !== ""
        && directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) !== null;
    const visibleWorkspaces = workspaces
        .filter((ws) => filesOnly
            ? (ws.archivedAt === null && resolveWorkspaceFileAccess(ws) !== "none")
            : (ws.archivedAt === null || ws.name === ctx.workspaceName))
        .filter((ws) => directoryPath({ kind: "workspace", workspace: ws.name }) !== null);
    const choices = [
        {
            value: "",
            label: hasBoundWs ? "▾" : "Workspace…",
            hidden: hasBoundWs,
            disabled: !hasBoundWs,
            rooted: false,
        },
        ...visibleWorkspaces.map((ws) => {
            const glyph = (ws.projectLabel ?? ws.projectRoot) !== null ? "🗂️" : "☁️";
            const suffix = ws.archivedAt !== null
                ? " (archived)"
                : (filesOnly && resolveWorkspaceFileAccess(ws) === "read" ? " (read-only)" : "");
            return { value: ws.name, label: `${glyph} ${ws.name}${suffix}`, hidden: false, disabled: false, rooted: ws.projectRoot !== null };
        }),
        ...(!filesOnly ? [{ value: "__new__", label: "+ New workspace…", hidden: false, disabled: false, rooted: false }] : []),
    ];
    $.cloneEach(wsSelect, "#setting-option", choices, (optEl, choice) => {
        the(optEl, {
            "option-value": choice.value,
            "option-label": choice.label,
            "option-disabled": choice.disabled ? "" : null,
            "workspace-rooted": choice.rooted ? "" : null,
        });
        if (optEl instanceof HTMLOptionElement) optEl.hidden = choice.hidden;
    });
    wsSelect.value = creatingWorkspace ? "__new__" : "";
}

/**
 * @param {HTMLElement} article
 * @param {readonly { readonly name: string, readonly title?: string | null, readonly archived?: boolean }[]} sessions
 * @param {{
 *   readonly ctx: WorkspaceSettingsContext,
 *   readonly effectiveScope: SettingsScope | null,
 *   readonly creatingSession: boolean,
 *   readonly workspaceArchived?: boolean,
 * }} options
 */
export function populateScopeSessionSelect(article, sessions, {
    ctx,
    effectiveScope,
    creatingSession,
    workspaceArchived = article.dataset.workspaceArchived === "true",
}) {
    const sessSelect = $(article, "select[data-scope-session-select]");
    if (!(sessSelect instanceof HTMLSelectElement)) return;
    const hasBoundSess = !creatingSession
        && effectiveScope === "session"
        && ctx.sessionName !== null
        && ctx.sessionName !== "";
    const choices = [
        {
            value: "",
            label: hasBoundSess ? "▾" : "Session…",
            hidden: hasBoundSess,
            disabled: !hasBoundSess,
        },
        ...sessions
            .filter((row) => !row.archived || row.name === ctx.sessionName)
            .map((row) => {
                const titlePart = typeof row.title === "string" && row.title.trim() !== "" ? ` — ${row.title.trim()}` : "";
                const archPart = row.archived ? " (archived)" : "";
                return { value: row.name, label: `#${row.name}${titlePart}${archPart}`, hidden: false, disabled: false };
            }),
        ...(!workspaceArchived ? [{ value: "__new__", label: "+ New session…", hidden: false, disabled: false }] : []),
    ];
    $.cloneEach(sessSelect, "#setting-option", choices, (optEl, choice) => {
        the(optEl, {
            "option-value": choice.value,
            "option-label": choice.label,
            "option-disabled": choice.disabled ? "" : null,
        });
        if (optEl instanceof HTMLOptionElement) optEl.hidden = choice.hidden;
    });
    sessSelect.value = creatingSession ? "__new__" : "";
}

/**
 * @param {HTMLElement} article
 * @param {{
 *   readonly activeSection: string,
 *   readonly creatingWorkspace: boolean,
 *   readonly creatingSession: boolean,
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly confirmDiscard: () => boolean,
 *   readonly resolveWorkspaceHref?: (workspaceName: string, workspaceRooted: boolean) => string | null,
 * }} options
 */
export function wireScopeBarNavigation(article, {
    activeSection,
    creatingWorkspace,
    creatingSession,
    getContext,
    confirmDiscard,
    resolveWorkspaceHref,
}) {
    on(article, "change", "select[data-scope-workspace-select]", (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        const val = select.value;
        const chosen = select.selectedOptions[0];
        const workspaceRooted = chosen instanceof HTMLOptionElement && chosen.hasAttribute("data-workspace-rooted");
        select.value = creatingWorkspace ? "__new__" : "";
        if (!val || !confirmDiscard()) return;
        if (val === "__new__") {
            if (isFilesOnlyPolicy()) return;
            const dest = settingsPath("workspaces", { extra: { new: "1" } }) ?? "/settings/workspaces?new=1";
            navigateTo(dest);
            return;
        }
        if (resolveWorkspaceHref) {
            const customDest = resolveWorkspaceHref(val, workspaceRooted);
            if (customDest !== null) navigateTo(customDest);
            return;
        }
        if (isFilesOnlyPolicy()) {
            const dest = settingsPath("members", { workspace: val });
            if (dest !== null) navigateTo(dest);
            return;
        }
        const baseSection = creatingWorkspace || creatingSession ? "workspaces" : activeSection;
        const dest = scopeTargetHref("workspace", baseSection, {
            workspace: val,
            workspaceRooted,
        });
        if (dest !== null) navigateTo(dest);
    });

    on(article, "change", "select[data-scope-session-select]", (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        const val = select.value;
        select.value = creatingSession ? "__new__" : "";
        const ctx = getContext();
        if (!val || !ctx.workspaceName || !confirmDiscard()) return;
        if (val === "__new__") {
            const dest = settingsPath("sessions", {
                workspace: ctx.workspaceName,
                extra: { new: "1" },
            });
            if (dest !== null) navigateTo(dest);
            return;
        }
        const baseSection = creatingSession ? "sessions" : activeSection;
        const dest = scopeTargetHref("session", baseSection, {
            workspace: ctx.workspaceName,
            session: val,
        });
        if (dest !== null) navigateTo(dest);
    });
}

/**
 * {§web-workspace-settings} {§web-companion-pane} Shared Watch SSE dispatcher across full-page Settings and the docked Companion Pane.
 * @param {unknown} raw
 * @param {{
 *   readonly workspaceId: number,
 *   readonly controller: {
 *     readonly notifyChanged: (familyOrTopic: string) => void,
 *     readonly notifyFileChanged: (payload: unknown) => void,
 *   },
 *   readonly onCurrentWorkspaceRenamed?: (name: string) => void,
 *   readonly onCurrentWorkspaceDeleted?: () => void,
 * }} options
 */
export function dispatchSettingsNotification(raw, {
    workspaceId,
    controller,
    onCurrentWorkspaceRenamed,
    onCurrentWorkspaceDeleted,
}) {
    if (!isRecord(raw) || typeof raw.event !== "string" || !isRecord(raw.data)) return;
    const { event, data } = raw;
    const notifWorkspaceId = typeof raw.workspaceId === "number" ? raw.workspaceId : null;
    if (event === "workspace/renamed") {
        const id = typeof data.id === "number" ? data.id : notifWorkspaceId;
        const name = typeof data.name === "string" ? data.name : null;
        if (workspaceId > 0 && id === workspaceId && name !== null) {
            onCurrentWorkspaceRenamed?.(name);
        }
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "config/changed") {
        controller.notifyChanged("config");
        return;
    }
    if (event === "storage/changed") {
        controller.notifyChanged("storage");
        return;
    }
    if (event === "workspace/deleted") {
        const deletedId = typeof data.id === "number" ? data.id : notifWorkspaceId;
        if (workspaceId > 0 && deletedId === workspaceId && onCurrentWorkspaceDeleted) {
            onCurrentWorkspaceDeleted();
            return;
        }
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "workspace/created" || event === "workspace/archived") {
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "functionality/changed" && typeof data.family === "string" && notifWorkspaceId === null) {
        controller.notifyChanged(data.family);
        return;
    }
    if (event === "notifications/snapshot") {
        if (typeof data.reason === "string" && data.reason !== "initial") {
            controller.notifyChanged("resync");
        }
        return;
    }
    if (event === "notifications/resync") {
        controller.notifyChanged("resync");
        return;
    }
    if (workspaceId <= 0 || notifWorkspaceId !== workspaceId) return;
    if (event === "workspace/file-changed") {
        controller.notifyFileChanged(data);
    } else if (event === "session/created" || event === "session/archived" || event === "session/deleted" || event === "session/titled") {
        controller.notifyChanged("sessions");
    } else if (event === "functionality/changed" && typeof data.family === "string") {
        controller.notifyChanged(data.family);
    } else if (event === "session/policy") {
        controller.notifyChanged("policy");
    }
}
