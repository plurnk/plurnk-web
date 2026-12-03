import { $, $$, on, the } from "on_the_money";
import { directoryPath, nextSequentialName } from "../src/directory-addresses.js";
import { daemonPolicy, recordStorageSummary } from "./endpoints.js";
import managementAction from "./management-action.js";
import { orderByReply } from "./session-selection.js";
import { isRecord } from "./session-translator.js";
import {
    formatBytes,
    formatStorageBreakdownLine,
    formatStorageUsageLine,
    parseStorageSummary,
    storageBadgeTone,
    storageStateLabel,
} from "./storage-format.js";
import { COLLECTION_PAGE_SIZE, mountCollectionBar } from "./workspace-collection.js";
import { parseWorkspaceList, wireWorkspaceCreateForm } from "./workspace-records.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */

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

const ARCHIVE_STATE_OPTIONS = Object.freeze([
    { value: "active", label: "Active" },
    { value: "archived", label: "Archived" },
    { value: "all", label: "All" },
]);

/**
 * @template T
 * @param {readonly T[]} items
 * @param {ReturnType<typeof mountCollectionBar>} bar
 * @returns {readonly T[]}
 */
function paginateLocalCollection(items, bar) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const params = bar.getParams();
        const rawOffset = typeof params.offset === "number" ? params.offset : 0;
        const limit = typeof params.limit === "number" ? params.limit : COLLECTION_PAGE_SIZE;
        const page = items.slice(rawOffset, rawOffset + limit);
        const nextOffset = rawOffset + page.length < items.length ? rawOffset + page.length : undefined;
        const applied = bar.applyResult({
            definitions: page,
            offset: rawOffset,
            total: items.length,
            ...(nextOffset !== undefined ? { nextOffset } : {}),
        });
        if (!applied.clamped) return page;
    }
    return items.slice(0, COLLECTION_PAGE_SIZE);
}

/**
 * {§web-workspace-settings} {§web-workspace-creation} {§web-workspace-rename} {§web-workspace-archive} {§web-session-creation} {§web-session-archive}
 * Mount the `service`, `workspaces` (`Workspace`), and `sessions` (`Session`) entity panels.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly refreshSessionsSection: () => Promise<void>,
 *   readonly refreshWorkspacesSection: () => Promise<void>,
 *   readonly onWorkspacesLoaded?: (workspaces: readonly WorkspaceSummary[]) => void,
 *   readonly onSessionsLoaded?: (sessions: readonly SessionDirectoryRow[]) => void,
 *   readonly onNavigateWorkbenchSession?: (sessionName: string | null) => void,
 *   readonly openCreate?: boolean,
 * }} host
 */
