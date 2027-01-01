// {§web-directory-documents} {§web-workspace-files} {§web-page-shell} Dedicated `/files/<workspace>[?file=<rel>]` collaborative Files surface entrypoint.

import { $, on, the } from "on_the_money";
import { directoryPath, filesPath, searchPath } from "../src/directory-addresses.js";
import { createDeadline } from "./deadline.js";
import {
    canManageWorkspaceMembers,
    daemonPolicy,
    formatPageTitle,
    hasAnyChatPolicy,
    hasAnySearchPolicy,
    resolveWorkspaceChatAccess,
    resolveWorkspaceFileAccess,
    resolveWorkspaceScheduleAccess,
    resolveWorkspaceSettingsHref,
} from "./endpoints.js";
import renderInPageError from "./error-view.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { isPageDeparture, isPageUnloading, navigateTo, onPageResume, onPageSuspend } from "./page-lifetime.js";
import { syncRolePreviewChrome } from "./role-preview.js";
import { mountWorkspaceFilesPanel } from "./workspace-files.js";
import { subscribeWorkspaceNotifications } from "./workspace-notifications.js";
import {
    isRecord,
    parseWorkspaceList,
    populateHeaderWorkspaceSelect,
    syncHeaderModeNav,
    wireHeaderWorkspaceSelect,
} from "./workspace-records.js";

/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */

/**
 * {§web-workspace-files} Mount the collaborative project-files browser and live editor at `GET /files/<workspace>`.
 * @param {HTMLElement} main
 */
