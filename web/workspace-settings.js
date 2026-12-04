import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    resolveSettingsScope,
    scopeTargetHref,
    settingsPath,
} from "../src/directory-addresses.js";
import { createDeadline } from "./deadline.js";
import { daemonPolicy, onDaemonPolicy, serviceVersion } from "./endpoints.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { isPageDeparture } from "./page-lifetime.js";
import { isRecord } from "./workspace-records.js";

export { default } from "./workspace-settings-page.js";

/**
 * @typedef {"search" | "service" | "workspaces" | "sessions" | "models" | "mcp" | "skills" | "schedule" | "personas" | "members" | "env" | "help"} SettingsSection
 */

/** @typedef {import("./workspace-settings-families.js").WorkspaceFamily} WorkspaceFamily */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("./workspace-records.js").SessionDirectoryRow} SessionDirectoryRow */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */

const SECTIONS = /** @type {const} */ ([
    "search",
    "service",
    "workspaces",
    "sessions",
    "models",
    "mcp",
    "skills",
    "schedule",
    "personas",
    "members",
    "env",
    "help",
]);
const FAMILY_SECTIONS = new Set(["mcp", "skills", "schedule", "personas", "members", "env"]);
const SUBSYSTEM_TEMPLATE_SECTIONS = new Set(["workspaces", "sessions", "models", "mcp", "skills", "personas", "members", "env", "help"]);
export const SERVICE_CAPABLE_SECTIONS = new Set(["models", "mcp", "skills", "personas", "env"]);

/** @param {unknown} value @returns {value is SettingsSection} */
export const isSettingsSection = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (SECTIONS).includes(value);

/**
 * {§web-workspace-settings} {§web-companion-pane} Check whether a built-in settings section is enabled under `daemonPolicy()`.
 * @param {string} section
 * @param {{ readonly scope?: SettingsScope | null, readonly sessionName?: string | null }} [options]
 * @returns {boolean}
 */
export function isSettingsSectionAvailable(section, { scope = null, sessionName = null } = {}) {
    if (!isSettingsSection(section)) return true;
    const policy = daemonPolicy();
    if (FAMILY_SECTIONS.has(section)) {
        if (Array.isArray(policy?.families) && !policy.families.includes(section)) {
            return false;
        }
        const allowedScopes = policy?.familyScopes?.[/** @type {keyof NonNullable<typeof policy.familyScopes>} */ (section)];
        if (scope !== null && Array.isArray(allowedScopes) && !allowedScopes.includes(scope)) {
            if (!(section === "personas" && scope === "session" && sessionName !== null)) {
                return false;
            }
        }
    }
    if (section === "members" && policy?.projectRoot === "none") {
        return false;
    }
    return true;
}

/**
 * {§web-settings-extensions} Collect built-in and server-rendered host Settings section ids inside `#workspace-settings`.
 * @param {HTMLElement} article
 * @returns {Set<string>}
 */
function declaredSettingsSections(article) {
    /** @type {Set<string>} */
    const sections = new Set(SECTIONS);
    for (const item of $$(article, "[data-settings-section]")) {
        const raw = item.getAttribute("data-settings-section");
        if (raw !== null && raw !== "") sections.add(raw);
    }
    return sections;
}

/**
 * @param {string} activeSection
 * @param {string} familyOrTopic
 * @returns {boolean}
 */
function topicAffectsActiveSection(activeSection, familyOrTopic) {
    return (
        familyOrTopic === "resync"
        || familyOrTopic === activeSection
        || (familyOrTopic === "config" && (activeSection === "env" || activeSection === "models"))
        || (familyOrTopic === "workspaces" && activeSection === "service")
        || (familyOrTopic === "storage" && activeSection === "service")
        || (familyOrTopic === "sessions" && (activeSection === "workspaces" || activeSection === "sessions"))
        || (familyOrTopic === "policy" && (activeSection === "env" || activeSection === "models" || activeSection === "personas"))
        || (familyOrTopic === "personas" && (activeSection === "personas" || activeSection === "schedule"))
        || (familyOrTopic === "mcp" && activeSection === "schedule")
    );
}

