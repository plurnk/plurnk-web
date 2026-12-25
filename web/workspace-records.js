import { $, on, the } from "on_the_money";
import { assertWorkspaceName, isRecord } from "@plurnk/plurnk-contracts";
import {
    DEFAULT_SESSION_NAME,
    directoryPath,
    filesPath,
    nextSequentialName,
    projectScopeBarState,
} from "../src/directory-addresses.js";
import { syncProjectFolderField } from "./dialogs.js";
import {
    canAccessServiceSettings,
    daemonPolicy,
    hasGlobalAcp,
    onDaemonPolicy,
    resolveWorkspaceChatAccess,
    resolveWorkspaceFileAccess,
} from "./endpoints.js";
import managementAction from "./management-action.js";

export { isRecord };

/** @typedef {import("./endpoints.js").FileAccessLevel} FileAccessLevel */
/** @typedef {import("./endpoints.js").GrantedWorkspaceCapability} GrantedWorkspaceCapability */

/**
 * @typedef {{
 *   readonly workspaceId: number,
 *   readonly workspaceName: string,
 *   readonly sessionName: string | null,
 *   readonly hasProjectRoot?: boolean | null,
 *   readonly fileAccess?: FileAccessLevel,
 *   readonly signal: AbortSignal,
 * }} WorkspaceSettingsContext
 */

/**
 * @typedef {{
 *   readonly id: number,
 *   readonly name: string,
 *   readonly projectRoot: string | null,
 *   readonly projectLabel: string | null,
 *   readonly archivedAt: string | null,
 *   readonly capabilities?: readonly GrantedWorkspaceCapability[],
 * }} WorkspaceSummary
 */

/**
 * @typedef {{
 *   readonly id: number,
 *   readonly name: string,
 *   readonly title: string | null,
 *   readonly kind: "root" | "work" | "fork",
 *   readonly lifecycle: string,
 *   readonly parentName: string | null,
 *   readonly parentOrigin: string | null,
 *   readonly archived: boolean,
 * }} SessionDirectoryRow
 */

const MAX_SEQUENTIAL_ATTEMPTS = 8;

/**
 * Normalize a `workspace.list` `/acp` response into `WorkspaceSummary[]`.
 * @param {unknown} raw
 * @returns {WorkspaceSummary[]}
 */
export function parseWorkspaceList(raw) {
    const list = isRecord(raw) && Array.isArray(raw.workspaces) ? raw.workspaces : [];
    /** @type {WorkspaceSummary[]} */
    const out = [];
    for (const item of list) {
        if (!isRecord(item) || typeof item.id !== "number" || typeof item.name !== "string" || item.name === "") continue;
        const projectRoot = typeof item.projectRoot === "string" ? item.projectRoot : null;
        const projectLabel = typeof item.projectLabel === "string" ? item.projectLabel : null;
        const archivedAt = typeof item.archivedAt === "string" ? item.archivedAt : null;
        const capabilities = Array.isArray(item.capabilities)
            ? Object.freeze([
                ...new Set(item.capabilities.filter(
                    /** @returns {value is GrantedWorkspaceCapability} */
                    (value) =>
                        value === "acp"
                        || value === "session"
                        || value === "actor"
                        || value === "files:read"
                        || value === "files:write"
                        || value === "schedule:read"
                        || value === "schedule:write",
                )),
            ])
            : undefined;
        out.push({
            id: item.id,
            name: item.name,
            projectRoot,
            projectLabel,
            archivedAt,
            ...(capabilities !== undefined ? { capabilities } : {}),
        });
    }
    return out;
}

/**
 * Normalize a `workspace.sessions` `/acp` response into sorted model `SessionDirectoryRow[]`
 * plus the complete set of occupied session names (across all origins).
 * @param {unknown} raw
 * @returns {{ readonly sessions: SessionDirectoryRow[], readonly knownNames: Set<string> }}
 */
