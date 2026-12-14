// {§web-workspace-files} Collaborative UTF-8/Markdown file editor, lazy CodeMirror 6 + Yjs live rooms,
// adaptive preview, and offline/epoch 3-way merge controller.

import { $, on, the } from "on_the_money";
import accessHeaders from "./access-headers.js";
import highlightCode, { codeLanguage } from "./code-highlight.js";
import { boundedFetch, readBodyBounded } from "./deadline.js";
import { workspaceFileUrl } from "./endpoints.js";
import describeFailure, { formatProblemRecord } from "./failure.js";
import {
    isMarkdownFile,
    isProseFile,
    joinTrailingEol,
    mergeThreeWay,
    splitTrailingEol,
} from "./file-merge.js";
import {
    SAFE_RASTER_IMAGE_MIMES,
    bytesToBase64,
    detectRasterMime,
    rasterMimeForFilename,
} from "./inline-images.js";
import { recoverFromUnauthorized } from "./oidc.js";
import { isPageLeaveConfirmed, onBeforePageLeave } from "./page-lifetime.js";
import { isRecord } from "./workspace-records.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./live-collab-editor.js").CollaboratorPresence} CollaboratorPresence */

/**
 * @typedef {{ readonly hash: string | null, readonly fingerprint: string }} FileRevision
 * @typedef {{
 *   readonly theirsText: string,
 *   readonly theirsRevision: FileRevision,
 *   readonly source: string,
 *   readonly actor: string | null,
 *   readonly conflictCount: number,
 *   readonly markedText: string,
 *   readonly diffText: string,
 * }} EditorConflict
 */

const PREVIEW_DEBOUNCE_MS = 120;
const LIVE_MODE_FLUSH_WAIT_MS = 2_000;
const IMAGE_FETCH_TIMEOUT_MS = 20_000;
const IMAGE_ERROR_BODY_TIMEOUT_MS = 5_000;

/** @param {FileRevision} a @param {FileRevision} b @returns {boolean} */
export function revisionsEqual(a, b) {
    return a.hash !== null && b.hash !== null
        ? a.hash === b.hash
        : a.fingerprint === b.fingerprint;
}

/** @param {unknown} raw @returns {FileRevision | null} */
export function parseRevision(raw) {
    if (!isRecord(raw) || typeof raw.fingerprint !== "string") return null;
    const hash = typeof raw.hash === "string" ? raw.hash : null;
    return { hash, fingerprint: raw.fingerprint };
}

/** @param {string | null | undefined} actor @returns {string} */
function sanitizeActorText(actor) {
    return typeof actor === "string" ? actor.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim() : "";
}

/** @param {string} source @param {string | null} [actor] @returns {string} */
export function formatSourceLabel(source, actor = null) {
    const cleanActor = sanitizeActorText(actor);
    if (cleanActor !== "") return cleanActor;
    if (source === "model") return "the model";
    if (source === "external") return "an external edit";
    return "another collaborator";
}

/**
 * {§web-workspace-files} {§web-inline-images} True when a workspace file is one of the 4 verified safe raster image formats.
 * @param {string} path
 * @param {string} [mimetype]
 * @returns {boolean}
 */
export function isRasterImageFile(path, mimetype = "") {
    const essence = mimetype.split(";", 1)[0].trim().toLowerCase();
    if (SAFE_RASTER_IMAGE_MIMES.has(essence)) return true;
    return rasterMimeForFilename(path) !== null;
}

/** @param {unknown} error @returns {{ readonly status: number, readonly currentRevision: FileRevision | null } | null} */
function extractRevisionConflict(error) {
    if (typeof error !== "object" || error === null) return null;
    const rec = /** @type {Record<string, unknown>} */ (error);
    const cause = error instanceof Error && isRecord(error.cause) ? error.cause : null;
    const data = isRecord(rec.data) ? rec.data : rec;
    const problem = cause ?? (isRecord(data.problem) ? data.problem : data);
    const status = typeof problem.status === "number"
        ? problem.status
        : typeof rec.status === "number"
            ? rec.status
            : 0;
    if (status !== 412) return null;
    return { status: 412, currentRevision: parseRevision(problem.currentRevision) };
}

/**
 * Mount the collaborative file editor surface inside `[data-settings-panel="members"]`.
 *
 * @param {HTMLElement} panel
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly buildDownloadHref: (path: string, token?: string | null) => string,
 *   readonly syncViewMode: () => void,
 *   readonly hideInlineDialogs: () => void,
 *   readonly onFileSaved?: (path: string, revision: FileRevision | null, mimetype: string, size: number) => void,
 *   readonly onFileChange?: (path: string | null) => void,
 * }} deps
 */