/**
 * {§web-workspace-settings} {§web-settings-extensions} Mounts one active section panel inside `#workspace-settings`.
 * @param {HTMLElement} article
 * @param {() => WorkspaceSettingsContext} getContext
 * @param {{
 *   readonly activeSection?: string,
 *   readonly initialQuery?: string,
 *   readonly initialHelpFilter?: string,
 *   readonly initialFile?: string,
 *   readonly initialLoading?: boolean,
 *   readonly openCreate?: boolean,
 *   readonly onFileChange?: (path: string | null) => void,
 *   readonly onClose?: () => void,
 *   readonly onNavigateWorkbenchSession?: (sessionName: string | null) => void,
 *   readonly preloadedWorkspaces?: readonly WorkspaceSummary[],
 *   readonly preloadedSessions?: { readonly sessions: readonly SessionDirectoryRow[], readonly knownNames?: Iterable<string> },
 * }} [options]
 */
export async function createWorkspaceSettingsController(article, getContext, {
    activeSection: suppliedSection,
    initialQuery = "",
    initialHelpFilter = "",
    initialFile = "",
    initialLoading = false,
    openCreate = false,
    onFileChange,
    onClose,
    onNavigateWorkbenchSession,
    preloadedWorkspaces,
    preloadedSessions,
} = {}) {
    const declaredSections = declaredSettingsSections(article);
    const activeSection = suppliedSection ?? article.dataset.activeSection ?? "search";
    const creatingWorkspace = activeSection === "workspaces" && openCreate;
    const creatingSession = activeSection === "sessions" && openCreate;
    /** @type {Element | null} */
    let envPanel = null;
    let busy = false;
    let dirtyWhileBusy = false;
    let refreshDepth = initialLoading ? 1 : 0;
    let pendingInitialLoad = initialLoading;
    let mounted = false;

    /** @type {ReturnType<typeof import("./workspace-settings-session.js").mountWorkspaceAndSessionSettings> | null} */
    let sessionController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-models.js").mountModelsSection> | null} */
    let modelsController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-help.js").mountHelpAboutSection> | null} */
    let helpAboutController = null;
    /** @type {ReturnType<typeof import("./workspace-settings-families.js").mountFamilyAndEnvSections> | null} */
    let familiesEnvController = null;
    /** @type {ReturnType<typeof import("./schedule-panel.js").mountSchedulePanel> | null} */
    let schedulePanelController = null;
    /** @type {ReturnType<typeof import("./workspace-files.js").mountWorkspaceFilesPanel> | null} */
    let filesPanelController = null;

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

    /** @param {boolean} [nextBusy] */
    function syncBusyFieldsets(nextBusy = busy) {
        for (const fieldset of $$(article, 'fieldset[data-bind~="disabled:ws-settings-busy"], fieldset[data-bind~="disabled:env-busy"]')) {
            if (fieldset instanceof HTMLFieldSetElement) fieldset.disabled = nextBusy;
        }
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
            "ws-settings-busy": nextBusy ? "true" : null,
            "ws-settings-message": message,
            "ws-settings-recovery": recovery,
            "env-busy": nextBusy ? "" : null,
        });
        syncBusyFieldsets(nextBusy);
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
            the(envPanel, "env-busy", nextBusy ? "" : null);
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
    function populateScopeWorkspaceSelect(workspaces) {
        const wsSelect = $(article, "select[data-scope-workspace-select]");
        if (!(wsSelect instanceof HTMLSelectElement)) return;
        const ctx = getContext();
        const effectiveScope = currentEffectiveScope();
        const hasBoundWs = !creatingWorkspace
            && effectiveScope !== "service"
            && ctx.workspaceName !== ""
            && directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) !== null;
        const choices = [
            {
                value: "",
                label: hasBoundWs ? "▾" : "Workspace…",
                hidden: hasBoundWs,
                disabled: !hasBoundWs,
            },
            ...workspaces
                .filter((ws) => ws.archivedAt === null || ws.name === ctx.workspaceName)
                .filter((ws) => directoryPath({ kind: "workspace", workspace: ws.name }) !== null)
                .map((ws) => {
                    const glyph = (ws.projectLabel ?? ws.projectRoot) !== null ? "🗂️" : "☁️";
                    const suffix = ws.archivedAt !== null ? " (archived)" : "";
                    return { value: ws.name, label: `${glyph} ${ws.name}${suffix}`, hidden: false, disabled: false };
                }),
            { value: "__new__", label: "+ New workspace…", hidden: false, disabled: false },
        ];
        $.cloneEach(wsSelect, "#setting-option", choices, (optEl, choice) => {
            the(optEl, {
                "option-value": choice.value,
                "option-label": choice.label,
                "option-disabled": choice.disabled ? "" : null,
            });
            if (optEl instanceof HTMLOptionElement) optEl.hidden = choice.hidden;
        });
        wsSelect.value = creatingWorkspace ? "__new__" : "";
    }

    /**
     * @param {readonly { readonly name: string, readonly title?: string | null, readonly archived?: boolean }[]} sessions
     * @param {boolean} [workspaceArchived]
     */
    function populateScopeSessionSelect(sessions, workspaceArchived = article.dataset.workspaceArchived === "true") {
        const sessSelect = $(article, "select[data-scope-session-select]");
        if (!(sessSelect instanceof HTMLSelectElement)) return;
        const ctx = getContext();
        const effectiveScope = currentEffectiveScope();
        const hasBoundSess = !creatingSession
            && effectiveScope === "session"
            && ctx.sessionName !== null
            && ctx.sessionName !== "";
        const choices = [
            {
                value: "",
                label: hasBoundSess ? "▾" : "Session…",
                hidden: hasBoundSess,
                disabled: !hasBoundSess,
            },
            ...sessions
                .filter((row) => !row.archived || row.name === ctx.sessionName)
                .map((row) => {
                    const titlePart = typeof row.title === "string" && row.title.trim() !== "" ? ` — ${row.title.trim()}` : "";
                    const archPart = row.archived ? " (archived)" : "";
                    return { value: row.name, label: `#${row.name}${titlePart}${archPart}`, hidden: false, disabled: false };
                }),
            ...(!workspaceArchived ? [{ value: "__new__", label: "+ New session…", hidden: false, disabled: false }] : []),
        ];
        $.cloneEach(sessSelect, "#setting-option", choices, (optEl, choice) => {
            the(optEl, {
                "option-value": choice.value,
                "option-label": choice.label,
                "option-disabled": choice.disabled ? "" : null,
            });
            if (optEl instanceof HTMLOptionElement) optEl.hidden = choice.hidden;
        });
        sessSelect.value = creatingSession ? "__new__" : "";
    }

    /** @param {string} section @param {SettingsScope | null} [scopeOverride] */
    function isSectionAvailable(section, scopeOverride = currentEffectiveScope()) {
        if (!declaredSections.has(section)) return false;
        return isSettingsSectionAvailable(section, {
            scope: scopeOverride,
            sessionName: getContext().sessionName,
        });
    }

    /**
     * @param {boolean} [usePreloaded]
     * @param {boolean} [preserveFeedback]
     */
    async function refreshActiveSection(usePreloaded = false, preserveFeedback = false) {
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

        if (!isSettingsSection(activeSection) || activeSection === "search") {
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
            if (activeSection === "models") {
                await modelsController?.loadModelsCatalog();
                return;
            }
            if (activeSection === "env") {
                await familiesEnvController?.loadEnvSection();
                return;
            }
            if (activeSection === "members") {
                if (ctx.hasProjectRoot === false) {
                    await filesPanelController?.load(usePreloaded);
                } else {
                    await Promise.all([
                        familiesEnvController?.loadFamilySection("members"),
                        filesPanelController?.load(usePreloaded),
                    ]);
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
            if (busy) syncBusyFieldsets(true);
            syncLoadingState();
        }
    }

    function prefillScheduleTarget() {
        schedulePanelController?.prefillTarget();
    }

    function syncPolicyVisibility() {
        const policy = daemonPolicy();
        const effectiveScope = currentEffectiveScope();
        for (const item of $$(article, "ul[data-settings-nav] [data-settings-section], ul[data-service-subnav] [data-settings-section]")) {
            const raw = item.getAttribute("data-settings-section");
            if (raw === null || !declaredSections.has(raw)) continue;
            const navItem = item.parentElement;
            if (navItem instanceof HTMLElement) {
                const isTopService = item.closest("ul[data-settings-nav]") !== null && raw === "service";
                navItem.hidden = isTopService ? false : !isSectionAvailable(raw, effectiveScope);
            }
        }
        const serviceScopeLink = $(article, 'a[data-scope-link="service"]');
        if (serviceScopeLink instanceof HTMLAnchorElement && FAMILY_SECTIONS.has(activeSection) && !isSectionAvailable(activeSection, "service")) {
            serviceScopeLink.setAttribute("href", "/settings/service");
        }
        familiesEnvController?.applyDaemonPolicy(policy);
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

        if (preloadedWorkspaces !== undefined) populateScopeWorkspaceSelect(preloadedWorkspaces);
        if (preloadedSessions !== undefined) populateScopeSessionSelect(preloadedSessions.sessions);

        on(article, "change", "select[data-scope-workspace-select]", (_event, select) => {
            if (!(select instanceof HTMLSelectElement)) return;
            const val = select.value;
            select.value = creatingWorkspace ? "__new__" : "";
            if (!val) return;
            if (!(filesPanelController?.confirmDiscardIfDirty() ?? true)) return;
            if (val === "__new__") {
                const dest = settingsPath("workspaces", { extra: { new: "1" } }) ?? "/settings/workspaces?new=1";
                location.assign(dest);
                return;
            }
            const baseSection = creatingWorkspace || creatingSession ? "workspaces" : activeSection;
            const dest = scopeTargetHref("workspace", baseSection, {
                workspace: val,
            });
            if (dest !== null) location.assign(dest);
        });

        on(article, "change", "select[data-scope-session-select]", (_event, select) => {
            if (!(select instanceof HTMLSelectElement)) return;
            const val = select.value;
            select.value = creatingSession ? "__new__" : "";
            const ctx = getContext();
            if (!val || !ctx.workspaceName) return;
            if (!(filesPanelController?.confirmDiscardIfDirty() ?? true)) return;
            if (val === "__new__") {
                const dest = settingsPath("sessions", {
                    workspace: ctx.workspaceName,
                    extra: { new: "1" },
                });
                if (dest !== null) location.assign(dest);
                return;
            }
            const baseSection = creatingSession ? "sessions" : activeSection;
            const dest = scopeTargetHref("session", baseSection, {
                workspace: ctx.workspaceName,
                session: val,
            });
            if (dest !== null) location.assign(dest);
        });

        if (activeSection === "schedule") {
            const host = $(article, "[data-settings-subsystems]") ?? article;
            if (!$(article, '[data-settings-panel="schedule"]')) {
                const schedulePanel = $.clone(host, "#workspace-settings-schedule");
                if (schedulePanel instanceof HTMLElement) schedulePanel.hidden = false;
            }
        } else if (SUBSYSTEM_TEMPLATE_SECTIONS.has(activeSection)) {
            const host = $(article, "[data-settings-subsystems]") ?? article;
            if (!$(article, `[data-settings-panel="${activeSection}"]`)) {
                const panel = $.clone(host, `#settings-panel-${activeSection}`);
                if (panel instanceof HTMLElement) panel.hidden = false;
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
                onWorkspacesLoaded: (workspaces) => { populateScopeWorkspaceSelect(workspaces); },
                onSessionsLoaded: (sessions) => { populateScopeSessionSelect(sessions); },
                onNavigateWorkbenchSession,
                openCreate,
            });
        } else if (activeSection === "models") {
            const { mountModelsSection } = await import("./workspace-settings-models.js");
            if (getContext().signal.aborted) return;
            modelsController = mountModelsSection(article, {
                getContext,
                getScope: () => currentEffectiveScope() ?? "service",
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
            const [{ mountFamilyAndEnvSections }, scheduleMod, filesMod] = await Promise.all([
                import("./workspace-settings-families.js"),
                activeSection === "schedule" ? import("./schedule-panel.js") : Promise.resolve(null),
                activeSection === "members" ? import("./workspace-files.js") : Promise.resolve(null),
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
            if (activeSection === "members" && filesMod) {
                const membersPanelEl = $(article, '[data-settings-panel="members"]');
                if (membersPanelEl instanceof HTMLElement) {
                    filesPanelController = filesMod.mountWorkspaceFilesPanel(membersPanelEl, {
                        getContext,
                        invoke,
                        runMutation,
                        setFeedback,
                        initialFile,
                        onFileChange,
                        onRefreshRules: () => familiesEnvController?.loadFamilySection("members") ?? Promise.resolve(),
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
                    if (family === activeSection && family !== "members") {
                        dirtyWhileBusy = false;
                    }
                },
            });
        }

        const offPolicy = onDaemonPolicy(() => { syncPolicyVisibility(); });
        syncPolicyVisibility();

        const navigateClose = () => {
            if (!(filesPanelController?.confirmDiscardIfDirty() ?? true)) return;
            if (onClose) {
                onClose();
                return;
            }
            const closeLink = $(article, "a[data-settings-close]");
            const href = closeLink instanceof HTMLAnchorElement ? closeLink.getAttribute("href") : null;
            if (href) location.assign(href);
        };

        const offEscape = on.target(document, "keydown", (event) => {
            if (!(event instanceof KeyboardEvent) || event.key !== "Escape" || event.defaultPrevented) return;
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
            navigateClose();
        });

        on.target(getContext().signal, "abort", () => {
            offPolicy();
            offEscape();
            sessionController?.dispose();
            modelsController?.dispose();
            helpAboutController?.dispose();
            familiesEnvController?.dispose();
            schedulePanelController?.dispose();
            filesPanelController?.dispose();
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
        canDiscardUnsavedChanges: () => filesPanelController?.confirmDiscardIfDirty() ?? true,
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
            if (!isSettingsSection(activeSection) || activeSection === "search" || activeSection === "help") return;
            if (!topicAffectsActiveSection(activeSection, familyOrTopic)) return;
            if (busy) {
                dirtyWhileBusy = true;
                return;
            }
            void refreshActiveSection(false, true);
        },
        /** {§web-workspace-files} Deliver live Watch `workspace/file-changed` notifications to the Files panel. @param {unknown} payload */
        notifyFileChanged(payload) {
            filesPanelController?.handleFileChanged(payload);
        },
        /** {§web-workspace-files} Open a specific project file inside the Files editor. @param {string} path */
        openFile(path) {
            filesPanelController?.openFile(path);
        },
        /** {§web-workspace-files} Close the active file editor back to the file tree when clean. */
        closeFile() {
            filesPanelController?.closeFile();
        },
    };
}

/**
 * {§web-workspace-settings} {§web-companion-pane} Shared Watch SSE dispatcher across full-page Settings and the docked Companion Pane.
 * @param {unknown} raw
 * @param {{
 *   readonly workspaceId: number,
 *   readonly controller: Pick<Awaited<ReturnType<typeof createWorkspaceSettingsController>>, "notifyChanged" | "notifyFileChanged">,
 *   readonly onCurrentWorkspaceRenamed?: (name: string) => void,
 *   readonly onCurrentWorkspaceDeleted?: () => void,
 * }} options
 */
export function dispatchSettingsNotification(raw, {
    workspaceId,
    controller,
    onCurrentWorkspaceRenamed,
    onCurrentWorkspaceDeleted,
}) {
    if (!isRecord(raw) || typeof raw.event !== "string" || !isRecord(raw.data)) return;
    const { event, data } = raw;
    const notifWorkspaceId = typeof raw.workspaceId === "number" ? raw.workspaceId : null;
    if (event === "workspace/renamed") {
        const id = typeof data.id === "number" ? data.id : notifWorkspaceId;
        const name = typeof data.name === "string" ? data.name : null;
        if (workspaceId > 0 && id === workspaceId && name !== null) {
            onCurrentWorkspaceRenamed?.(name);
        }
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "config/changed") {
        controller.notifyChanged("config");
        return;
    }
    if (event === "storage/changed") {
        controller.notifyChanged("storage");
        return;
    }
    if (event === "workspace/deleted") {
        const deletedId = typeof data.id === "number" ? data.id : notifWorkspaceId;
        if (workspaceId > 0 && deletedId === workspaceId && onCurrentWorkspaceDeleted) {
            onCurrentWorkspaceDeleted();
            return;
        }
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "workspace/created" || event === "workspace/archived") {
        controller.notifyChanged("workspaces");
        return;
    }
    if (event === "functionality/changed" && typeof data.family === "string" && notifWorkspaceId === null) {
        controller.notifyChanged(data.family);
        return;
    }
    if (event === "notifications/snapshot") {
        if (typeof data.reason === "string" && data.reason !== "initial") {
            controller.notifyChanged("resync");
        }
        return;
    }
    if (event === "notifications/resync") {
        controller.notifyChanged("resync");
        return;
    }
    if (workspaceId <= 0 || notifWorkspaceId !== workspaceId) return;
    if (event === "workspace/file-changed") {
        controller.notifyFileChanged(data);
    } else if (event === "session/created" || event === "session/archived" || event === "session/deleted" || event === "session/titled") {
        controller.notifyChanged("sessions");
    } else if (event === "functionality/changed" && typeof data.family === "string") {
        controller.notifyChanged(data.family);
    } else if (event === "session/policy") {
        controller.notifyChanged("policy");
    }
}