export default async function observeWorkspaceFilesPage(main) {
    const rawSection = $(main, "#workspace-files");
    const rawOutlet = rawSection ? $(rawSection, "[data-files-panel-outlet]") : null;
    if (!(rawSection instanceof HTMLElement) || !(rawOutlet instanceof HTMLElement)) {
        throw new Error("Workspace files shell is incomplete.");
    }
    const section = rawSection;
    const outlet = rawOutlet;

    let pageLifetime = new AbortController();
    const offSuspend = onPageSuspend((persisted) => {
        if (!persisted) {
            pageLifetime.abort();
        }
    });

    const queryParams = new URLSearchParams(location.search);
    const initialFile = (queryParams.get("file") ?? main.dataset.initialFile ?? "").trim();
    let currentWorkspaceName = main.dataset.requestedWorkspace ?? "";
    let workspaceId = 0;
    /** @type {boolean} */
    let hasProjectRoot = false;
    /** @type {import("./endpoints.js").FileAccessLevel} */
    let fileAccess = "write";
    let canManageRules = false;
    /** @type {WorkspaceSummary[]} */
    let cachedWorkspaces = [];
    /** @type {WorkspaceSummary | null} */
    let currentWorkspace = null;
    let busy = false;
    /** @type {string | null} */
    let activeFilePath = initialFile || null;

    the(section, "ws-settings-loading", "true");

    /**
     * @param {boolean} nextBusy
     * @param {string} [message]
     * @param {string} [recovery]
     * @param {"idle" | "info" | "success" | "warning" | "error"} [level]
     */
    function setFeedback(nextBusy, message = "", recovery = "", level) {
        busy = nextBusy;
        const hasText = message.length > 0 || recovery.length > 0;
        const resolvedLevel = level ?? (!hasText ? "idle" : "info");
        const effectiveLevel = hasText ? resolvedLevel : "idle";
        the(section, {
            "ws-settings-loading": nextBusy ? "true" : null,
            "ws-settings-busy": nextBusy,
            "ws-settings-message": message,
            "ws-settings-recovery": recovery,
        });
        const feedbackBox = $(section, "[data-settings-feedback]");
        if (feedbackBox instanceof HTMLElement) {
            feedbackBox.dataset.feedbackLevel = effectiveLevel;
            feedbackBox.hidden = effectiveLevel === "idle";
            const urgent = effectiveLevel === "error" || effectiveLevel === "warning";
            feedbackBox.setAttribute("role", urgent ? "alert" : "status");
            feedbackBox.setAttribute("aria-live", urgent ? "assertive" : "polite");
        }
    }

    on(section, "click", "[data-feedback-dismiss]", () => {
        if (!busy) setFeedback(false, "", "", "idle");
    });

    /**
     * @param {string} kind
     * @param {Record<string, unknown>} [params]
     * @param {{ requireSession?: boolean, signal?: AbortSignal }} [opts]
     */
    async function invoke(kind, params = {}, opts = {}) {
        const deadline = createDeadline([pageLifetime.signal, opts.signal]);
        try {
            deadline.signal.throwIfAborted();
            return await managementAction(kind, params, "", deadline.signal, { workspaceId });
        } finally {
            deadline.cleanup();
        }
    }

    /** @param {(signal: AbortSignal) => Promise<string>} work */
    async function runMutation(work) {
        if (busy) return;
        let settled = false;
        setFeedback(true, "Running…", "", "info");
        try {
            pageLifetime.signal.throwIfAborted();
            const summary = await work(pageLifetime.signal);
            pageLifetime.signal.throwIfAborted();
            setFeedback(false, summary, "", "success");
            settled = true;
        } catch (error) {
            if (isPageDeparture(error)) {
                setFeedback(false, "", "", "idle");
                settled = true;
                return;
            }
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, pageLifetime.signal.aborted ? "Response not confirmed." : message, recovery, "error");
            settled = true;
        } finally {
            if (!settled) {
                setFeedback(false, "", "", "idle");
            }
        }
    }

    const header = $("header");
    const headerWsSelect = $("header select[data-header-workspace-select]");
    /** @type {() => boolean} */
    let confirmWorkspaceSwitch = () => true;
    let offWsSelect = () => {};
    if (header instanceof HTMLElement && headerWsSelect instanceof HTMLSelectElement) {
        offWsSelect = wireHeaderWorkspaceSelect(header, {
            getCurrentWorkspaceName: () => currentWorkspaceName,
            confirmDiscard: () => confirmWorkspaceSwitch(),
            getWorkspaces: () => cachedWorkspaces,
            surface: "files",
            navigate: navigateTo,
        });
    }

    function syncHeaderChrome() {
        const searchNav = $('header a[data-nav="search"]');
        if (searchNav instanceof HTMLElement) {
            searchNav.hidden = !hasAnySearchPolicy();
            if (!searchNav.hidden) {
                the(searchNav, { "search-path": searchPath({ workspace: currentWorkspaceName }) });
            }
        }
        if (headerWsSelect instanceof HTMLSelectElement) {
            const chatPolicy = hasAnyChatPolicy();
            if (!chatPolicy) {
                const accessibleRooted = cachedWorkspaces.filter(
                    (ws) => ws.archivedAt === null
                        && (ws.projectLabel ?? ws.projectRoot) !== null
                        && filesPath(ws.name) !== null
                        && resolveWorkspaceFileAccess(ws) !== "none",
                );
                headerWsSelect.hidden = accessibleRooted.length <= 1;
                if (!headerWsSelect.hidden) {
                    populateHeaderWorkspaceSelect(headerWsSelect, accessibleRooted, {
                        currentWorkspaceName,
                        filesOnly: true,
                    });
                }
            } else {
                headerWsSelect.hidden = false;
                populateHeaderWorkspaceSelect(headerWsSelect, cachedWorkspaces, { currentWorkspaceName });
            }
        }
        const chatHref = currentWorkspace !== null && resolveWorkspaceChatAccess(currentWorkspace)
            ? directoryPath({ kind: "workspace", workspace: currentWorkspaceName })
            : null;
        const wsFilesHref = filesPath(currentWorkspaceName);
        const settingsHref = resolveWorkspaceSettingsHref(currentWorkspace);
        syncHeaderModeNav({
            activeSurface: "files",
            chatHref,
            filesHref: wsFilesHref,
            settingsHref,
        });
        syncRolePreviewChrome({
            workspaceName: currentWorkspaceName,
            workspaceId,
            hasProjectRoot,
            sessionName: null,
        });
        the("page-title", formatPageTitle(`${currentWorkspaceName} · Files`));
        const srHeading = $(section, "#workspace-files-title");
        if (srHeading instanceof HTMLElement) {
            srHeading.textContent = `${currentWorkspaceName} · Files`;
        }
    }

    if (!currentWorkspaceName || filesPath(currentWorkspaceName) === null) {
        renderInPageError(main, 404, "Workspace not found.");
        return;
    }

    try {
        const listedWorkspaces = parseWorkspaceList(
            await managementAction("workspace.list", { includeArchived: true }, "", pageLifetime.signal),
        );
        if (pageLifetime.signal.aborted) return;

        const matchedWorkspace = listedWorkspaces.find(({ name }) => name === currentWorkspaceName) ?? null;
        if (matchedWorkspace === null) {
            renderInPageError(main, 404, "Workspace not found.");
            return;
        }

        currentWorkspace = matchedWorkspace;
        cachedWorkspaces = listedWorkspaces;
        workspaceId = matchedWorkspace.id;
        currentWorkspaceName = matchedWorkspace.name;
        hasProjectRoot = (matchedWorkspace.projectLabel ?? matchedWorkspace.projectRoot) !== null;
        fileAccess = resolveWorkspaceFileAccess(matchedWorkspace);
        canManageRules = canManageWorkspaceMembers(matchedWorkspace);

        if (
            (hasProjectRoot && (fileAccess === "none" || daemonPolicy()?.projectRoot === "none"))
            || (!hasProjectRoot && !resolveWorkspaceChatAccess(matchedWorkspace) && resolveWorkspaceScheduleAccess(matchedWorkspace) === "none")
        ) {
            renderInPageError(
                main,
                403,
                "You do not have permission to access files in this workspace.",
                "Return Home to view your accessible workspaces.",
            );
            return;
        }

        main.dataset.workspaceId = String(workspaceId);
        main.dataset.workspaceName = currentWorkspaceName;
        main.dataset.hasProjectRoot = String(hasProjectRoot);
        main.dataset.live = "true";

        syncHeaderChrome();
    } catch (error) {
        if (
            pageLifetime.signal.aborted
            || isPageDeparture(error)
            || Reflect.get(Object(error), "oidcRedirecting") === true
        ) {
            return;
        }
        const { message, recovery, status: problemStatus } = await describeFailure(error);
        const status = problemStatus ?? (typeof Reflect.get(Object(error), "status") === "number"
            ? /** @type {number} */ (Reflect.get(Object(error), "status"))
            : null);
        renderInPageError(main, status, message, recovery);
        return;
    }

    const panelEl = $.clone(outlet, "#workspace-files-panel");
    if (!(panelEl instanceof HTMLElement)) {
        throw new Error("Workspace files panel template is missing.");
    }

    const filesController = mountWorkspaceFilesPanel(panelEl, {
        getContext: () => ({
            workspaceId,
            workspaceName: currentWorkspaceName,
            sessionName: null,
            hasProjectRoot,
            fileAccess,
            canManageRules,
            signal: pageLifetime.signal,
        }),
        invoke,
        runMutation,
        setFeedback,
        initialFile,
        onFileChange(nextFile) {
            activeFilePath = nextFile;
            const nextUrl = filesPath(currentWorkspaceName, { file: nextFile });
            if (nextUrl !== null && typeof history === "object") {
                history.replaceState(null, "", nextUrl);
            }
        },
    });
    confirmWorkspaceSwitch = () => filesController.confirmDiscardIfDirty();

    try {
        await filesController.load(true);
    } finally {
        if (!busy) {
            the(section, "ws-settings-loading", null);
        }
    }
    if (pageLifetime.signal.aborted) return;

    const notifications = subscribeWorkspaceNotifications({
        workspaceId,
        onNotification(raw) {
            if (isPageUnloading() || !isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.data)) return;
            const event = raw.type;
    const { data } = raw;
            const notifWsId = typeof raw.workspaceid === "number" ? raw.workspaceid : null;
            if (event === "xyz.plurnk.workspace.renamed") {
                const id = typeof data.id === "number" ? data.id : notifWsId;
                const name = typeof data.name === "string" ? data.name : null;
                if (id === workspaceId && name !== null && name !== currentWorkspaceName) {
                    currentWorkspaceName = name;
                    main.dataset.workspaceName = name;
                    cachedWorkspaces = cachedWorkspaces.map((ws) => (ws.id === workspaceId ? { ...ws, name } : ws));
                    if (currentWorkspace !== null) currentWorkspace = { ...currentWorkspace, name };
                    syncHeaderChrome();
                    const nextUrl = filesPath(name, { file: activeFilePath });
                    if (nextUrl !== null && typeof history === "object") {
                        history.replaceState(null, "", nextUrl);
                    }
                }
                return;
            }
            if (event === "xyz.plurnk.workspace.deleted") {
                const deletedId = typeof data.id === "number" ? data.id : notifWsId;
                if (deletedId === workspaceId) {
                    navigateTo("/");
                }
                return;
            }
            if (event === "xyz.plurnk.notifications.resync" || (event === "xyz.plurnk.notifications.snapshot" && typeof data.reason === "string" && data.reason !== "initial")) {
                void filesController.load(false);
                return;
            }
            if (notifWsId !== workspaceId) return;
            if (event === "xyz.plurnk.workspace.file-changed") {
                filesController.handleFileChanged(data);
            } else if (event === "xyz.plurnk.functionality.changed" && data.family === "members") {
                void filesController.load(false);
            }
        },
    });

    const offResume = onPageResume(() => {
        if (pageLifetime.signal.aborted) {
            pageLifetime = new AbortController();
        }
        void filesController.load(false);
    });

    on.target(pageLifetime.signal, "abort", () => {
        offSuspend();
        offResume();
        offWsSelect();
        filesController.dispose();
        notifications.unsubscribe();
    });
}
