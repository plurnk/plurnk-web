import { $, $$, on, the } from "on_the_money";
import { filesPath, resolveSettingsScope, settingsReturnHref } from "../src/directory-addresses.js";
import { createDeadline } from "./deadline.js";
import {
    canAccessServiceSettings,
    daemonPolicy,
    hasAnyChatPolicy,
    hasAnySearchPolicy,
    onDaemonPolicy,
    resolveWorkspaceChatAccess,
    resolveWorkspaceSessionAccess,
    serviceVersion,
} from "./endpoints.js";
import describeFailure from "./failure.js";
import { isImeComposing } from "./ime.js";
import managementAction from "./management-action.js";
import { isPageDeparture, isPageUnloading, navigateTo } from "./page-lifetime.js";
import {
    FAMILY_SECTIONS,
    SERVICE_CAPABLE_SECTIONS,
    SUBSYSTEM_TEMPLATE_SECTIONS,
    canAuthorizeSettingsPage,
    declaredSettingsSections,
    dispatchSettingsNotification,
    isSettingsSection,
    isSettingsSectionAvailable,
    populateScopeSessionSelect,
    populateScopeWorkspaceSelect,
    topicAffectsActiveSection,
    wireScopeBarNavigation,
} from "./workspace-settings-scope.js";

export { default } from "./workspace-settings-page.js";
export {
    SERVICE_CAPABLE_SECTIONS,
    canAuthorizeSettingsPage,
    dispatchSettingsNotification,
    isSettingsSection,
    isSettingsSectionAvailable,
};

/** @typedef {import("./workspace-settings-scope.js").SettingsSection} SettingsSection */
/** @typedef {import("./workspace-settings-families.js").WorkspaceFamily} WorkspaceFamily */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("./workspace-records.js").SessionDirectoryRow} SessionDirectoryRow */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */

/**
 * {§web-workspace-settings} {§web-settings-extensions} Mounts one active section panel inside `#workspace-settings`.
 * @param {HTMLElement} article
 * @param {() => WorkspaceSettingsContext} getContext
 * @param {{
 *   readonly activeSection?: string,
 *   readonly initialQuery?: string,
 *   readonly initialHelpFilter?: string,
 *   readonly initialLoading?: boolean,
 *   readonly openCreate?: boolean,
 *   readonly from?: string | null,
 *   readonly scopeBar?: HTMLElement | null,
 *   readonly currentWorkspace?: WorkspaceSummary | null,
 *   readonly preloadedWorkspaces?: readonly WorkspaceSummary[],
 *   readonly preloadedSessions?: { readonly sessions: readonly SessionDirectoryRow[], readonly knownNames?: Iterable<string> },
 * }} [options]
 */
