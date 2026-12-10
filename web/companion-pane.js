// {§web-companion-pane} Dockable right-hand Companion Pane (`>= 64rem`) beside the live chat session
// with zero WebSocket teardown, URL `?pane=&scope=&file=` sync, Back/Forward support, and accessible splitter.

import { $, $$, on, the } from "on_the_money";
import {
    directoryPath,
    resolveSettingsScope,
    scopeTargetHref,
    settingsPath,
    workbenchPaneHref,
} from "../src/directory-addresses.js";
import { createDeadline } from "./deadline.js";
import { onDaemonPolicy } from "./endpoints.js";
import describeFailure from "./failure.js";
import { isPageDeparture, navigateTo } from "./page-lifetime.js";
import { renderScopeBarDom } from "./workspace-records.js";
import {
    createWorkspaceSettingsController,
    dispatchSettingsNotification,
    isSettingsSectionAvailable,
} from "./workspace-settings.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("../src/directory-addresses.js").SettingsScope} SettingsScope */

const WIDE_MEDIA_QUERY = "(min-width: 64rem)";
const SPLIT_STORAGE_KEY = "plurnk_companion_split";
const MIN_SPLIT_STEP = 30;
const MAX_SPLIT_STEP = 70;
const DEFAULT_SPLIT_STEP = 50;
const SPLIT_STEP_SIZE = 5;

const DOCKABLE_SECTIONS = new Set([
    "members",
    "workspaces",
    "sessions",
    "models",
    "mcp",
    "skills",
    "schedule",
    "personas",
    "env",
    "help",
]);
const MULTI_SCOPE_SECTIONS = new Set(["models", "personas", "mcp", "skills", "env"]);
const THREE_SCOPE_SECTIONS = new Set(["models", "personas", "env"]);

/** @param {unknown} raw @returns {number} */
function clampSplitStep(raw) {
    const num = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
    if (!Number.isFinite(num)) return DEFAULT_SPLIT_STEP;
    const snapped = Math.round(num / SPLIT_STEP_SIZE) * SPLIT_STEP_SIZE;
    return Math.max(MIN_SPLIT_STEP, Math.min(MAX_SPLIT_STEP, snapped));
}

/** @returns {number} */
function readStoredSplitStep() {
    try {
        const stored = globalThis.sessionStorage?.getItem(SPLIT_STORAGE_KEY);
        return stored !== null && stored !== undefined ? clampSplitStep(stored) : DEFAULT_SPLIT_STEP;
    } catch {
        return DEFAULT_SPLIT_STEP;
    }
}

/** @param {number} step */
function writeStoredSplitStep(step) {
    try {
        globalThis.sessionStorage?.setItem(SPLIT_STORAGE_KEY, String(step));
    } catch {
        // Ignore restricted sessionStorage environments.
    }
}

/** @returns {boolean} */
export function isCompanionViewportWide() {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(WIDE_MEDIA_QUERY).matches;
}

/** @param {unknown} raw @returns {SettingsScope | null} */
function parseScopeParam(raw) {
    return raw === "service" || raw === "workspace" || raw === "session" ? raw : null;
}

/**
 * Parse `?pane=<section>[&scope=<scope>][&file=<path>]` from a URL search string.
 * @param {string} search
 * @returns {{ readonly pane: string, readonly file: string | null, readonly scope: SettingsScope | null } | null}
 */
export function parseCompanionQuery(search) {
    const params = new URLSearchParams(search);
    const pane = (params.get("pane") ?? "").trim();
    if (!DOCKABLE_SECTIONS.has(pane)) return null;
    const rawFile = (params.get("file") ?? "").trim();
    const rawScope = parseScopeParam((params.get("scope") ?? "").trim());
    return {
        pane,
        file: pane === "members" && rawFile !== "" ? rawFile : null,
        scope: MULTI_SCOPE_SECTIONS.has(pane) ? rawScope : null,
    };
}

/**
 * {§web-companion-pane} Create the dockable Companion Pane manager for a workspace workbench (`GET /~/<workspace>`).
 * @param {{
 *   readonly tabs: HTMLElement,
 *   readonly getWorkspaceId: () => number,
 *   readonly getWorkspaceName: () => string,
 *   readonly getSelectedSessionName: () => string | null,
 *   readonly getHasProjectRoot: () => boolean | null,
 *   readonly getFileAccess?: () => import("./endpoints.js").FileAccessLevel,
 *   readonly onStateChange?: (open: boolean) => void,
 *   readonly onNavigateWorkbenchSession?: (sessionName: string | null) => void,
 *   readonly signal: AbortSignal,
 * }} deps
 */