export function parseWorkspaceSessions(raw) {
    const rawRows = isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions : [];
    /** @type {Map<number, Record<string, unknown>>} */
    const rowById = new Map();
    /** @type {Set<string>} */
    const knownNames = new Set();
    for (const row of rawRows) {
        if (isRecord(row) && typeof row.id === "number") {
            rowById.set(row.id, row);
            if (typeof row.name === "string") knownNames.add(row.name);
        }
    }
    /** @type {SessionDirectoryRow[]} */
    const nextSessions = [];
    for (const row of rawRows) {
        if (!isRecord(row) || typeof row.id !== "number" || typeof row.name !== "string") continue;
        if (row.origin !== "model") continue;
        const parentId = typeof row.parentSessionId === "number" ? row.parentSessionId : null;
        const parentRow = parentId !== null ? rowById.get(parentId) : undefined;
        const rawKind = row.kind === "root" || row.kind === "work" || row.kind === "fork"
            ? row.kind
            : (parentId === null ? "root" : "work");
        nextSessions.push({
            id: row.id,
            name: row.name,
            title: typeof row.title === "string" && row.title.trim() !== "" ? row.title.trim() : null,
            kind: rawKind,
            lifecycle: typeof row.lifecycle === "string" ? row.lifecycle : "idle",
            parentName: isRecord(parentRow) && typeof parentRow.name === "string" ? parentRow.name : null,
            parentOrigin: isRecord(parentRow) && typeof parentRow.origin === "string" ? parentRow.origin : null,
            archived: row.archivedAt !== null && row.archivedAt !== undefined,
        });
    }
    return {
        sessions: nextSessions.toSorted((a, b) => b.id - a.id),
        knownNames,
    };
}

/**
 * Allocate a sequentially named `workspace` or `session`, retrying up to 8 times on HTTP `409` name collisions.
 *
 * @template T
 * @param {"workspace" | "session"} kind
 * @param {Set<string>} seenNames
 * @param {(candidate: string) => Promise<T>} attemptCreate
 * @param {{ preferDefaultFirst?: boolean }} [options]
 * @returns {Promise<{ readonly name: string, readonly result: T }>}
 */
export async function allocateSequentialResource(kind, seenNames, attemptCreate, options = {}) {
    for (let attempt = 0; attempt < MAX_SEQUENTIAL_ATTEMPTS; attempt += 1) {
        const candidate = kind === "session" && options.preferDefaultFirst === true && seenNames.size === 0 && attempt === 0
            ? DEFAULT_SESSION_NAME
            : nextSequentialName(kind, seenNames);
        try {
            const result = await attemptCreate(candidate);
            return { name: candidate, result };
        } catch (error) {
            const status = Reflect.get(Object(error), "status");
            const isHiddenSessionCollision = kind === "session"
                && status === 403
                && String(error instanceof Error ? error.message : error).includes("holds capabilities outside");
            if ((status === 409 || isHiddenSessionCollision) && attempt < MAX_SEQUENTIAL_ATTEMPTS - 1) {
                seenNames.add(candidate);
                continue;
            }
            throw error;
        }
    }
    throw new Error(`Could not allocate sequential ${kind} name.`);
}

/**
 * {§web-page-shell} Synchronize the persistent top-right `[ 💬 Chat ] [ 📁 Files ] [ ⚙ Settings ]` mode links.
 * @param {{
 *   readonly activeSurface?: "chat" | "files" | "settings" | null,
 *   readonly chatHref: string | null,
 *   readonly filesHref: string | null,
 *   readonly settingsHref: string | null,
 * }} state
 */
export function syncHeaderModeNav({ activeSurface = null, chatHref, filesHref, settingsHref }) {
    const applyItem = (/** @type {string} */ itemSelector, /** @type {string} */ linkSelector, /** @type {"chat-path" | "files-path" | "settings-path"} */ key, /** @type {string | null} */ href, /** @type {boolean} */ isCurrent) => {
        const item = $(`header ${itemSelector}`);
        const link = $(`header ${linkSelector}`);
        if (item instanceof HTMLElement) {
            item.hidden = href === null;
        }
        if (link instanceof HTMLAnchorElement && href !== null) {
            the(link, { [key]: href });
            if (isCurrent) link.setAttribute("aria-current", "page");
            else link.removeAttribute("aria-current");
        }
    };
    applyItem("[data-header-chat]", 'a[data-nav="chat"]', "chat-path", chatHref, activeSurface === "chat");
    applyItem("[data-header-files]", 'a[data-nav="files"]', "files-path", filesHref, activeSurface === "files");
    applyItem("[data-header-settings]", 'a[data-nav="settings"]', "settings-path", settingsHref, activeSurface === "settings");
}

/**
 * Shared DOM projection for `<nav data-service-scope-bar>` in `body > header` for Settings mode (`/settings/<section>`).
 *
 * @param {HTMLElement} hostEl
 * @param {HTMLElement} scopeBar
 * @param {{
 *   readonly section: string,
 *   readonly activeScope: import("../src/directory-addresses.js").SettingsScope,
 *   readonly workspaceName: string,
 *   readonly sessionName: string | null,
 *   readonly openCreate?: boolean,
 *   readonly from?: string | null,
 *   readonly workspaceGlyph?: string,
 * }} state
 */
