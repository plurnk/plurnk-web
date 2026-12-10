// {§web-workspace-settings} {§web-search} Path-based `/settings/<section>` page boot, containment scope navigation, and Watch SSE wiring.

import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    resolveSettingsScope,
    settingsPath,
    subtabHref,
    workbenchPaneHref,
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

const SETTINGS_RETURN_KEY = "plurnk_settings_return";

/**
 * @param {string} workspace
 * @param {string | null} session
 */
function rememberSettingsReturn(workspace, session) {
    if (!workspace) return;
    try {
        globalThis.sessionStorage?.setItem(SETTINGS_RETURN_KEY, JSON.stringify({ workspace, session }));
    } catch {
        // Ignore restricted storage environments.
    }
}

/** @returns {{ readonly workspace: string, readonly session: string | null } | null} */
function readSettingsReturn() {
    try {
        const raw = globalThis.sessionStorage?.getItem(SETTINGS_RETURN_KEY);
        if (!raw) return null;
        const parsed = /** @type {unknown} */ (JSON.parse(raw));
        if (typeof parsed !== "object" || parsed === null) return null;
        const rec = /** @type {Record<string, unknown>} */ (parsed);
        const ws = typeof rec.workspace === "string" ? rec.workspace : "";
        const sess = typeof rec.session === "string" && rec.session.length > 0 ? rec.session : null;
        if (!ws || directoryPath({ kind: "workspace", workspace: ws }) === null) return null;
        return { workspace: ws, session: sess };
    } catch {
        return null;
    }
}

/**
 * {§web-workspace-settings} {§web-search} Path-based `/settings/<section>` hub entrypoint loaded over `/acp`.
 * @param {HTMLElement} main
 */
