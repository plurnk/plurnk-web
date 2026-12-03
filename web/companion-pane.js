// {§web-companion-pane} Dockable right-hand Companion Pane (`>= 64rem`) beside the live chat session
// with zero WebSocket teardown, URL `?pane=&file=` sync, Back/Forward support, and accessible splitter.

import { $, $$, on, the } from "on_the_money";
import { directoryPath, settingsPath, workbenchPaneHref } from "../src/directory-addresses.js";
import { isRecord } from "./workspace-records.js";
import { createWorkspaceSettingsController } from "./workspace-settings.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */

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

/**
 * Parse `?pane=<section>[&file=<path>]` from a URL search string.
 * @param {string} search
 * @returns {{ readonly pane: string, readonly file: string | null } | null}
 */
export function parseCompanionQuery(search) {
    const params = new URLSearchParams(search);
    const pane = (params.get("pane") ?? "").trim();
    if (!DOCKABLE_SECTIONS.has(pane)) return null;
    const rawFile = (params.get("file") ?? "").trim();
    return {
        pane,
        file: pane === "members" && rawFile !== "" ? rawFile : null,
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
 *   readonly onStateChange?: (open: boolean) => void,
 *   readonly signal: AbortSignal,
 * }} deps
 */
export function createCompanionPane({
    tabs,
    getWorkspaceId,
    getWorkspaceName,
    getSelectedSessionName,
    getHasProjectRoot,
    onStateChange,
    signal,
}) {
    /** @type {HTMLElement | null} */
    let splitterEl = null;
    /** @type {HTMLElement | null} */
    let paneEl = null;
    /** @type {string | null} */
    let currentSection = null;
    /** @type {string | null} */
    let currentFile = null;
    /** @type {AbortController | null} */
    let sectionAbort = null;
    /** @type {Awaited<ReturnType<typeof createWorkspaceSettingsController>> | null} */
    let settingsController = null;
    let splitStep = readStoredSplitStep();
    let mountSeq = 0;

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
        const href = settingsPath(currentSection, {
            workspace: getWorkspaceName() || null,
            session: getSelectedSessionName(),
            extra: currentSection === "members" && currentFile ? { file: currentFile } : undefined,
        }) ?? `/settings/${currentSection}`;
        expandLink.href = href;
    }

    function syncHeaderTabs() {
        if (!(paneEl instanceof HTMLElement)) return;
        for (const btn of $$(paneEl, "button[data-companion-tab]")) {
            if (!(btn instanceof HTMLButtonElement)) continue;
            const sec = btn.dataset.companionTab;
            if (sec === currentSection) btn.setAttribute("aria-current", "page");
            else btn.removeAttribute("aria-current");
        }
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

        // Pointer drag resizing on #companion-splitter (snaps cleanly to 5% discrete data-split-ratio steps).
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

        // Keyboard accessibility on role="separator"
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
    }

    function teardownSection() {
        sectionAbort?.abort();
        sectionAbort = null;
        settingsController = null;
    }

    /**
     * Mount or switch the docked companion pane to `section` (optionally opening `file` in `members`).
     * @param {string} section
     * @param {{ readonly file?: string | null, readonly updateHistory?: "push" | "replace" | "none" }} [options]
     */
    async function open(section, { file = null, updateHistory = "push" } = {}) {
        if (!DOCKABLE_SECTIONS.has(section)) return;
        if (!isCompanionViewportWide()) {
            const dest = settingsPath(section, {
                workspace: getWorkspaceName() || null,
                session: getSelectedSessionName(),
                extra: section === "members" && file ? { file } : undefined,
            });
            if (dest !== null) location.assign(dest);
            return;
        }

        // Fast path: already mounted on `members` and asked to open a file -> open in-place!
        if (currentSection === section && settingsController !== null && paneEl !== null) {
            the(document.body, "companion-open", "true");
            onStateChange?.(true);
            if (section === "members" && typeof file === "string" && file !== "") {
                currentFile = file;
                settingsController.openFile(file);
                syncExpandLink();
                syncUrl(updateHistory);
            }
            return;
        }

        const seq = ++mountSeq;
        teardownSection();
        ensureShellMounted();
        if (!(paneEl instanceof HTMLElement)) return;

        currentSection = section;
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
        settingsHost.dataset.activeSection = section;
        the(settingsHost, "ws-settings-loading", "true");

        const localAbort = new AbortController();
        sectionAbort = localAbort;
        const combinedSignal = AbortSignal.any([signal, localAbort.signal]);

        const controller = await createWorkspaceSettingsController(settingsHost, () => ({
            workspaceId: getWorkspaceId(),
            workspaceName: getWorkspaceName(),
            sessionName: getSelectedSessionName(),
            hasProjectRoot: getHasProjectRoot(),
            signal: combinedSignal,
        }), {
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
        });
        if (seq !== mountSeq || combinedSignal.aborted) return;
        settingsController = controller;
        controller.open();
    }

    /** @param {{ readonly updateHistory?: "push" | "replace" | "none" }} [options] */
    function close({ updateHistory = "push" } = {}) {
        mountSeq += 1;
        teardownSection();
        currentSection = null;
        currentFile = null;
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
    }

    /** @param {string} section */
    function toggle(section) {
        if (currentSection === section && paneEl !== null) {
            close({ updateHistory: "push" });
            return;
        }
        void open(section, { updateHistory: "push" });
    }

    /** Forward live Watch SSE envelopes from the workbench subscription into the docked controller. @param {Record<string, unknown>} raw */
    function notify(raw) {
        if (settingsController === null || !isRecord(raw) || typeof raw.event !== "string") return;
        const { event, data } = raw;
        if (event === "workspace/file-changed") {
            settingsController.notifyFileChanged(data);
            return;
        }
        if (event === "config/changed") {
            settingsController.notifyChanged("config");
        } else if (event === "functionality/changed" && isRecord(data) && typeof data.family === "string") {
            settingsController.notifyChanged(data.family);
        } else if (event === "session/created" || event === "session/archived" || event === "session/deleted" || event === "session/titled") {
            settingsController.notifyChanged("sessions");
        } else if (event === "session/policy") {
            settingsController.notifyChanged("policy");
        } else if (event === "notifications/resync") {
            settingsController.notifyChanged("resync");
        }
    }

    // Restore docked state on browser Back/Forward without disturbing chat WS.
    const offPopstate = on.target(window, "popstate", () => {
        const parsed = parseCompanionQuery(location.search);
        if (parsed === null) {
            if (currentSection !== null) close({ updateHistory: "none" });
        } else {
            void open(parsed.pane, { file: parsed.file, updateHistory: "none" });
        }
    }, { signal });

    on.target(signal, "abort", () => {
        offPopstate();
        close({ updateHistory: "none" });
    });

    /** Sync expand link and refresh session-sensitive docked sections when the active workbench session changes. */
    function syncSession() {
        syncExpandLink();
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