export function renderScopeBarDom(hostEl, scopeBar, {
    section,
    activeScope,
    workspaceName,
    sessionName,
    openCreate = false,
    from = null,
    workspaceGlyph,
}) {
    const projected = projectScopeBarState(section, activeScope, {
        workspace: workspaceName || null,
        session: sessionName,
        openCreate,
        from,
    });
    scopeBar.dataset.activeScope = activeScope;
    hostEl.dataset.activeScope = activeScope;

    const showService = canAccessServiceSettings();
    const wsLabel = projected.wsParam;
    const showSess = projected.showSessionSegment;
    const sessParam = showSess ? projected.sessParam : null;
    the(scopeBar, {
        "scope-service-href": projected.serviceHref,
        "scope-workspace-href": projected.workspaceHref,
        "scope-workspace-label": wsLabel ?? "",
        ...(workspaceGlyph ? { "scope-workspace-glyph": workspaceGlyph } : {}),
        "scope-workspace-select-label": wsLabel !== null ? "Switch workspace" : "Select workspace",
        ...(sessParam !== null
            ? {
                "scope-session-href": projected.sessionHref,
                "scope-session-label": sessParam,
            }
            : {}),
        "scope-session-select-label": projected.sessParam !== null ? "Switch session" : "Select session",
    });

    const svcLink = $(scopeBar, 'a[data-scope-link="service"]');
    const svcSep = $(scopeBar, "[data-scope-service-sep]");
    if (svcLink instanceof HTMLAnchorElement) {
        svcLink.hidden = !showService;
        if (projected.serviceCurrent && showService) svcLink.setAttribute("aria-current", "true");
        else svcLink.removeAttribute("aria-current");
    }
    if (svcSep instanceof HTMLElement) {
        svcSep.hidden = !showService;
    }

    const wsSegment = $(scopeBar, '[data-scope-segment="workspace"]');
    const wsLink = $(scopeBar, 'a[data-scope-link="workspace"]');
    if (wsSegment instanceof HTMLElement) {
        wsSegment.dataset.scopeActive = projected.wsSegmentActive ? "true" : "false";
    }
    if (wsLink instanceof HTMLAnchorElement) {
        wsLink.hidden = wsLabel === null;
        if (projected.wsCurrent) wsLink.setAttribute("aria-current", "true");
        else wsLink.removeAttribute("aria-current");
    }

    const sessSep = $(scopeBar, "[data-scope-session-sep]");
    const sessSegment = $(scopeBar, '[data-scope-segment="session"]');
    const sessLink = $(scopeBar, 'a[data-scope-link="session"]');
    if (sessSep instanceof HTMLElement) sessSep.hidden = !showSess;
    if (sessSegment instanceof HTMLElement) {
        sessSegment.hidden = !showSess;
        sessSegment.dataset.scopeActive = projected.sessSegmentActive ? "true" : "false";
    }
    if (sessLink instanceof HTMLAnchorElement) {
        sessLink.hidden = sessParam === null;
        if (sessParam !== null) {
            if (projected.sessCurrent) sessLink.setAttribute("aria-current", "true");
            else sessLink.removeAttribute("aria-current");
        }
    }

    return projected;
}

/**
 * {§web-page-shell} Populate the Regular-mode header `[ Workspace ▾ ]` `<select>` (`data-header-workspace-select`).
 * @param {HTMLSelectElement} selectEl
 * @param {readonly WorkspaceSummary[]} workspaces
 * @param {{
 *   readonly currentWorkspaceName?: string,
 *   readonly filesOnly?: boolean,
 * }} [options]
 */
