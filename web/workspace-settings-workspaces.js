import { $, $$, on, the } from "on_the_money";
import { assertWorkspaceName } from "@plurnk/plurnk-contracts";
import { directoryPath, settingsPath } from "../src/directory-addresses.js";
import { daemonPolicy } from "./endpoints.js";
import managementAction from "./management-action.js";
import { navigateTo } from "./page-lifetime.js";
import { isRecord } from "./session-translator.js";
import downloadShareExport from "./share-download.js";
import {
    formatBytes,
    formatStorageBreakdownLine,
    formatStorageUsageLine,
    parseStorageSummary,
    recordStorageSummary,
    storageBadgeTone,
    storageStateLabel,
} from "./storage-format.js";
import { COLLECTION_PAGE_SIZE, mountCollectionBar } from "./workspace-collection.js";
import {
    parseWorkspaceList,
    wireWorkspaceCreateForm,
} from "./workspace-records.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */

export const ARCHIVE_STATE_OPTIONS = Object.freeze([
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
export function paginateLocalCollection(items, bar) {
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
 * Fetch optional `service.storage.status`: returns `{ unsupported: true }` on `400`/`404`/`501`,
 * `{ unsupported: false, status }` on success, and `{ failed: true }` on transient errors so an
 * already-rendered storage card is never hidden by a transient failure.
 * @param {AbortSignal} signal
 */
export async function fetchStorageStatus(signal) {
    try {
        const status = await managementAction("service.storage.status", { refresh: true }, "", signal);
        return { ok: true, unsupported: false, status };
    } catch (error) {
        if (signal.aborted) throw error;
        const httpStatus = Reflect.get(Object(error), "status");
        if (httpStatus === 400 || httpStatus === 404 || httpStatus === 501) {
            return { ok: false, unsupported: true, status: null };
        }
        return { ok: false, unsupported: false, status: null };
    }
}

/**
 * {§web-workspace-settings} {§web-workspace-creation} {§web-workspace-rename} {§web-workspace-archive}
 * Mount `service` storage/directory controls and `workspaces` (`Workspace`) card controls.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly refreshWorkspacesSection: () => Promise<void>,
 *   readonly onWorkspacesLoaded?: (workspaces: readonly WorkspaceSummary[]) => void,
 * }} host
 */
export function mountWorkspacesSettingsController(article, {
    getContext,
    invoke,
    runMutation,
    refreshWorkspacesSection,
    onWorkspacesLoaded,
}) {
    const servicePanel = $(article, '[data-settings-panel="service"]');
    const workspacePanel = $(article, '[data-settings-panel="workspaces"]');

    /** @type {WorkspaceSummary[]} */
    let cachedWorkspaces = [];
    let hasRenderedStorageSummary = false;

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

    /** @param {readonly WorkspaceSummary[]} workspaces */
    function setWorkspaces(workspaces) {
        cachedWorkspaces = [...workspaces];
        onWorkspacesLoaded?.(cachedWorkspaces);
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

    /**
     * @param {unknown} rawStatus
     * @param {{ allowHide?: boolean }} [opts]
     */
    function renderStorageSummary(rawStatus, { allowHide = true } = {}) {
        if (!(servicePanel instanceof HTMLElement)) return;
        const box = $(servicePanel, "[data-service-storage]");
        if (!(box instanceof HTMLElement)) return;
        const summary = parseStorageSummary(rawStatus);
        if (summary === null) {
            if (allowHide || !hasRenderedStorageSummary) {
                box.hidden = true;
            }
            return;
        }
        hasRenderedStorageSummary = true;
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
        const [workspaces, storageOutcome] = await Promise.all([
            preloaded !== undefined
                ? Promise.resolve([...preloaded])
                : managementAction("workspace.list", { includeArchived: true }, "", ctx.signal).then(parseWorkspaceList),
            fetchStorageStatus(ctx.signal),
        ]);
        ctx.signal.throwIfAborted();
        setWorkspaces(workspaces);
        renderStorageSummary(storageOutcome.status, { allowHide: storageOutcome.unsupported });
        renderWorkspacesTable();
    }

    /**
     * Render the active workspace card inside `#settings-panel-workspaces`.
     * @param {WorkspaceSettingsContext} ctx
     */
    function renderActiveWorkspaceCard(ctx) {
        if (!(workspacePanel instanceof HTMLElement)) return;
        const activeWsCard = $(workspacePanel, "[data-active-workspace-card]");
        const current = cachedWorkspaces.find(({ id, name }) =>
            (ctx.workspaceId > 0 && id === ctx.workspaceId) || (ctx.workspaceName !== "" && name === ctx.workspaceName));
        if (!current) return;
        const wsArchived = current.archivedAt !== null;
        if (wsArchived) article.dataset.workspaceArchived = "true";
        else delete article.dataset.workspaceArchived;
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
        const newSessionLink = $(workspacePanel, "a[data-new-session-link]");
        if (newSessionLink instanceof HTMLAnchorElement) {
            newSessionLink.href = settingsPath("sessions", { workspace: current.name, extra: { new: "1" } }) ?? "/settings/sessions?new=1";
        }
    }

    on(article, "submit", "form#workspace-rename", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const newName = String(new FormData(form).get("name") ?? "").trim();
        if (!newName) return;
        void runMutation(async () => {
            assertWorkspaceName(newName);
            const ctx = getContext();
            const renamed = await invoke("workspace.rename", { workspaceId: ctx.workspaceId, name: newName });
            const resolvedName = isRecord(renamed) && typeof renamed.name === "string" && renamed.name !== ""
                ? renamed.name
                : newName;
            const dest = ctx.sessionName !== null
                ? directoryPath({ kind: "session", workspace: resolvedName, session: ctx.sessionName })
                : directoryPath({ kind: "workspace", workspace: resolvedName });
            if (dest === null) throw new Error("The daemon returned a workspace name without a directory address.");
            navigateTo(dest);
            return `Renamed workspace to ${resolvedName}.`;
        });
    });

    on(article, "submit", "form#workspace-archive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            await invoke("workspace.archive", { workspaceId: ctx.workspaceId, archived: true });
            navigateTo("/");
            return "Workspace archived.";
        });
    });

    on(article, "submit", "form#workspace-unarchive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            await invoke("workspace.archive", { workspaceId: ctx.workspaceId, archived: false });
            navigateTo(directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) ?? "/settings/search");
            return "Workspace unarchived.";
        });
    });

    on(article, "click", "[data-storage-reclaim]", () => {
        void runMutation(async (mutSignal) => {
            const res = await managementAction("service.storage.reclaim", {}, "", mutSignal);
            const reclaimed = isRecord(res) && typeof res.reclaimedBytes === "number" ? res.reclaimedBytes : 0;
            if (isRecord(res) && isRecord(res.status)) {
                renderStorageSummary(res.status, { allowHide: false });
            } else {
                const refreshed = await fetchStorageStatus(mutSignal);
                renderStorageSummary(refreshed.status, { allowHide: refreshed.unsupported });
            }
            return reclaimed > 0 ? `Reclaimed ${formatBytes(reclaimed)}.` : "No reclaimable free space.";
        });
    });

    on(article, "click", "[data-export-service]", (_event, button) => {
        if (!(button instanceof HTMLButtonElement)) return;
        const rawFormat = button.dataset.exportService;
        if (rawFormat !== "sqlite" && rawFormat !== "digest-tar") return;
        void runMutation(async (mutSignal) => {
            const saved = await downloadShareExport({ format: rawFormat }, mutSignal);
            return `Downloaded ${saved.filename} (${formatBytes(saved.sizeBytes)}, unredacted).`;
        });
    });

    on(article, "click", "[data-export-workspace]", (_event, button) => {
        if (!(button instanceof HTMLButtonElement)) return;
        const ctx = getContext();
        if (ctx.workspaceId <= 0 && !ctx.workspaceName) return;
        void runMutation(async (mutSignal) => {
            const saved = await downloadShareExport(
                {
                    format: "digest-tar",
                    ...(ctx.workspaceId > 0 ? { workspaceId: ctx.workspaceId } : { workspace: ctx.workspaceName }),
                },
                mutSignal,
            );
            return `Downloaded ${saved.filename} (${formatBytes(saved.sizeBytes)}, unredacted).`;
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
            navigateTo("/settings/service");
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
                    navigateTo("/settings/service");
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

    return {
        setWorkspaces,
        loadServiceSection,
        renderActiveWorkspaceCard,
        dispose() {
            offWsCreate();
            wsCollectionBar?.dispose();
        },
    };
}
