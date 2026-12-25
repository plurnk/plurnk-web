// {§web-search} {§web-page-shell} Dedicated `/search` page entrypoint wiring header `[ Workspace ▾ ]`, policy guard, and live overview directory.

import { $, on } from "on_the_money";
import { directoryPath, filesPath } from "../src/directory-addresses.js";
import {
    canAccessServiceSettings,
    hasAnySearchPolicy,
    resolveWorkspaceChatAccess,
    resolveWorkspaceFileAccess,
    resolveWorkspaceSettingsHref,
} from "./endpoints.js";
import renderInPageError from "./error-view.js";
import managementAction from "./management-action.js";
import observeOverview from "./overview.js";
import { isPageDeparture, navigateTo, onPageResume, onPageSuspend } from "./page-lifetime.js";
import { syncRolePreviewChrome } from "./role-preview.js";
import {
    parseWorkspaceList,
    populateHeaderWorkspaceSelect,
    syncHeaderModeNav,
    wireHeaderWorkspaceSelect,
} from "./workspace-records.js";

/**
 * {§web-search} Mount the `/search` workspace/session directory and top-row `[ Workspace ▾ ]` selector.
 * @param {HTMLElement} main
 */
export default async function observeSearchPage(main) {
    const searchPanel = $(main, "#search");
    if (!(searchPanel instanceof HTMLElement)) {
        throw new Error("Search panel is missing.");
    }

    let pageLifetime = new AbortController();
    const offSuspend = onPageSuspend((persisted) => {
        if (!persisted) {
            pageLifetime.abort();
        }
    });

    const queryParams = new URLSearchParams(location.search);
    const contextWorkspace = queryParams.get("workspace") ?? main.dataset.workspaceName ?? "";
    const contextSession = queryParams.get("session") || main.dataset.sessionName || null;

    /** @type {import("./workspace-records.js").WorkspaceSummary[]} */
    let listedWorkspaces = [];

    const header = $("header");
    const wsSelect = $("header select[data-header-workspace-select]");
    let offWsSelect = () => {};
    if (header instanceof HTMLElement && wsSelect instanceof HTMLSelectElement) {
        offWsSelect = wireHeaderWorkspaceSelect(header, {
            getCurrentWorkspaceName: () => "",
            getWorkspaces: () => listedWorkspaces,
            navigate: navigateTo,
        });
    }

    const loadWorkspaces = async () => {
        try {
            const listed = parseWorkspaceList(
                await managementAction("workspace.list", { includeArchived: true }, "", pageLifetime.signal),
            );
            if (pageLifetime.signal.aborted) return false;
            if (!hasAnySearchPolicy()) {
                location.replace("/");
                return false;
            }
            listedWorkspaces = listed;
            if (wsSelect instanceof HTMLSelectElement) {
                populateHeaderWorkspaceSelect(wsSelect, listed, { currentWorkspaceName: "" });
            }
            const matchedContext = contextWorkspace
                ? (listed.find((ws) => ws.name === contextWorkspace) ?? null)
                : (listed.find((ws) => ws.archivedAt === null) ?? null);
            const hasRoot = matchedContext !== null && (matchedContext.projectLabel ?? matchedContext.projectRoot) !== null;
            const chatHref = matchedContext !== null && resolveWorkspaceChatAccess(matchedContext)
                ? ((contextWorkspace && contextSession
                    ? directoryPath({ kind: "session", workspace: matchedContext.name, session: contextSession })
                    : null)
                    ?? directoryPath({ kind: "workspace", workspace: matchedContext.name })
                    ?? "/")
                : "/";
            const filesHref = matchedContext !== null && hasRoot && resolveWorkspaceFileAccess(matchedContext) !== "none"
                ? filesPath(matchedContext.name)
                : null;
            const settingsHref = canAccessServiceSettings()
                ? "/settings/service?from=search"
                : resolveWorkspaceSettingsHref(matchedContext, contextWorkspace ? contextSession : null);
            syncHeaderModeNav({
                activeSurface: null,
                chatHref,
                filesHref,
                settingsHref,
            });
            syncRolePreviewChrome({
                workspaceName: matchedContext?.name ?? "",
                workspaceId: matchedContext?.id ?? 0,
                hasProjectRoot: hasRoot,
                sessionName: contextWorkspace ? contextSession : null,
            });
            return true;
        } catch (error) {
            if (
                pageLifetime.signal.aborted
                || isPageDeparture(error)
                || Reflect.get(Object(error), "oidcRedirecting") === true
            ) {
                return false;
            }
            return true;
        }
    };

    if (!(await loadWorkspaces())) return;

    const overviewHandle = observeOverview(searchPanel, {
        connectionTarget: main,
        contextWorkspace,
        contextSession,
        onRefused(status, message, recovery) {
            pageLifetime.abort();
            renderInPageError(main, status, message, recovery);
        },
    });

    const offResume = onPageResume(() => {
        if (pageLifetime.signal.aborted) {
            pageLifetime = new AbortController();
        }
        void loadWorkspaces();
    });

    on.target(pageLifetime.signal, "abort", () => {
        offSuspend();
        offResume();
        offWsSelect();
        overviewHandle.dispose();
    });
}