export function mountWorkspaceAndSessionSettings(article, {
    getContext,
    invoke,
    runMutation,
    refreshSessionsSection,
    refreshWorkspacesSection,
    onWorkspacesLoaded,
    onSessionsLoaded,
    onNavigateWorkbenchSession,
    openCreate = false,
}) {
    const servicePanel = $(article, '[data-settings-panel="service"]');
    const workspacePanel = $(article, '[data-settings-panel="workspaces"]');
    const sessionsPanel = $(article, '[data-settings-panel="sessions"]');

    /** @type {WorkspaceSummary[]} */
    let cachedWorkspaces = [];
    /** @type {SessionDirectoryRow[]} */
    let cachedSessions = [];
    /** @type {Set<string>} */
    const knownSessionNames = new Set();

    const createHost = workspacePanel ?? servicePanel;
    const offWsCreate = createHost instanceof HTMLElement
        ? wireWorkspaceCreateForm(createHost, {
            signal: getContext().signal,
            getKnownWorkspaceNames: () => cachedWorkspaces.map(({ name }) => name),
            runMutation,
        })
        : () => {};

    const wsCollectionBar = servicePanel instanceof HTMLElement
        ? mountCollectionBar(servicePanel, {
            label: "workspaces",
            stateOptions: ARCHIVE_STATE_OPTIONS,
            initialState: "active",
            onChange: () => { renderWorkspacesTable(); },
            signal: getContext().signal,
        })
        : null;

    const sessCollectionBar = workspacePanel instanceof HTMLElement && $(workspacePanel, "[data-collection-bar-outlet]") !== null
        ? mountCollectionBar(workspacePanel, {
            label: "sessions",
            stateOptions: ARCHIVE_STATE_OPTIONS,
            initialState: "active",
            onChange: () => { renderSessionsTable(); },
            signal: getContext().signal,
        })
        : null;

    function focusCreateInputIfRequested() {
        if (!openCreate) return;
        const wsInput = workspacePanel ? $(workspacePanel, 'form#workspace-create input[name="name"]') : null;
        if (wsInput instanceof HTMLInputElement) {
            wsInput.focus();
            return;
        }
        const sessInput = sessionsPanel ? $(sessionsPanel, 'form#session-create input[name="name"]') : null;
        if (sessInput instanceof HTMLInputElement) {
            sessInput.focus();
        }
    }

    function renderWorkspacesTable() {
        if (!(servicePanel instanceof HTMLElement) || !wsCollectionBar) return;
        const tbody = $(servicePanel, "[data-workspaces-rows]");
        if (!tbody) return;
        const ctx = getContext();
        const params = wsCollectionBar.getParams();
        const stateFilter = typeof params.state === "string" ? params.state : "active";
        const needle = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";

        const filtered = cachedWorkspaces.filter((ws) => {
            const isArchived = ws.archivedAt !== null;
            if (stateFilter === "active" && isArchived) return false;
            if (stateFilter === "archived" && !isArchived) return false;
            if (!needle) return true;
            const hay = `${ws.name}\n${ws.projectLabel ?? ""}\n${ws.projectRoot ?? ""}`.toLowerCase();
            return hay.includes(needle);
        });
        const page = paginateLocalCollection(filtered, wsCollectionBar);
        $.cloneEach(tbody, "#workspace-directory-row", page, (item, ws) => {
            const isArchived = ws.archivedAt !== null;
            const effectiveFolder = ws.projectLabel ?? ws.projectRoot;
            const wsPath = directoryPath({ kind: "workspace", workspace: ws.name }) ?? "/";
            the(item, {
                "ws-row-id": String(ws.id),
                "ws-row-name": ws.name,
                "ws-row-has-project": ws.projectRoot !== null ? "true" : "false",
                "ws-row-glyph": effectiveFolder !== null ? "🗂️" : "☁️",
                "ws-row-path": wsPath,
                "ws-row-folder": effectiveFolder ?? "Folderless",
                "ws-row-state": isArchived ? "Archived" : "Active",
                "ws-row-badge": isArchived ? "muted" : "ok",
                "ws-row-archived": isArchived ? "true" : "false",
                "ws-row-current": ws.name === ctx.workspaceName ? "true" : "false",
            });
        });
        the(servicePanel, { "collection-count": page.length });
    }

    /** @param {unknown} rawStatus */
    function renderStorageSummary(rawStatus) {
        if (!(servicePanel instanceof HTMLElement)) return;
        const box = $(servicePanel, "[data-service-storage]");
        if (!(box instanceof HTMLElement)) return;
        const summary = parseStorageSummary(rawStatus);
        if (summary === null) {
            box.hidden = true;
            return;
        }
        recordStorageSummary(summary);
        box.hidden = false;
        the(box, {
            "storage-badge": storageBadgeTone(summary.state),
            "storage-state": storageStateLabel(summary.state),
            "storage-usage": formatStorageUsageLine(summary),
            "storage-breakdown": formatStorageBreakdownLine(rawStatus),
        });
    }

    /**
     * Confirm permanent deletion of a workspace with explicit disk-file notice.
     * @param {string} wsName
     * @param {boolean} hasProjectRoot
     * @returns {boolean}
     */
    function confirmWorkspaceDelete(wsName, hasProjectRoot) {
        const confined = daemonPolicy()?.projectRoot === "confined";
        const detail = hasProjectRoot
            ? (confined
                ? "All sessions, history, and confined workspace files will be removed."
                : "All sessions and history will be removed; external project files on disk will be kept.")
            : "All sessions and history will be removed.";
        return window.confirm(`Delete workspace '${wsName}' permanently? ${detail}`);
    }

    /** @param {readonly WorkspaceSummary[]} [preloaded] */
    async function loadServiceSection(preloaded) {
        if (!(servicePanel instanceof HTMLElement)) return;
        const ctx = getContext();
        const [workspaces, storageRes] = await Promise.all([
            preloaded !== undefined
                ? Promise.resolve([...preloaded])
                : managementAction("workspace.list", { includeArchived: true }, "", ctx.signal).then(parseWorkspaceList),
            managementAction("service.storage.status", { refresh: true }, "", ctx.signal).catch(() => null),
        ]);
        ctx.signal.throwIfAborted();
        cachedWorkspaces = workspaces;
        onWorkspacesLoaded?.(cachedWorkspaces);
        renderStorageSummary(storageRes);
        renderWorkspacesTable();
    }

    /** @param {unknown} sessionsRes */
    function ingestSessionsList(sessionsRes) {
        const rawRows = isRecord(sessionsRes) && Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
        /** @type {Map<number, Record<string, unknown>>} */
        const rowById = new Map();
        knownSessionNames.clear();
        for (const row of rawRows) {
            if (isRecord(row) && typeof row.id === "number") {
                rowById.set(row.id, row);
                if (typeof row.name === "string") knownSessionNames.add(row.name);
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
        cachedSessions = nextSessions.toSorted((a, b) => b.id - a.id);
        onSessionsLoaded?.(cachedSessions);
    }

    function renderSessionsTable() {
        if (!(workspacePanel instanceof HTMLElement) || !sessCollectionBar) return;
        const tbody = $(workspacePanel, "[data-sessions-rows]");
        if (!tbody) return;
        const ctx = getContext();
        const params = sessCollectionBar.getParams();
        const stateFilter = typeof params.state === "string" ? params.state : "active";
        const needle = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";

        const filtered = cachedSessions.filter((row) => {
            if (stateFilter === "active" && row.archived) return false;
            if (stateFilter === "archived" && !row.archived) return false;
            if (!needle) return true;
            const hay = `#${row.name}\n${row.name}\n${row.title ?? ""}\n${row.kind}\n${row.lifecycle}`.toLowerCase();
            return hay.includes(needle);
        });
        const page = paginateLocalCollection(filtered, sessCollectionBar);
        $.cloneEach(tbody, "#session-directory-row", page, (item, row) => {
            const label = row.title ? `${row.title} (#${row.name})` : `#${row.name}`;
            const details = [
                row.kind !== "root" ? row.kind : "",
                row.parentName ? `parent: #${row.parentName}` : "",
            ].filter(Boolean).join(" · ") || "root";
            const sessPath = directoryPath({ kind: "session", workspace: ctx.workspaceName, session: row.name }) ?? "/";
            const badgeTone = row.archived
                ? "muted"
                : row.lifecycle === "failed"
                    ? "danger"
                    : row.lifecycle === "running" || row.lifecycle === "completed"
                        ? "ok"
                        : row.lifecycle === "queued" || row.lifecycle === "parked"
                            ? "warn"
                            : "muted";
            the(item, {
                "sess-row-name": row.name,
                "sess-row-label": label,
                "sess-row-path": sessPath,
                "sess-row-details": details,
                "sess-row-state": row.archived ? "archived" : row.lifecycle,
                "sess-row-badge": badgeTone,
                "sess-row-archived": row.archived ? "true" : "false",
                "sess-row-current": row.name === ctx.sessionName ? "true" : "false",
                "session-kind": row.kind,
            });
        });
        the(workspacePanel, { "collection-count": page.length });
    }

    async function loadWorkspaceSection() {
        if (!(workspacePanel instanceof HTMLElement)) return;
        const ctx = getContext();
        if (workspacePanel.hasAttribute("data-standalone-create")) {
            const workspacesRes = await managementAction("workspace.list", { includeArchived: true }, "", ctx.signal).catch(() => null);
            ctx.signal.throwIfAborted();
            if (workspacesRes !== null) {
                cachedWorkspaces = parseWorkspaceList(workspacesRes);
                onWorkspacesLoaded?.(cachedWorkspaces);
            }
            return;
        }
        const activeWsCard = $(workspacePanel, "[data-active-workspace-card]");
        const wsSessSection = $(workspacePanel, "[data-workspace-sessions-section]");
        const noWsNote = $(workspacePanel, "[data-no-active-workspace]");
        if (ctx.workspaceId <= 0) {
            if (activeWsCard instanceof HTMLElement) activeWsCard.hidden = true;
            if (wsSessSection instanceof HTMLElement) wsSessSection.hidden = true;
            if (noWsNote instanceof HTMLElement) noWsNote.hidden = false;
            cachedSessions = [];
            renderSessionsTable();
            return;
        }
        if (activeWsCard instanceof HTMLElement) activeWsCard.hidden = false;
        if (wsSessSection instanceof HTMLElement) wsSessSection.hidden = false;
        if (noWsNote instanceof HTMLElement) noWsNote.hidden = true;
        const [workspacesRes, sessionsRes] = await Promise.all([
            managementAction("workspace.list", { includeArchived: true }, "", ctx.signal).catch(() => null),
            managementAction("workspace.sessions", {
                workspaceId: ctx.workspaceId,
                includeArchived: true,
            }, "", ctx.signal, { workspaceId: ctx.workspaceId }),
        ]);
        ctx.signal.throwIfAborted();
        if (workspacesRes !== null) {
            cachedWorkspaces = parseWorkspaceList(workspacesRes);
            onWorkspacesLoaded?.(cachedWorkspaces);
            const current = cachedWorkspaces.find(({ id, name }) =>
                (ctx.workspaceId > 0 && id === ctx.workspaceId) || (ctx.workspaceName !== "" && name === ctx.workspaceName));
            if (current) {
                const wsArchived = current.archivedAt !== null;
                if (wsArchived) article.dataset.workspaceArchived = "true";
                else delete article.dataset.workspaceArchived;
                const activeWsCard = $(workspacePanel, "[data-active-workspace-card]");
                if (activeWsCard instanceof HTMLElement) activeWsCard.hidden = false;
                const folderLine = $(workspacePanel, "[data-settings-folder]");
                if (folderLine instanceof HTMLElement) {
                    if (current.projectLabel !== null) {
                        folderLine.hidden = false;
                        the(folderLine, "project-label", current.projectLabel);
                    } else {
                        folderLine.hidden = true;
                    }
                }
                const renameInput = $(workspacePanel, 'form#workspace-rename input[name="name"]');
                if (renameInput instanceof HTMLInputElement && document.activeElement !== renameInput) {
                    renameInput.value = current.name;
                }
                for (const input of $$(workspacePanel, 'input[name="workspace"]')) {
                    if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-workspace-row-form]")) {
                        input.value = current.name;
                    }
                }
                for (const input of $$(workspacePanel, 'input[name="session"]')) {
                    if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-session-row-form]")) {
                        input.value = ctx.sessionName ?? "";
                    }
                }
                const wsArchBtn = $(workspacePanel, "[data-workspace-archive-btn]");
                const wsUnarchBtn = $(workspacePanel, "[data-workspace-unarchive-btn]");
                if (wsArchBtn instanceof HTMLElement) wsArchBtn.hidden = wsArchived;
                if (wsUnarchBtn instanceof HTMLElement) wsUnarchBtn.hidden = !wsArchived;
            }
        }
        ingestSessionsList(sessionsRes);
        renderSessionsTable();
    }

    async function loadSessionSection() {
        if (!(sessionsPanel instanceof HTMLElement)) return;
        const ctx = getContext();
        if (ctx.workspaceId <= 0) {
            cachedSessions = [];
            const headingHandle = $(sessionsPanel, "[data-session-heading-handle]");
            const parentLine = $(sessionsPanel, "[data-session-parent-line]");
            const titleForm = $(sessionsPanel, "form#session-title");
            const noSessionNote = $(sessionsPanel, "[data-no-active-session]");
            if (headingHandle instanceof HTMLElement) headingHandle.hidden = true;
            if (parentLine instanceof HTMLElement) parentLine.hidden = true;
            if (titleForm instanceof HTMLElement) titleForm.hidden = true;
            if (noSessionNote instanceof HTMLElement) noSessionNote.hidden = false;
            return;
        }
        const sessionsRes = await managementAction("workspace.sessions", {
            workspaceId: ctx.workspaceId,
            includeArchived: true,
        }, "", ctx.signal, { workspaceId: ctx.workspaceId });
        ctx.signal.throwIfAborted();
        ingestSessionsList(sessionsRes);
        const activeRow = ctx.sessionName !== null ? cachedSessions.find(({ name }) => name === ctx.sessionName) ?? null : null;
        const headingHandle = $(sessionsPanel, "[data-session-heading-handle]");
        const parentLine = $(sessionsPanel, "[data-session-parent-line]");
        const parentSlot = $(sessionsPanel, "[data-session-parent-slot]");
        const titleForm = $(sessionsPanel, "form#session-title");
        const noSessionNote = $(sessionsPanel, "[data-no-active-session]");
        if (activeRow !== null) {
            if (headingHandle instanceof HTMLElement) {
                headingHandle.hidden = false;
                the(headingHandle, "session-heading-code", `#${activeRow.name}`);
            }
            if (noSessionNote instanceof HTMLElement) noSessionNote.hidden = true;
            if (titleForm instanceof HTMLFormElement) {
                titleForm.hidden = false;
                const titleInput = $(titleForm, 'input[name="title"]');
                if (titleInput instanceof HTMLInputElement && document.activeElement !== titleInput) {
                    titleInput.value = activeRow.title ?? "";
                }
                const sessArchBtn = $(titleForm, "[data-session-archive-btn]");
                const sessUnarchBtn = $(titleForm, "[data-session-unarchive-btn]");
                if (sessArchBtn instanceof HTMLElement) sessArchBtn.hidden = activeRow.archived;
                if (sessUnarchBtn instanceof HTMLElement) sessUnarchBtn.hidden = !activeRow.archived;
            }
            for (const input of $$(sessionsPanel, 'input[name="workspace"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden") input.value = ctx.workspaceName;
            }
            for (const input of $$(sessionsPanel, 'input[name="session"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden") input.value = activeRow.name;
            }
            if (parentLine instanceof HTMLElement && parentSlot instanceof HTMLElement && activeRow.parentName !== null) {
                parentLine.hidden = false;
                parentSlot.replaceChildren();
                const parentHref = activeRow.parentOrigin === "model"
                    ? directoryPath({ kind: "session", workspace: ctx.workspaceName, session: activeRow.parentName })
                    : null;
                if (parentHref !== null) {
                    const cloned = $.clone(parentSlot, "#session-parent-link");
                    const link = $(cloned, "a");
                    if (link instanceof HTMLAnchorElement) {
                        link.href = parentHref;
                        link.textContent = activeRow.parentName;
                        parentSlot.replaceChildren(link);
                    }
                } else {
                    parentSlot.textContent = activeRow.parentName;
                }
            } else if (parentLine instanceof HTMLElement) {
                parentLine.hidden = true;
            }
        } else {
            if (headingHandle instanceof HTMLElement) headingHandle.hidden = true;
            if (parentLine instanceof HTMLElement) parentLine.hidden = true;
            if (titleForm instanceof HTMLElement) titleForm.hidden = true;
            if (noSessionNote instanceof HTMLElement) noSessionNote.hidden = false;
        }
    }

    on(article, "submit", "form#workspace-rename", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const newName = String(new FormData(form).get("name") ?? "").trim();
        if (!newName) return;
        void runMutation(async () => {
            const ctx = getContext();
            const renamed = await invoke("workspace.rename", { workspaceId: ctx.workspaceId, name: newName });
            const resolvedName = isRecord(renamed) && typeof renamed.name === "string" && renamed.name !== ""
                ? renamed.name
                : newName;
            const dest = ctx.sessionName !== null
                ? directoryPath({ kind: "session", workspace: resolvedName, session: ctx.sessionName })
                : directoryPath({ kind: "workspace", workspace: resolvedName });
            if (dest === null) throw new Error("The daemon returned a workspace name without a directory address.");
            location.assign(dest);
            return `Renamed workspace to ${resolvedName}.`;
        });
    });

    on(article, "submit", "form#workspace-archive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            await invoke("workspace.archive", { workspaceId: ctx.workspaceId, archived: true });
            location.assign("/");
            return "Workspace archived.";
        });
    });

    on(article, "submit", "form#workspace-unarchive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            await invoke("workspace.archive", { workspaceId: ctx.workspaceId, archived: false });
            location.assign(directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) ?? "/settings/search");
            return "Workspace unarchived.";
        });
    });

    on(article, "click", "[data-storage-reclaim]", () => {
        void runMutation(async (mutSignal) => {
            const res = await managementAction("service.storage.reclaim", {}, "", mutSignal);
            const reclaimed = isRecord(res) && typeof res.reclaimedBytes === "number" ? res.reclaimedBytes : 0;
            if (isRecord(res) && isRecord(res.status)) {
                renderStorageSummary(res.status);
            } else {
                const refreshed = await managementAction("service.storage.status", { refresh: true }, "", mutSignal).catch(() => null);
                renderStorageSummary(refreshed);
            }
            return reclaimed > 0 ? `Reclaimed ${formatBytes(reclaimed)}.` : "No reclaimable free space.";
        });
    });

    on(article, "submit", "form#workspace-delete", (event) => {
        event.preventDefault();
        const ctx = getContext();
        if (ctx.workspaceId <= 0 || !ctx.workspaceName) return;
        const current = cachedWorkspaces.find(({ id, name }) => id === ctx.workspaceId || name === ctx.workspaceName);
        const hasProject = current ? current.projectRoot !== null : ctx.hasProjectRoot === true;
        if (!confirmWorkspaceDelete(ctx.workspaceName, hasProject)) return;
        void runMutation(async (mutSignal) => {
            const res = await managementAction("workspace.delete", { workspaceId: ctx.workspaceId }, "", mutSignal, { workspaceId: ctx.workspaceId });
            const reclaimed = isRecord(res) && typeof res.reclaimedBytes === "number" && res.reclaimedBytes > 0
                ? ` (${formatBytes(res.reclaimedBytes)} reclaimed)`
                : "";
            location.assign("/settings/service");
            return `Deleted ${ctx.workspaceName}${reclaimed}.`;
        });
    });

    on(article, "submit", "form[data-workspace-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "";
        if (operation !== "archive" && operation !== "unarchive" && operation !== "delete") return;
        const data = new FormData(form);
        const wsId = Number(data.get("workspaceId") ?? "0");
        const wsName = String(data.get("workspace") ?? "").trim();
        if (!Number.isFinite(wsId) || wsId <= 0 || !wsName) return;
        if (operation === "delete") {
            const hasProject = data.get("hasProjectRoot") === "true";
            if (!confirmWorkspaceDelete(wsName, hasProject)) return;
            void runMutation(async (mutSignal) => {
                const res = await managementAction("workspace.delete", { workspaceId: wsId }, "", mutSignal, { workspaceId: wsId });
                const reclaimed = isRecord(res) && typeof res.reclaimedBytes === "number" && res.reclaimedBytes > 0
                    ? ` (${formatBytes(res.reclaimedBytes)} reclaimed)`
                    : "";
                if (wsName === getContext().workspaceName) {
                    location.assign("/settings/service");
                    return `Deleted ${wsName}${reclaimed}.`;
                }
                await refreshWorkspacesSection();
                return `Deleted ${wsName}${reclaimed}.`;
            });
            return;
        }
        void runMutation(async (mutSignal) => {
            const archived = operation === "archive";
            await managementAction("workspace.archive", { workspaceId: wsId, archived }, "", mutSignal, { workspaceId: wsId });
            await refreshWorkspacesSection();
            return `${wsName}  ${archived ? "archived" : "unarchived"}`;
        });
    });

    on(article, "submit", "form#session-create", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const data = new FormData(form);
        const rawName = String(data.get("name") ?? "").trim();
        const rawTitle = String(data.get("title") ?? "").trim();
        void runMutation(async (mutSignal) => {
            const ctx = getContext();
            if (!ctx.workspaceName) throw new Error("No workspace selected.");
            /** @type {unknown} */
            let created;
            if (rawName) {
                const existingSessions = await managementAction("workspace.sessions", {
                    workspace: ctx.workspaceName,
                    includeArchived: true,
                }, "", mutSignal, { workspace: ctx.workspaceName });
                const rows = isRecord(existingSessions) && Array.isArray(existingSessions.sessions) ? existingSessions.sessions : [];
                if (rows.some((row) => isRecord(row) && row.name === rawName)) {
                    throw Object.assign(new Error(`Session '${rawName}' is already in use in workspace '${ctx.workspaceName}'.`), { status: 409 });
                }
                created = await managementAction("session/new", {
                    _meta: { plurnk: { workspace: ctx.workspaceName, sessionName: rawName } },
                }, "", mutSignal);
            } else {
                const seen = new Set(knownSessionNames);
                for (let attempt = 0; attempt < 8; attempt += 1) {
                    const candidate = nextSequentialName("session", seen);
                    try {
                        created = await managementAction("session/new", {
                            _meta: { plurnk: { workspace: ctx.workspaceName, sessionName: candidate } },
                        }, "", mutSignal);
                        break;
                    } catch (error) {
                        if (Reflect.get(Object(error), "status") === 409 && attempt < 7) {
                            seen.add(candidate);
                            continue;
                        }
                        throw error;
                    }
                }
            }
            const rawSessionId = isRecord(created) && typeof created.sessionId === "string" ? created.sessionId : "";
            const freshName = rawSessionId.includes("#") ? (rawSessionId.split("#")[1] ?? "") : rawName;
            if (freshName && rawTitle && ctx.workspaceId > 0) {
                await managementAction("session/set_title", { title: rawTitle }, `${ctx.workspaceId}#${freshName}`, mutSignal);
            }
            if (onNavigateWorkbenchSession && freshName) {
                onNavigateWorkbenchSession(freshName);
                return `Created #${freshName}.`;
            }
            const dest = freshName
                ? directoryPath({ kind: "session", workspace: ctx.workspaceName, session: freshName })
                : directoryPath({ kind: "workspace", workspace: ctx.workspaceName });
            location.assign(dest ?? "/");
            return freshName ? `Created #${freshName}.` : "Session created.";
        });
    });

    on(article, "submit", "form#session-archive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            if (!ctx.sessionName) throw new Error("No active session selected.");
            await invoke("session/archive", {}, { requireSession: true });
            const [overviewRes, sessionsRes] = await Promise.all([
                managementAction("session/list", {
                    archived: "exclude",
                    _meta: { plurnk: { workspaceId: ctx.workspaceId, limit: 1000 } },
                }, "", ctx.signal, { workspaceId: ctx.workspaceId }).catch(() => null),
                managementAction("workspace.sessions", {
                    workspaceId: ctx.workspaceId,
                    includeArchived: true,
                }, "", ctx.signal, { workspaceId: ctx.workspaceId }).catch(() => null),
            ]);
            /** @type {Map<number, { kind?: string, gates: number, title?: string, reply: { id: number } | null }>} */
            const overviewById = new Map();
            const rawOverview = isRecord(overviewRes) && Array.isArray(overviewRes.sessions) ? overviewRes.sessions : [];
            for (const item of rawOverview) {
                if (!isRecord(item)) continue;
                const meta = isRecord(item._meta) && isRecord(item._meta.plurnk) ? item._meta.plurnk : null;
                if (!meta || typeof meta.id !== "number") continue;
                const replyId = isRecord(meta.reply) && typeof meta.reply.id === "number" ? meta.reply.id : null;
                overviewById.set(meta.id, {
                    ...(typeof meta.kind === "string" ? { kind: meta.kind } : {}),
                    gates: typeof meta.gates === "number" ? meta.gates : 0,
                    ...(typeof meta.title === "string" ? { title: meta.title } : {}),
                    reply: replyId !== null ? { id: replyId } : null,
                });
            }
            const rawRows = isRecord(sessionsRes) && Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
            const unarchived = rawRows
                .filter((row) => isRecord(row)
                    && typeof row.id === "number"
                    && typeof row.name === "string"
                    && row.origin === "model"
                    && (row.archivedAt === null || row.archivedAt === undefined))
                .map((row) => {
                    const r = /** @type {Record<string, unknown>} */ (row);
                    const id = /** @type {number} */ (r.id);
                    const info = overviewById.get(id);
                    const parentSessionId = typeof r.parentSessionId === "number" ? r.parentSessionId : null;
                    return {
                        id,
                        name: /** @type {string} */ (r.name),
                        parentSessionId,
                        kind: info?.kind ?? (typeof r.kind === "string" ? r.kind : (parentSessionId === null ? "root" : "work")),
                        reply: info?.reply ?? null,
                    };
                })
                .toSorted((a, b) => orderByReply(a, b) || a.id - b.id);
            const topLevel = unarchived.filter((entry) => entry.parentSessionId === null || entry.kind === "fork");
            const remaining = topLevel.length > 0 ? topLevel : unarchived;
            if (onNavigateWorkbenchSession) {
                onNavigateWorkbenchSession(remaining.length > 0 ? remaining[0].name : null);
                return "Session archived.";
            }
            if (remaining.length > 0) {
                const nextPath = directoryPath({ kind: "session", workspace: ctx.workspaceName, session: remaining[0].name });
                if (nextPath !== null) {
                    location.assign(nextPath);
                    return "Session archived.";
                }
            }
            location.assign(directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) ?? "/");
            return "Session archived.";
        });
    });

    on(article, "submit", "form#session-unarchive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            if (!ctx.sessionName) throw new Error("No active session selected.");
            await invoke("session/unarchive", {}, { requireSession: true });
            if (article.dataset.workspaceArchived === "true") {
                await invoke("workspace.archive", { workspaceId: ctx.workspaceId, archived: false });
            }
            location.assign(directoryPath({ kind: "session", workspace: ctx.workspaceName, session: ctx.sessionName }) ?? "/settings/search");
            return "Session unarchived.";
        });
    });

    on(article, "submit", "form[data-session-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "";
        if (operation !== "archive" && operation !== "unarchive") return;
        const targetSession = String(new FormData(form).get("session") ?? "").trim();
        if (!targetSession) return;
        void runMutation(async (mutSignal) => {
            const ctx = getContext();
            if (ctx.workspaceId <= 0) throw new Error("No workspace selected.");
            if (operation === "unarchive" && article.dataset.workspaceArchived === "true") {
                await managementAction("workspace.archive", { workspaceId: ctx.workspaceId, archived: false }, "", mutSignal, { workspaceId: ctx.workspaceId });
                delete article.dataset.workspaceArchived;
            }
            await managementAction(
                operation === "archive" ? "session/archive" : "session/unarchive",
                {},
                `${ctx.workspaceId}#${targetSession}`,
                mutSignal,
                { workspaceId: ctx.workspaceId },
            );
            await refreshWorkspacesSection();
            return `#${targetSession}  ${operation === "archive" ? "archived" : "unarchived"}`;
        });
    });

    on(article, "submit", "form[data-session-title-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const rawTitle = String(new FormData(form).get("title") ?? "").trim();
        if (!rawTitle) return;
        void runMutation(async () => {
            await invoke("session/set_title", { title: rawTitle }, { requireSession: true });
            await refreshSessionsSection();
            return `Title: ${rawTitle}.`;
        });
    });

    on(article, "click", "[data-session-fork]", () => {
        void runMutation(async () => {
            const forked = await invoke("session/fork", {}, { requireSession: true });
            const rawId = isRecord(forked) && typeof forked.sessionId === "string" ? forked.sessionId : "";
            const forkedName = rawId.includes("#") ? (rawId.split("#")[1] ?? "") : "";
            const ctx = getContext();
            if (forkedName) {
                if (onNavigateWorkbenchSession) {
                    onNavigateWorkbenchSession(forkedName);
                    return `Forked #${forkedName}.`;
                }
                const dest = directoryPath({ kind: "session", workspace: ctx.workspaceName, session: forkedName });
                if (dest !== null) {
                    location.assign(dest);
                    return `Forked #${forkedName}.`;
                }
            }
            return "Session forked.";
        });
    });

    focusCreateInputIfRequested();

    return {
        loadServiceSection,
        loadWorkspaceSection,
        loadSessionSection,
        dispose() {
            offWsCreate();
            wsCollectionBar?.dispose();
            sessCollectionBar?.dispose();
        },
    };
}
