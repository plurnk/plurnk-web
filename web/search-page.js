// {§web-search} {§web-page-shell} Dedicated `/search` page entrypoint wiring header `[ Workspace ▾ ]`, policy guard, and live overview directory.

import { $, on, the } from "on_the_money";
import { isFilesOnlyPolicy } from "./endpoints.js";
import renderInPageError from "./error-view.js";
import managementAction from "./management-action.js";
import observeOverview from "./overview.js";
import { isPageDeparture, navigateTo, onPageResume, onPageSuspend } from "./page-lifetime.js";
import {
    parseWorkspaceList,
    populateHeaderWorkspaceSelect,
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

    const header = $("header");
    const wsSelect = $("header select[data-header-workspace-select]");
    let offWsSelect = () => {};
    if (header instanceof HTMLElement && wsSelect instanceof HTMLSelectElement) {
        offWsSelect = wireHeaderWorkspaceSelect(header, {
            getCurrentWorkspaceName: () => "",
            navigate: navigateTo,
        });
    }

    const loadWorkspaces = async () => {
        try {
            const listed = parseWorkspaceList(
                await managementAction("workspace.list", { includeArchived: true }, "", pageLifetime.signal),
            );
            if (pageLifetime.signal.aborted) return false;
            if (isFilesOnlyPolicy()) {
                location.replace("/");
                return false;
            }
            if (wsSelect instanceof HTMLSelectElement) {
                populateHeaderWorkspaceSelect(wsSelect, listed, { currentWorkspaceName: "" });
            }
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

    const settingsLink = $('header a[data-nav="settings"]');
    if (settingsLink instanceof HTMLAnchorElement) {
        the(settingsLink, { "settings-path": "/settings/service?from=search" });
    }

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