export function createCompanionPane({
    tabs,
    getWorkspaceId,
    getWorkspaceName,
    getSelectedSessionName,
    getHasProjectRoot,
    getFileAccess,
    onStateChange,
    onNavigateWorkbenchSession,
    signal,
}) {
    /** @type {HTMLElement | null} */
    let splitterEl = null;
    /** @type {HTMLElement | null} */
    let paneEl = null;
    /** @type {HTMLElement | null} */
    let settingsHostEl = null;
    /** @type {string | null} */
    let currentSection = null;
    /** @type {string | null} */
    let currentFile = null;
    /** @type {SettingsScope | null} */
    let currentScopeOverride = null;
    /** @type {SettingsScope | null} */
    let currentEffectiveScope = null;
    /** @type {{ abort: () => void, cleanup: () => void } | null} */
    let sectionLifetime = null;
    /** @type {Awaited<ReturnType<typeof createWorkspaceSettingsController>> | null} */
    let settingsController = null;
    let splitStep = readStoredSplitStep();
    let mountSeq = 0;

    /**
     * @param {string} section
     * @param {SettingsScope | null} requestedScope
     * @returns {SettingsScope | null}
     */
    function resolveEffectiveScope(section, requestedScope) {
        const wsName = getWorkspaceName() || null;
        const sessName = getSelectedSessionName();
        const natural = resolveSettingsScope(section, { workspace: wsName, session: sessName });
        if (natural === null || !MULTI_SCOPE_SECTIONS.has(section)) return natural;
        if (requestedScope === "service") return "service";
        if (requestedScope === "workspace") return "workspace";
        if (requestedScope === "session" && THREE_SCOPE_SECTIONS.has(section) && sessName !== null) return "session";
        return natural;
    }

    /** @param {number} nextStep */
    function applySplitStep(nextStep) {
        splitStep = clampSplitStep(nextStep);
        the(document.body, "split-ratio", String(splitStep));
        if (splitterEl instanceof HTMLElement) {
            splitterEl.setAttribute("aria-valuenow", String(splitStep));
        }
        writeStoredSplitStep(splitStep);
    }

    function syncExpandLink() {
        if (!(paneEl instanceof HTMLElement) || currentSection === null) return;
        const expandLink = $(paneEl, "a[data-companion-expand]");
        if (!(expandLink instanceof HTMLAnchorElement)) return;
        const wsName = getWorkspaceName() || null;
        const sessName = getSelectedSessionName();
        const extra = currentSection === "members" && currentFile ? { file: currentFile } : undefined;
        const href = currentEffectiveScope !== null && MULTI_SCOPE_SECTIONS.has(currentSection)
            ? (scopeTargetHref(currentEffectiveScope, currentSection, { workspace: wsName, session: sessName, extra }) ?? `/settings/${currentSection}`)
            : (settingsPath(currentSection, { workspace: wsName, session: sessName, extra }) ?? `/settings/${currentSection}`);
        expandLink.href = href;
    }

    function syncHeaderTabs() {
        if (!(paneEl instanceof HTMLElement)) return;
        const sessName = getSelectedSessionName();
        for (const btn of $$(paneEl, "button[data-companion-tab]")) {
            if (!(btn instanceof HTMLButtonElement)) continue;
            const sec = btn.dataset.companionTab ?? "";
            if (sec === currentSection) btn.setAttribute("aria-current", "page");
            else btn.removeAttribute("aria-current");
            const navItem = btn.parentElement;
            if (navItem instanceof HTMLElement) {
                const naturalScope = resolveSettingsScope(sec, {
                    workspace: getWorkspaceName() || null,
                    session: sessName,
                });
                navItem.hidden = !isSettingsSectionAvailable(sec, { scope: naturalScope, sessionName: sessName });
            }
        }
    }

    function syncDockedScopeBar() {
        if (!(settingsHostEl instanceof HTMLElement) || currentSection === null) return;
        const scopeBar = $(settingsHostEl, "[data-service-scope-bar]");
        if (!(scopeBar instanceof HTMLElement)) return;
        if (!MULTI_SCOPE_SECTIONS.has(currentSection) || currentEffectiveScope === null) {
            scopeBar.hidden = true;
            return;
        }
        const wsName = getWorkspaceName();
        const sessName = getSelectedSessionName();
        const showSess = THREE_SCOPE_SECTIONS.has(currentSection) && wsName !== "" && sessName !== null && sessName !== "";
        const svcAvailable = isSettingsSectionAvailable(currentSection, { scope: "service", sessionName: sessName });
        scopeBar.hidden = false;
        renderScopeBarDom(settingsHostEl, scopeBar, {
            section: currentSection,
            activeScope: currentEffectiveScope,
            workspaceName: wsName,
            sessionName: sessName,
            workspaceGlyph: getHasProjectRoot() ? "🗂️" : "☁️",
            showSessionOverride: showSess,
            serviceAvailable: svcAvailable,
            explicitScopeLinks: true,
        });
    }

    /** @param {"push" | "replace" | "none"} mode */
    function syncUrl(mode) {
        if (mode === "none" || typeof history !== "object") return;
        const wsName = getWorkspaceName();
        const sessName = getSelectedSessionName();
        if (!wsName) return;
        let nextUrl;
        if (currentSection !== null) {
            nextUrl = workbenchPaneHref({
                workspace: wsName,
                session: sessName,
                pane: currentSection,
                scope: currentEffectiveScope,
                file: currentSection === "members" ? currentFile : null,
            });
        } else {
            nextUrl = sessName !== null
                ? directoryPath({ kind: "session", workspace: wsName, session: sessName })
                : directoryPath({ kind: "workspace", workspace: wsName });
        }
        if (nextUrl === null) return;
        const currentFull = `${location.pathname}${location.search}${location.hash}`;
        if (currentFull === nextUrl) return;
        if (mode === "push") history.pushState(null, "", nextUrl);
        else history.replaceState(null, "", nextUrl);
    }

    function ensureShellMounted() {
        if (splitterEl !== null && paneEl !== null) return;
        const clonedSplitter = $.clone(tabs, "#companion-splitter-template", { position: "afterend" });
        const clonedPane = $.clone(clonedSplitter, "#companion-pane-template", { position: "afterend" });
        if (!(clonedSplitter instanceof HTMLElement) || !(clonedPane instanceof HTMLElement)) {
            throw new Error("Companion pane templates are missing.");
        }
        splitterEl = clonedSplitter;
        paneEl = clonedPane;
        applySplitStep(splitStep);

        let dragging = false;
        on(splitterEl, "pointerdown", "#companion-splitter", (event, target) => {
            if (!(event instanceof PointerEvent) || !(target instanceof HTMLElement) || event.button !== 0) return;
            dragging = true;
            target.setPointerCapture?.(event.pointerId);
            the(document.body, "companion-resizing", "true");
            event.preventDefault();
        });
        on(splitterEl, "pointermove", "#companion-splitter", (event) => {
            if (!dragging || !(event instanceof PointerEvent)) return;
            const width = window.innerWidth;
            if (width <= 0) return;
            const pct = (event.clientX / width) * 100;
            applySplitStep(pct);
        });
        const endDrag = () => {
            if (!dragging) return;
            dragging = false;
            the(document.body, "companion-resizing", null);
        };
        on(splitterEl, "pointerup", "#companion-splitter", endDrag);
        on(splitterEl, "pointercancel", "#companion-splitter", endDrag);

        on(splitterEl, "keydown", "#companion-splitter", (event) => {
            if (!(event instanceof KeyboardEvent)) return;
            if (event.key === "ArrowLeft") {
                event.preventDefault();
                applySplitStep(splitStep - SPLIT_STEP_SIZE);
            } else if (event.key === "ArrowRight") {
                event.preventDefault();
                applySplitStep(splitStep + SPLIT_STEP_SIZE);
            } else if (event.key === "Home") {
                event.preventDefault();
                applySplitStep(MIN_SPLIT_STEP);
            } else if (event.key === "End") {
                event.preventDefault();
                applySplitStep(MAX_SPLIT_STEP);
            } else if (event.key === "Enter") {
                event.preventDefault();
                applySplitStep(DEFAULT_SPLIT_STEP);
            }
        });

        on(paneEl, "click", "[data-companion-close]", () => {
            close({ updateHistory: "push" });
        });
        on(paneEl, "click", "[data-companion-tab]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const target = btn.dataset.companionTab;
            if (target && DOCKABLE_SECTIONS.has(target)) {
                void open(target, { updateHistory: "push" });
            }
        });
        on(paneEl, "click", "a[data-scope-link]", (event, link) => {
            if (!(link instanceof HTMLAnchorElement) || currentSection === null) return;
            if (event instanceof MouseEvent && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
            const targetScope = parseScopeParam(link.dataset.scopeLink);
            if (targetScope === null) return;
            event.preventDefault();
            if (targetScope === currentEffectiveScope) return;
            void open(currentSection, { scope: targetScope, updateHistory: "push" });
        });
    }

    function teardownSection() {
        sectionLifetime?.abort();
        sectionLifetime?.cleanup();
        sectionLifetime = null;
        settingsController = null;
        settingsHostEl = null;
    }

    /**
     * Mount or switch the docked companion pane to `section` (optionally setting `scope` or opening `file` in `members`).
     * @param {string} section
     * @param {{ readonly file?: string | null, readonly scope?: SettingsScope | null, readonly updateHistory?: "push" | "replace" | "none" }} [options]
     */
    async function open(section, { file = null, scope = null, updateHistory = "push" } = {}) {
        if (!DOCKABLE_SECTIONS.has(section)) return;
        const resolvedScope = resolveEffectiveScope(section, scope);
        if (!isSettingsSectionAvailable(section, { scope: resolvedScope, sessionName: getSelectedSessionName() })) {
            return;
        }
        if (!isCompanionViewportWide()) {
            if (!(settingsController?.canDiscardUnsavedChanges() ?? true)) return;
            const wsName = getWorkspaceName() || null;
            const sessName = getSelectedSessionName();
            const extra = section === "members" && file ? { file } : undefined;
            const dest = resolvedScope !== null && MULTI_SCOPE_SECTIONS.has(section)
                ? scopeTargetHref(resolvedScope, section, { workspace: wsName, session: sessName, extra })
                : settingsPath(section, { workspace: wsName, session: sessName, extra });
            if (dest !== null) navigateTo(dest);
            return;
        }

        if (currentSection === section && currentEffectiveScope === resolvedScope && settingsController !== null && paneEl !== null) {
            the(document.body, "companion-open", "true");
            onStateChange?.(true);
            if (section === "members") {
                if (typeof file === "string" && file !== "") {
                    currentFile = file;
                    settingsController.openFile(file);
                    syncExpandLink();
                    syncUrl(updateHistory);
                } else if (file === null && currentFile !== null) {
                    currentFile = null;
                    settingsController.closeFile();
                    syncExpandLink();
                    syncUrl(updateHistory);
                }
            }
            return;
        }

        if (!(settingsController?.canDiscardUnsavedChanges() ?? true)) return;

        const seq = ++mountSeq;
        teardownSection();
        ensureShellMounted();
        if (!(paneEl instanceof HTMLElement)) return;

        currentSection = section;
        currentScopeOverride = scope;
        currentEffectiveScope = resolvedScope;
        currentFile = section === "members" ? (file ?? null) : null;
        the(document.body, "companion-open", "true");
        onStateChange?.(true);
        syncHeaderTabs();
        syncExpandLink();
        syncUrl(updateHistory);

        const bodyHost = $(paneEl, "[data-companion-body]");
        if (!(bodyHost instanceof HTMLElement)) return;
        bodyHost.replaceChildren();
        const settingsHost = $.clone(bodyHost, "#companion-settings-host");
        if (!(settingsHost instanceof HTMLElement)) return;
        settingsHostEl = settingsHost;
        settingsHost.dataset.activeSection = section;
        the(settingsHost, "ws-settings-loading", "true");
        syncDockedScopeBar();

        const localAbort = new AbortController();
        const combined = createDeadline([signal, localAbort.signal]);
        sectionLifetime = {
            abort: () => localAbort.abort(),
            cleanup: () => combined.cleanup(),
        };

        try {
            const controller = await createWorkspaceSettingsController(settingsHost, () => {
                const eff = currentEffectiveScope;
                if (eff === "service") {
                    return {
                        workspaceId: 0,
                        workspaceName: "",
                        sessionName: null,
                        hasProjectRoot: null,
                        signal: combined.signal,
                    };
                }
                if (eff === "workspace") {
                    return {
                        workspaceId: getWorkspaceId(),
                        workspaceName: getWorkspaceName(),
                        sessionName: null,
                        hasProjectRoot: getHasProjectRoot(),
                        fileAccess: getFileAccess ? getFileAccess() : "write",
                        signal: combined.signal,
                    };
                }
                return {
                    workspaceId: getWorkspaceId(),
                    workspaceName: getWorkspaceName(),
                    sessionName: getSelectedSessionName(),
                    hasProjectRoot: getHasProjectRoot(),
                    fileAccess: getFileAccess ? getFileAccess() : "write",
                    signal: combined.signal,
                };
            }, {
                activeSection: section,
                initialFile: currentFile ?? "",
                initialLoading: true,
                onFileChange(nextFile) {
                    if (seq !== mountSeq || currentSection !== "members") return;
                    currentFile = nextFile;
                    syncExpandLink();
                    syncUrl("replace");
                },
                onClose() {
                    close({ updateHistory: "push" });
                },
                onNavigateWorkbenchSession,
            });
            if (seq !== mountSeq || combined.signal.aborted) return;
            settingsController = controller;
            controller.open();
        } catch (error) {
            if (seq !== mountSeq || combined.signal.aborted || isPageDeparture(error)) return;
            the(settingsHost, "ws-settings-loading", null);
            const { message, recovery } = await describeFailure(error);
            the(settingsHost, {
                "ws-settings-message": message,
                "ws-settings-recovery": recovery,
            });
            const feedbackBox = $(settingsHost, "[data-settings-feedback]");
            if (feedbackBox instanceof HTMLElement) {
                feedbackBox.dataset.feedbackLevel = "error";
                feedbackBox.hidden = false;
                feedbackBox.setAttribute("role", "alert");
                feedbackBox.setAttribute("aria-live", "assertive");
            }
        }
    }

    /** @param {{ readonly updateHistory?: "push" | "replace" | "none", readonly force?: boolean }} [options] */
    function close({ updateHistory = "push", force = false } = {}) {
        if (!force && !(settingsController?.canDiscardUnsavedChanges() ?? true)) return false;
        mountSeq += 1;
        teardownSection();
        currentSection = null;
        currentFile = null;
        currentScopeOverride = null;
        currentEffectiveScope = null;
        the(document.body, "companion-open", null);
        the(document.body, "companion-resizing", null);
        onStateChange?.(false);
        if (splitterEl !== null) {
            splitterEl.remove();
            splitterEl = null;
        }
        if (paneEl !== null) {
            paneEl.remove();
            paneEl = null;
        }
        syncUrl(updateHistory);
        return true;
    }

    /** @param {string} section */
    function toggle(section) {
        if (currentSection === section && paneEl !== null) {
            close({ updateHistory: "push" });
            return;
        }
        void open(section, { updateHistory: "push" });
    }

    /** @param {Record<string, unknown>} raw */
    function notify(raw) {
        if (settingsController === null) return;
        dispatchSettingsNotification(raw, {
            workspaceId: currentEffectiveScope === "service" ? 0 : getWorkspaceId(),
            controller: settingsController,
            onCurrentWorkspaceRenamed() {
                syncDockedScopeBar();
                syncExpandLink();
                syncUrl("replace");
            },
        });
    }

    const offPolicy = onDaemonPolicy(() => {
        syncHeaderTabs();
        syncDockedScopeBar();
    });

    const offPopstate = on.target(window, "popstate", () => {
        const parsed = parseCompanionQuery(location.search);
        if (parsed === null) {
            if (currentSection !== null) close({ updateHistory: "none", force: true });
        } else {
            void open(parsed.pane, { file: parsed.file, scope: parsed.scope, updateHistory: "none" });
        }
    }, { signal });

    on.target(signal, "abort", () => {
        offPolicy();
        offPopstate();
        close({ updateHistory: "none", force: true });
    });

    function syncSession() {
        if (currentSection !== null) {
            currentEffectiveScope = resolveEffectiveScope(currentSection, currentScopeOverride);
            syncHeaderTabs();
            syncDockedScopeBar();
            syncExpandLink();
        }
        if (settingsController !== null && currentSection !== null && currentSection !== "members" && currentSection !== "help") {
            settingsController.notifyChanged("resync");
        }
    }

    return {
        open,
        toggle,
        close,
        notify,
        syncExpandLink,
        syncSession,
        isOpen: () => currentSection !== null && paneEl !== null,
        activeSection: () => currentSection,
        activeFile: () => currentFile,
    };
}
