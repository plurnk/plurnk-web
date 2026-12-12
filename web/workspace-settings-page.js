// {§web-workspace-settings} Path-based `/settings/<section>` page boot, top-row scope bar navigation, and Watch SSE wiring.

import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    resolveSettingsScope,
    settingsCloseHref,
    settingsPath,
    subtabHref,
} from "../src/directory-addresses.js";
import { formatPageTitle, isFilesOnlyPolicy, resolveWorkspaceFileAccess } from "./endpoints.js";
import renderInPageError from "./error-view.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { isPageDeparture, navigateTo, onPageResume, onPageSuspend } from "./page-lifetime.js";
import { subscribeWorkspaceNotifications } from "./workspace-notifications.js";
import {
    parseWorkspaceList,
    parseWorkspaceSessions,
    renderScopeBarDom,
} from "./workspace-records.js";
import {
    SERVICE_CAPABLE_SECTIONS,
    createWorkspaceSettingsController,
    dispatchSettingsNotification,
    isSettingsSection,
    isSettingsSectionAvailable,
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

    let workspaceId = 0;
    let currentWorkspaceName = queryParams.get("workspace") ?? main.dataset.workspaceName ?? "";
    let sessionName = queryParams.get("session") || main.dataset.sessionName || null;
    let openFilePath = (queryParams.get("file") ?? main.dataset.initialFile ?? "").trim() || null;
    /** @type {boolean | null} */
    let hasProjectRoot = main.dataset.hasProjectRoot === "false"
        ? false
        : main.dataset.hasProjectRoot === "true"
            ? true
            : null;
    /** @type {import("./endpoints.js").FileAccessLevel} */
    let fileAccess = "write";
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
                workspaceRooted: hasProjectRoot === true,
                workspaceGlyph,
            });

            const subnavWrap = $(article, "[data-service-subnav-wrap]");
            if (subnavWrap instanceof HTMLElement) {
                subnavWrap.hidden = standaloneCreate || isFilesOnlyPolicy();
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

        const closeItem = $("header [data-header-close]");
        const closeLink = $("header a[data-settings-close]");
        if (isFilesOnlyPolicy()) {
            if (closeItem instanceof HTMLElement) closeItem.hidden = true;
            return;
        }
        if (closeItem instanceof HTMLElement) closeItem.hidden = false;
        if (closeLink instanceof HTMLElement) {
            const closeHref = settingsCloseHref({
                workspace: wsName || null,
                session: sessName,
                from,
            });
            the(closeLink, { "workspace-back-path": closeHref });
        }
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

        const filesOnly = isFilesOnlyPolicy();
        if (filesOnly && !isSettingsSectionAvailable(activeSection)) {
            renderInPageError(
                main,
                403,
                "This settings section is unavailable for your current access.",
                "Open an accessible workspace's Files view from Home.",
            );
            return;
        }
        const accessibleWorkspaces = filesOnly
            ? listedWorkspaces.filter((ws) => ws.archivedAt === null && resolveWorkspaceFileAccess(ws) !== "none")
            : listedWorkspaces;

        const staysServiceScoped = !filesOnly && (
            activeSection === "service"
            || activeSection === "help"
            || SERVICE_CAPABLE_SECTIONS.has(activeSection)
            || !isSettingsSection(activeSection)
            || creatingWorkspace
        );
        const matchedWorkspace = currentWorkspaceName !== ""
            ? (filesOnly ? accessibleWorkspaces : listedWorkspaces).find(({ name }) => name === currentWorkspaceName)
            : (staysServiceScoped
                ? undefined
                : ((filesOnly ? accessibleWorkspaces : listedWorkspaces).find(({ archivedAt }) => archivedAt === null)
                    ?? (filesOnly ? accessibleWorkspaces : listedWorkspaces)[0]));

        if (!matchedWorkspace) {
            if (filesOnly) {
                const deniedExplicit = currentWorkspaceName !== ""
                    && listedWorkspaces.some(({ name }) => name === currentWorkspaceName);
                renderInPageError(
                    main,
                    deniedExplicit ? 403 : (currentWorkspaceName !== "" ? 404 : 403),
                    deniedExplicit
                        ? "You do not have permission to access files in this workspace."
                        : (currentWorkspaceName !== ""
                            ? "Workspace not found."
                            : "No accessible files workspaces are available."),
                    "Return Home to view your accessible workspaces.",
                );
                return;
            }
            const allowWithoutWorkspace = staysServiceScoped || activeSection === "workspaces";
            if (currentWorkspaceName !== "" || !allowWithoutWorkspace) {
                renderInPageError(main, 404, "Workspace not found.");
                return;
            }
            syncNavigationLinks("", null);
        } else {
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

            if (filesOnly) {
                sessionName = null;
                main.dataset.sessionName = "";
            } else {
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
                if (!activeRow) sessionName = null;
                main.dataset.sessionName = sessionName ?? "";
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
            : 502);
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
            initialFile: openFilePath ?? "",
            initialLoading: true,
            openCreate,
            from,
            scopeBar: scopeBar instanceof HTMLElement ? scopeBar : null,
            onFileChange(nextFile) {
                openFilePath = nextFile;
                syncNavigationLinks(currentWorkspaceName, sessionName);
                const extra = {
                    ...(nextFile ? { file: nextFile } : {}),
                    ...(from === "search" ? { from: "search" } : {}),
                };
                const nextUrl = settingsPath(activeSection, {
                    workspace: currentWorkspaceName || null,
                    session: sessionName,
                    extra: Object.keys(extra).length > 0 ? extra : undefined,
                });
                if (nextUrl !== null && typeof history === "object") {
                    history.replaceState(null, "", nextUrl);
                }
            },
            preloadedWorkspaces,
            preloadedSessions,
        });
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
                    const extra = {
                        ...(activeSection === "members" && openFilePath ? { file: openFilePath } : {}),
                        ...(from === "search" ? { from: "search" } : {}),
                    };
                    const nextSettingsPath = settingsPath(activeSection, {
                        workspace: name,
                        session: sessionName,
                        extra: Object.keys(extra).length > 0 ? extra : undefined,
                    });
                    if (nextSettingsPath !== null && typeof history === "object") {
                        history.replaceState(null, "", nextSettingsPath);
                    }
                },
                onCurrentWorkspaceDeleted() {
                    navigateTo(isFilesOnlyPolicy() ? "/" : "/settings/service");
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
