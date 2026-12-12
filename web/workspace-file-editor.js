// {§web-workspace-files} Collaborative UTF-8/Markdown file editor, live preview, and 3-way merge controller.

import { $, $$, on, the } from "on_the_money";
import accessHeaders from "./access-headers.js";
import highlightCode, { codeLanguage } from "./code-highlight.js";
import { boundedFetch, readBodyBounded } from "./deadline.js";
import { workspaceFileUrl } from "./endpoints.js";
import describeFailure from "./failure.js";
import {
    isMarkdownFile,
    isProseFile,
    lineColumnToOffset,
    mergeThreeWay,
    offsetToLineColumn,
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
    let baseText = "";
    /** @type {FileRevision | null} */
    let baseRevision = null;
    let draftText = "";
    /** @type {EditorConflict | null} */
    let conflict = null;
    /** @type {"edit" | "split" | "preview"} */
    let editorMode = "split";
    let saving = false;
    let syncInFlight = false;
    let pendingSyncSource = "";
    /** @type {string | null} */
    let pendingSyncActor = null;

    /** @type {ReturnType<typeof setTimeout> | null} */
    let previewTimer = null;
    /** @type {Promise<typeof import("./markdown.js")["default"]> | null} */
    let markdownLoader = null;
    let previewSeq = 0;
    let openSeq = 0;

    const getMarkdown = () => {
        markdownLoader ??= import("./markdown.js").then((mod) => mod.default);
        return markdownLoader;
    };

    const editorSurface = $(panel, "[data-file-editor-surface]");
    const editorTextarea = $(panel, "textarea[data-file-editor]");
    const editorPreview = $(panel, "[data-file-preview]");
    const editorSaveBtn = $(panel, "button[data-file-save]");
    const editorRevertBtn = $(panel, "button[data-file-revert]");
    const editorDownloadLink = $(panel, "a[data-file-editor-download]");
    const editorDirtyBadge = $(panel, "[data-file-dirty-badge]");
    const editorReadOnlyBadge = $(panel, "[data-file-readonly-badge]");
    const conflictBanner = $(panel, "[data-file-conflict-banner]");
    const conflictDiffPre = $(panel, "[data-file-conflict-diff]");
    const modeControls = $(panel, "[data-editor-mode-controls]");

    const isReadOnlyMode = () => getContext().fileAccess === "read";
    const isDirty = () => !isReadOnlyMode() && openKind !== "image" && openPath !== null && draftText !== baseText;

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
            ? `Conflict with ${cleanActor}'s edit (${conflict.conflictCount} overlapping ${plural}). Choose how to reconcile without losing your draft.`
            : `Updated by ${formatSourceLabel(conflict.source)} with ${conflict.conflictCount} overlapping ${plural}. Choose how to reconcile without losing your draft.`;
        the(conflictBanner, "editor-conflict-message", bannerText);
    }

    function syncEditorControls() {
        if (openPath === null) return;
        const readOnly = isReadOnlyMode();
        const isImage = openKind === "image";
        const previewOnly = readOnly || isImage;
        const canEdit = !previewOnly && openWritable;
        const markdownCapable = !isImage && isMarkdownFile(openPath, openMimetype);
        const prose = !isImage && isProseFile(openPath, openMimetype);
        const dirty = isDirty();
        the(panel, {
            "editor-path": openPath,
            "editor-dirty": dirty ? "Unsaved changes" : "",
        });
        if (editorReadOnlyBadge instanceof HTMLElement) {
            editorReadOnlyBadge.hidden = !readOnly;
        }
        if (editorDirtyBadge instanceof HTMLElement) {
            editorDirtyBadge.hidden = previewOnly || !dirty;
        }
        if (editorTextarea instanceof HTMLTextAreaElement) {
            editorTextarea.hidden = previewOnly;
            editorTextarea.readOnly = !canEdit;
            editorTextarea.spellcheck = prose;
        }
        if (editorSaveBtn instanceof HTMLButtonElement) {
            editorSaveBtn.hidden = previewOnly;
            editorSaveBtn.disabled = saving || !canEdit || (!dirty && baseRevision !== null);
        }
        if (editorRevertBtn instanceof HTMLButtonElement) {
            editorRevertBtn.hidden = previewOnly;
            editorRevertBtn.disabled = saving || !canEdit || !dirty;
        }
        if (editorDownloadLink instanceof HTMLAnchorElement) {
            editorDownloadLink.dataset.downloadPath = openPath;
            editorDownloadLink.href = buildDownloadHref(openPath);
            editorDownloadLink.download = openPath.split("/").pop() || "file";
        }
        if (modeControls instanceof HTMLElement) {
            modeControls.hidden = previewOnly || !markdownCapable;
        }
        if (editorPreview instanceof HTMLElement) {
            editorPreview.setAttribute(
                "aria-label",
                isImage ? "Image preview" : markdownCapable ? "Markdown preview" : "File preview",
            );
        }
        if (editorSurface instanceof HTMLElement) {
            editorSurface.dataset.editorKind = openKind;
            editorSurface.dataset.editorMode = previewOnly ? "preview" : (markdownCapable ? editorMode : "edit");
        }
        for (const btn of $$(panel, "button[data-editor-mode-btn]")) {
            if (!(btn instanceof HTMLButtonElement)) continue;
            const target = btn.dataset.editorModeBtn;
            btn.setAttribute("aria-pressed", target === editorMode ? "true" : "false");
        }
        syncConflictBanner();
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
        if (isMarkdownFile(openPath, openMimetype)) {
            if (!isReadOnlyMode() && editorMode === "edit") return;
            previewTimer = setTimeout(() => {
                previewTimer = null;
                void renderMarkdownPreview();
            }, PREVIEW_DEBOUNCE_MS);
            return;
        }
        if (isReadOnlyMode()) {
            renderCodeOrTextPreview();
        }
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
        openPath = cleanPath;
        openMimetype = detectedMime;
        openKind = "image";
        openWritable = false;
        baseText = "";
        baseRevision = null;
        draftText = "";
        conflict = null;
        editorMode = "preview";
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
            if (!isReadOnlyMode() && openKind !== "image" && editorTextarea instanceof HTMLTextAreaElement) {
                editorTextarea.focus();
            }
            return;
        }
        if (openPath !== null && openPath !== cleanPath && isDirty() && !force) {
            setSyncStatus("Discard or save unsaved changes before opening another file, or click Revert first.");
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
            openPath = typeof raw.path === "string" ? raw.path : cleanPath;
            openMimetype = typeof raw.mimetype === "string" ? raw.mimetype : "text/plain";
            openWritable = !isReadOnlyMode() && raw.writable !== false;
            const markdown = isMarkdownFile(openPath, openMimetype);
            const prose = isProseFile(openPath, openMimetype);
            openKind = markdown ? "markdown" : prose ? "prose" : "code";
            baseText = raw.content;
            baseRevision = rev;
            draftText = raw.content;
            conflict = null;
            editorMode = isReadOnlyMode() ? "preview" : (markdown ? "split" : "edit");
            if (editorTextarea instanceof HTMLTextAreaElement) {
                editorTextarea.value = draftText;
            }
            setSyncStatus("");
            syncViewMode();
            syncEditorControls();
            onFileChange?.(openPath);
            if (markdown) {
                void renderMarkdownPreview();
            } else if (isReadOnlyMode()) {
                renderCodeOrTextPreview();
            }
            if (!isReadOnlyMode() && editorTextarea instanceof HTMLTextAreaElement) {
                editorTextarea.focus();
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
            setSyncStatus("Discard or save unsaved changes before closing, or click Revert first.");
            return false;
        }
        openSeq += 1;
        openPath = null;
        openKind = "prose";
        baseText = "";
        baseRevision = null;
        draftText = "";
        conflict = null;
        setSyncStatus("");
        syncViewMode();
        onFileChange?.(null);
        return true;
    }

    /**
     * Reconcile the open editor against the latest saved revision on the daemon using `node-diff3`.
     * @param {string} source
     * @param {string | null} [actor]
     */
    async function reconcileOpenFile(source, actor = null) {
        if (openPath === null) return;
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
            const latestText = raw.content;
            if (latestRevision === null) return;

            if (baseRevision !== null && revisionsEqual(latestRevision, baseRevision)) {
                return;
            }

            if (isReadOnlyMode() || draftText === baseText) {
                const prevPos = !isReadOnlyMode() && editorTextarea instanceof HTMLTextAreaElement
                    ? offsetToLineColumn(draftText, editorTextarea.selectionStart)
                    : { line: 0, column: 0 };
                baseText = latestText;
                baseRevision = latestRevision;
                draftText = latestText;
                conflict = null;
                if (editorTextarea instanceof HTMLTextAreaElement) {
                    const prevScroll = editorTextarea.scrollTop;
                    editorTextarea.value = latestText;
                    if (!isReadOnlyMode()) {
                        const nextOff = lineColumnToOffset(latestText, prevPos.line, prevPos.column);
                        editorTextarea.setSelectionRange(nextOff, nextOff);
                        editorTextarea.scrollTop = prevScroll;
                    }
                }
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
                const prevPos = editorTextarea instanceof HTMLTextAreaElement
                    ? offsetToLineColumn(draftText, editorTextarea.selectionStart)
                    : { line: 0, column: 0 };
                const mappedLine = merged.mapCursorLine(prevPos.line);
                baseText = latestText;
                baseRevision = latestRevision;
                draftText = merged.text;
                conflict = null;
                if (editorTextarea instanceof HTMLTextAreaElement) {
                    const prevScroll = editorTextarea.scrollTop;
                    editorTextarea.value = merged.text;
                    const nextOff = lineColumnToOffset(merged.text, mappedLine, prevPos.column);
                    editorTextarea.setSelectionRange(nextOff, nextOff);
                    editorTextarea.scrollTop = prevScroll;
                }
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
                    ? `File was removed or untracked by ${formatSourceLabel(source, actor)}.`
                    : `File was removed or untracked by ${formatSourceLabel(source, actor)}. Save to recreate it.`);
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

    /** @param {{ readonly overrideExpectedRevision?: FileRevision | null }} [opts] */
    async function saveOpenFile({ overrideExpectedRevision } = {}) {
        if (openPath === null || saving || !openWritable || isReadOnlyMode() || openKind === "image") return;
        saving = true;
        syncEditorControls();
        const targetPath = openPath;
        const savedText = draftText;
        const expectedRevision = overrideExpectedRevision !== undefined ? overrideExpectedRevision : baseRevision;
        try {
            const raw = await invoke("workspace.files.write", {
                path: targetPath,
                content: savedText,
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
            setSyncStatus(draftText === savedText ? "Saved." : "Saved previous draft — new edits unsaved.");
            setFeedback(false, `Saved ${targetPath}.`, "", "success");
            syncEditorControls();
            onFileSaved?.(targetPath, baseRevision, openMimetype, new TextEncoder().encode(savedText).byteLength);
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

    const offs = [
        on(panel, "click", "[data-file-back]", () => {
            closeEditor();
        }),
        on(panel, "input", "textarea[data-file-editor]", (_event, el) => {
            if (!(el instanceof HTMLTextAreaElement)) return;
            draftText = el.value;
            syncEditorControls();
            scheduleMarkdownPreview();
        }),
        on(panel, "keydown", "textarea[data-file-editor]", (event) => {
            if (!(event instanceof KeyboardEvent)) return;
            if ((event.metaKey !== event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
                event.preventDefault();
                void saveOpenFile();
            }
        }),
        on(panel, "click", "[data-file-save]", () => {
            void saveOpenFile();
        }),
        onBeforePageLeave(() => confirmDiscardIfDirty()),
        ...(typeof window !== "undefined" && typeof window.addEventListener === "function"
            ? [on.target(window, "beforeunload", (event) => {
                if (!isDirty() || isPageLeaveConfirmed()) return;
                event.preventDefault();
                if (typeof BeforeUnloadEvent === "function" && event instanceof BeforeUnloadEvent) {
                    event.returnValue = "";
                }
            })]
            : []),
        on(panel, "click", "[data-file-revert]", () => {
            if (openPath === null) return;
            draftText = baseText;
            conflict = null;
            if (editorTextarea instanceof HTMLTextAreaElement) {
                editorTextarea.value = draftText;
            }
            setSyncStatus("Reverted unsaved changes.");
            syncEditorControls();
            scheduleMarkdownPreview();
        }),
        on(panel, "click", "[data-editor-mode-btn]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const next = btn.dataset.editorModeBtn;
            if (next === "edit" || next === "split" || next === "preview") {
                editorMode = next;
                syncEditorControls();
                if (next !== "edit") void renderMarkdownPreview();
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
                if (editorTextarea instanceof HTMLTextAreaElement) {
                    editorTextarea.value = draftText;
                    editorTextarea.focus();
                }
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
                void saveOpenFile({ overrideExpectedRevision: current.theirsRevision });
            } else if (action === "load-latest") {
                baseText = current.theirsText;
                baseRevision = current.theirsRevision;
                draftText = current.theirsText;
                conflict = null;
                if (editorTextarea instanceof HTMLTextAreaElement) {
                    editorTextarea.value = draftText;
                }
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
            if (previewTimer !== null) {
                clearTimeout(previewTimer);
                previewTimer = null;
            }
            for (const off of offs) off();
        },
    };
}