export function populateHeaderWorkspaceSelect(selectEl, workspaces, {
    currentWorkspaceName = "",
    filesOnly = false,
} = {}) {
    const canCreateWorkspace = !filesOnly && hasGlobalAcp();
    const visibleWorkspaces = workspaces
        .filter((ws) => filesOnly
            ? (ws.archivedAt === null && (ws.projectLabel ?? ws.projectRoot) !== null && resolveWorkspaceFileAccess(ws) !== "none")
            : (ws.archivedAt === null || ws.name === currentWorkspaceName))
        .filter((ws) => directoryPath({ kind: "workspace", workspace: ws.name }) !== null);

    const hasCurrent = currentWorkspaceName !== ""
        && visibleWorkspaces.some((ws) => ws.name === currentWorkspaceName);

    const choices = [
        ...(currentWorkspaceName === ""
            ? [{ value: "", label: "Workspace…", hidden: false, disabled: true }]
            : (!hasCurrent
                ? [{ value: currentWorkspaceName, label: `☁️ ${currentWorkspaceName}`, hidden: false, disabled: false }]
                : [])),
        ...visibleWorkspaces.map((ws) => {
            const glyph = (ws.projectLabel ?? ws.projectRoot) !== null ? "🗂️" : "☁️";
            const suffix = ws.archivedAt !== null
                ? " (archived)"
                : (filesOnly && resolveWorkspaceFileAccess(ws) === "read" ? " (read-only)" : "");
            return {
                value: ws.name,
                label: `${glyph} ${ws.name}${suffix}`,
                hidden: false,
                disabled: false,
            };
        }),
        ...(canCreateWorkspace ? [{ value: "__new__", label: "+ New workspace…", hidden: false, disabled: false }] : []),
    ];

    $.cloneEach(selectEl, "#setting-option", choices, (optEl, choice) => {
        the(optEl, {
            "option-value": choice.value,
            "option-label": choice.label,
            "option-disabled": choice.disabled ? "" : null,
        });
        if (optEl instanceof HTMLOptionElement) optEl.hidden = choice.hidden;
    });
    selectEl.value = currentWorkspaceName;
}

/**
 * {§web-page-shell} Wire `change` on `select[data-header-workspace-select]` inside `header` to navigate directly to `/~/<workspace>`, `/files/<workspace>`, or `/settings/workspaces?new=1`.
 * @param {HTMLElement} header
 * @param {{
 *   readonly getCurrentWorkspaceName: () => string,
 *   readonly confirmDiscard?: () => boolean,
 *   readonly navigate: (url: string) => void,
 *   readonly surface?: "chat" | "files",
 *   readonly getWorkspaces?: () => readonly WorkspaceSummary[],
 * }} options
 */
export function wireHeaderWorkspaceSelect(header, {
    getCurrentWorkspaceName,
    confirmDiscard = () => true,
    navigate,
    surface = "chat",
    getWorkspaces,
}) {
    return on(header, "change", "select[data-header-workspace-select]", (_event, selectEl) => {
        if (!(selectEl instanceof HTMLSelectElement)) return;
        const val = selectEl.value;
        const current = getCurrentWorkspaceName();
        if (!val || val === current) return;
        if (!confirmDiscard()) {
            selectEl.value = current;
            return;
        }
        selectEl.value = current;
        if (val === "__new__") {
            if (!hasGlobalAcp()) return;
            navigate("/settings/workspaces?new=1");
            return;
        }
        const matched = getWorkspaces?.().find((ws) => ws.name === val) ?? null;
        if (surface === "files" || (matched !== null && !resolveWorkspaceChatAccess(matched))) {
            const dest = filesPath(val);
            if (dest !== null) navigate(dest);
            return;
        }
        const dest = directoryPath({ kind: "workspace", workspace: val });
        if (dest !== null) navigate(dest);
    });
}

/**
 * {§web-workspace-creation} Wire `form#workspace-create` inside `/settings/workspaces?new=1` to create workspaces and a starter `session1` over `/acp`.
 * @param {HTMLElement} container
 * @param {{
 *   readonly signal: AbortSignal,
 *   readonly getKnownWorkspaceNames?: () => Iterable<string>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly navigate?: (url: string) => void,
 * }} options
 */
