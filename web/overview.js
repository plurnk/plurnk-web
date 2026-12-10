import { $, on, the } from "on_the_money";
import { directoryPath } from "../src/directory-addresses.js";
import { createDeadline } from "./deadline.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { createOverviewRenderer } from "./overview-render.js";
import { createOverviewStore, isRecord } from "./overview-state.js";
import { isPageDeparture, navigateTo, onPageResume, onPageSuspend } from "./page-lifetime.js";
import { subscribeWorkspaceNotifications } from "./workspace-notifications.js";

/**
 * {§web-search} {§web-session-directory} {§web-workspace-archive} {§web-session-archive}
 * Live workspace-grouped Search & Directory panel (`/settings/search`) powered exclusively by `/acp` + `/notifications`.
 * @param {HTMLElement} panel
 * @param {{
 *   readonly connectionTarget?: HTMLElement,
 *   readonly contextWorkspace?: string,
 *   readonly contextSession?: string | null,
 *   readonly onReady?: () => void,
 *   readonly onRefused?: (status: number, message: string, recovery: string) => void,
 * }} [options]
 */
export default function observeOverview(panel, {
    connectionTarget = panel,
    contextWorkspace = "",
    contextSession = null,
    onReady,
    onRefused,
} = {}) {
    const workspacesOutlet = $(panel, "#search-workspaces") ?? panel;
    const settingsArticle = panel.closest("#workspace-settings");
    const controlsForm = $(panel, "#search-controls");
    const searchInput = controlsForm ? $(controlsForm, "input[data-overview-search]") : null;
    const suggestionsList = controlsForm ? $(controlsForm, "#search-suggestions") : null;
    const wsField = controlsForm ? $(controlsForm, "[data-search-workspace]") : null;
    const statusSelect = controlsForm ? $(controlsForm, "select[data-overview-scope]") : null;
    const kindField = controlsForm ? $(controlsForm, "[data-search-kind]") : null;

    let resources = new AbortController();
    /** @type {AbortController | null} */
    let searchAbort = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let searchDebounceTimer = null;
    /** @type {unknown[]} */
    const inFlightNotifications = [];
    let disposed = false;
    let readyNotified = false;

    const notifyReadyOnce = () => {
        if (readyNotified) return;
        readyNotified = true;
        onReady?.();
    };

    /**
     * @param {string} message
     * @param {string} [recovery]
     */
    function reportSearchFeedback(message, recovery = "") {
        if (!(settingsArticle instanceof HTMLElement)) return;
        const hasText = message.length > 0 || recovery.length > 0;
        the(settingsArticle, {
            "ws-settings-message": message,
            "ws-settings-recovery": recovery,
        });
        const feedbackBox = $(settingsArticle, "[data-settings-feedback]");
        if (feedbackBox instanceof HTMLElement) {
            feedbackBox.dataset.feedbackLevel = hasText ? "error" : "idle";
            feedbackBox.hidden = !hasText;
            feedbackBox.setAttribute("role", hasText ? "alert" : "status");
            feedbackBox.setAttribute("aria-live", hasText ? "assertive" : "polite");
        }
    }

    const SEARCH_DEBOUNCE_MS = 180;
    function clearSearchDebounce() {
        if (searchDebounceTimer !== null) {
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = null;
        }
    }

    const store = createOverviewStore();
    const renderer = createOverviewRenderer(workspacesOutlet, suggestionsList);

    const readFieldValue = (/** @type {Element | null} */ el, /** @type {string} */ fallback = "") =>
        el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.value : fallback;

    let filterQuery = searchInput instanceof HTMLInputElement ? searchInput.value : "";
    let filterWorkspace = readFieldValue(wsField, "");
    let filterStatus = readFieldValue(statusSelect, "all");
    let filterKind = readFieldValue(kindField, "all");

    const currentFilters = () => ({
        filterQuery,
        filterWorkspace,
        filterStatus,
        filterKind,
    });

    function syncUrlQuery() {
        if (location.pathname !== "/settings/search") return;
        const params = new URLSearchParams();
        if (contextWorkspace) {
            params.set("workspace", contextWorkspace);
            if (contextSession) params.set("session", contextSession);
        }
        if (filterQuery.trim()) params.set("q", filterQuery.trim());
        if (filterWorkspace) params.set("filterWorkspace", filterWorkspace);
        if (filterStatus && filterStatus !== "all") params.set("status", filterStatus);
        if (filterKind && filterKind !== "all") params.set("kind", filterKind);
        const query = params.toString();
        const nextUrl = `${location.pathname}${query ? `?${query}` : ""}`;
        if (`${location.pathname}${location.search}` !== nextUrl) {
            history.replaceState(null, "", nextUrl);
        }
    }

    async function fetchAcpSearch() {
        searchAbort?.abort();
        searchAbort = null;
        inFlightNotifications.length = 0;
        const controller = new AbortController();
        searchAbort = controller;
        const deadline = createDeadline([resources.signal, controller.signal]);
        try {
            const loaded = await store.fetchSnapshot({
                filterQuery,
                filterWorkspace,
                filterStatus,
                filterKind,
                signal: deadline.signal,
                isDisposed: () => disposed,
                takeBufferedNotifications: () => {
                    const buffered = inFlightNotifications.splice(0);
                    if (searchAbort === controller) searchAbort = null;
                    return buffered;
                },
                onResync: () => { void fetchAcpSearch(); },
            });
            if (loaded) {
                reportSearchFeedback("");
                renderer.reconcileDom(store, currentFilters());
            }
            notifyReadyOnce();
        } catch (error) {
            if (
                controller.signal.aborted
                || resources.signal.aborted
                || isPageDeparture(error)
                || Reflect.get(Object(error), "oidcRedirecting") === true
            ) {
                return;
            }
            notifyReadyOnce();
            const { message, recovery, status: problemStatus } = await describeFailure(error);
            const effectiveStatus = problemStatus ?? (typeof Reflect.get(Object(error), "status") === "number"
                ? /** @type {number} */ (Reflect.get(Object(error), "status"))
                : null);
            if (effectiveStatus === 403 && onRefused) {
                dispose();
                onRefused(403, message, recovery);
                return;
            }
            reportSearchFeedback(message, recovery);
        } finally {
            deadline.cleanup();
            if (searchAbort === controller) searchAbort = null;
        }
    }

    let unarchiveBusy = false;
    on(panel, "submit", "form[data-inline-unarchive]", (event, form) => {
        if (!(form instanceof HTMLFormElement)) return;
        event.preventDefault();
        if (unarchiveBusy) return;
        const kind = form.dataset.inlineUnarchive;
        const data = new FormData(form);
        const wsName = String(data.get("workspace") ?? "").trim();
        const sessName = String(data.get("session") ?? "").trim();
        if (!wsName) return;
        const wsEntry = [...store.workspacesById.values()].find(({ name }) => name === wsName);
        const submitBtn = $(form, 'button[type="submit"], button:not([type])');
        unarchiveBusy = true;
        if (submitBtn instanceof HTMLButtonElement) {
            submitBtn.disabled = true;
            submitBtn.setAttribute("aria-busy", "true");
        }
        void (async () => {
            try {
                if (kind === "workspace") {
                    await managementAction(
                        "workspace.archive",
                        { workspace: wsName, ...(wsEntry ? { workspaceId: wsEntry.id } : {}), archived: false },
                        "",
                        resources.signal,
                        { workspace: wsName, ...(wsEntry ? { workspaceId: wsEntry.id } : {}) },
                    );
                    navigateTo(directoryPath({ kind: "workspace", workspace: wsName }) ?? "/settings/search");
                    return;
                }
                if (kind === "session" && sessName && wsEntry) {
                    if (wsEntry.archived) {
                        await managementAction(
                            "workspace.archive",
                            { workspaceId: wsEntry.id, archived: false },
                            "",
                            resources.signal,
                            { workspaceId: wsEntry.id },
                        );
                    }
                    await managementAction(
                        "session/unarchive",
                        {},
                        `${wsEntry.id}#${sessName}`,
                        resources.signal,
                    );
                    navigateTo(directoryPath({ kind: "session", workspace: wsName, session: sessName }) ?? "/settings/search");
                }
            } catch (error) {
                if (resources.signal.aborted || isPageDeparture(error)) return;
                const { message, recovery } = await describeFailure(error);
                reportSearchFeedback(message, recovery);
            } finally {
                unarchiveBusy = false;
                if (submitBtn instanceof HTMLButtonElement && submitBtn.isConnected) {
                    submitBtn.disabled = false;
                    submitBtn.removeAttribute("aria-busy");
                }
            }
        })();
    });

    if (controlsForm instanceof HTMLFormElement) {
        on(controlsForm, "submit", "form", (event) => {
            event.preventDefault();
            clearSearchDebounce();
            filterQuery = searchInput instanceof HTMLInputElement ? searchInput.value : "";
            filterWorkspace = readFieldValue(wsField, "");
            filterStatus = readFieldValue(statusSelect, "all");
            filterKind = readFieldValue(kindField, "all");
            syncUrlQuery();
            renderer.applyFilter(store, currentFilters());
            void fetchAcpSearch();
        });
        on(controlsForm, "input", "input[data-overview-search]", (_event, input) => {
            if (input instanceof HTMLInputElement) {
                filterQuery = input.value;
                syncUrlQuery();
                renderer.applyFilter(store, currentFilters());
                clearSearchDebounce();
                if (filterQuery.trim() === "") {
                    void fetchAcpSearch();
                } else {
                    searchDebounceTimer = setTimeout(() => {
                        searchDebounceTimer = null;
                        if (!disposed) void fetchAcpSearch();
                    }, SEARCH_DEBOUNCE_MS);
                }
            }
        });
        on(controlsForm, "change", "select", (_event, select) => {
            if (!(select instanceof HTMLSelectElement)) return;
            clearSearchDebounce();
            filterWorkspace = readFieldValue(wsField, "");
            filterStatus = readFieldValue(statusSelect, "all");
            filterKind = readFieldValue(kindField, "all");
            syncUrlQuery();
            renderer.applyFilter(store, currentFilters());
            void fetchAcpSearch();
        });
    }

    void fetchAcpSearch();

    const notifications = subscribeWorkspaceNotifications({
        onStateChange: (state) => {
            if (!disposed) the(connectionTarget, "connection", state);
        },
        onNotification: (payload) => {
            if (disposed) return;
            const isNarrowing = Boolean(
                filterQuery.trim()
                || filterWorkspace
                || (filterStatus !== "all" && filterStatus !== "archived")
                || filterKind !== "all",
            );
            if (
                searchAbort !== null
                && isRecord(payload)
                && payload.event !== "notifications/resync"
                && payload.event !== "notifications/snapshot"
            ) {
                inFlightNotifications.push(payload);
            }
            if (
                store.applyNotification(payload, {
                    filterStatus,
                    isNarrowing,
                    onResync: () => { void fetchAcpSearch(); },
                    onSnapshotHydrated: () => {
                        if (payload._cached !== true && !isNarrowing && filterStatus !== "archived" && searchAbort !== null) {
                            searchAbort.abort();
                            searchAbort = null;
                            inFlightNotifications.length = 0;
                        }
                        notifyReadyOnce();
                    },
                })
            ) {
                reportSearchFeedback("");
                renderer.reconcileDom(store, currentFilters());
            }
        },
    });

    const offSuspend = onPageSuspend(() => {
        if (disposed) return;
        clearSearchDebounce();
        searchAbort?.abort();
        resources.abort();
    });
    const offResume = onPageResume(() => {
        if (disposed) return;
        resources = new AbortController();
        void fetchAcpSearch();
    });

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        clearSearchDebounce();
        offSuspend();
        offResume();
        notifications.unsubscribe();
        searchAbort?.abort();
        resources.abort();
    };

    return { dispose };
}