export default async function observeWorkspaceSettings(main) {
    const rawArticle = $(main, "#workspace-settings");
    if (!(rawArticle instanceof HTMLElement)) {
        throw new Error("Workspace settings article is missing.");
    }
    const article = rawArticle;

    let pageLifetime = new AbortController();
    const offSuspend = onPageSuspend((persisted) => {
        if (!persisted) {
            pageLifetime.abort();
        }
    });

    const queryParams = new URLSearchParams(location.search);
    const activeSection = article.dataset.activeSection || main.dataset.settingsSection || "search";
    const openCreate = main.dataset.openCreate === "true" || queryParams.get("new") === "1";
    const creatingWorkspace = activeSection === "workspaces" && openCreate;
    const tracksInitialLoad = !(activeSection === "search" && (queryParams.get("workspace") ?? main.dataset.workspaceName ?? "") === "");
    if (tracksInitialLoad) {
        the(article, "ws-settings-loading", "true");
    }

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
    let accessibleWorkspaceCount = 0;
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
     * @param {{ icon?: string, iconLabel?: string }} [marker]
     */
    function syncNavigationLinks(wsName, sessName, marker) {
        const searchHref = settingsPath("search", { workspace: wsName || null, session: sessName }) ?? "/settings/search";
        const searchNav = $('header a[data-nav="search"]');
        if (searchNav instanceof HTMLAnchorElement) {
            the(searchNav, { "search-settings-path": searchHref });
            if (activeSection === "search") searchNav.setAttribute("aria-current", "page");
            else searchNav.removeAttribute("aria-current");
        }
        for (const tabLink of $$(article, "ul[data-settings-nav] a[data-settings-section]")) {
            if (!(tabLink instanceof HTMLAnchorElement)) continue;
            const sec = tabLink.dataset.settingsSection;
            if (!sec) continue;
            const nextHref = sec === "service"
                ? (wsName
                    ? (sessName
                        ? settingsPath("sessions", { workspace: wsName, session: sessName })
                        : settingsPath("workspaces", { workspace: wsName })) ?? "/settings/service"
                    : "/settings/service")
                : (settingsPath(sec, { workspace: wsName || null, session: sessName }) ?? `/settings/${sec}`);
            if (tabLink.getAttribute("href") !== nextHref) tabLink.setAttribute("href", nextHref);
        }

        const resolvedScope = resolveSettingsScope(activeSection, {
            workspace: wsName || null,
            session: sessName,
        });
        const scopeBar = $(article, "[data-service-scope-bar]");
        if (scopeBar instanceof HTMLElement && resolvedScope !== null) {
            const { standaloneCreate, scopeCtx } = renderScopeBarDom(article, scopeBar, {
                section: activeSection,
                activeScope: resolvedScope,
                workspaceName: wsName,
                sessionName: sessName,
                openCreate,
                ...(marker?.icon ? { workspaceGlyph: marker.icon } : {}),
            });

            const subnavWrap = $(article, "[data-service-subnav-wrap]");
            if (subnavWrap instanceof HTMLElement) {
                subnavWrap.hidden = standaloneCreate;
            }

            for (const subLink of $$(article, "ul[data-service-subnav] a[data-settings-section]")) {
                if (!(subLink instanceof HTMLAnchorElement)) continue;
                const sec = subLink.dataset.settingsSection;
                if (!sec) continue;
                const nextHref = subtabHref(sec, resolvedScope, scopeCtx) ?? `/settings/${sec}`;
                if (subLink.getAttribute("href") !== nextHref) subLink.setAttribute("href", nextHref);
            }
        }

        const backLink = $("[data-settings-back]");
        const closeLink = $(article, "[data-settings-close]");
        if (isFilesOnlyPolicy()) {
            if (backLink instanceof HTMLElement) {
                if (accessibleWorkspaceCount > 1) {
                    backLink.hidden = false;
                    the(backLink, {
                        "workspace-name": "Workspaces",
                        "workspace-back-path": "/",
                        "workspace-icon": "🗂️",
                        "workspace-icon-label": "Workspaces",
                    });
                    const backSess = $(backLink, "[data-settings-back-session]");
                    if (backSess instanceof HTMLElement) backSess.hidden = true;
                } else {
                    backLink.hidden = true;
                }
            }
            if (closeLink instanceof HTMLElement) closeLink.hidden = true;
            const dockLink = $(article, "[data-settings-dock]");
            if (dockLink instanceof HTMLElement) dockLink.hidden = true;
            return;
        }
        if (wsName) {
            rememberSettingsReturn(wsName, sessName);
            const backPath = sessName !== null
                ? directoryPath({ kind: "session", workspace: wsName, session: sessName })
                : directoryPath({ kind: "workspace", workspace: wsName });
            if (backPath !== null) {
                if (backLink) {
                    the(backLink, {
                        "workspace-name": wsName,
                        "workspace-back-path": backPath,
                        ...(marker?.icon ? { "workspace-icon": marker.icon } : {}),
                        ...(marker?.iconLabel ? { "workspace-icon-label": marker.iconLabel } : {}),
                    });
                }
                if (closeLink) {
                    the(closeLink, { "workspace-back-path": backPath });
                }
                const dockLink = $(article, "[data-settings-dock]");
                if (dockLink) {
                    const dockPath = workbenchPaneHref({
                        workspace: wsName,
                        session: sessName,
                        pane: activeSection,
                        scope: resolvedScope,
                        file: activeSection === "members" ? openFilePath : null,
                    });
                    if (dockPath !== null) {
                        the(dockLink, { "workspace-dock-path": dockPath });
                    }
                }
            }
            const backSess = backLink ? $(backLink, "[data-settings-back-session]") : null;
            if (sessName !== null && backSess instanceof HTMLElement) {
                backSess.hidden = false;
                the(backSess, "active-session-name", sessName);
            } else if (backSess instanceof HTMLElement) {
                backSess.hidden = true;
            }
        } else {
            const saved = readSettingsReturn();
            if (saved !== null) {
                const returnPath = saved.session !== null
                    ? directoryPath({ kind: "session", workspace: saved.workspace, session: saved.session })
                    : directoryPath({ kind: "workspace", workspace: saved.workspace });
                if (returnPath !== null) {
                    if (backLink) {
                        the(backLink, {
                            "workspace-name": saved.workspace,
                            "workspace-back-path": returnPath,
                        });
                    }
                    if (closeLink) {
                        the(closeLink, { "workspace-back-path": returnPath });
                    }
                }
            }
        }
    }

    if (!(activeSection === "search" && currentWorkspaceName === "")) {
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
            accessibleWorkspaceCount = accessibleWorkspaces.length;

            const staysServiceScoped = !filesOnly && (
                activeSection === "search"
                || activeSection === "service"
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

                const effectiveProject = matchedWorkspace.projectLabel ?? matchedWorkspace.projectRoot;
                const iconGlyph = effectiveProject !== null ? "🗂️" : "☁️";
                const iconLabel = effectiveProject !== null ? "Project workspace" : "Folderless workspace";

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

                const explicitWorkspace = queryParams.get("workspace") !== null && queryParams.get("workspace") !== "";
                if (explicitWorkspace || activeSection !== "search") {
                    the("page-title", formatPageTitle(`${currentWorkspaceName} · ${sectionLabel}`));
                }
                syncNavigationLinks(currentWorkspaceName, sessionName, { icon: iconGlyph, iconLabel });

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
    } else {
        syncNavigationLinks(currentWorkspaceName, sessionName);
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
            initialLoading: tracksInitialLoad,
            openCreate,
            onFileChange(nextFile) {
                openFilePath = nextFile;
                syncNavigationLinks(currentWorkspaceName, sessionName);
                const nextUrl = settingsPath(activeSection, {
                    workspace: currentWorkspaceName || null,
                    session: sessionName,
                    extra: nextFile ? { file: nextFile } : undefined,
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

    if (activeSection === "search") {
        const searchPanel = $(article, '[data-settings-panel="search"]');
        if (searchPanel instanceof HTMLElement) {
            try {
                const { default: observeOverview } = await import("./overview.js");
                if (pageLifetime.signal.aborted) return;
                const overviewHandle = observeOverview(searchPanel, {
                    connectionTarget: main,
                    contextWorkspace: currentWorkspaceName,
                    contextSession: sessionName,
                    onReady() {
                        the(article, "ws-settings-loading", null);
                    },
                    onRefused(status, message, recovery) {
                        pageLifetime.abort();
                        renderInPageError(main, status, message, recovery);
                    },
                });
                on.target(pageLifetime.signal, "abort", () => {
                    offSuspend();
                    offResume();
                    overviewHandle.dispose();
                });
            } catch (error) {
                if (pageLifetime.signal.aborted || isPageDeparture(error)) return;
                throw error;
            }
        } else {
            the(article, "ws-settings-loading", null);
        }
        return;
    }

    if (workspaceId <= 0 && activeSection !== "service" && !SERVICE_CAPABLE_SECTIONS.has(activeSection)) return;

    const notifications = subscribeWorkspaceNotifications({
        ...(workspaceId > 0 ? { workspaceId } : {}),
        onNotification(raw) {
            dispatchSettingsNotification(raw, {
                workspaceId,
                controller,
                onCurrentWorkspaceRenamed(name) {
                    currentWorkspaceName = name;
                    main.dataset.workspaceName = name;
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
