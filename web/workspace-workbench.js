import { $, $$, on, the } from "on_the_money";
import { directoryPath, parseDirectory, parseSessionHash, searchPath, settingsPath } from "../src/directory-addresses.js";
import card, { nameCard } from "./card.js";
import { daemonPolicy, formatPageTitle, isFilesOnlyPolicy, resolveWorkspaceFileAccess } from "./endpoints.js";
import renderInPageError from "./error-view.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { hasActiveOidcGrant, onOidcGrantChange } from "./oidc.js";
import { isPageDeparture, navigateTo, onPageSuspend } from "./page-lifetime.js";
import { subscribeWorkspaceNotifications } from "./workspace-notifications.js";
import {
    parseWorkspaceList,
    populateHeaderWorkspaceSelect,
    wireHeaderWorkspaceSelect,
} from "./workspace-records.js";
import { createWorkspaceSettingsController, dispatchSettingsNotification } from "./workspace-settings.js";
import {
    applyWorkbenchNotification,
    computeOrderedUnarchived,
    loadWorkbenchSessionsFromAcp,
    selectInitialWorkbenchSession,
} from "./workspace-workbench-state.js";
import { createWorkbenchTabs } from "./workspace-workbench-ui.js";

/** @typedef {import("./workspace-workbench-state.js").WorkbenchSession} WorkbenchSession */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */

/**
 * @typedef {{
 *   deactivate(): void,
 *   activate(): void,
 *   dispose(): void,
 * }} PaneController
 */

/**
 * @typedef {{
 *   readonly sessionName: string,
 *   readonly main: HTMLElement,
 *   readonly footer: HTMLElement,
 *   readonly controller: PaneController,
 * }} PaneEntry
 */

/**
 * {§web-directory-documents} {§web-workspace-tabs} {§web-workspace-folder}
 * Unified browser-style session tab strip, mobile session dropdown, `#<session>` hash routing, and resident WebSocket `/acp` panes.
 * @param {HTMLElement} tabs
 */
