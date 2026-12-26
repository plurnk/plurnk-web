// {§web-workspace-settings} Path-based `/settings/<section>` page boot, top-row scope bar navigation, and Watch SSE wiring.

import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    filesPath,
    resolveSettingsScope,
    settingsPath,
    subtabHref,
} from "../src/directory-addresses.js";
import {
    canAccessServiceSettings,
    formatPageTitle,
    hasAnyChatPolicy,
    resolveWorkspaceAcp,
    resolveWorkspaceChatAccess,
    resolveWorkspaceFileAccess,
    resolveWorkspaceSessionAccess,
    resolveWorkspaceSettingsHref,
} from "./endpoints.js";
import renderInPageError from "./error-view.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { isPageDeparture, navigateTo, onPageResume, onPageSuspend } from "./page-lifetime.js";
import { syncRolePreviewChrome } from "./role-preview.js";
import { subscribeWorkspaceNotifications } from "./workspace-notifications.js";
import {
    parseWorkspaceList,
    parseWorkspaceSessions,
    renderScopeBarDom,
    syncHeaderModeNav,
} from "./workspace-records.js";
import {
    SERVICE_CAPABLE_SECTIONS,
    canAuthorizeSettingsPage,
    createWorkspaceSettingsController,
    dispatchSettingsNotification,
    isSettingsSection,
} from "./workspace-settings.js";

/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("./workspace-records.js").SessionDirectoryRow} SessionDirectoryRow */

/**
 * {§web-workspace-settings} Path-based `/settings/<section>` hub entrypoint loaded over `/acp`.
 * @param {HTMLElement} main
 */
