import { $, $$, on, the } from "on_the_money";
import { directoryPath, parseDirectory, parseSessionHash, scopeTargetHref, settingsPath } from "../src/directory-addresses.js";
import card, { nameCard } from "./card.js";
import { createCompanionPane, isCompanionViewportWide, parseCompanionQuery } from "./companion-pane.js";
import { daemonPolicy, formatPageTitle, isFilesOnlyPolicy, resolveWorkspaceFileAccess } from "./endpoints.js";
import renderInPageError from "./error-view.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { hasActiveOidcGrant, onOidcGrantChange } from "./oidc.js";
import { isPageDeparture, onPageSuspend } from "./page-lifetime.js";
import { subscribeWorkspaceNotifications } from "./workspace-notifications.js";
import { parseWorkspaceList, renderScopeBarDom } from "./workspace-records.js";
import { createWorkspaceSettingsController, dispatchSettingsNotification } from "./workspace-settings.js";
import {
    applyWorkbenchNotification,
    computeOrderedUnarchived,
    loadWorkbenchSessionsFromAcp,
    selectInitialWorkbenchSession,
} from "./workspace-workbench-state.js";
import { createWorkbenchTabs } from "./workspace-workbench-ui.js";

/** @typedef {import("./workspace-workbench-state.js").WorkbenchSession} WorkbenchSession */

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
 * Unified browser-style session tab strip, `#<session>` hash routing, and resident WebSocket `/acp` panes.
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

    /** @returns {{ icon: string, label: string }} */
    function readWorkspaceMarker() {
        const sessionMarker = $('#session-workspace > [role="img"]');
        if (sessionMarker) {
            return {
                icon: sessionMarker.textContent ?? "☁️",
                label: sessionMarker.getAttribute("aria-label") ?? "Folderless workspace",
            };
        }
        return { icon: "☁️", label: "Folderless workspace" };
    }

    let workspaceMarker = readWorkspaceMarker();
    /** @type {boolean | null} */
    let hasProjectRoot = workspaceMarker.icon === "🗂️" ? true : null;
    /** @type {import("./endpoints.js").FileAccessLevel} */
    let workspaceFileAccess = "write";
    /** @type {string | null} */
    let projectLabel = $(initialMain, "#session-folder")?.getAttribute("data-project-label")
        || (workspaceMarker.icon === "🗂️" ? currentWorkspaceName : null);
    if (projectLabel !== null && projectLabel !== "") hasProjectRoot = true;

    function recomputeWorkspaceMarker() {
        if (hasProjectRoot === true || (projectLabel !== null && projectLabel !== "")) {
            workspaceMarker = { icon: "🗂️", label: "Project workspace" };
        } else {
            workspaceMarker = { icon: "☁️", label: "Folderless workspace" };
        }
    }

    const serverSessionName = $("#session-status")?.getAttribute("data-session-name")
        ?? initialMain.dataset.sessionName
        ?? null;
    /** @type {string | null} */
    let selectedSessionName = serverSessionName;

    /** @type {Map<number, WorkbenchSession>} */
    const sessionsById = new Map();

    function syncHeaderPlace() {
        const workspacePath = directoryPath({ kind: "workspace", workspace: currentWorkspaceName });
        const searchHref = settingsPath("search", { workspace: currentWorkspaceName, session: selectedSessionName }) ?? "/settings/search";
        const workspacesHref = settingsPath("workspaces", { workspace: currentWorkspaceName }) ?? "/settings/workspaces";
        const sessionsHref = settingsPath("sessions", { workspace: currentWorkspaceName, session: selectedSessionName }) ?? "/settings/sessions";
        const newSessionHref = settingsPath("sessions", {
            workspace: currentWorkspaceName,
            extra: { new: "1" },
        }) ?? "/settings/sessions?new=1";

        const searchNav = $('header a[data-nav="search"]');
        if (searchNav) {
            the(searchNav, { "search-settings-path": searchHref });
        }
        const wsControl = $("#session-workspace");
        if (wsControl && workspacePath !== null) {
            the(wsControl, {
                "workspace-name": currentWorkspaceName,
                "workspace-path": workspacePath,
                "workspace-settings-path": workspacesHref,
                "workspace-icon": workspaceMarker.icon,
                "workspace-icon-label": workspaceMarker.label,
            });
        }
        const headerSession = $("#header-session");
        const headerCompanion = $("#header-companion");
        if (headerCompanion instanceof HTMLElement) {
            headerCompanion.hidden = currentWorkspaceName === "" || workspaceId <= 0;
        }
        if (selectedSessionName !== null) {
            const selectedEntry = [...sessionsById.values()].find(({ name }) => name === selectedSessionName);
            const sessionGlyph = selectedEntry?.kind === "fork" ? "🔱"
                : selectedEntry?.kind === "work" ? "🐜"
                    : "💬";
            if (headerSession instanceof HTMLElement) {
                headerSession.hidden = false;
                the(headerSession, {
                    "header-session-icon": sessionGlyph,
                    "header-session-name": selectedSessionName,
                    "header-session-settings-path": sessionsHref,
                });
            }
        } else if (headerSession instanceof HTMLElement) {
            headerSession.hidden = true;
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
                recomputeWorkspaceMarker();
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
        location.assign(targetPath);
    }

    const companion = createCompanionPane({
        tabs,
        getWorkspaceId: () => workspaceId,
        getWorkspaceName: () => currentWorkspaceName,
        getSelectedSessionName: () => selectedSessionName,
        getHasProjectRoot: () => hasProjectRoot,
        getFileAccess: () => workspaceFileAccess,
        onStateChange(open) {
            const toggleBtn = $("#header-companion");
            if (toggleBtn instanceof HTMLElement) {
                toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
            }
        },
        onNavigateWorkbenchSession(targetSession) {
            if (targetSession !== null) {
                void selectSession(targetSession, { updateHistory: "push" });
            } else {
                showEmptyWorkspace();
            }
        },
        signal: pageLifetime.signal,
    });

    // {§web-companion-pane} Single right-hand header toggle (`◫`) opens/closes the Companion Pane (Files on rooted workspaces, Workspace on folderless).
    on(document.body, "click", "[data-companion-toggle]", () => {
        if (isFilesOnlyPolicy() || !isCompanionViewportWide() || workspaceId <= 0) return;
        if (companion.isOpen()) {
            companion.close({ updateHistory: "push" });
            return;
        }
        const defaultSection = hasProjectRoot === false ? "workspaces" : "members";
        void companion.open(defaultSection, { updateHistory: "push" });
    });

    // {§web-companion-pane} On >= 64rem, scope links in header and composer model/effort links dock directly into `#companion-pane` with zero WS teardown.
    /** @param {string} selector @param {string} section */
    const dockOnWideClick = (selector, section) => {
        on(document.body, "click", selector, (event, link) => {
            if (isFilesOnlyPolicy()) return;
            if (!(link instanceof HTMLAnchorElement)) return;
            if (event instanceof MouseEvent && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
            if (!isCompanionViewportWide() || workspaceId <= 0) return;
            event.preventDefault();
            if (companion.activeSection() === section && companion.isOpen()) {
                companion.close({ updateHistory: "push" });
            } else {
                void companion.open(section, { updateHistory: "push" });
            }
        });
    };
    dockOnWideClick("a#session-workspace", "workspaces");
    dockOnWideClick("a#header-session", "sessions");
    dockOnWideClick("#session-status a#session-model, #session-status a#session-effort", "models");

    // {§web-companion-pane} Clicking a workspace file or companion deep link inside chat opens it in the docked pane on >= 64rem.
    on(document.body, "click", "#session-conversation a[href]", (event, link) => {
        if (isFilesOnlyPolicy()) return;
        if (!(link instanceof HTMLAnchorElement)) return;
        if (event instanceof MouseEvent && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        if (!isCompanionViewportWide() || workspaceId <= 0) return;
        const rawHref = link.getAttribute("href") ?? "";
        if (rawHref.startsWith("file:///")) {
            const rel = decodeURIComponent(rawHref.replace(/^file:\/\/\//u, "").split(/[?#]/u, 1)[0]).replace(/^\/+/u, "");
            if (!rel) return;
            event.preventDefault();
            void companion.open("members", { file: rel, updateHistory: "push" });
            return;
        }
        let targetUrl;
        try {
            targetUrl = new URL(link.href, location.origin);
        } catch {
            return;
        }
        if (targetUrl.origin !== location.origin) return;
        if (targetUrl.pathname === location.pathname) {
            const parsed = parseCompanionQuery(targetUrl.search);
            if (parsed !== null) {
                event.preventDefault();
                void companion.open(parsed.pane, { file: parsed.file, scope: parsed.scope, updateHistory: "push" });
            }
            return;
        }
        if (targetUrl.pathname === "/settings/members") {
            const targetWs = targetUrl.searchParams.get("workspace") ?? "";
            const targetFile = (targetUrl.searchParams.get("file") ?? "").trim();
            if (targetWs === currentWorkspaceName && targetFile !== "") {
                event.preventDefault();
                void companion.open("members", { file: targetFile, updateHistory: "push" });
            }
        }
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
        const headerSession = $("#header-session");
        if (headerSession instanceof HTMLElement) headerSession.hidden = true;
        syncHeaderPlace();
        companion.syncSession();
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
        onSyncHeaderPlace: syncHeaderPlace,
        onSelectSession: (target, options) => selectSession(target, options),
        onArchiveSession: (target, button) => archiveSessionTab(target, button),
    });

    on(document.body, "click", 'a[data-workspace-route="session"], main a[data-session-name], #session-descendants a', (event, link) => {
        if (!(link instanceof HTMLAnchorElement)) return;
        if (event instanceof MouseEvent && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
        const rawHref = link.getAttribute("href") ?? "";
        if (link.closest("#workspace-tabs") && link.dataset.tabSession === selectedSessionName) {
            if (isCompanionViewportWide()) {
                event.preventDefault();
                if (companion.activeSection() === "sessions" && companion.isOpen()) {
                    companion.close({ updateHistory: "push" });
                } else {
                    void companion.open("sessions", { updateHistory: "push" });
                }
            }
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
        companion.syncSession();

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
        hasProjectRoot = (matchedWorkspace.projectLabel ?? matchedWorkspace.projectRoot) !== null;
        projectLabel = matchedWorkspace.projectLabel;
        workspaceFileAccess = resolveWorkspaceFileAccess(matchedWorkspace);
        recomputeWorkspaceMarker();

        tabs.dataset.workspaceId = String(workspaceId);
        tabs.dataset.workspaceName = currentWorkspaceName;
        tabs.dataset.live = "true";
        if (matchedWorkspace.archivedAt !== null) {
            tabs.dataset.workspaceArchived = "true";
        } else {
            delete tabs.dataset.workspaceArchived;
        }

        // {§web-workspace-files} {§web-directory-documents} Files-only principals present Files directly on `/~/<workspace>` without session tabs or composer.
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
            const accessibleWorkspaces = listedWorkspaces.filter(
                (ws) => ws.archivedAt === null
                    && directoryPath({ kind: "workspace", workspace: ws.name }) !== null
                    && resolveWorkspaceFileAccess(ws) !== "none",
            );
            tabs.hidden = true;
            tabs.dataset.tabCount = "0";
            const headerSession = $("#header-session");
            if (headerSession instanceof HTMLElement) headerSession.hidden = true;
            const headerCompanion = $("#header-companion");
            if (headerCompanion instanceof HTMLElement) headerCompanion.hidden = true;
            const wsControl = $("#session-workspace");
            const currentWsPath = directoryPath({ kind: "workspace", workspace: currentWorkspaceName }) ?? "/";
            if (wsControl instanceof HTMLAnchorElement) {
                const headerHref = accessibleWorkspaces.length > 1 ? "/" : currentWsPath;
                the(wsControl, {
                    "workspace-name": currentWorkspaceName,
                    "workspace-path": currentWsPath,
                    "workspace-settings-path": headerHref,
                    "workspace-icon": workspaceMarker.icon,
                    "workspace-icon-label": workspaceMarker.label,
                });
                wsControl.setAttribute("aria-label", accessibleWorkspaces.length > 1 ? "All workspaces" : currentWorkspaceName);
                wsControl.title = accessibleWorkspaces.length > 1 ? "All workspaces" : currentWorkspaceName;
            }

            the("page-title", formatPageTitle(`${currentWorkspaceName} · Files`));
            initialMain.replaceChildren();
            const hostEl = $.clone(initialMain, "#files-only-workspace-host");
            if (!(hostEl instanceof HTMLElement)) {
                throw new Error("Files-only workspace host template is missing.");
            }
            the(hostEl, "ws-settings-loading", "true");
            const scopeBar = $(hostEl, "[data-service-scope-bar]");
            const syncFilesOnlyScopeBar = () => {
                if (!(scopeBar instanceof HTMLElement)) return;
                scopeBar.hidden = accessibleWorkspaces.length <= 1;
                if (accessibleWorkspaces.length > 1) {
                    renderScopeBarDom(hostEl, scopeBar, {
                        section: "members",
                        activeScope: "workspace",
                        workspaceName: currentWorkspaceName,
                        sessionName: null,
                        workspaceGlyph: workspaceMarker.icon,
                        showSessionOverride: false,
                        serviceAvailable: false,
                    });
                    const wsLink = $(scopeBar, 'a[data-scope-link="workspace"]');
                    if (wsLink instanceof HTMLAnchorElement) {
                        wsLink.href = directoryPath({ kind: "workspace", workspace: currentWorkspaceName }) ?? "/";
                    }
                }
            };
            syncFilesOnlyScopeBar();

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
                resolveWorkspaceHref: (wsName) => directoryPath({ kind: "workspace", workspace: wsName }),
                onFileChange(nextFile) {
                    const basePath = directoryPath({ kind: "workspace", workspace: currentWorkspaceName });
                    if (basePath === null || typeof history !== "object") return;
                    const nextUrl = nextFile ? `${basePath}?file=${encodeURIComponent(nextFile)}` : basePath;
                    history.replaceState(null, "", nextUrl);
                },
            });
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
                            the("page-title", formatPageTitle(`${name} · Files`));
                            syncFilesOnlyScopeBar();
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
            companion.notify(raw);
            applyWorkbenchNotification(raw, {
            workspaceId,
            sessionsById,
            onWorkspaceRenamed(name) {
                suggestionWorkspaces.delete(currentWorkspaceName);
                currentWorkspaceName = name;
                knownWorkspaceNames.add(name);
                suggestionWorkspaces.add(name);
                recomputeWorkspaceMarker();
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
                if (typeof meta.workspaceName === "string") {
                    currentWorkspaceName = meta.workspaceName;
                    knownWorkspaceNames.add(meta.workspaceName);
                }
                if (typeof meta.projectRoot === "string") hasProjectRoot = true;
                else if (meta.projectRoot === null) hasProjectRoot = false;
                if (typeof meta.projectLabel === "string") projectLabel = meta.projectLabel;
                else if (meta.projectLabel === null) projectLabel = null;
                recomputeWorkspaceMarker();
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
            onSyncHeaderPlace: syncHeaderPlace,
            onResync() {
                void (async () => {
                    try {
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

    // {§web-companion-pane} Restore `?pane=<section>[&file=<path>]` on reload / shared link (or redirect on narrow viewports).
    const initialCompanion = parseCompanionQuery(location.search);
    if (initialCompanion !== null && !pageLifetime.signal.aborted) {
        if (isCompanionViewportWide()) {
            void companion.open(initialCompanion.pane, {
                file: initialCompanion.file,
                scope: initialCompanion.scope,
                updateHistory: "none",
            });
        } else {
            const extra = initialCompanion.file ? { file: initialCompanion.file } : undefined;
            const fallback = initialCompanion.scope !== null
                ? scopeTargetHref(initialCompanion.scope, initialCompanion.pane, {
                    workspace: currentWorkspaceName,
                    session: selectedSessionName,
                    extra,
                })
                : settingsPath(initialCompanion.pane, {
                    workspace: currentWorkspaceName,
                    session: selectedSessionName,
                    extra,
                });
            if (fallback !== null) location.replace(fallback);
        }
    }
}