export function wireWorkspaceCreateForm(container, {
    signal,
    getKnownWorkspaceNames,
    runMutation,
    navigate = (url) => { location.assign(url); },
}) {
    const formEl = $(container, "form#workspace-create");
    if (!(formEl instanceof HTMLFormElement)) return () => {};
    syncProjectFolderField(formEl);

    const applyProjectRootPolicy = (/** @type {import("./endpoints.js").DaemonPolicy | null} */ policy) => {
        const mode = policy?.projectRoot ?? "unrestricted";
        formEl.dataset.projectRootPolicy = mode;
        const toggleLabel = $(formEl, "[data-project-folder-toggle]");
        const toggleInput = $(formEl, "[data-toggle-project-folder]");
        const rootInput = $(formEl, "[data-project-folder-input]");
        const noteEl = $(formEl, "[data-project-folder-note]");
        if (mode === "none") {
            if (toggleLabel instanceof HTMLElement) toggleLabel.hidden = true;
            if (toggleInput instanceof HTMLInputElement) toggleInput.checked = false;
            if (rootInput instanceof HTMLInputElement) {
                rootInput.hidden = true;
                rootInput.value = "";
            }
            if (noteEl instanceof HTMLElement) {
                noteEl.hidden = true;
                noteEl.textContent = "";
            }
        } else {
            if (toggleLabel instanceof HTMLElement) toggleLabel.hidden = false;
            if (rootInput instanceof HTMLInputElement) {
                rootInput.hidden = false;
                rootInput.placeholder = mode === "confined"
                    ? "Path inside configured workspace directory"
                    : "/path/to/project";
            }
            if (noteEl instanceof HTMLElement) {
                if (mode === "confined") {
                    noteEl.hidden = false;
                    noteEl.textContent = "Paths must stay inside the daemon's configured workspace directory.";
                } else {
                    noteEl.hidden = true;
                    noteEl.textContent = "";
                }
            }
        }
        syncProjectFolderField(formEl);
    };
    applyProjectRootPolicy(daemonPolicy());
    const offPolicy = onDaemonPolicy((policy) => { applyProjectRootPolicy(policy); });
    on.target(signal, "abort", () => { offPolicy(); });

    const offSubmit = on(container, "submit", "form#workspace-create", (event, form) => {
        if (!(form instanceof HTMLFormElement)) return;
        event.preventDefault();
        const data = new FormData(form);
        const rawName = String(data.get("name") ?? "").trim();
        const useProjectFolder = data.get("useProjectFolder") === "1";
        const rawProjectRoot = String(data.get("projectRoot") ?? "").trim();

        void runMutation(async (mutSignal) => {
            if (daemonPolicy()?.projectRoot === "none" && (useProjectFolder || rawProjectRoot !== "")) {
                throw new Error("Project folder workspaces are disabled by daemon policy.");
            }
            if (useProjectFolder && rawProjectRoot === "") {
                throw new Error("Enter a project folder path.");
            }
            if (rawName !== "") {
                assertWorkspaceName(rawName);
            }
            const projectRoot = useProjectFolder ? rawProjectRoot : (rawProjectRoot !== "" ? rawProjectRoot : null);

            /** @type {unknown} */
            let created;
            if (rawName === "" && projectRoot === null) {
                const initialNames = new Set(getKnownWorkspaceNames ? getKnownWorkspaceNames() : []);
                if (initialNames.size === 0) {
                    const listed = await managementAction("workspace.list", { includeArchived: true }, "", mutSignal);
                    for (const ws of parseWorkspaceList(listed)) initialNames.add(ws.name);
                }
                const allocated = await allocateSequentialResource(
                    "workspace",
                    initialNames,
                    (candidate) => managementAction("workspace.create", { name: candidate, projectRoot: null }, "", mutSignal),
                );
                created = allocated.result;
            } else {
                created = await managementAction("workspace.create", {
                    ...(rawName === "" ? {} : { name: rawName }),
                    projectRoot,
                }, "", mutSignal);
            }

            const wsName = isRecord(created) && typeof created.workspaceName === "string" && created.workspaceName !== ""
                ? created.workspaceName
                : rawName;
            if (!wsName) {
                throw new Error("The daemon returned no workspace name.");
            }

            let sessionName = DEFAULT_SESSION_NAME;
            try {
                const createdSession = await managementAction("session/new", {
                    _meta: { plurnk: { workspace: wsName, sessionName: DEFAULT_SESSION_NAME } },
                }, "", mutSignal);
                const rawSessionId = isRecord(createdSession) && typeof createdSession.sessionId === "string"
                    ? createdSession.sessionId
                    : "";
                if (rawSessionId.includes("#")) {
                    sessionName = rawSessionId.split("#")[1] || DEFAULT_SESSION_NAME;
                }
            } catch (error) {
                if (mutSignal.aborted) throw error;
                if (Reflect.get(Object(error), "status") === 409) {
                    const target = directoryPath({ kind: "session", workspace: wsName, session: DEFAULT_SESSION_NAME })
                        ?? directoryPath({ kind: "workspace", workspace: wsName })
                        ?? "/";
                    navigate(target);
                    return `Created workspace ${wsName}.`;
                }
                const wsOnly = directoryPath({ kind: "workspace", workspace: wsName });
                navigate(wsOnly ?? "/");
                throw error;
            }

            const target = directoryPath({ kind: "session", workspace: wsName, session: sessionName })
                ?? directoryPath({ kind: "workspace", workspace: wsName })
                ?? "/";
            navigate(target);
            return `Created workspace ${wsName}.`;
        });
    });

    return () => {
        offPolicy();
        offSubmit();
    };
}