export default async function observeWorkspaceSettings(main) {
    const rawArticle = $(main, "#workspace-settings");
    if (!(rawArticle instanceof HTMLElement)) {
        throw new Error("Workspace settings article is missing.");
    }
    const article = rawArticle;
    const scopeBar = $("header [data-service-scope-bar]");

    let pageLifetime = new AbortController();
    const offSuspend = onPageSuspend((persisted) => {
        if (!persisted) {
            pageLifetime.abort();
        }
    });

    const queryParams = new URLSearchParams(location.search);
    const activeSection = article.dataset.activeSection || main.dataset.settingsSection || "service";
    const openCreate = main.dataset.openCreate === "true" || queryParams.get("new") === "1";
    const creatingWorkspace = activeSection === "workspaces" && openCreate;
    const from = (queryParams.get("from") ?? main.dataset.settingsFrom ?? "") === "search" ? "search" : null;
    the(article, "ws-settings-loading", "true");
    let controllerReady = false;
    on(article, "submit", "form", (event) => {
        if (!controllerReady) event.preventDefault();
    });

    let workspaceId = 0;
    let currentWorkspaceName = queryParams.get("workspace") ?? main.dataset.workspaceName ?? "";
    let sessionName = queryParams.get("session") || main.dataset.sessionName || null;
    /** @type {boolean | null} */
    let hasProjectRoot = main.dataset.hasProjectRoot === "false"
        ? false
        : main.dataset.hasProjectRoot === "true"
            ? true
            : null;
    /** @type {import("./endpoints.js").FileAccessLevel} */
    let fileAccess = "write";
    /** @type {WorkspaceSummary | null} */
    let currentWorkspaceRecord = null;
    /** @type {WorkspaceSummary[] | undefined} */
    let preloadedWorkspaces;
    /** @type {{ readonly sessions: readonly SessionDirectoryRow[], readonly knownNames?: Iterable<string> } | undefined} */
    let preloadedSessions;

    const sectionLabel = article.dataset.sectionLabel
        || $(article, `a[data-settings-section="${activeSection}"] > [data-tab-label]`)?.textContent?.trim()
        || $(article, `a[data-settings-section="${activeSection}"]`)?.textContent?.trim()
        || activeSection;

    /**
     * @param {string} wsName
     * @param {string | null} sessName
     */
    function syncNavigationLinks(wsName, sessName) {
        const resolvedScope = resolveSettingsScope(activeSection, {
            workspace: wsName || null,
            session: sessName,
        });
        const workspaceGlyph = hasProjectRoot === true ? "🗂️" : "☁️";
        if (scopeBar instanceof HTMLElement && resolvedScope !== null) {
            const { standaloneCreate, scopeCtx, serviceExtra } = renderScopeBarDom(article, scopeBar, {
                section: activeSection,
                activeScope: resolvedScope,
                workspaceName: wsName,
                sessionName: sessName,
                openCreate,
                from,
                workspaceGlyph,
            });
            if (currentWorkspaceRecord !== null && !resolveWorkspaceAcp(currentWorkspaceRecord)) {
                const wsLink = $(scopeBar, 'a[data-scope-link="workspace"]');
                const fallbackWsHref = resolveWorkspaceSettingsHref(currentWorkspaceRecord, sessName);
                if (wsLink instanceof HTMLAnchorElement && fallbackWsHref !== null) {
                    the(wsLink, { "scope-workspace-href": fallbackWsHref });
                }
            }

            const subnavWrap = $(article, "[data-service-subnav-wrap]");
            if (subnavWrap instanceof HTMLElement) {
                subnavWrap.hidden = standaloneCreate;
            }

            for (const subLink of $$(article, "ul[data-service-subnav] a[data-settings-section]")) {
                if (!(subLink instanceof HTMLAnchorElement)) continue;
                const sec = subLink.dataset.settingsSection;
                if (!sec) continue;
                const nextHref = subtabHref(sec, resolvedScope, {
                    ...scopeCtx,
                    extra: resolvedScope === "service" ? serviceExtra : undefined,
                }) ?? `/settings/${sec}`;
                if (subLink.getAttribute("href") !== nextHref) subLink.setAttribute("href", nextHref);
            }
        }

        const chatAllowed = currentWorkspaceRecord !== null
            ? resolveWorkspaceChatAccess(currentWorkspaceRecord)
            : hasAnyChatPolicy();
        const chatHref = chatAllowed
            ? (wsName
                ? ((sessName ? directoryPath({ kind: "session", workspace: wsName, session: sessName }) : null)
                    ?? directoryPath({ kind: "workspace", workspace: wsName })
                    ?? "/")
                : (from === "search" ? "/search" : "/"))
            : null;
        const wsFilesHref = wsName && hasProjectRoot === true && fileAccess !== "none"
            ? filesPath(wsName)
            : null;
        const selfSettingsHref = settingsPath(activeSection, {
            workspace: wsName || null,
            session: sessName,
            extra: {
                ...(openCreate ? { new: "1" } : {}),
                ...(from === "search" ? { from: "search" } : {}),
            },
        }) ?? `/settings/${activeSection}`;

        syncHeaderModeNav({
            activeSurface: "settings",
            chatHref,
            filesHref: wsFilesHref,
            settingsHref: selfSettingsHref,
        });
        syncRolePreviewChrome({
            workspaceName: wsName,
            workspaceId,
            hasProjectRoot: hasProjectRoot === true,
            sessionName: sessName,
        });
    }

    if (currentWorkspaceName !== "" && directoryPath({ kind: "workspace", workspace: currentWorkspaceName }) === null) {
        renderInPageError(main, 404, "Workspace not found.");
        return;
    }

    try {
        const listedWorkspaces = parseWorkspaceList(
            await managementAction("workspace.list", { includeArchived: true }, "", pageLifetime.signal),
        );
        if (pageLifetime.signal.aborted) return;
        preloadedWorkspaces = listedWorkspaces;

        const serviceAllowed = canAccessServiceSettings();
        const staysServiceScoped = serviceAllowed && (
            activeSection === "service"
            || activeSection === "help"
            || SERVICE_CAPABLE_SECTIONS.has(activeSection)
            || !isSettingsSection(activeSection)
            || creatingWorkspace
        );
        const matchedWorkspace = currentWorkspaceName !== ""
            ? listedWorkspaces.find(({ name }) => name === currentWorkspaceName)
            : (staysServiceScoped
                ? undefined
                : (listedWorkspaces.find(({ archivedAt }) => archivedAt === null) ?? listedWorkspaces[0]));

        const resolvedScope = resolveSettingsScope(activeSection, {
            workspace: matchedWorkspace?.name ?? (currentWorkspaceName || null),
            session: sessionName,
        });

        if (!canAuthorizeSettingsPage(activeSection, {
            scope: resolvedScope,
            sessionName,
            workspace: matchedWorkspace ?? null,
            openCreate,
        })) {
            if (currentWorkspaceName !== "" && !matchedWorkspace) {
                renderInPageError(main, 404, "Workspace not found.");
                return;
            }
            renderInPageError(
                main,
                403,
                "This settings section is unavailable for your current access.",
                "Return to an accessible workspace or surface.",
            );
            return;
        }

        if (!matchedWorkspace) {
            const allowWithoutWorkspace = staysServiceScoped || activeSection === "workspaces";
            if (currentWorkspaceName !== "" || !allowWithoutWorkspace) {
                renderInPageError(main, 404, "Workspace not found.");
                return;
            }
            syncNavigationLinks("", null);
        } else {
            currentWorkspaceRecord = matchedWorkspace;
            workspaceId = matchedWorkspace.id;
            currentWorkspaceName = matchedWorkspace.name;
            hasProjectRoot = matchedWorkspace.projectRoot !== null;
            fileAccess = resolveWorkspaceFileAccess(matchedWorkspace);
            main.dataset.workspaceId = String(workspaceId);
            main.dataset.workspaceName = currentWorkspaceName;
            main.dataset.hasProjectRoot = String(hasProjectRoot);
            main.dataset.live = "true";

            const wsArchived = matchedWorkspace.archivedAt !== null;
            if (wsArchived) article.dataset.workspaceArchived = "true";
            else delete article.dataset.workspaceArchived;

            if (resolveWorkspaceSessionAccess(matchedWorkspace)) {
                const sessionsRes = await managementAction("workspace.sessions", {
                    workspaceId,
                    includeArchived: true,
                }, "", pageLifetime.signal, { workspaceId });
                if (pageLifetime.signal.aborted) return;

                const parsedSessions = parseWorkspaceSessions(sessionsRes);
                preloadedSessions = parsedSessions;
                const activeRow = sessionName
                    ? (parsedSessions.sessions.find((r) => r.name === sessionName) ?? null)
                    : null;
                if (!activeRow && !openCreate) {
                    sessionName = resolvedScope === "session"
                        ? (parsedSessions.sessions.find((r) => !r.archived)?.name ?? parsedSessions.sessions[0]?.name ?? null)
                        : null;
                }
                main.dataset.sessionName = sessionName ?? "";
            } else {
                sessionName = null;
                main.dataset.sessionName = "";
            }

            the("page-title", formatPageTitle(`${currentWorkspaceName} · ${sectionLabel}`));
            syncNavigationLinks(currentWorkspaceName, sessionName);

            for (const input of $$('input[name="workspace"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-workspace-row-form]")) {
                    input.value = currentWorkspaceName;
                }
            }
            for (const input of $$('input[name="session"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-session-row-form]")) {
                    input.value = sessionName ?? "";
                }
            }
        }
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

    let controller;
    try {
        controller = await createWorkspaceSettingsController(article, () => ({
            workspaceId,
            workspaceName: currentWorkspaceName,
            sessionName,
            hasProjectRoot,
            fileAccess,
            signal: pageLifetime.signal,
        }), {
            activeSection,
            initialQuery: queryParams.get("q") ?? "",
            initialHelpFilter: queryParams.get("cmd") ?? "",
            initialLoading: true,
            openCreate,
            from,
            scopeBar: scopeBar instanceof HTMLElement ? scopeBar : null,
            currentWorkspace: currentWorkspaceRecord,
            preloadedWorkspaces,
            preloadedSessions,
        });
        controllerReady = true;
    } catch (error) {
        if (pageLifetime.signal.aborted || isPageDeparture(error)) return;
        throw error;
    }
    if (pageLifetime.signal.aborted) return;

    controller.open();

    const offResume = onPageResume(() => {
        if (pageLifetime.signal.aborted) {
            pageLifetime = new AbortController();
        }
        controller.notifyChanged("resync");
    });

    if (workspaceId <= 0 && activeSection !== "service" && activeSection !== "help" && !SERVICE_CAPABLE_SECTIONS.has(activeSection)) return;

    const notifications = subscribeWorkspaceNotifications({
        ...(workspaceId > 0 ? { workspaceId } : {}),
        onNotification(raw) {
            dispatchSettingsNotification(raw, {
                workspaceId,
                controller,
                onCurrentWorkspaceRenamed(name) {
                    currentWorkspaceName = name;
                    main.dataset.workspaceName = name;
                    if (currentWorkspaceRecord !== null) {
                        currentWorkspaceRecord = { ...currentWorkspaceRecord, name };
                    }
                    if (preloadedWorkspaces !== undefined) {
                        preloadedWorkspaces = preloadedWorkspaces.map((ws) => (ws.id === workspaceId ? { ...ws, name } : ws));
                    }
                    the("page-title", formatPageTitle(`${name} · ${sectionLabel}`));
                    syncNavigationLinks(name, sessionName);
                    for (const input of $$('input[name="workspace"]')) {
                        if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-workspace-row-form]")) {
                            input.value = name;
                        }
                    }
                    const nextSettingsPath = settingsPath(activeSection, {
                        workspace: name,
                        session: sessionName,
                        extra: from === "search" ? { from: "search" } : undefined,
                    });
                    if (nextSettingsPath !== null && typeof history === "object") {
                        history.replaceState(null, "", nextSettingsPath);
                    }
                },
                onCurrentWorkspaceDeleted() {
                    navigateTo(canAccessServiceSettings() ? "/settings/service" : "/");
                },
            });
        },
    });
    on.target(pageLifetime.signal, "abort", () => {
        offSuspend();
        offResume();
        notifications.unsubscribe();
    });
}