export default async function observeWorkspaceWorkbench(tabs) {
    const rawTabsList = $(tabs, ":scope > ul");
    const initialMain = $("#main");
    if (!(rawTabsList instanceof HTMLUListElement) || !(initialMain instanceof HTMLElement)) {
        throw new Error("Workspace workbench shell is incomplete.");
    }
    const tabsList = rawTabsList;
    const rootMain = initialMain;

    for (const dialog of $$(initialMain, ":scope > dialog")) {
        document.body.append(dialog);
    }

    const pageLifetime = new AbortController();
    const offSuspend = onPageSuspend((persisted) => {
        if (!persisted) {
            pageLifetime.abort();
        }
    });
    on.target(pageLifetime.signal, "abort", offSuspend);

    let workspaceId = 0;
    let currentWorkspaceName = initialMain.dataset.requestedWorkspace
        ?? tabs.dataset.workspaceName
        ?? "";

    /** @type {Set<string>} */
    const knownWorkspaceNames = new Set(currentWorkspaceName ? [currentWorkspaceName] : []);
    /** @type {Set<string>} */
    const suggestionWorkspaces = new Set(currentWorkspaceName ? [currentWorkspaceName] : []);
    /** @type {WorkspaceSummary[]} */
    let cachedWorkspaces = [];
    /** @type {() => boolean} */
    let confirmWorkspaceSwitch = () => true;

    /** @type {boolean | null} */
    let hasProjectRoot = null;
    /** @type {import("./endpoints.js").FileAccessLevel} */
    let workspaceFileAccess = "write";
    /** @type {string | null} */
    let projectLabel = $(initialMain, "#session-folder")?.getAttribute("data-project-label") || null;
    if (projectLabel !== null && projectLabel !== "") hasProjectRoot = true;

    const serverSessionName = $("#session-status")?.getAttribute("data-session-name")
        ?? initialMain.dataset.sessionName
        ?? null;
    /** @type {string | null} */
    let selectedSessionName = serverSessionName;

    /** @type {Map<number, WorkbenchSession>} */
    const sessionsById = new Map();

    const header = $("header");
    const headerWsSelect = $("header select[data-header-workspace-select]");
    if (header instanceof HTMLElement && headerWsSelect instanceof HTMLSelectElement) {
        const offWsSelect = wireHeaderWorkspaceSelect(header, {
            getCurrentWorkspaceName: () => currentWorkspaceName,
            confirmDiscard: () => confirmWorkspaceSwitch(),
            navigate: navigateTo,
        });
        on.target(pageLifetime.signal, "abort", offWsSelect);
    }

    function syncHeaderControls() {
        const searchHref = searchPath({ workspace: currentWorkspaceName, session: selectedSessionName });
        const policy = daemonPolicy();
        const membersAllowed = policy?.projectRoot !== "none"
            && (!Array.isArray(policy?.families) || policy.families.includes("members"));
        const defaultWorkspaceSection = hasProjectRoot === true && membersAllowed ? "members" : "workspaces";
        const settingsHref = settingsPath(defaultWorkspaceSection, {
            workspace: currentWorkspaceName,
            session: selectedSessionName,
        }) ?? `/settings/${defaultWorkspaceSection}`;
        const newSessionHref = settingsPath("sessions", {
            workspace: currentWorkspaceName,
            extra: { new: "1" },
        }) ?? "/settings/sessions?new=1";

        const searchNav = $('header a[data-nav="search"]');
        if (searchNav) {
            the(searchNav, { "search-path": searchHref });
        }
        const settingsNav = $('header a[data-nav="settings"]');
        if (settingsNav) {
            the(settingsNav, { "settings-path": settingsHref });
        }
        if (headerWsSelect instanceof HTMLSelectElement && cachedWorkspaces.length > 0 && !isFilesOnlyPolicy()) {
            populateHeaderWorkspaceSelect(headerWsSelect, cachedWorkspaces, { currentWorkspaceName });
        }
        the(tabs, "new-session-path", newSessionHref);
        const emptyCard = $("#workspace-empty");
        if (emptyCard instanceof HTMLElement) {
            the(emptyCard, "new-session-path", newSessionHref);
        }

        const folderLabel = projectLabel !== null && projectLabel !== currentWorkspaceName ? projectLabel : "";
        const currentFolderEl = $("#main #session-folder");
        if (currentFolderEl instanceof HTMLElement) {
            currentFolderEl.dataset.projectLabel = folderLabel;
            the(currentFolderEl, "project-label", folderLabel);
        }
        if (selectedSessionName !== null) {
            the("page-title", formatPageTitle(`${currentWorkspaceName}#${selectedSessionName}`));
            for (const el of $$('[data-text="active-session-name"]')) {
                if (el.textContent !== selectedSessionName) el.textContent = selectedSessionName;
            }
            for (const input of $$('input[name="session"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-inline-unarchive]")) {
                    input.value = selectedSessionName;
                }
            }
        } else {
            the("page-title", formatPageTitle(currentWorkspaceName));
        }
        for (const input of $$('input[name="workspace"]')) {
            if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-inline-unarchive]")) {
                input.value = currentWorkspaceName;
            }
        }
    }

    /** @type {Map<string, PaneEntry>} */
    const panesBySession = new Map();
    /** @type {PaneEntry | null} */
    let activePane = null;

    const offGrantChange = onOidcGrantChange(() => {
        if (hasActiveOidcGrant()) return;
        for (const [sessionName, pane] of panesBySession) {
            if (pane !== activePane) {
                pane.controller.dispose();
                panesBySession.delete(sessionName);
            }
        }
    });
    on.target(pageLifetime.signal, "abort", offGrantChange);

    /** @param {string} targetPath */
    function navigateHref(targetPath) {
        if (targetPath.startsWith("#")) {
            const targetSession = parseSessionHash(targetPath);
            if (targetSession) {
                void selectSession(targetSession, { updateHistory: "push" });
            }
            return;
        }
        const dir = parseDirectory(targetPath);
        if (dir && dir.kind === "session" && (dir.workspace === currentWorkspaceName || knownWorkspaceNames.has(dir.workspace))) {
            if (dir.workspace !== currentWorkspaceName) {
                currentWorkspaceName = dir.workspace;
                knownWorkspaceNames.add(dir.workspace);
            }
            const nextUrl = directoryPath({ kind: "session", workspace: currentWorkspaceName, session: dir.session });
            if (nextUrl && location.pathname !== nextUrl.split("#", 1)[0]) {
                history.replaceState(null, "", nextUrl);
            }
            void selectSession(dir.session, { updateHistory: "push" });
            return;
        }
        pageLifetime.abort();
        for (const pane of panesBySession.values()) {
            pane.controller.dispose();
        }
        panesBySession.clear();
        activePane = null;
        navigateTo(targetPath);
    }

    on(document.body, "click", "#session-conversation a[href]", (event, link) => {
        if (isFilesOnlyPolicy()) return;
        if (!(link instanceof HTMLAnchorElement)) return;
        if (event instanceof MouseEvent && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        const rawHref = link.getAttribute("href") ?? "";
        if (!rawHref.startsWith("file:///")) return;
        const rel = decodeURIComponent(rawHref.replace(/^file:\/\/\//u, "").split(/[?#]/u, 1)[0]).replace(/^\/+/u, "");
        if (!rel) return;
        const target = settingsPath("members", { workspace: currentWorkspaceName, extra: { file: rel } });
        if (target === null) return;
        event.preventDefault();
        navigateHref(target);
    });

    /** @param {string} title @param {string} detail */
    function showWorkbenchError(title, detail) {
        const diagList = activePane ? $(activePane.main, "#session-diagnostics > ul") : $("#main #session-diagnostics > ul");
        if (!(diagList instanceof HTMLUListElement)) return;
        const row = $.clone(diagList, "#session-diagnostic");
        the(row, {
            "diagnostic-level": "error",
            "diagnostic-type": "problem",
            "diagnostic-label": `Error · ${title}`,
        });
        const { header, body } = card(row, Boolean(detail));
        $.clone(header, "#operation-header").textContent = title;
        if (body && detail) $.clone(body, "#conversation-literal").textContent = detail;
        nameCard(header);
    }

    function showEmptyWorkspace() {
        selectedSessionName = null;
        if (activePane) {
            activePane.controller.dispose();
            panesBySession.delete(activePane.sessionName);
            activePane.main.remove();
            activePane.footer.remove();
            activePane = null;
        } else {
            $("#session-status")?.remove();
        }
        const existingMain = $("#main");
        /** @type {HTMLElement} */
        let hostMain;
        if (existingMain instanceof HTMLElement) {
            hostMain = existingMain;
        } else {
            const cloned = $.clone(tabs, "#workspace-session-main", { position: "beforebegin" });
            hostMain = cloned instanceof HTMLElement ? cloned : rootMain;
        }
        hostMain.replaceChildren();
        hostMain.dataset.page = "workspace";
        delete hostMain.dataset.sessionName;
        const wsPath = directoryPath({ kind: "workspace", workspace: currentWorkspaceName });
        if (wsPath !== null) {
            const nextEmptyUrl = `${wsPath}${location.search}`;
            if (`${location.pathname}${location.search}${location.hash}` !== nextEmptyUrl) {
                history.replaceState(null, "", nextEmptyUrl);
            }
        }
        syncHeaderControls();
        workbenchUi.reconcileTabs();
        const emptyCard = $.clone(hostMain, "#workspace-empty-card");
        if (emptyCard instanceof HTMLElement) {
            the(emptyCard, "new-session-path", workbenchUi.newSessionHref());
        }
        const startBtn = $(emptyCard, "[data-workspace-empty-new]");
        if (startBtn instanceof HTMLElement && tabs.dataset.workspaceArchived === "true") {
            startBtn.remove();
        }
    }

    /** @param {string} targetSession @param {HTMLButtonElement} button */
    async function archiveSessionTab(targetSession, button) {
        if (workspaceId <= 0) return;
        const beforeOrder = computeOrderedUnarchived(sessionsById);
        const priorIndex = beforeOrder.findIndex(({ name }) => name === targetSession);
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        try {
            await managementAction(
                "session/archive",
                {},
                `${workspaceId}#${targetSession}`,
                pageLifetime.signal,
                { workspaceId },
            );
            if (pageLifetime.signal.aborted) return;
            for (const [id, entry] of sessionsById) {
                if (entry.name === targetSession) {
                    sessionsById.set(id, { ...entry, archived: true });
                }
            }
            const cached = panesBySession.get(targetSession);
            if (targetSession === selectedSessionName) {
                const remaining = computeOrderedUnarchived(sessionsById);
                if (cached) {
                    cached.controller.dispose();
                    panesBySession.delete(targetSession);
                    cached.main.remove();
                    cached.footer.remove();
                    if (activePane === cached) activePane = null;
                }
                const next = remaining.length > 0
                    ? remaining[Math.min(Math.max(0, priorIndex), remaining.length - 1)]
                    : undefined;
                if (next !== undefined) {
                    await selectSession(next.name, { updateHistory: "replace" });
                } else {
                    showEmptyWorkspace();
                }
            } else {
                if (cached) {
                    cached.controller.dispose();
                    panesBySession.delete(targetSession);
                }
                workbenchUi.reconcileTabs();
            }
        } catch (error) {
            if (pageLifetime.signal.aborted || isPageDeparture(error)) return;
            const { message, recovery } = await describeFailure(error);
            showWorkbenchError(`Could not archive #${targetSession}`, [message, recovery].filter(Boolean).join("\n\n"));
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                button.removeAttribute("aria-busy");
            }
        }
    }

    const workbenchUi = createWorkbenchTabs({
        tabs,
        tabsList,
        sessionsById,
        getWorkspaceId: () => workspaceId,
        getWorkspaceName: () => currentWorkspaceName,
        getSelectedSessionName: () => selectedSessionName,
        onSyncHeaderControls: syncHeaderControls,
        onSelectSession: (target, options) => selectSession(target, options),
        onArchiveSession: (target, button) => archiveSessionTab(target, button),
        onNewSession: (url) => { navigateHref(url); },
    });

    on(document.body, "click", 'a[data-workspace-route="session"], main a[data-session-name], #session-descendants a', (event, link) => {
        if (!(link instanceof HTMLAnchorElement)) return;
        if (event instanceof MouseEvent && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        const rawHref = link.getAttribute("href") ?? "";
        if (link.closest("#workspace-tabs") && link.dataset.tabSession === selectedSessionName) {
            return;
        }
        if (rawHref.startsWith("#")) {
            const target = link.dataset.tabSession ?? parseSessionHash(rawHref);
            if (target) {
                event.preventDefault();
                const openDialog = link.closest("dialog");
                if (openDialog instanceof HTMLDialogElement && openDialog.open) openDialog.close();
                void selectSession(target, { updateHistory: "push" });
            }
            return;
        }
        const dir = parseDirectory(rawHref);
        if (dir && dir.kind === "session" && knownWorkspaceNames.has(dir.workspace)) {
            event.preventDefault();
            const openDialog = link.closest("dialog");
            if (openDialog instanceof HTMLDialogElement && openDialog.open) openDialog.close();
            void selectSession(dir.session, { updateHistory: "push" });
        }
    });

    /** @type {Promise<typeof import("./session.js")["default"]> | null} */
    let observeSessionPromise = null;
    const getObserveSession = () => {
        observeSessionPromise ??= import("./session.js").then((mod) => mod.default);
        return observeSessionPromise;
    };

    function scrollActiveTabIntoView() {
        const currentTab = $(tabsList, 'a[aria-current="true"]');
        currentTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    const getWorkbenchSnapshot = () => ({
        workspaces: [...suggestionWorkspaces],
        sessions: computeOrderedUnarchived(sessionsById).map(({ name }) => name),
        projectRoot: hasProjectRoot === true ? (projectLabel ?? currentWorkspaceName) : null,
    });

    /** @param {string} name */
    function applyWorkspaceRename(name) {
        if (!name || name === currentWorkspaceName) return;
        suggestionWorkspaces.delete(currentWorkspaceName);
        currentWorkspaceName = name;
        tabs.dataset.workspaceName = name;
        knownWorkspaceNames.add(name);
        if (tabs.dataset.workspaceArchived !== "true") {
            suggestionWorkspaces.add(name);
        }
        cachedWorkspaces = cachedWorkspaces.map((ws) => (ws.id === workspaceId ? { ...ws, name } : ws));
        for (const pane of panesBySession.values()) {
            const nextSessionPath = directoryPath({ kind: "session", workspace: name, session: pane.sessionName })
                ?? `/~/${encodeURIComponent(name)}#${encodeURIComponent(pane.sessionName)}`;
            const connEl = $(pane.main, "#session-connection");
            if (connEl) {
                the(connEl, { "session-path": nextSessionPath });
            }
            the(pane.footer, {
                "session-settings-path": settingsPath("sessions", { workspace: name, session: pane.sessionName }) ?? nextSessionPath,
                "models-settings-path": settingsPath("models", { workspace: name, session: pane.sessionName }) ?? "/settings/models",
            });
        }
        const nextDir = selectedSessionName !== null
            ? directoryPath({ kind: "session", workspace: name, session: selectedSessionName })
            : directoryPath({ kind: "workspace", workspace: name });
        if (nextDir !== null && typeof history === "object") {
            const hashIdx = nextDir.indexOf("#");
            const nextPath = hashIdx >= 0 ? nextDir.slice(0, hashIdx) : nextDir;
            const nextHash = hashIdx >= 0 ? nextDir.slice(hashIdx) : "";
            history.replaceState(null, "", `${nextPath}${location.search}${nextHash}`);
        }
        workbenchUi.reconcileTabs();
    }

    /** @param {string} sessionName @returns {Promise<PaneEntry>} */
    async function createSessionPane(sessionName) {
        const observeSession = await getObserveSession();
        const folderLabel = projectLabel !== null && projectLabel !== currentWorkspaceName ? projectLabel : "";
        const sessionPath = directoryPath({ kind: "session", workspace: currentWorkspaceName, session: sessionName })
            ?? `/~/${encodeURIComponent(currentWorkspaceName)}#${encodeURIComponent(sessionName)}`;

        const nextMain = /** @type {HTMLElement} */ ($.clone(tabs, "#workspace-session-main", { position: "beforebegin" }));
        nextMain.dataset.sessionName = sessionName;
        const folderEl = $(nextMain, "#session-folder");
        if (folderEl instanceof HTMLElement) {
            folderEl.dataset.projectLabel = folderLabel;
            the(folderEl, "project-label", folderLabel);
        }
        const connEl = $(nextMain, "#session-connection");
        if (connEl) {
            the(connEl, { "session-path": sessionPath });
        }

        const nextFooter = /** @type {HTMLElement} */ ($.clone(nextMain, "#workspace-session-footer", { position: "afterend" }));
        nextFooter.dataset.workspaceId = String(workspaceId);
        nextFooter.dataset.sessionId = `${workspaceId}#${sessionName}`;
        nextFooter.dataset.sessionName = sessionName;
        the(nextFooter, {
            "session-name": sessionName,
            "session-settings-path": settingsPath("sessions", { workspace: currentWorkspaceName, session: sessionName }) ?? sessionPath,
            "models-settings-path": settingsPath("models", { workspace: currentWorkspaceName, session: sessionName }) ?? "/settings/models",
        });

        const controller = observeSession(nextFooter, {
            main: nextMain,
            transport: "ws",
            onNavigate: navigateHref,
            onWorkspaceRenamed: applyWorkspaceRename,
            getWorkbenchSnapshot,
        });
        const entry = {
            sessionName,
            main: nextMain,
            footer: nextFooter,
            controller,
        };
        panesBySession.set(sessionName, entry);
        return entry;
    }

    let selectSeq = 0;

    /**
     * @param {string} sessionName
     * @param {{ updateHistory: "push" | "replace" | "none" }} options
     */
    async function selectSession(sessionName, { updateHistory }) {
        const seq = ++selectSeq;
        selectedSessionName = sessionName;

        const targetHash = `#${encodeURIComponent(sessionName)}`;
        if (updateHistory === "push" && location.hash !== targetHash) {
            history.pushState(null, "", `${location.pathname}${location.search}${targetHash}`);
        } else if (updateHistory === "replace" && location.hash !== targetHash) {
            history.replaceState(null, "", `${location.pathname}${location.search}${targetHash}`);
        }
        workbenchUi.reconcileTabs();
        scrollActiveTabIntoView();

        const cached = panesBySession.get(sessionName);
        if (cached) {
            if (activePane !== cached) {
                if (activePane) {
                    activePane.controller.deactivate();
                    activePane.main.remove();
                    activePane.footer.remove();
                } else {
                    $("#main")?.remove();
                    $("#session-status")?.remove();
                }
                tabs.insertAdjacentElement("beforebegin", cached.main);
                cached.main.insertAdjacentElement("afterend", cached.footer);
                activePane = cached;
                cached.controller.activate();
            }
            return;
        }

        if (activePane) {
            activePane.controller.deactivate();
            activePane.main.remove();
            activePane.footer.remove();
            activePane = null;
        } else {
            $("#main")?.remove();
            $("#session-status")?.remove();
        }

        const created = await createSessionPane(sessionName);
        if (seq !== selectSeq) {
            if (created !== activePane) {
                created.controller.deactivate();
                created.main.remove();
                created.footer.remove();
            }
            return;
        }
        activePane = created;
        created.controller.activate();
        workbenchUi.reconcileTabs();
        scrollActiveTabIntoView();
    }

    on.target(window, "hashchange", () => {
        if (isFilesOnlyPolicy()) return;
        const hashSession = parseSessionHash(location.hash);
        if (hashSession !== null && hashSession !== selectedSessionName) {
            if (!Array.from(sessionsById.values()).some(({ name }) => name === hashSession)) {
                const currentMain = $("#main");
                if (currentMain instanceof HTMLElement) {
                    for (const pane of panesBySession.values()) pane.controller.dispose();
                    panesBySession.clear();
                    activePane = null;
                    renderInPageError(currentMain, 404, "Workspace or session not found.");
                }
                return;
            }
            void selectSession(hashSession, { updateHistory: "none" });
        }
    });

    try {
        const listedWorkspaces = parseWorkspaceList(
            await managementAction("workspace.list", { includeArchived: true }, "", pageLifetime.signal),
        );
        if (pageLifetime.signal.aborted) return;

        for (const ws of listedWorkspaces) {
            if (ws.archivedAt === null) suggestionWorkspaces.add(ws.name);
        }

        const matchedWorkspace = listedWorkspaces.find(({ name }) => name === currentWorkspaceName);
        if (!matchedWorkspace) {
            renderInPageError(initialMain, 404, "Workspace or session not found.");
            return;
        }

        workspaceId = matchedWorkspace.id;
        currentWorkspaceName = matchedWorkspace.name;
        knownWorkspaceNames.add(currentWorkspaceName);
        cachedWorkspaces = listedWorkspaces;
        hasProjectRoot = (matchedWorkspace.projectLabel ?? matchedWorkspace.projectRoot) !== null;
        projectLabel = matchedWorkspace.projectLabel;
        workspaceFileAccess = resolveWorkspaceFileAccess(matchedWorkspace);

        tabs.dataset.workspaceId = String(workspaceId);
        tabs.dataset.workspaceName = currentWorkspaceName;
        tabs.dataset.live = "true";
        if (matchedWorkspace.archivedAt !== null) {
            tabs.dataset.workspaceArchived = "true";
        } else {
            delete tabs.dataset.workspaceArchived;
        }

        // {§web-workspace-files} {§web-directory-documents} Files-only principals present Files directly on `/~/<workspace>` without Search, Settings gear, session tabs, or composer.
        if (isFilesOnlyPolicy()) {
            if (workspaceFileAccess === "none" || daemonPolicy()?.projectRoot === "none") {
                renderInPageError(
                    initialMain,
                    403,
                    "You do not have permission to access files in this workspace.",
                    "Return Home to view your accessible workspaces.",
                );
                return;
            }
            let accessibleWorkspaces = listedWorkspaces.filter(
                (ws) => ws.archivedAt === null
                    && directoryPath({ kind: "workspace", workspace: ws.name }) !== null
                    && resolveWorkspaceFileAccess(ws) !== "none",
            );
            tabs.hidden = true;
            tabs.dataset.tabCount = "0";
            const searchNav = $('header a[data-nav="search"]');
            if (searchNav instanceof HTMLElement) searchNav.hidden = true;
            const settingsItem = $("header [data-header-settings]");
            if (settingsItem instanceof HTMLElement) settingsItem.hidden = true;

            const syncFilesOnlyHeaderSelect = () => {
                if (!(headerWsSelect instanceof HTMLSelectElement)) return;
                if (accessibleWorkspaces.length <= 1) {
                    headerWsSelect.hidden = true;
                    return;
                }
                headerWsSelect.hidden = false;
                populateHeaderWorkspaceSelect(headerWsSelect, accessibleWorkspaces, {
                    currentWorkspaceName,
                    filesOnly: true,
                });
            };
            syncFilesOnlyHeaderSelect();

            the("page-title", formatPageTitle(`${currentWorkspaceName} · Files`));
            initialMain.replaceChildren();
            const hostEl = $.clone(initialMain, "#files-only-workspace-host");
            if (!(hostEl instanceof HTMLElement)) {
                throw new Error("Files-only workspace host template is missing.");
            }
            the(hostEl, "ws-settings-loading", "true");

            const queryParams = new URLSearchParams(location.search);
            const initialFile = (queryParams.get("file") ?? "").trim();
            const controller = await createWorkspaceSettingsController(hostEl, () => ({
                workspaceId,
                workspaceName: currentWorkspaceName,
                sessionName: null,
                hasProjectRoot,
                fileAccess: workspaceFileAccess,
                signal: pageLifetime.signal,
            }), {
                activeSection: "members",
                initialFile,
                initialLoading: true,
                preloadedWorkspaces: accessibleWorkspaces,
                onFileChange(nextFile) {
                    const basePath = directoryPath({ kind: "workspace", workspace: currentWorkspaceName });
                    if (basePath === null || typeof history !== "object") return;
                    const nextUrl = nextFile ? `${basePath}?file=${encodeURIComponent(nextFile)}` : basePath;
                    history.replaceState(null, "", nextUrl);
                },
            });
            confirmWorkspaceSwitch = () => controller.canDiscardUnsavedChanges();
            if (pageLifetime.signal.aborted) return;
            controller.open();

            const filesNotifications = subscribeWorkspaceNotifications({
                workspaceId,
                onNotification(raw) {
                    dispatchSettingsNotification(raw, {
                        workspaceId,
                        controller,
                        onCurrentWorkspaceRenamed(name) {
                            currentWorkspaceName = name;
                            knownWorkspaceNames.add(name);
                            accessibleWorkspaces = accessibleWorkspaces.map((ws) => (ws.id === workspaceId ? { ...ws, name } : ws));
                            the("page-title", formatPageTitle(`${name} · Files`));
                            syncFilesOnlyHeaderSelect();
                            const nextPath = directoryPath({ kind: "workspace", workspace: name });
                            if (nextPath !== null && typeof history === "object") {
                                history.replaceState(null, "", `${nextPath}${location.search}`);
                            }
                        },
                        onCurrentWorkspaceDeleted() {
                            navigateHref("/");
                        },
                    });
                },
            });
            on.target(pageLifetime.signal, "abort", () => { filesNotifications.unsubscribe(); });
            return;
        }

        if (headerWsSelect instanceof HTMLSelectElement) {
            populateHeaderWorkspaceSelect(headerWsSelect, cachedWorkspaces, { currentWorkspaceName });
        }

        await loadWorkbenchSessionsFromAcp(currentWorkspaceName, pageLifetime.signal, sessionsById);
        if (pageLifetime.signal.aborted) return;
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
            : 502);
        renderInPageError(initialMain, status, message, recovery);
        return;
    }

    const initialHashSession = parseSessionHash(location.hash);
    const allModelSessions = [...sessionsById.values()];

    /** @type {WorkbenchSession | undefined} */
    let initialTarget;
    if (initialHashSession !== null) {
        initialTarget = allModelSessions.find(({ name }) => name === initialHashSession);
        if (!initialTarget) {
            renderInPageError(initialMain, 404, "Workspace or session not found.");
            return;
        }
    } else {
        initialTarget = selectInitialWorkbenchSession(allModelSessions, tabs.dataset.workspaceArchived === "true");
    }

    const notifications = subscribeWorkspaceNotifications({
        workspaceId,
        onNotification: (raw) => {
            applyWorkbenchNotification(raw, {
                workspaceId,
                sessionsById,
                onWorkspaceRenamed(name) {
                    applyWorkspaceRename(name);
                },
                onWorkspaceArchived(archived) {
                    if (archived) {
                        tabs.dataset.workspaceArchived = "true";
                        suggestionWorkspaces.delete(currentWorkspaceName);
                    } else {
                        delete tabs.dataset.workspaceArchived;
                        suggestionWorkspaces.add(currentWorkspaceName);
                    }
                    workbenchUi.reconcileTabs();
                },
                onWorkspaceDeleted() {
                    navigateHref("/settings/service");
                },
                onWorkspaceMetaFromSession(meta) {
                    let metaChanged = false;
                    if (typeof meta.projectRoot === "string") {
                        if (hasProjectRoot !== true) { hasProjectRoot = true; metaChanged = true; }
                    } else if (meta.projectRoot === null) {
                        if (hasProjectRoot !== false) { hasProjectRoot = false; metaChanged = true; }
                    }
                    if (typeof meta.projectLabel === "string") {
                        if (projectLabel !== meta.projectLabel) { projectLabel = meta.projectLabel; metaChanged = true; }
                    } else if (meta.projectLabel === null) {
                        if (projectLabel !== null) { projectLabel = null; metaChanged = true; }
                    }
                    if (typeof meta.workspaceName === "string" && meta.workspaceName !== currentWorkspaceName) {
                        applyWorkspaceRename(meta.workspaceName);
                        return;
                    }
                    if (metaChanged) {
                        syncHeaderControls();
                    }
                },
                onSessionArchived(_sid, existing) {
                    if (!existing) return;
                    const pane = panesBySession.get(existing.name);
                    if (pane && pane !== activePane) {
                        pane.controller.dispose();
                        panesBySession.delete(existing.name);
                    }
                },
                onSessionDeleted(_sid, existing) {
                    if (!existing) return;
                    const pane = panesBySession.get(existing.name);
                    if (pane) {
                        pane.controller.dispose();
                        panesBySession.delete(existing.name);
                        if (pane === activePane) {
                            pane.main.remove();
                            pane.footer.remove();
                            activePane = null;
                            const remaining = computeOrderedUnarchived(
                                new Map([...sessionsById].filter(([id]) => id !== existing.id)),
                            );
                            if (remaining.length > 0) {
                                void selectSession(remaining[0].name, { updateHistory: "replace" });
                            } else {
                                showEmptyWorkspace();
                            }
                        }
                    }
                },
                onReconcileTabs: () => workbenchUi.reconcileTabs(),
                onSyncHeaderControls: syncHeaderControls,
                onResync() {
                    void (async () => {
                        try {
                            const listed = parseWorkspaceList(
                                await managementAction("workspace.list", { includeArchived: true }, "", pageLifetime.signal),
                            );
                            if (pageLifetime.signal.aborted) return;
                            cachedWorkspaces = listed;
                            const matched = listed.find((ws) => ws.id === workspaceId);
                            if (matched && matched.name !== currentWorkspaceName) {
                                applyWorkspaceRename(matched.name);
                            }
                            await loadWorkbenchSessionsFromAcp(currentWorkspaceName, pageLifetime.signal, sessionsById);
                            if (!pageLifetime.signal.aborted) workbenchUi.reconcileTabs();
                        } catch {
                            // Ignore transient resync errors; passive reconnect will retry.
                        }
                    })();
                },
            });
        },
        onStateChange: (state) => {
            the(tabs, "notifications", state);
        },
    });
    on.target(pageLifetime.signal, "abort", () => { notifications.unsubscribe(); });

    if (!initialTarget) {
        showEmptyWorkspace();
        return;
    }

    await notifications.initialAuthSettled;
    if (pageLifetime.signal.aborted) return;

    await selectSession(initialTarget.name, {
        updateHistory: initialHashSession !== null ? "none" : "replace",
    });
}