export async function createWorkspaceSettingsController(article, getContext, {
    activeSection: suppliedSection,
    initialQuery = "",
    initialHelpFilter = "",
    initialLoading = false,
    openCreate = false,
    from = null,
    scopeBar = $("header [data-service-scope-bar]"),
    currentWorkspace = null,
    preloadedWorkspaces,
    preloadedSessions,
} = {}) {
    const declaredSections = declaredSettingsSections(article);
    const activeSection = suppliedSection ?? article.dataset.activeSection ?? "service";
    const creatingWorkspace = activeSection === "workspaces" && openCreate;
    const creatingSession = activeSection === "sessions" && openCreate;
    /** @type {Element | null} */
    let envPanel = null;
    let busy = false;
    let dirtyWhileBusy = false;
    let refreshDepth = initialLoading ? 1 : 0;
    let pendingInitialLoad = initialLoading;
    let mounted = false;
    /** @type {readonly WorkspaceSummary[]} */
    let knownWorkspaces = preloadedWorkspaces ?? [];

    /** @type {ReturnType<typeof import("./workspace-settings-session.js").mountWorkspaceAndSessionSettings> | null} */
    let sessionController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-actors.js").mountActorsSection> | null} */
    let actorsController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-models.js").mountModelsSection> | null} */
    let modelsController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-help.js").mountHelpAboutSection> | null} */
    let helpAboutController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-families.js").mountFamilyAndEnvSections> | null} */
    let familiesEnvController = null;
    /** @type {ReturnType<typeof import("./schedule-panel.js").mountSchedulePanel> | null} */
    let schedulePanelController = null;

    /** @returns {WorkspaceSummary | null} */
    function resolveActiveWorkspace() {
        const ctx = getContext();
        return knownWorkspaces.find((ws) => (ctx.workspaceId > 0 && ws.id === ctx.workspaceId) || (ctx.workspaceName !== "" && ws.name === ctx.workspaceName))
            ?? currentWorkspace;
    }

    /** @param {string} kind @param {Record<string, unknown>} [params] @param {AbortSignal} [signal] */
    const invokeModelSearch = async (kind, params = {}, signal) => {
        const ctx = getContext();
        const deadline = createDeadline([ctx.signal, signal]);
        try {
            return await managementAction(kind, params, ctx.sessionName !== null ? `${ctx.workspaceId}#${ctx.sessionName}` : "", deadline.signal, {
                workspaceId: ctx.workspaceId,
            });
        } finally {
            deadline.cleanup();
        }
    };

    function syncLoadingState() {
        the(article, "ws-settings-loading", busy || refreshDepth > 0 ? "true" : null);
    }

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
        the(article, {
            "ws-settings-loading": nextBusy || refreshDepth > 0 ? "true" : null,
            "ws-settings-busy": nextBusy,
            "ws-settings-message": message,
            "ws-settings-recovery": recovery,
            "env-busy": nextBusy,
        });
        const feedbackBox = $(article, "[data-settings-feedback]");
        if (feedbackBox instanceof HTMLElement) {
            feedbackBox.dataset.feedbackLevel = effectiveLevel;
            feedbackBox.hidden = effectiveLevel === "idle";
            const urgent = effectiveLevel === "error" || effectiveLevel === "warning";
            feedbackBox.setAttribute("role", urgent ? "alert" : "status");
            feedbackBox.setAttribute("aria-live", urgent ? "assertive" : "polite");
            if (urgent && typeof feedbackBox.getBoundingClientRect === "function") {
                const rect = feedbackBox.getBoundingClientRect();
                if (rect.top < 0 || rect.bottom > window.innerHeight) {
                    feedbackBox.scrollIntoView?.({ block: "nearest" });
                }
            }
        }
        if (envPanel) {
            the(envPanel, "env-busy", nextBusy);
        }
    }

    /**
     * @param {string} kind
     * @param {Record<string, unknown>} [params]
     * @param {{ requireSession?: boolean, signal?: AbortSignal }} [opts]
     */
    async function invoke(kind, params = {}, opts = {}) {
        const ctx = getContext();
        const deadline = createDeadline([ctx.signal, opts.signal]);
        try {
            deadline.signal.throwIfAborted();
            const sessionId = ctx.sessionName !== null ? `${ctx.workspaceId}#${ctx.sessionName}` : "";
            if (opts.requireSession && !sessionId) {
                throw new Error("Open a session tab to manage session-scoped settings.");
            }
            return await managementAction(kind, params, sessionId, deadline.signal, {
                workspaceId: ctx.workspaceId,
            });
        } finally {
            deadline.cleanup();
        }
    }

    /** @param {(signal: AbortSignal) => Promise<string>} work */
    async function runMutation(work) {
        if (busy) return;
        const ctx = getContext();
        dirtyWhileBusy = false;
        let feedbackSettled = false;
        setFeedback(true, "Running…", "", "info");
        try {
            ctx.signal.throwIfAborted();
            const summary = await work(ctx.signal);
            ctx.signal.throwIfAborted();
            while (dirtyWhileBusy && !ctx.signal.aborted) {
                dirtyWhileBusy = false;
                await refreshActiveSection(false, true);
            }
            setFeedback(false, summary, "", "success");
            feedbackSettled = true;
        } catch (error) {
            if (isPageDeparture(error)) {
                setFeedback(false, "", "", "idle");
                feedbackSettled = true;
                return;
            }
            const { message, recovery } = await describeFailure(error);
            if (dirtyWhileBusy && !ctx.signal.aborted) {
                dirtyWhileBusy = false;
                await refreshActiveSection(false, true);
            }
            setFeedback(false, ctx.signal.aborted ? "Response not confirmed." : message, recovery, "error");
            feedbackSettled = true;
        } finally {
            if (!feedbackSettled) {
                dirtyWhileBusy = false;
                setFeedback(false, "", "", "idle");
            }
        }
    }

    function currentEffectiveScope() {
        const ctx = getContext();
        return resolveSettingsScope(activeSection, {
            workspace: ctx.workspaceName || null,
            session: ctx.sessionName,
        });
    }

    /** @param {readonly WorkspaceSummary[]} workspaces */
    function renderWorkspaceSelect(workspaces) {
        knownWorkspaces = workspaces;
        if (scopeBar instanceof HTMLElement) {
            populateScopeWorkspaceSelect(scopeBar, workspaces, {
                ctx: getContext(),
                effectiveScope: currentEffectiveScope(),
                creatingWorkspace,
            });
        }
    }

    /** @param {readonly { readonly name: string, readonly title?: string | null, readonly archived?: boolean }[]} sessions */
    function renderSessionSelect(sessions) {
        if (scopeBar instanceof HTMLElement) {
            const ws = resolveActiveWorkspace();
            populateScopeSessionSelect(scopeBar, sessions, {
                ctx: getContext(),
                effectiveScope: currentEffectiveScope(),
                creatingSession,
                workspaceArchived: article.dataset.workspaceArchived === "true",
                canCreateSession: ws ? resolveWorkspaceSessionAccess(ws) : true,
            });
        }
    }

    /** @param {string} section @param {SettingsScope | null} [scopeOverride] */
    function isSectionAvailable(section, scopeOverride = currentEffectiveScope()) {
        if (!declaredSections.has(section)) return false;
        return isSettingsSectionAvailable(section, {
            scope: scopeOverride,
            sessionName: getContext().sessionName,
            workspace: resolveActiveWorkspace(),
            openCreate: section === activeSection ? openCreate : false,
        });
    }

    function syncMembersPanelChrome() {
        const membersPanel = $(article, '[data-settings-panel="members"]');
        if (!(membersPanel instanceof HTMLElement)) return;
        const ctx = getContext();
        const isHeadless = ctx.hasProjectRoot === false;
        const headlessEl = $(membersPanel, "[data-files-headless]");
        const bodyWrap = $(membersPanel, "[data-members-body]");
        const openFilesLink = $(membersPanel, "a[data-members-open-files]");
        if (headlessEl instanceof HTMLElement) headlessEl.hidden = !isHeadless;
        if (bodyWrap instanceof HTMLElement) bodyWrap.hidden = isHeadless;
        if (openFilesLink instanceof HTMLAnchorElement) {
            const dest = !isHeadless && ctx.fileAccess !== "none" && ctx.workspaceName
                ? filesPath(ctx.workspaceName)
                : null;
            openFilesLink.hidden = dest === null;
            if (dest !== null) openFilesLink.href = dest;
        }
    }

    /**
     * @param {boolean} [usePreloaded]
     * @param {boolean} [preserveFeedback]
     */
    async function refreshActiveSection(usePreloaded = false, preserveFeedback = false) {
        if (isPageUnloading()) return;
        const releaseInitialLoad = () => {
            if (!pendingInitialLoad) return;
            pendingInitialLoad = false;
            refreshDepth = Math.max(0, refreshDepth - 1);
            syncLoadingState();
        };
        if (!isSectionAvailable(activeSection)) {
            const activePanel = $(article, `[data-settings-panel="${activeSection}"]`);
            if (activePanel instanceof HTMLElement) activePanel.hidden = true;
            if (!busy && !preserveFeedback) setFeedback(false, "This settings section is unavailable for this workspace.", "", "warning");
            releaseInitialLoad();
            return;
        }
        const activePanel = $(article, `[data-settings-panel="${activeSection}"]`);
        if (activePanel instanceof HTMLElement) activePanel.hidden = false;

        if (!isSettingsSection(activeSection)) {
            if (!busy && !preserveFeedback) setFeedback(false, "", "", "idle");
            releaseInitialLoad();
            return;
        }
        if (activeSection === "help") {
            helpAboutController?.applyHelpFilter();
            helpAboutController?.syncAboutPanel();
            if (serviceVersion() === null) {
                const ctx = getContext();
                await managementAction("workspace.list", {}, "", ctx.signal).catch(() => null);
                helpAboutController?.syncAboutPanel();
            }
            if (!busy && !preserveFeedback) setFeedback(false, "", "", "idle");
            releaseInitialLoad();
            return;
        }
        const ctx = getContext();
        const effectiveScope = currentEffectiveScope();
        const allowsWithoutWorkspace = activeSection === "service"
            || activeSection === "workspaces"
            || (SERVICE_CAPABLE_SECTIONS.has(activeSection) && effectiveScope === "service");
        if (!allowsWithoutWorkspace && ctx.workspaceId <= 0) {
            if (!busy && !preserveFeedback) setFeedback(false, "", "", "idle");
            releaseInitialLoad();
            return;
        }
        if (!busy && !preserveFeedback) {
            setFeedback(false, "", "", "idle");
        }
        dirtyWhileBusy = false;
        refreshDepth += 1;
        syncLoadingState();
        try {
            if (activeSection === "service") {
                await sessionController?.loadServiceSection(usePreloaded ? preloadedWorkspaces : undefined);
                return;
            }
            if (activeSection === "workspaces") {
                await sessionController?.loadWorkspaceSection(usePreloaded
                    ? {
                        ...(preloadedWorkspaces !== undefined ? { workspaces: preloadedWorkspaces } : {}),
                        ...(preloadedSessions !== undefined ? { sessions: preloadedSessions } : {}),
                    }
                    : undefined);
                return;
            }
            if (activeSection === "sessions") {
                await sessionController?.loadSessionSection(usePreloaded ? preloadedSessions : undefined);
                return;
            }
            if (activeSection === "actors") {
                await actorsController?.loadActorsSection();
                return;
            }
            if (activeSection === "models") {
                await modelsController?.loadModelsCatalog();
                return;
            }
            if (activeSection === "env") {
                await familiesEnvController?.loadEnvSection();
                return;
            }
            if (activeSection === "members") {
                syncMembersPanelChrome();
                if (ctx.hasProjectRoot !== false) {
                    await familiesEnvController?.loadFamilySection("members");
                }
                return;
            }
            await familiesEnvController?.loadFamilySection(activeSection);
            ctx.signal.throwIfAborted();
            if (activeSection === "schedule" && schedulePanelController) {
                await schedulePanelController.refreshAuxiliaryData();
            }
        } catch (error) {
            if (isPageDeparture(error)) return;
            const { message, recovery } = await describeFailure(error);
            if (!busy) {
                setFeedback(false, ctx.signal.aborted ? "Response not confirmed." : message, recovery, "error");
            }
        } finally {
            refreshDepth = Math.max(0, refreshDepth - 1);
            if (pendingInitialLoad) {
                pendingInitialLoad = false;
                refreshDepth = Math.max(0, refreshDepth - 1);
            }
            if (busy) {
                the(article, { "ws-settings-busy": true, "env-busy": true });
            }
            syncLoadingState();
        }
    }

    function prefillScheduleTarget() {
        schedulePanelController?.prefillTarget();
    }

    function syncPolicyVisibility() {
        const policy = daemonPolicy();
        const effectiveScope = currentEffectiveScope();
        const activeWs = resolveActiveWorkspace();
        for (const item of $$(article, "ul[data-service-subnav] [data-settings-section]")) {
            const raw = item.getAttribute("data-settings-section");
            if (raw === null || !declaredSections.has(raw)) continue;
            const navItem = item.parentElement;
            if (navItem instanceof HTMLElement) {
                navItem.hidden = !isSectionAvailable(raw, effectiveScope);
            }
        }
        if (scopeBar instanceof HTMLElement) {
            const showService = canAccessServiceSettings(policy);
            const svcLink = $(scopeBar, 'a[data-scope-link="service"]');
            const svcSep = $(scopeBar, "[data-scope-service-sep]");
            if (svcLink instanceof HTMLAnchorElement) {
                svcLink.hidden = !showService;
                if (showService && FAMILY_SECTIONS.has(activeSection) && !isSectionAvailable(activeSection, "service")) {
                    svcLink.setAttribute("href", from === "search" ? "/settings/service?from=search" : "/settings/service");
                }
            }
            if (svcSep instanceof HTMLElement) svcSep.hidden = !showService;

            const allowSessionSeg = activeWs ? resolveWorkspaceSessionAccess(activeWs, policy) : true;
            if (!allowSessionSeg) {
                const sessSep = $(scopeBar, "[data-scope-session-sep]");
                const sessSeg = $(scopeBar, '[data-scope-segment="session"]');
                if (sessSep instanceof HTMLElement) sessSep.hidden = true;
                if (sessSeg instanceof HTMLElement) sessSeg.hidden = true;
            }
        }
        familiesEnvController?.applyDaemonPolicy(policy);
        modelsController?.applyDaemonPolicy(policy);
        actorsController?.syncPolicy();
        if (activeSection === "members") syncMembersPanelChrome();
        const activePanel = $(article, `[data-settings-panel="${activeSection}"]`);
        if (!isSectionAvailable(activeSection, effectiveScope)) {
            if (activePanel instanceof HTMLElement) activePanel.hidden = true;
            if (!busy) setFeedback(false, "This settings section is unavailable for this workspace.", "", "warning");
        } else if (activePanel instanceof HTMLElement) {
            activePanel.hidden = false;
        }
    }

    async function ensureMounted() {
        if (mounted) return;
        mounted = true;
        article.dataset.activeSection = activeSection;

        if (preloadedWorkspaces !== undefined) renderWorkspaceSelect(preloadedWorkspaces);
        if (preloadedSessions !== undefined) renderSessionSelect(preloadedSessions.sessions);

        if (scopeBar instanceof HTMLElement) {
            wireScopeBarNavigation(scopeBar, {
                activeSection,
                creatingWorkspace,
                creatingSession,
                getContext,
                getWorkspaces: () => knownWorkspaces,
            });
        }

        if (activeSection === "schedule") {
            const host = $(article, "[data-settings-subsystems]") ?? article;
            if (!$(article, '[data-settings-panel="schedule"]')) {
                const schedulePanel = $.clone(host, "#workspace-settings-schedule");
                if (schedulePanel instanceof HTMLElement) schedulePanel.hidden = true;
            }
        } else if (SUBSYSTEM_TEMPLATE_SECTIONS.has(activeSection)) {
            const host = $(article, "[data-settings-subsystems]") ?? article;
            if (!$(article, `[data-settings-panel="${activeSection}"]`)) {
                const panel = $.clone(host, `#settings-panel-${activeSection}`);
                if (panel instanceof HTMLElement) panel.hidden = true;
            }
            if (activeSection === "help" && !$(article, "[data-about-section]")) {
                $.clone(article, "#workspace-settings-about");
            }
        }

        if (activeSection === "env") {
            const envOutlet = $(article, "[data-ws-env-outlet]");
            if (envOutlet && !envPanel) {
                envPanel = $.clone(envOutlet, "#command-env");
                const envSetForm = $(envPanel, "form[data-env-set-form]");
                const envFormOutlet = $(article, "[data-ws-env-form-outlet]");
                if (envSetForm && envFormOutlet) {
                    envFormOutlet.replaceWith(envSetForm);
                }
            }
        }

        if (activeSection === "service" || activeSection === "workspaces" || activeSection === "sessions") {
            const { mountWorkspaceAndSessionSettings } = await import("./workspace-settings-session.js");
            if (getContext().signal.aborted) return;
            sessionController = mountWorkspaceAndSessionSettings(article, {
                getContext,
                invoke,
                runMutation,
                refreshSessionsSection: () => refreshActiveSection(false),
                refreshWorkspacesSection: () => refreshActiveSection(false),
                onWorkspacesLoaded: (workspaces) => { renderWorkspaceSelect(workspaces); },
                onSessionsLoaded: (sessions) => { renderSessionSelect(sessions); },
                openCreate,
            });
        } else if (activeSection === "actors") {
            const { mountActorsSection } = await import("./workspace-settings-actors.js");
            if (getContext().signal.aborted) return;
            actorsController = mountActorsSection(article, {
                getContext,
                getWorkspace: resolveActiveWorkspace,
                invoke,
                runMutation,
                setFeedback,
                isBusy: () => busy,
            });
        } else if (activeSection === "models") {
            const { mountModelsSection } = await import("./workspace-settings-models.js");
            if (getContext().signal.aborted) return;
            modelsController = mountModelsSection(article, {
                getContext,
                getScope: () => currentEffectiveScope() ?? "service",
                getWorkspace: resolveActiveWorkspace,
                invoke,
                runMutation,
                setFeedback,
                isBusy: () => busy,
                invokeModelSearch,
                initialQuery,
                onRefreshModels: () => refreshActiveSection(false),
            });
        } else if (activeSection === "help") {
            const { mountHelpAboutSection } = await import("./workspace-settings-help.js");
            if (getContext().signal.aborted) return;
            helpAboutController = mountHelpAboutSection(article, { initialHelpFilter });
        } else if (FAMILY_SECTIONS.has(activeSection)) {
            const [{ mountFamilyAndEnvSections }, scheduleMod] = await Promise.all([
                import("./workspace-settings-families.js"),
                activeSection === "schedule" ? import("./schedule-panel.js") : Promise.resolve(null),
            ]);
            if (getContext().signal.aborted) return;
            if (activeSection === "schedule" && scheduleMod) {
                const schedulePanelEl = $(article, '[data-settings-panel="schedule"]');
                if (schedulePanelEl instanceof HTMLElement) {
                    schedulePanelController = scheduleMod.mountSchedulePanel(schedulePanelEl, {
                        getContext,
                        invoke,
                        invokeForSession: async (kind, params, targetSession, signal) => {
                            const ctx = getContext();
                            const deadline = createDeadline([ctx.signal, signal]);
                            try {
                                return await managementAction(kind, params, `${ctx.workspaceId}#${targetSession}`, deadline.signal, {
                                    workspaceId: ctx.workspaceId,
                                });
                            } finally {
                                deadline.cleanup();
                            }
                        },
                        runMutation,
                        setFeedback,
                        isBusy: () => busy,
                        refreshList: () => familiesEnvController?.loadFamilySection("schedule") ?? Promise.resolve(),
                    });
                }
            }
            familiesEnvController = mountFamilyAndEnvSections(article, {
                getContext,
                invoke,
                runMutation,
                setFeedback,
                isBusy: () => busy,
                invokeModelSearch,
                envPanel,
                activeFamily: activeSection,
                onRenderScheduleList: (res) => { schedulePanelController?.renderList(res); },
                onRefreshSection: () => refreshActiveSection(false),
                onSectionRefreshStart: (family) => {
                    if (family === activeSection) {
                        dirtyWhileBusy = false;
                    }
                },
            });
        }

        const offPolicy = onDaemonPolicy(() => { syncPolicyVisibility(); });
        syncPolicyVisibility();

        const navigateReturn = () => {
            const ctx = getContext();
            const ws = resolveActiveWorkspace();
            const dest = settingsReturnHref({
                workspace: ctx.workspaceName || null,
                session: ctx.sessionName,
                from,
                chatAllowed: ws ? resolveWorkspaceChatAccess(ws) : hasAnyChatPolicy(),
                filesAllowed: Boolean(ctx.hasProjectRoot && ctx.fileAccess !== "none"),
                searchAllowed: hasAnySearchPolicy(),
            });
            navigateTo(dest);
        };

        const offEscape = on.target(document, "keydown", (event) => {
            if (!(event instanceof KeyboardEvent) || isImeComposing(event) || event.key !== "Escape" || event.defaultPrevented) return;
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if ($("dialog[open]") || $(article, '[role="combobox"][aria-expanded="true"]')) return;
            const target = event.target;
            if (
                target instanceof HTMLInputElement
                || target instanceof HTMLTextAreaElement
                || target instanceof HTMLSelectElement
                || (target instanceof HTMLElement && target.isContentEditable)
            ) {
                return;
            }
            event.preventDefault();
            navigateReturn();
        });

        on.target(getContext().signal, "abort", () => {
            offPolicy();
            offEscape();
            sessionController?.dispose();
            actorsController?.dispose();
            modelsController?.dispose();
            helpAboutController?.dispose();
            familiesEnvController?.dispose();
            schedulePanelController?.dispose();
        });

        on(article, "click", "[data-feedback-dismiss]", () => {
            if (!busy) setFeedback(false, "", "", "idle");
        });

        on(article, "click", "details[data-family-disclosure] > summary", (_event, summary) => {
            if (!busy) setFeedback(false, "", "", "idle");
            const details = summary.parentElement;
            if (details instanceof HTMLDetailsElement && details.dataset.familyDisclosure === "schedule" && !details.open) {
                prefillScheduleTarget();
            }
        });
    }

    await ensureMounted();

    return {
        canDiscardUnsavedChanges: () => true,
        /** Hydrate the mounted active section and dispatch `plurnk:settings-section`. */
        open() {
            if (activeSection === "schedule") prefillScheduleTarget();
            const ctx = getContext();
            // {§web-settings-extensions} Notify host extension scripts of the active section alongside `data-active-section`.
            article.dispatchEvent(new CustomEvent("plurnk:settings-section", {
                detail: {
                    section: activeSection,
                    workspaceName: ctx.workspaceName,
                    sessionName: ctx.sessionName,
                },
            }));
            void refreshActiveSection(true);
        },
        /** @param {string} familyOrTopic */
        notifyChanged(familyOrTopic) {
            if (isPageUnloading() || !isSettingsSection(activeSection) || activeSection === "help") return;
            if (!topicAffectsActiveSection(activeSection, familyOrTopic)) return;
            if (busy) {
                dirtyWhileBusy = true;
                return;
            }
            void refreshActiveSection(false, true);
        },
    };
}
