import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    scopeTargetHref,
    settingsPath,
} from "../src/directory-addresses.js";
import {
    canAccessServiceSettings,
    daemonPolicy,
    hasAnyChatPolicy,
    hasAnySearchPolicy,
    hasGlobalAcp,
    resolveWorkspaceAcp,
    resolveWorkspaceChatAccess,
    resolveWorkspaceScheduleAccess,
    resolveWorkspaceSessionAccess,
    resolveWorkspaceSettingsHref,
} from "./endpoints.js";
import { navigateTo } from "./page-lifetime.js";
import { isRecord } from "./workspace-records.js";

/**
 * @typedef {"service" | "workspaces" | "actors" | "sessions" | "models" | "mcp" | "skills" | "schedule" | "personas" | "members" | "env" | "help"} SettingsSection
 */

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */

export const SECTIONS = /** @type {const} */ ([
    "service",
    "workspaces",
    "actors",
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
export const SUBSYSTEM_TEMPLATE_SECTIONS = new Set(["workspaces", "actors", "sessions", "models", "mcp", "skills", "personas", "members", "env", "help"]);
export const SERVICE_CAPABLE_SECTIONS = new Set(["models", "mcp", "skills", "personas", "env"]);

/** @param {unknown} value @returns {value is SettingsSection} */
export const isSettingsSection = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (SECTIONS).includes(value);

/**
 * {§web-workspace-settings} Check whether the principal holds capability authority to enter `/settings/<section>`
 * (distinct from daemon confinement policy such as `PLURNK_SERVICE_PROJECT_ROOT_BASE=none`, which renders an in-panel notice).
 * @param {string} section
 * @param {{
 *   readonly scope?: SettingsScope | null,
 *   readonly sessionName?: string | null,
 *   readonly workspace?: WorkspaceSummary | null,
 *   readonly openCreate?: boolean,
 * }} [options]
 * @returns {boolean}
 */
export function canAuthorizeSettingsPage(section, {
    scope = null,
    sessionName = null,
    workspace = null,
    openCreate = false,
} = {}) {
    const policy = daemonPolicy();
    if (!isSettingsSection(section)) {
        return canAccessServiceSettings(policy);
    }
    if (section === "service" || section === "help") {
        return canAccessServiceSettings(policy);
    }
    if (section === "workspaces") {
        if (openCreate) return hasGlobalAcp(policy);
        return workspace ? resolveWorkspaceAcp(workspace, policy) : hasGlobalAcp(policy);
    }
    if (section === "actors") {
        return workspace ? resolveWorkspaceChatAccess(workspace, policy) : hasAnyChatPolicy(policy);
    }
    if (section === "sessions") {
        return workspace ? resolveWorkspaceSessionAccess(workspace, policy) : hasAnySearchPolicy(policy);
    }
    if (section === "models") {
        const targetScope = scope ?? (sessionName ? "session" : workspace ? "workspace" : "service");
        if (targetScope === "service") return canAccessServiceSettings(policy);
        if (targetScope === "workspace") return workspace ? resolveWorkspaceAcp(workspace, policy) : hasGlobalAcp(policy);
        return workspace ? resolveWorkspaceSessionAccess(workspace, policy) : hasAnySearchPolicy(policy);
    }
    if (section === "schedule") {
        return workspace
            ? (resolveWorkspaceAcp(workspace, policy) || resolveWorkspaceScheduleAccess(workspace, policy) !== "none")
            : (hasGlobalAcp(policy) || (policy?.capabilities?.schedule ?? "none") !== "none");
    }
    if (FAMILY_SECTIONS.has(section)) {
        if (scope === "service") {
            return canAccessServiceSettings(policy);
        }
        if (
            (section === "personas" || section === "skills" || section === "mcp" || section === "env")
            && scope === "session"
            && sessionName !== null
        ) {
            return workspace ? resolveWorkspaceSessionAccess(workspace, policy) : hasAnySearchPolicy(policy);
        }
        return workspace ? resolveWorkspaceAcp(workspace, policy) : hasGlobalAcp(policy);
    }
    return true;
}

/**
 * {§web-workspace-settings} Check whether a built-in or extension settings section is authorized under `daemonPolicy()` and workspace capabilities.
 * @param {string} section
 * @param {{
 *   readonly scope?: SettingsScope | null,
 *   readonly sessionName?: string | null,
 *   readonly workspace?: WorkspaceSummary | null,
 *   readonly openCreate?: boolean,
 * }} [options]
 * @returns {boolean}
 */
export function isSettingsSectionAvailable(section, {
    scope = null,
    sessionName = null,
    workspace = null,
    openCreate = false,
} = {}) {
    if (!canAuthorizeSettingsPage(section, { scope, sessionName, workspace, openCreate })) {
        return false;
    }
    const policy = daemonPolicy();
    if (section === "schedule") {
        if (Array.isArray(policy?.families) && !policy.families.includes("schedule")) {
            return false;
        }
        return true;
    }
    if (FAMILY_SECTIONS.has(section)) {
        if (Array.isArray(policy?.families) && !policy.families.includes(section)) {
            return false;
        }
        const allowedScopes = policy?.familyScopes?.[/** @type {keyof NonNullable<typeof policy.familyScopes>} */ (section)];
        if (scope !== null && Array.isArray(allowedScopes) && !allowedScopes.includes(scope)) {
            const allowSessionPersonas = section === "personas"
                && scope === "session"
                && sessionName !== null
                && (allowedScopes.includes("workspace") || allowedScopes.includes("service"));
            if (!allowSessionPersonas) {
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
        || (familyOrTopic === "config" && (activeSection === "env" || activeSection === "models" || activeSection === "actors"))
        || (familyOrTopic === "workspaces" && activeSection === "service")
        || (familyOrTopic === "storage" && activeSection === "service")
        || (familyOrTopic === "sessions" && (activeSection === "workspaces" || activeSection === "sessions"))
        || (familyOrTopic === "policy" && (activeSection === "env" || activeSection === "models" || activeSection === "personas" || activeSection === "skills" || activeSection === "mcp" || activeSection === "sessions" || activeSection === "actors"))
        || (familyOrTopic === "personas" && (activeSection === "personas" || activeSection === "schedule" || activeSection === "skills" || activeSection === "mcp"))
        || (familyOrTopic === "mcp" && activeSection === "schedule")
    );
}

/**
 * @param {HTMLElement} scopeBar
 * @param {readonly WorkspaceSummary[]} workspaces
 * @param {{
 *   readonly ctx: WorkspaceSettingsContext,
 *   readonly effectiveScope: SettingsScope | null,
 *   readonly creatingWorkspace: boolean,
 * }} options
 */
export function populateScopeWorkspaceSelect(scopeBar, workspaces, { ctx, effectiveScope, creatingWorkspace }) {
    const wsSelect = $(scopeBar, "select[data-scope-workspace-select]");
    if (!(wsSelect instanceof HTMLSelectElement)) return;
    const canCreateWorkspace = hasGlobalAcp();
    const hasBoundWs = !creatingWorkspace
        && effectiveScope !== "service"
        && ctx.workspaceName !== ""
        && directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) !== null;
    const visibleWorkspaces = workspaces
        .filter((ws) => (ws.archivedAt === null || ws.name === ctx.workspaceName))
        .filter((ws) => resolveWorkspaceSettingsHref(ws) !== null)
        .filter((ws) => directoryPath({ kind: "workspace", workspace: ws.name }) !== null);
    const choices = [
        {
            value: "",
            label: hasBoundWs ? "" : "Workspace…",
            hidden: hasBoundWs,
            disabled: !hasBoundWs,
        },
        ...visibleWorkspaces.map((ws) => {
            const glyph = (ws.projectLabel ?? ws.projectRoot) !== null ? "🗂️" : "☁️";
            const suffix = ws.archivedAt !== null ? " (archived)" : "";
            return { value: ws.name, label: `${glyph} ${ws.name}${suffix}`, hidden: false, disabled: false };
        }),
        ...(canCreateWorkspace ? [{ value: "__new__", label: "+ New workspace…", hidden: false, disabled: false }] : []),
    ];
    $.cloneEach(wsSelect, "#setting-option", choices, (optEl, choice) => {
        the(optEl, {
            "option-value": choice.value,
            "option-label": choice.label,
            "option-disabled": choice.disabled ? "" : null,
        });
        if (optEl instanceof HTMLOptionElement) optEl.hidden = choice.hidden;
    });
    wsSelect.value = creatingWorkspace ? "__new__" : "";
}

/**
 * @param {HTMLElement} scopeBar
 * @param {readonly { readonly name: string, readonly title?: string | null, readonly archived?: boolean }[]} sessions
 * @param {{
 *   readonly ctx: WorkspaceSettingsContext,
 *   readonly effectiveScope: SettingsScope | null,
 *   readonly creatingSession: boolean,
 *   readonly workspaceArchived?: boolean,
 *   readonly canCreateSession?: boolean,
 * }} options
 */
export function populateScopeSessionSelect(scopeBar, sessions, {
    ctx,
    effectiveScope,
    creatingSession,
    workspaceArchived = false,
    canCreateSession = true,
}) {
    const sessSelect = $(scopeBar, "select[data-scope-session-select]");
    if (!(sessSelect instanceof HTMLSelectElement)) return;
    const hasBoundSess = !creatingSession
        && effectiveScope === "session"
        && ctx.sessionName !== null
        && ctx.sessionName !== "";
    const choices = [
        {
            value: "",
            label: hasBoundSess ? "" : "Session…",
            hidden: hasBoundSess,
            disabled: !hasBoundSess,
        },
        ...sessions
            .filter((row) => !row.archived || row.name === ctx.sessionName)
            .map((row) => {
                const titlePart = typeof row.title === "string" && row.title.trim() !== "" ? ` — ${row.title.trim()}` : "";
                const archPart = row.archived ? " (archived)" : "";
                return { value: row.name, label: `${row.name}${titlePart}${archPart}`, hidden: false, disabled: false };
            }),
        ...(!workspaceArchived && canCreateSession ? [{ value: "__new__", label: "+ New session…", hidden: false, disabled: false }] : []),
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
 * @param {HTMLElement} scopeBar
 * @param {{
 *   readonly activeSection: string,
 *   readonly creatingWorkspace: boolean,
 *   readonly creatingSession: boolean,
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getWorkspaces?: () => readonly WorkspaceSummary[],
 * }} options
 */
export function wireScopeBarNavigation(scopeBar, {
    activeSection,
    creatingWorkspace,
    creatingSession,
    getContext,
    getWorkspaces,
}) {
    on(scopeBar, "change", "select[data-scope-workspace-select]", (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        const val = select.value;
        select.value = creatingWorkspace ? "__new__" : "";
        if (!val) return;
        if (val === "__new__") {
            if (!hasGlobalAcp()) return;
            const dest = settingsPath("workspaces", { extra: { new: "1" } }) ?? "/settings/workspaces?new=1";
            navigateTo(dest);
            return;
        }
        const matched = getWorkspaces?.().find((ws) => ws.name === val) ?? null;
        if (matched && !resolveWorkspaceAcp(matched)) {
            const dest = resolveWorkspaceSettingsHref(matched);
            if (dest !== null) navigateTo(dest);
            return;
        }
        const baseSection = creatingWorkspace || creatingSession ? "workspaces" : activeSection;
        const dest = scopeTargetHref("workspace", baseSection, { workspace: val });
        if (dest !== null) navigateTo(dest);
    });

    on(scopeBar, "change", "select[data-scope-session-select]", (_event, select) => {
        if (!(select instanceof HTMLSelectElement)) return;
        const val = select.value;
        select.value = creatingSession ? "__new__" : "";
        const ctx = getContext();
        if (!val || !ctx.workspaceName) return;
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
 * {§web-workspace-settings} Shared Watch SSE dispatcher for `/settings/<section>`.
 * @param {unknown} raw
 * @param {{
 *   readonly workspaceId: number,
 *   readonly controller: {
 *     readonly notifyChanged: (familyOrTopic: string) => void,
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
    if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.data)) return;
    const event = raw.type;
    const { data } = raw;
    const notifWorkspaceId = typeof raw.workspaceid === "number" ? raw.workspaceid : null;
    if (event === "xyz.plurnk.workspace.renamed") {
        const id = typeof data.id === "number" ? data.id : notifWorkspaceId;
        const name = typeof data.name === "string" ? data.name : null;
        if (workspaceId > 0 && id === workspaceId && name !== null) {
            onCurrentWorkspaceRenamed?.(name);
        }
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "xyz.plurnk.config.changed") {
        controller.notifyChanged("config");
        return;
    }
    if (event === "xyz.plurnk.storage.changed") {
        controller.notifyChanged("storage");
        return;
    }
    if (event === "xyz.plurnk.workspace.deleted") {
        const deletedId = typeof data.id === "number" ? data.id : notifWorkspaceId;
        if (workspaceId > 0 && deletedId === workspaceId && onCurrentWorkspaceDeleted) {
            onCurrentWorkspaceDeleted();
            return;
        }
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "xyz.plurnk.workspace.created" || event === "xyz.plurnk.workspace.archived") {
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "xyz.plurnk.functionality.changed" && typeof data.family === "string" && notifWorkspaceId === null) {
        controller.notifyChanged(data.family);
        return;
    }
    if (event === "xyz.plurnk.notifications.snapshot") {
        if (typeof data.reason === "string" && data.reason !== "initial") {
            controller.notifyChanged("resync");
        }
        return;
    }
    if (event === "xyz.plurnk.notifications.resync") {
        controller.notifyChanged("resync");
        return;
    }
    if (workspaceId <= 0 || notifWorkspaceId !== workspaceId) return;
    if (event === "xyz.plurnk.workspace.file-changed") {
        controller.notifyChanged("members");
    } else if (event === "xyz.plurnk.session.created" || event === "xyz.plurnk.session.archived" || event === "xyz.plurnk.session.deleted" || event === "xyz.plurnk.session.titled") {
        controller.notifyChanged("sessions");
    } else if (event === "xyz.plurnk.functionality.changed" && typeof data.family === "string") {
        controller.notifyChanged(data.family);
    } else if (event === "xyz.plurnk.session.policy") {
        controller.notifyChanged("policy");
    }
}