export function mountWorkspaceFileEditor(panel, {
    getContext,
    invoke,
    setFeedback,
    buildDownloadHref,
    syncViewMode,
    hideInlineDialogs,
    onFileSaved,
    onFileChange,
}) {
    /** @type {string | null} */
    let openPath = null;
    let openMimetype = "text/plain";
    /** @type {"markdown" | "prose" | "code" | "image"} */
    let openKind = "prose";
    let openWritable = true;
    let openLiveCapable = false;
    /** @type {"\r\n" | "\n" | ""} */
    let fileEol = "\n";
    let baseText = "";
    /** @type {FileRevision | null} */
    let baseRevision = null;
    let draftText = "";
    /** @type {EditorConflict | null} */
    let conflict = null;
    /** @type {"read" | "edit" | "split"} */
    let editorMode = "read";
    /** @type {string | null} */
    let editorMountedForPath = null;
    /** @type {Set<() => void>} */
    const pendingFlushWaiters = new Set();
    let saving = false;
    let manualSavePending = false;
    let liveFlushFailed = false;
    let syncInFlight = false;
    let pendingSyncSource = "";
    /** @type {string | null} */
    let pendingSyncActor = null;
    /** @type {readonly CollaboratorPresence[]} */
    let activeCollaborators = [];

    /** @type {ReturnType<typeof setTimeout> | null} */
    let previewTimer = null;
    /** @type {Promise<typeof import("./markdown.js")["default"]> | null} */
    let markdownLoader = null;
    /** @type {Promise<typeof import("./live-collab-editor.js")["createLiveCollabEditor"]> | null} */
    let liveEditorLoader = null;
    /** @type {ReturnType<typeof import("./live-collab-editor.js")["createLiveCollabEditor"]> | null} */
    let liveEditor = null;
    let previewSeq = 0;
    let openSeq = 0;
    let disposed = false;

    const getMarkdown = () => {
        markdownLoader ??= import("./markdown.js").then((mod) => mod.default);
        return markdownLoader;
    };

    function notifyFlushSettled() {
        for (const resolve of [...pendingFlushWaiters]) {
            pendingFlushWaiters.delete(resolve);
            resolve();
        }
    }

    function closeLiveSession() {
        editorMountedForPath = null;
        liveEditor?.close();
        notifyFlushSettled();
    }

    const editorSurface = $(panel, "[data-file-editor-surface]");
    const editorHost = $(panel, "[data-file-editor]");
    const editorPreview = $(panel, "[data-file-preview]");
    const editorSaveBtn = $(panel, "button[data-file-save]");
    const editorRevertBtn = $(panel, "button[data-file-revert]");
    const editorDownloadLink = $(panel, "a[data-file-editor-download]");
    const editorLiveBadge = $(panel, "[data-file-live-badge]");
    const editorDirtyBadge = $(panel, "[data-file-dirty-badge]");
    const editorReadOnlyBadge = $(panel, "[data-file-readonly-badge]");
    const collaboratorsList = $(panel, "ul[data-file-collaborators]");
    const conflictBanner = $(panel, "[data-file-conflict-banner]");
    const conflictDiffPre = $(panel, "[data-file-conflict-diff]");
    const modeControls = $(panel, "[data-editor-mode-controls]");
    const modeReadBtn = $(panel, 'button[data-editor-mode-btn="read"]');
    const modeEditBtn = $(panel, 'button[data-editor-mode-btn="edit"]');
    const modeSplitBtn = $(panel, 'button[data-editor-mode-btn="split"]');

    function isWideEditorSurface() {
        const widthPx = panel.getBoundingClientRect().width || (typeof window !== "undefined" ? window.innerWidth : 1024);
        const remPx = typeof document !== "undefined" && typeof getComputedStyle === "function"
            ? (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16)
            : 16;
        return widthPx >= 52 * remPx;
    }

    const isReadOnlyMode = () => getContext().fileAccess === "read";
    const hasUnflushedEdits = () =>
        !isReadOnlyMode() && openKind !== "image" && openPath !== null && draftText !== baseText;
    const isLiveRoomHealthy = () =>
        Boolean(liveEditor?.isLive()) && !liveEditor?.hasBufferedFrames() && !liveFlushFailed && conflict === null;
    const isDirty = () =>
        !isReadOnlyMode()
        && openKind !== "image"
        && openPath !== null
        && ((hasUnflushedEdits() && !isLiveRoomHealthy()) || liveFlushFailed || conflict !== null);

    function confirmDiscardIfDirty() {
        if (!isDirty()) return true;
        if (typeof window !== "undefined" && typeof window.confirm === "function") {
            return window.confirm(`Discard unsaved changes to ${openPath}?`);
        }
        return false;
    }

    /** @param {string} message */
    function setSyncStatus(message) {
        the(panel, "editor-sync-status", message);
    }

    /** @param {readonly CollaboratorPresence[]} list */
    function renderCollaboratorPills(list) {
        activeCollaborators = list;
        if (!(collaboratorsList instanceof HTMLElement)) return;
        const show = !isReadOnlyMode() && openKind !== "image" && openPath !== null && list.length > 0;
        collaboratorsList.hidden = !show;
        if (!show) {
            collaboratorsList.replaceChildren();
            return;
        }
        $.cloneEach(collaboratorsList, "#file-collaborator-pill", [...list], (el, item) => {
            el.dataset.collabSlot = String(item.slot);
            el.dataset.collabName = item.name;
            the(el, "collab-label", item.label);
        });
    }

    function syncConflictBanner() {
        if (!(conflictBanner instanceof HTMLElement)) return;
        if (conflict === null) {
            conflictBanner.hidden = true;
            if (conflictDiffPre instanceof HTMLElement) {
                conflictDiffPre.hidden = true;
                conflictDiffPre.textContent = "";
            }
            return;
        }
        conflictBanner.hidden = false;
        const plural = conflict.conflictCount === 1 ? "conflict" : "conflicts";
        const cleanActor = sanitizeActorText(conflict.actor);
        const bannerText = cleanActor !== ""
            ? `Conflict with ${cleanActor}'s edit (${conflict.conflictCount} overlapping ${plural}).`
            : `Updated by ${formatSourceLabel(conflict.source)} with ${conflict.conflictCount} overlapping ${plural}.`;
        the(conflictBanner, "editor-conflict-message", bannerText);
    }

    function syncEditorControls() {
        if (openPath === null) return;
        const readOnly = isReadOnlyMode();
        const isImage = openKind === "image";
        const previewOnly = readOnly || isImage;
        const canEdit = !previewOnly && openWritable;
        const markdownCapable = !isImage && isMarkdownFile(openPath, openMimetype);
        const wideSurface = isWideEditorSurface();
        const unflushed = hasUnflushedEdits();
        const dirty = isDirty();
        const resolvedMode = !canEdit || editorMode === "read"
            ? "read"
            : (editorMode === "split" && markdownCapable && wideSurface ? "split" : "edit");
        const inEditSurface = canEdit && resolvedMode !== "read";
        const liveActive = inEditSurface && Boolean(liveEditor?.isLive());
        const liveState = liveEditor?.getState() ?? (openLiveCapable ? "connecting" : "offline");
        const showManualSave = inEditSurface && (!openLiveCapable || liveState === "offline" || liveFlushFailed || conflict !== null);
        the(panel, {
            "editor-path": openPath,
            "editor-dirty": dirty ? "Unsaved changes" : "",
            "editor-live-badge": liveActive ? "Live" : "",
        });
        if (editorReadOnlyBadge instanceof HTMLElement) {
            editorReadOnlyBadge.hidden = !readOnly;
        }
        if (editorLiveBadge instanceof HTMLElement) {
            editorLiveBadge.hidden = !liveActive;
        }
        if (editorDirtyBadge instanceof HTMLElement) {
            editorDirtyBadge.hidden = previewOnly || !dirty;
        }
        if (editorHost instanceof HTMLElement) {
            editorHost.hidden = !inEditSurface;
        }
        if (editorSaveBtn instanceof HTMLButtonElement) {
            editorSaveBtn.hidden = !showManualSave;
            editorSaveBtn.disabled = saving || !canEdit || (!unflushed && !dirty && baseRevision !== null);
        }
        if (editorRevertBtn instanceof HTMLButtonElement) {
            editorRevertBtn.hidden = !showManualSave;
            editorRevertBtn.disabled = saving || !canEdit || (!unflushed && !dirty);
        }
        if (editorDownloadLink instanceof HTMLAnchorElement) {
            editorDownloadLink.dataset.downloadPath = openPath;
            editorDownloadLink.href = buildDownloadHref(openPath);
            editorDownloadLink.download = openPath.split("/").pop() || "file";
        }
        if (modeControls instanceof HTMLElement) {
            modeControls.hidden = !canEdit;
        }
        if (modeEditBtn instanceof HTMLButtonElement) {
            modeEditBtn.hidden = !canEdit || resolvedMode === "edit";
        }
        if (modeReadBtn instanceof HTMLButtonElement) {
            modeReadBtn.hidden = !canEdit || resolvedMode === "read";
        }
        if (modeSplitBtn instanceof HTMLButtonElement) {
            modeSplitBtn.hidden = !canEdit || resolvedMode !== "edit" || !markdownCapable || !wideSurface;
        }
        if (editorPreview instanceof HTMLElement) {
            editorPreview.setAttribute(
                "aria-label",
                isImage ? "Image preview" : markdownCapable ? "Markdown preview" : "File preview",
            );
        }
        if (editorSurface instanceof HTMLElement) {
            editorSurface.dataset.editorKind = openKind;
            editorSurface.dataset.editorMode = resolvedMode;
        }
        renderCollaboratorPills(activeCollaborators);
        syncConflictBanner();
    }

    async function ensureLiveEditor() {
        if (liveEditor !== null) return liveEditor;
        if (!(editorHost instanceof HTMLElement)) return null;
        liveEditorLoader ??= import("./live-collab-editor.js").then((mod) => mod.createLiveCollabEditor);
        const createLiveCollabEditor = await liveEditorLoader;
        if (disposed || getContext().signal.aborted) return null;
        if (liveEditor !== null) return liveEditor;
        liveEditor = createLiveCollabEditor(editorHost, {
            getBaseText: () => baseText,
            getSignal: () => getContext().signal,
            onTextChange(nextText, { local }) {
                draftText = nextText;
                if (local && liveEditor?.isLive() && !liveFlushFailed && nextText !== baseText) {
                    setSyncStatus("Saving…");
                }
                syncEditorControls();
                scheduleMarkdownPreview();
            },
            onSaveShortcut() {
                void saveOpenFile();
            },
            onStateChange(nextState) {
                if (openPath === null) return;
                if (nextState === "resting") {
                    saving = false;
                    manualSavePending = false;
                    if (!hasUnflushedEdits() && !liveFlushFailed) {
                        setSyncStatus("Saved.");
                    }
                }
                syncEditorControls();
            },
            onCollaboratorsChange(collaborators) {
                renderCollaboratorPills(collaborators);
            },
            onFlushed({ revision, sizeBytes }) {
                if (openPath === null) return;
                const nextRev = parseRevision(revision);
                if (nextRev !== null) baseRevision = nextRev;
                liveFlushFailed = false;
                const currentBytes = new TextEncoder().encode(joinTrailingEol(draftText, fileEol)).byteLength;
                const wasManual = manualSavePending;
                manualSavePending = false;
                saving = false;
                if (currentBytes === sizeBytes) {
                    baseText = draftText;
                    conflict = null;
                    setSyncStatus("Saved.");
                    if (wasManual) {
                        setFeedback(false, `Saved ${openPath}.`, "", "success");
                    }
                } else {
                    setSyncStatus("Saving…");
                }
                syncEditorControls();
                onFileSaved?.(openPath, baseRevision, openMimetype, sizeBytes);
                notifyFlushSettled();
            },
            onFlushError(problem) {
                if (openPath === null) return;
                liveFlushFailed = true;
                saving = false;
                manualSavePending = false;
                const formatted = formatProblemRecord(problem);
                const message = formatted.message || `Failed to save ${openPath}.`;
                setSyncStatus(message);
                setFeedback(false, message, formatted.recovery, "error");
                syncEditorControls();
                notifyFlushSettled();
            },
            onExternalChange({ event: eventName, source, actor, revision, nextPath }) {
                if (openPath === null) return;
                if (eventName === "delete") {
                    baseRevision = null;
                    setSyncStatus(`File was removed by ${formatSourceLabel(source, actor)}. Save to recreate it.`);
                    syncEditorControls();
                    return;
                }
                if (eventName === "move" && typeof nextPath === "string" && nextPath !== "") {
                    openPath = nextPath;
                    if (editorMountedForPath !== null) editorMountedForPath = nextPath;
                    liveEditor?.followMovedPath(nextPath);
                    setSyncStatus(`Moved to ${nextPath} by ${formatSourceLabel(source, actor)}.`);
                    syncEditorControls();
                    onFileChange?.(openPath);
                    return;
                }
                const nextRev = parseRevision(revision);
                if (nextRev !== null) baseRevision = nextRev;
                if (!liveFlushFailed) {
                    baseText = draftText;
                }
                setSyncStatus(`Updated by ${formatSourceLabel(source, actor)}.`);
                syncEditorControls();
                scheduleMarkdownPreview();
            },
            onLiveProblem(problem) {
                if (openPath === null) return;
                const formatted = formatProblemRecord(problem);
                const message = formatted.message || "Live collaborative update refused.";
                setSyncStatus(message);
                setFeedback(false, message, formatted.recovery, "error");
                syncEditorControls();
            },
            onEpochSynced({ kind, text, serverText, revision }) {
                if (openPath === null) return;
                const nextRev = parseRevision(revision);
                if (nextRev !== null) baseRevision = nextRev;
                draftText = text;
                if (kind === "synced") {
                    baseText = serverText;
                    conflict = null;
                } else if (kind === "merged") {
                    baseText = serverText;
                    conflict = null;
                    setSyncStatus(text !== serverText ? "Saving…" : "Saved.");
                }
                syncEditorControls();
                scheduleMarkdownPreview();
            },
            onEpochConflict({ serverText, revision, merged }) {
                if (openPath === null) return;
                const latestRev = parseRevision(revision) ?? baseRevision ?? { hash: null, fingerprint: "" };
                conflict = {
                    theirsText: serverText,
                    theirsRevision: latestRev,
                    source: "client",
                    actor: null,
                    conflictCount: merged.conflictCount,
                    markedText: merged.markedText,
                    diffText: merged.diffText,
                };
                setSyncStatus("Conflict with concurrent changes — resolve above before saving.");
                syncEditorControls();
            },
        });
        return liveEditor;
    }

    function renderCodeOrTextPreview() {
        if (openPath === null || !(editorPreview instanceof HTMLElement)) return;
        editorPreview.replaceChildren();
        const pre = $.clone(editorPreview, "#file-code-preview");
        const code = pre ? $(pre, "code") : null;
        if (!(code instanceof HTMLElement)) return;
        code.textContent = draftText;
        const leaf = openPath.split("/").pop() ?? openPath;
        const dot = leaf.lastIndexOf(".");
        const ext = dot > 0 ? leaf.slice(dot + 1) : "";
        const lang = codeLanguage(ext);
        if (lang !== null) {
            code.dataset.codeLang = lang;
            void highlightCode(editorPreview).catch(() => {});
        }
    }

    function scheduleMarkdownPreview() {
        if (previewTimer !== null) {
            clearTimeout(previewTimer);
            previewTimer = null;
        }
        if (openPath === null || openKind === "image") return;
        const previewVisible = isReadOnlyMode() || !openWritable || editorMode === "read" || editorMode === "split";
        if (!previewVisible) return;
        if (isMarkdownFile(openPath, openMimetype)) {
            previewTimer = setTimeout(() => {
                previewTimer = null;
                void renderMarkdownPreview();
            }, PREVIEW_DEBOUNCE_MS);
            return;
        }
        renderCodeOrTextPreview();
    }

    async function renderMarkdownPreview() {
        if (openPath === null || !(editorPreview instanceof HTMLElement) || !isMarkdownFile(openPath, openMimetype)) {
            return;
        }
        const seq = ++previewSeq;
        const source = draftText;
        const scope = `file-preview-${openPath.replace(/[^a-z0-9_-]+/giu, "-")}`;
        try {
            const renderMarkdown = await getMarkdown();
            if (seq !== previewSeq || openPath === null || getContext().signal.aborted) return;
            const fragment = renderMarkdown(source, scope);
            editorPreview.replaceChildren(fragment);
        } catch (error) {
            if (seq !== previewSeq) return;
            editorPreview.textContent = error instanceof Error ? error.message : String(error);
        }
    }

    /**
     * {§web-workspace-files} {§web-inline-images} Fetch and verify a raster image file for read-only preview.
     * @param {string} cleanPath
     * @param {number} seq
     */
    async function loadImagePreview(cleanPath, seq) {
        const { workspaceId, signal } = getContext();
        const url = workspaceFileUrl(workspaceId, cleanPath);
        const sendGet = async () => {
            const headers = await accessHeaders(signal);
            return await boundedFetch(url, {
                method: "GET",
                credentials: "same-origin",
                redirect: "error",
                headers,
            }, {
                signals: [signal],
                openTimeoutMs: IMAGE_FETCH_TIMEOUT_MS,
            });
        };
        let fetched = await sendGet();
        if (fetched.response.status === 401 && !signal.aborted) {
            fetched.cleanup();
            const rec = await recoverFromUnauthorized({ signal, redirectOnDiscovery: false });
            if (rec.status === "refreshed") {
                fetched = await sendGet();
            } else {
                throw Object.assign(new Error("Sign-in required to preview this file."), { status: 401 });
            }
        }
        const { response } = fetched;
        /** @type {Uint8Array} */
        let bytes;
        try {
            if (!response.ok) {
                let detail = `Failed to load ${cleanPath} (${response.status}).`;
                let recovery = "";
                try {
                    const body = await readBodyBounded(() => response.json(), {
                        timeoutMs: IMAGE_ERROR_BODY_TIMEOUT_MS,
                        signals: [signal],
                    });
                    if (isRecord(body)) {
                        if (typeof body.detail === "string" && body.detail !== "") detail = body.detail;
                        if (typeof body.recovery === "string") recovery = body.recovery;
                    }
                } catch {
                    // Keep status summary when error response is not JSON.
                }
                throw Object.assign(new Error(detail), { status: response.status, recovery });
            }
            const buf = await readBodyBounded(() => response.arrayBuffer(), {
                timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
                signals: [signal],
            });
            bytes = new Uint8Array(buf);
        } finally {
            fetched.cleanup();
        }
        if (seq !== openSeq || signal.aborted) return;
        const detectedMime = detectRasterMime(bytes);
        if (detectedMime === null) {
            throw new Error(`Unsupported or invalid raster image: ${cleanPath}.`);
        }
        const dataUrl = `data:${detectedMime};base64,${bytesToBase64(bytes)}`;
        closeLiveSession();
        openPath = cleanPath;
        openMimetype = detectedMime;
        openKind = "image";
        openWritable = false;
        openLiveCapable = false;
        baseText = "";
        baseRevision = null;
        draftText = "";
        conflict = null;
        liveFlushFailed = false;
        activeCollaborators = [];
        fileEol = "\n";
        editorMode = "read";
        syncViewMode();
        syncEditorControls();
        if (editorPreview instanceof HTMLElement) {
            editorPreview.replaceChildren();
            const figure = $.clone(editorPreview, "#file-image-preview");
            const img = figure ? $(figure, "img") : null;
            if (img instanceof HTMLImageElement) {
                img.alt = cleanPath;
                img.src = dataUrl;
                try {
                    await img.decode();
                } catch {
                    if (seq === openSeq && editorPreview.isConnected) {
                        editorPreview.textContent = `Unable to decode image ${cleanPath}.`;
                    }
                }
            }
        }
    }

    /**
     * @param {string} path
     * @param {{ readonly force?: boolean, readonly mimetype?: string }} [opts]
     */
    async function openFile(path, { force = false, mimetype = "" } = {}) {
        const cleanPath = path.trim().replace(/^\/+/u, "");
        if (!cleanPath) return;
        if (openPath === cleanPath && !force) {
            if (!isReadOnlyMode() && openKind !== "image" && editorMode !== "read") {
                liveEditor?.focus();
            }
            return;
        }
        if (openPath !== null && openPath !== cleanPath && isDirty() && !force) {
            setSyncStatus("Save or revert unsaved changes before switching files.");
            return;
        }
        hideInlineDialogs();
        const seq = ++openSeq;
        try {
            if (isReadOnlyMode() && isRasterImageFile(cleanPath, mimetype)) {
                await loadImagePreview(cleanPath, seq);
                if (seq !== openSeq || getContext().signal.aborted) return;
                setSyncStatus("");
                onFileChange?.(openPath);
                return;
            }
            const raw = await invoke("workspace.files.read", { path: cleanPath });
            if (seq !== openSeq || getContext().signal.aborted) return;
            if (!isRecord(raw) || typeof raw.content !== "string") {
                throw new Error("Unexpected response from workspace.files.read.");
            }
            const rev = parseRevision(raw.revision);
            const resolvedPath = typeof raw.path === "string" ? raw.path : cleanPath;
            const resolvedMime = typeof raw.mimetype === "string" ? raw.mimetype : "text/plain";
            const writable = !isReadOnlyMode() && raw.writable !== false;
            const liveCapable = writable && raw.live === true;
            const markdown = isMarkdownFile(resolvedPath, resolvedMime);
            const prose = isProseFile(resolvedPath, resolvedMime);
            /** @type {"markdown" | "prose" | "code"} */
            const textKind = markdown ? "markdown" : prose ? "prose" : "code";

            const framed = splitTrailingEol(raw.content);
            closeLiveSession();
            openPath = resolvedPath;
            openMimetype = resolvedMime;
            openWritable = writable;
            openLiveCapable = liveCapable;
            openKind = textKind;
            fileEol = framed.eol;
            baseText = framed.logical;
            baseRevision = rev;
            draftText = framed.logical;
            conflict = null;
            liveFlushFailed = false;
            manualSavePending = false;
            activeCollaborators = [];
            editorMode = "read";

            setSyncStatus("");
            syncViewMode();
            syncEditorControls();
            onFileChange?.(openPath);
            if (markdown) {
                void renderMarkdownPreview();
            } else {
                renderCodeOrTextPreview();
            }
        } catch (error) {
            if (seq !== openSeq || getContext().signal.aborted) return;
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, message, recovery, "error");
        }
    }

    /** @param {{ readonly force?: boolean }} [opts] */
    function closeEditor({ force = false } = {}) {
        if (!force && isDirty()) {
            setSyncStatus("Save or revert unsaved changes before closing.");
            return false;
        }
        openSeq += 1;
        closeLiveSession();
        openPath = null;
        openKind = "prose";
        openLiveCapable = false;
        fileEol = "\n";
        baseText = "";
        baseRevision = null;
        draftText = "";
        conflict = null;
        editorMode = "read";
        liveFlushFailed = false;
        manualSavePending = false;
        activeCollaborators = [];
        setSyncStatus("");
        syncViewMode();
        onFileChange?.(null);
        return true;
    }

    /**
     * Reconcile the open editor against the latest saved revision on the daemon using `node-diff3`
     * when operating in read-only, resting (`4000` idle-evicted), or offline fallback mode.
     * @param {string} source
     * @param {string | null} [actor]
     */
    async function reconcileOpenFile(source, actor = null) {
        if (openPath === null) return;
        if (liveEditor?.isLive()) {
            // Active Yjs room projects disk diffs and external-change frames directly over its WebSocket.
            return;
        }
        if (saving || syncInFlight) {
            pendingSyncSource = source;
            pendingSyncActor = actor;
            return;
        }
        syncInFlight = true;
        const targetPath = openPath;
        const targetOpenSeq = openSeq;
        try {
            if (openKind === "image") {
                await loadImagePreview(targetPath, targetOpenSeq);
                if (getContext().signal.aborted || openPath !== targetPath) return;
                setSyncStatus(`Updated by ${formatSourceLabel(source, actor)}.`);
                return;
            }
            const raw = await invoke("workspace.files.read", { path: targetPath });
            if (getContext().signal.aborted || openPath !== targetPath || saving) {
                if (saving) {
                    pendingSyncSource = source;
                    pendingSyncActor = actor;
                }
                return;
            }
            if (!isRecord(raw) || typeof raw.content !== "string") return;
            const latestRevision = parseRevision(raw.revision);
            const framedLatest = splitTrailingEol(raw.content);
            const latestText = framedLatest.logical;
            if (latestRevision === null) return;

            if (baseRevision !== null && revisionsEqual(latestRevision, baseRevision)) {
                return;
            }
            fileEol = framedLatest.eol;

            if (isReadOnlyMode() || !openWritable || draftText === baseText) {
                baseText = latestText;
                baseRevision = latestRevision;
                draftText = latestText;
                conflict = null;
                liveEditor?.setValue(latestText);
                setSyncStatus(`Updated by ${formatSourceLabel(source, actor)}.`);
                syncEditorControls();
                scheduleMarkdownPreview();
                return;
            }

            const cleanActor = sanitizeActorText(actor);
            const merged = mergeThreeWay(
                baseText,
                draftText,
                latestText,
                cleanActor !== "" ? { theirsLabel: cleanActor } : undefined,
            );
            if (merged.kind === "clean") {
                baseText = latestText;
                baseRevision = latestRevision;
                draftText = merged.text;
                conflict = null;
                liveEditor?.setValue(merged.text, { mapLine: merged.mapCursorLine });
                setSyncStatus(`Merged updates from ${formatSourceLabel(source, actor)} — review and Save.`);
                syncEditorControls();
                scheduleMarkdownPreview();
            } else {
                conflict = {
                    theirsText: latestText,
                    theirsRevision: latestRevision,
                    source,
                    actor: cleanActor !== "" ? cleanActor : null,
                    conflictCount: merged.conflictCount,
                    markedText: merged.markedText,
                    diffText: merged.diffText,
                };
                setSyncStatus(cleanActor !== ""
                    ? `Conflict with ${cleanActor}'s edit — resolve above before saving.`
                    : `Conflict with changes from ${formatSourceLabel(source)} — resolve above before saving.`);
                syncEditorControls();
            }
        } catch (error) {
            if (openPath !== targetPath || getContext().signal.aborted) return;
            const status = Reflect.get(Object(error), "status");
            const causeStatus = error instanceof Error && isRecord(error.cause) ? error.cause.status : undefined;
            const dataStatus = isRecord(error) && isRecord(error.data) ? error.data.status : undefined;
            const problemStatus = typeof causeStatus === "number"
                ? causeStatus
                : typeof dataStatus === "number"
                    ? dataStatus
                    : typeof status === "number"
                        ? status
                        : 0;
            if (problemStatus === 404) {
                baseRevision = null;
                setSyncStatus(isReadOnlyMode()
                    ? `File was removed by ${formatSourceLabel(source, actor)}.`
                    : `File was removed by ${formatSourceLabel(source, actor)}. Save to recreate it.`);
                syncEditorControls();
                return;
            }
            const { message, recovery } = await describeFailure(error);
            setSyncStatus(message);
            setFeedback(false, message, recovery, "error");
        } finally {
            syncInFlight = false;
            if (pendingSyncSource !== "") {
                const nextSource = pendingSyncSource;
                const nextActor = pendingSyncActor;
                pendingSyncSource = "";
                pendingSyncActor = null;
                void reconcileOpenFile(nextSource, nextActor);
            }
        }
    }

    /** @param {{ readonly overrideExpectedRevision?: FileRevision | null, readonly forceHttp?: boolean }} [opts] */
    async function saveOpenFile({ overrideExpectedRevision, forceHttp = false } = {}) {
        if (openPath === null || saving || !openWritable || isReadOnlyMode() || openKind === "image") return;
        if (!forceHttp && overrideExpectedRevision === undefined && liveEditor?.isLive()) {
            saving = true;
            manualSavePending = true;
            syncEditorControls();
            if (liveEditor.requestFlush()) {
                if (draftText === baseText && !liveFlushFailed) {
                    saving = false;
                    manualSavePending = false;
                    setSyncStatus("Saved.");
                    setFeedback(false, `Saved ${openPath}.`, "", "success");
                    syncEditorControls();
                }
                return;
            }
            manualSavePending = false;
            saving = false;
        }

        saving = true;
        syncEditorControls();
        const targetPath = openPath;
        const savedText = draftText;
        const savedDiskContent = joinTrailingEol(savedText, fileEol);
        const expectedRevision = overrideExpectedRevision !== undefined ? overrideExpectedRevision : baseRevision;
        try {
            const raw = await invoke("workspace.files.write", {
                path: targetPath,
                content: savedDiskContent,
                ...(expectedRevision !== null ? { expectedRevision } : {}),
            });
            if (getContext().signal.aborted || openPath !== targetPath) return;
            if (isRecord(raw)) {
                const nextRev = parseRevision(raw.revision);
                if (nextRev !== null) baseRevision = nextRev;
                if (typeof raw.mimetype === "string") openMimetype = raw.mimetype;
            }
            baseText = savedText;
            conflict = null;
            liveFlushFailed = false;
            if (openLiveCapable && !liveEditor?.isLive()) {
                liveEditor?.setValue(draftText, { reconnectLive: true });
            }
            setSyncStatus(draftText === savedText ? "Saved." : "Saved previous draft — new edits unsaved.");
            setFeedback(false, `Saved ${targetPath}.`, "", "success");
            syncEditorControls();
            onFileSaved?.(targetPath, baseRevision, openMimetype, new TextEncoder().encode(savedDiskContent).byteLength);
        } catch (error) {
            const revConflict = extractRevisionConflict(error);
            if (revConflict !== null) {
                saving = false;
                pendingSyncSource = "";
                pendingSyncActor = null;
                syncEditorControls();
                await reconcileOpenFile("client");
                return;
            }
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, message, recovery, "error");
        } finally {
            saving = false;
            syncEditorControls();
            if (pendingSyncSource !== "") {
                const nextSource = pendingSyncSource;
                const nextActor = pendingSyncActor;
                pendingSyncSource = "";
                pendingSyncActor = null;
                void reconcileOpenFile(nextSource, nextActor);
            }
        }
    }

    /**
     * @param {"read" | "edit" | "split"} nextMode
     */
    async function setEditorMode(nextMode) {
        if (openPath === null || isReadOnlyMode() || !openWritable || openKind === "image") return;
        const markdown = isMarkdownFile(openPath, openMimetype);
        if (nextMode === "split" && (!markdown || !isWideEditorSurface())) return;

        if (nextMode === "read") {
            if (conflict !== null) {
                setSyncStatus("Resolve conflict above before switching to Read.");
                return;
            }
            if (hasUnflushedEdits() || liveFlushFailed) {
                const targetPath = openPath;
                if (liveEditor?.isLive() && !liveFlushFailed) {
                    const flushedPromise = new Promise((resolve) => {
                        const timer = setTimeout(() => {
                            pendingFlushWaiters.delete(done);
                            resolve(false);
                        }, LIVE_MODE_FLUSH_WAIT_MS);
                        const done = () => {
                            clearTimeout(timer);
                            resolve(true);
                        };
                        pendingFlushWaiters.add(done);
                    });
                    if (liveEditor.requestFlush()) {
                        await flushedPromise;
                    }
                }
                if (openPath !== targetPath || getContext().signal.aborted) return;
                if (hasUnflushedEdits() || liveFlushFailed) {
                    await saveOpenFile({ forceHttp: true });
                }
                if (openPath !== targetPath || getContext().signal.aborted) return;
                if (hasUnflushedEdits() || liveFlushFailed || conflict !== null) {
                    return;
                }
            }
            closeLiveSession();
            activeCollaborators = [];
            editorMode = "read";
            syncEditorControls();
            if (isMarkdownFile(openPath, openMimetype)) {
                void renderMarkdownPreview();
            } else {
                renderCodeOrTextPreview();
            }
            return;
        }

        const targetPath = openPath;
        const targetSeq = openSeq;
        const currentEditorMode = () => editorMode;
        editorMode = nextMode;
        syncEditorControls();
        if (nextMode === "split" && markdown) {
            void renderMarkdownPreview();
        }
        if (editorMountedForPath !== targetPath) {
            const editor = await ensureLiveEditor();
            if (targetSeq !== openSeq || openPath !== targetPath || currentEditorMode() === "read" || getContext().signal.aborted) {
                return;
            }
            if (editor !== null) {
                editorMountedForPath = targetPath;
                editor.open({
                    workspaceId: getContext().workspaceId,
                    path: targetPath,
                    content: draftText,
                    kind: openKind,
                    prose: isProseFile(targetPath, openMimetype),
                    live: openLiveCapable,
                });
            }
            syncEditorControls();
        }
        liveEditor?.focus();
    }

    const offs = [
        on(panel, "click", "[data-file-back]", () => {
            closeEditor();
        }),
        on(panel, "click", "[data-file-save]", () => {
            void saveOpenFile();
        }),
        onBeforePageLeave(() => confirmDiscardIfDirty()),
        ...(typeof window !== "undefined" && typeof window.addEventListener === "function"
            ? [
                on.target(window, "beforeunload", (event) => {
                    if (!isDirty() || isPageLeaveConfirmed()) return;
                    event.preventDefault();
                    if (typeof BeforeUnloadEvent === "function" && event instanceof BeforeUnloadEvent) {
                        event.returnValue = "";
                    }
                }),
                on.target(window, "resize", () => {
                    if (openPath !== null) syncEditorControls();
                }),
            ]
            : []),
        on(panel, "click", "[data-file-revert]", () => {
            if (openPath === null) return;
            draftText = baseText;
            conflict = null;
            liveFlushFailed = false;
            liveEditor?.setValue(draftText);
            setSyncStatus("Reverted unsaved changes.");
            syncEditorControls();
            scheduleMarkdownPreview();
        }),
        on(panel, "click", "[data-editor-mode-btn]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const requested = btn.dataset.editorModeBtn;
            if (requested === "read" || requested === "edit" || requested === "split") {
                void setEditorMode(requested);
            }
        }),
        on(panel, "click", "[data-conflict-action]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement) || conflict === null) return;
            const action = btn.dataset.conflictAction;
            const current = conflict;
            if (action === "markers") {
                draftText = current.markedText;
                baseText = current.theirsText;
                baseRevision = current.theirsRevision;
                conflict = null;
                liveEditor?.setValue(draftText);
                liveEditor?.focus();
                setSyncStatus("Inserted conflict markers — resolve in-place and Save.");
                syncEditorControls();
                scheduleMarkdownPreview();
            } else if (action === "diff") {
                if (conflictDiffPre instanceof HTMLElement) {
                    const show = conflictDiffPre.hidden;
                    conflictDiffPre.textContent = current.diffText;
                    conflictDiffPre.hidden = !show;
                }
            } else if (action === "keep-mine") {
                conflict = null;
                syncEditorControls();
                void saveOpenFile({ overrideExpectedRevision: current.theirsRevision, forceHttp: true });
            } else if (action === "load-latest") {
                baseText = current.theirsText;
                baseRevision = current.theirsRevision;
                draftText = current.theirsText;
                conflict = null;
                liveEditor?.setValue(draftText, { reconnectLive: openLiveCapable });
                setSyncStatus("Loaded latest revision.");
                syncEditorControls();
                scheduleMarkdownPreview();
            }
        }),
    ];

    return {
        getOpenPath: () => openPath,
        isDirty,
        confirmDiscardIfDirty,
        openFile,
        closeEditor,
        reconcileOpenFile,
        dispose() {
            disposed = true;
            if (previewTimer !== null) {
                clearTimeout(previewTimer);
                previewTimer = null;
            }
            liveEditor?.dispose();
            liveEditor = null;
            for (const off of offs) off();
        },
    };
}
