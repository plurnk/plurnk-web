// {§web-workspace-files} Lean collaborative project-file (`file:///`) browser, HTTP upload/download,
// UTF-8/Markdown editor with adaptive preview, and Watch SSE + node-diff3 3-way merge controller.

import { $, $$, on, the } from "on_the_money";
import accessHeaders from "./access-headers.js";
import { workspaceFileUrl } from "./endpoints.js";
import describeFailure from "./failure.js";
import {
    buildFileTree,
    formatFileSize,
    isMarkdownFile,
    isProseFile,
    lineColumnToOffset,
    mergeThreeWay,
    offsetToLineColumn,
} from "./file-merge.js";
import {
    ensureValidAccessToken,
    hasActiveOidcGrant,
    recoverFromUnauthorized,
    withAccessTokenQuery,
} from "./oidc.js";
import { isRecord } from "./workspace-records.js";

/** @typedef {import("./file-merge.js").WorkspaceFileEntry} WorkspaceFileEntry */
/** @typedef {import("./file-merge.js").FileTreeNode} FileTreeNode */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */

/**
 * @typedef {{ readonly hash: string | null, readonly fingerprint: string }} FileRevision
 * @typedef {{
 *   readonly theirsText: string,
 *   readonly theirsRevision: FileRevision,
 *   readonly source: string,
 *   readonly conflictCount: number,
 *   readonly markedText: string,
 *   readonly diffText: string,
 * }} EditorConflict
 * @typedef {{
 *   readonly workspaceId: number,
 *   readonly paths: readonly string[],
 *   readonly source: string,
 *   readonly event: string,
 * }} FileChangedPayload
 */

const PREVIEW_DEBOUNCE_MS = 120;
const FILES_PAGE_LIMIT = 500;
const MAX_FILES_PAGES = 20;

/** @param {FileRevision} a @param {FileRevision} b @returns {boolean} */
function revisionsEqual(a, b) {
    return a.hash !== null && b.hash !== null
        ? a.hash === b.hash
        : a.fingerprint === b.fingerprint;
}

/** @param {unknown} raw @returns {FileRevision | null} */
function parseRevision(raw) {
    if (!isRecord(raw) || typeof raw.fingerprint !== "string") return null;
    const hash = typeof raw.hash === "string" ? raw.hash : raw.hash === null ? null : null;
    return { hash, fingerprint: raw.fingerprint };
}

/** @param {unknown} raw @returns {WorkspaceFileEntry | null} */
function parseFileSummary(raw) {
    if (!isRecord(raw) || typeof raw.path !== "string") return null;
    const revision = parseRevision(raw.revision);
    if (revision === null) return null;
    const origin = raw.origin === "git" || raw.origin === "create" ? raw.origin : "members";
    return {
        path: raw.path,
        sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
        mimetype: typeof raw.mimetype === "string" ? raw.mimetype : "application/octet-stream",
        editable: raw.editable === true,
        writable: raw.writable === true,
        origin,
        mtimeMs: typeof raw.mtimeMs === "number" ? raw.mtimeMs : 0,
        revision,
    };
}

/** @param {string} source @returns {string} */
function formatSourceLabel(source) {
    if (source === "model") return "the model";
    if (source === "external") return "an external edit";
    return "another collaborator";
}

/** @param {unknown} error @returns {{ readonly status: number, readonly currentRevision: FileRevision | null } | null} */
function extractRevisionConflict(error) {
    if (!isRecord(error)) return null;
    const data = isRecord(error.data) ? error.data : error;
    const problem = isRecord(data.problem) ? data.problem : data;
    const status = typeof problem.status === "number"
        ? problem.status
        : typeof error.status === "number"
            ? error.status
            : 0;
    if (status !== 412) return null;
    return { status: 412, currentRevision: parseRevision(problem.currentRevision) };
}

/**
 * {§web-workspace-files} Mount the collaborative Files browser and editor inside `[data-settings-panel="members"]`.
 * @param {HTMLElement} panel
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly initialFile?: string,
 *   readonly onFileChange?: (path: string | null) => void,
 *   readonly onRefreshRules?: () => Promise<void>,
 * }} deps
 */
export function mountWorkspaceFilesPanel(panel, {
    getContext,
    invoke,
    runMutation,
    setFeedback,
    initialFile = "",
    onFileChange,
    onRefreshRules,
}) {
    /** @type {"loading" | "headless" | "project"} */
    let projectRootKind = "loading";
    /** @type {WorkspaceFileEntry[]} */
    let files = [];
    /** @type {Set<string>} */
    const expandedDirs = new Set();
    /** @type {Set<string>} */
    const pendingExpandDirs = new Set();
    let pendingUploadPrefix = "";
    let filterQuery = "";
    let pendingInitialFile = initialFile.trim();

    // Collaborative editor state (3 core fields: base, draft, conflict)
    /** @type {string | null} */
    let openPath = null;
    let openMimetype = "text/plain";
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
    let pendingDeletePath = null;
    /** @type {FileRevision | null} */
    let pendingDeleteRevision = null;
    /** @type {string | null} */
    let pendingMoveFrom = null;
    /** @type {FileRevision | null} */
    let pendingMoveRevision = null;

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

    const browserWrap = $(panel, "[data-files-browser]");
    const headlessNotice = $(panel, "[data-files-headless]");
    const editorView = $(panel, "[data-files-editor-view]");
    const treeRoot = $(panel, "[data-files-tree]");
    const emptyFilesEl = $(panel, "[data-files-empty]");
    const uploadInput = $(panel, "input[data-files-upload-input]");
    const newForm = $(panel, "form[data-files-new-form]");
    const moveForm = $(panel, "form[data-files-move-form]");
    const deleteConfirm = $(panel, "[data-files-delete-confirm]");
    const rulesDetails = $(panel, "details[data-members-rules]");

    const editorSurface = $(panel, "[data-file-editor-surface]");
    const editorTextarea = $(panel, "textarea[data-file-editor]");
    const editorPreview = $(panel, "[data-file-preview]");
    const editorSaveBtn = $(panel, "button[data-file-save]");
    const editorRevertBtn = $(panel, "button[data-file-revert]");
    const editorDownloadLink = $(panel, "a[data-file-editor-download]");
    const editorDirtyBadge = $(panel, "[data-file-dirty-badge]");
    const conflictBanner = $(panel, "[data-file-conflict-banner]");
    const conflictDiffPre = $(panel, "[data-file-conflict-diff]");
    const modeControls = $(panel, "[data-editor-mode-controls]");

    const isDirty = () => openPath !== null && draftText !== baseText;

    /** @param {string} path @param {string | null} [token] @returns {string} */
    function buildDownloadHref(path, token) {
        const { workspaceId } = getContext();
        const raw = workspaceFileUrl(workspaceId, path, { download: true });
        return withAccessTokenQuery(raw, token);
    }

    function syncViewMode() {
        const isHeadless = projectRootKind === "headless";
        panel.dataset.projectRootKind = projectRootKind;
        panel.dataset.filesView = openPath !== null ? "editor" : "browser";
        if (headlessNotice instanceof HTMLElement) headlessNotice.hidden = !isHeadless;
        if (browserWrap instanceof HTMLElement) browserWrap.hidden = isHeadless || openPath !== null;
        if (editorView instanceof HTMLElement) editorView.hidden = isHeadless || openPath === null;
        if (rulesDetails instanceof HTMLElement) rulesDetails.hidden = isHeadless || openPath !== null;
    }

    function syncEditorControls() {
        if (openPath === null) return;
        const markdownCapable = isMarkdownFile(openPath, openMimetype);
        const prose = isProseFile(openPath, openMimetype);
        const dirty = isDirty();
        the(panel, {
            "editor-path": openPath,
            "editor-dirty": dirty ? "Unsaved changes" : "",
        });
        if (editorDirtyBadge instanceof HTMLElement) {
            editorDirtyBadge.hidden = !dirty;
        }
        if (editorTextarea instanceof HTMLTextAreaElement) {
            editorTextarea.readOnly = !openWritable;
            editorTextarea.spellcheck = prose;
        }
        if (editorSaveBtn instanceof HTMLButtonElement) {
            editorSaveBtn.disabled = saving || !openWritable || (!dirty && baseRevision !== null);
        }
        if (editorRevertBtn instanceof HTMLButtonElement) {
            editorRevertBtn.disabled = saving || !openWritable || !dirty;
        }
        if (editorDownloadLink instanceof HTMLAnchorElement) {
            editorDownloadLink.dataset.downloadPath = openPath;
            editorDownloadLink.href = buildDownloadHref(openPath);
            editorDownloadLink.download = openPath.split("/").pop() || "file";
        }
        if (modeControls instanceof HTMLElement) {
            modeControls.hidden = !markdownCapable;
        }
        if (editorSurface instanceof HTMLElement) {
            editorSurface.dataset.editorKind = markdownCapable ? "markdown" : prose ? "prose" : "code";
            editorSurface.dataset.editorMode = markdownCapable ? editorMode : "edit";
        }
        for (const btn of $$(panel, "button[data-editor-mode-btn]")) {
            if (!(btn instanceof HTMLButtonElement)) continue;
            const target = btn.dataset.editorModeBtn;
            btn.setAttribute("aria-pressed", target === editorMode ? "true" : "false");
        }
        syncConflictBanner();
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
        the(conflictBanner, "editor-conflict-message",
            `Updated by ${formatSourceLabel(conflict.source)} with ${conflict.conflictCount} overlapping ${plural}. Choose how to reconcile without losing your draft.`,
        );
    }

    /** @param {string} message */
    function setSyncStatus(message) {
        the(panel, "editor-sync-status", message);
    }

    function scheduleMarkdownPreview() {
        if (previewTimer !== null) {
            clearTimeout(previewTimer);
            previewTimer = null;
        }
        if (openPath === null || !isMarkdownFile(openPath, openMimetype)) return;
        if (editorMode === "edit") return;
        previewTimer = setTimeout(() => {
            previewTimer = null;
            void renderMarkdownPreview();
        }, PREVIEW_DEBOUNCE_MS);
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

    /** Expand every ancestor directory of a relative file path so it remains visible after refresh. @param {string} relPath */
    function expandAncestors(relPath) {
        const parts = relPath.split("/").filter(Boolean);
        let acc = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
            acc = acc === "" ? parts[i] : `${acc}/${parts[i]}`;
            pendingExpandDirs.add(acc);
        }
    }

    /** Expand a directory path and all of its ancestors. @param {string} dirPath */
    function expandDirPath(dirPath) {
        const clean = dirPath.replace(/^\/+|\/+$/gu, "");
        if (clean === "") return;
        const parts = clean.split("/").filter(Boolean);
        let acc = "";
        for (const part of parts) {
            acc = acc === "" ? part : `${acc}/${part}`;
            pendingExpandDirs.add(acc);
        }
    }

    /** Capture current DOM `<details open>` state before rebuilding the tree. */
    function snapshotExpandedDirs() {
        if (!(treeRoot instanceof HTMLElement)) return;
        for (const el of $$(treeRoot, "details[data-files-dir]")) {
            if (!(el instanceof HTMLDetailsElement)) continue;
            const path = el.dataset.dirPath ?? "";
            if (!path) continue;
            if (el.open) expandedDirs.add(path);
            else expandedDirs.delete(path);
        }
    }

    /**
     * @param {HTMLElement} container
     * @param {WorkspaceFileEntry} file
     * @param {string} displayName
     */
    function appendFileRow(container, file, displayName) {
        const row = $.clone(container, "#file-tree-row");
        if (!(row instanceof HTMLElement)) return;
        row.dataset.filePath = file.path;
        row.dataset.fileEditable = file.editable ? "true" : "false";
        row.dataset.fileWritable = file.writable ? "true" : "false";
        const openBtn = $(row, "button[data-file-open]");
        const staticName = $(row, "[data-file-static-name]");
        if (file.editable) {
            if (openBtn instanceof HTMLButtonElement) {
                openBtn.hidden = false;
                openBtn.dataset.fileOpen = file.path;
            }
            if (staticName instanceof HTMLElement) staticName.hidden = true;
        } else {
            if (openBtn instanceof HTMLButtonElement) openBtn.hidden = true;
            if (staticName instanceof HTMLElement) staticName.hidden = false;
        }
        const downloadLink = $(row, "a[data-file-download]");
        if (downloadLink instanceof HTMLAnchorElement) {
            downloadLink.dataset.downloadPath = file.path;
            downloadLink.href = buildDownloadHref(file.path);
            downloadLink.download = file.path.split("/").pop() || "file";
        }
        const moveBtn = $(row, "button[data-file-move]");
        if (moveBtn instanceof HTMLButtonElement) {
            moveBtn.dataset.fileMove = file.path;
            moveBtn.hidden = !file.writable;
        }
        const untrackBtn = $(row, "button[data-file-untrack]");
        if (untrackBtn instanceof HTMLButtonElement) {
            untrackBtn.dataset.fileUntrack = file.path;
        }
        const deleteBtn = $(row, "button[data-file-delete]");
        if (deleteBtn instanceof HTMLButtonElement) {
            deleteBtn.dataset.fileDelete = file.path;
            deleteBtn.hidden = !file.writable;
        }
        const originLabel = !file.writable ? "ro" : file.origin === "git" ? "git" : file.origin === "create" ? "created" : "member";
        the(row, {
            "file-name": displayName,
            "file-size": formatFileSize(file.sizeBytes),
            "file-origin": originLabel,
        });
    }

    /**
     * @param {HTMLElement} parent
     * @param {readonly FileTreeNode[]} nodes
     */
    function renderTreeNodes(parent, nodes) {
        /** @type {HTMLElement | null} */
        let currentList = null;
        for (const node of nodes) {
            if (node.kind === "dir") {
                currentList = null;
                const dirEl = $.clone(parent, "#file-dir-node");
                if (!(dirEl instanceof HTMLDetailsElement)) continue;
                dirEl.dataset.dirPath = node.path;
                dirEl.open = expandedDirs.has(node.path);
                const dropZone = $(dirEl, "[data-dir-dropzone]");
                if (dropZone instanceof HTMLElement) dropZone.dataset.dirDropzone = node.path;
                const uploadBtn = $(dirEl, "button[data-dir-upload]");
                if (uploadBtn instanceof HTMLButtonElement) {
                    uploadBtn.dataset.dirUpload = node.path;
                    uploadBtn.setAttribute("aria-label", `Upload into ${node.path}`);
                    uploadBtn.title = `Upload into ${node.path}`;
                }
                const newBtn = $(dirEl, "button[data-dir-new]");
                if (newBtn instanceof HTMLButtonElement) {
                    newBtn.dataset.dirNew = node.path;
                    newBtn.setAttribute("aria-label", `New file in ${node.path}`);
                    newBtn.title = `New file in ${node.path}`;
                }
                the(dirEl, {
                    "dir-name": node.name,
                    "dir-count": String(node.fileCount),
                });
                const childrenSlot = $(dirEl, "[data-dir-children]");
                if (childrenSlot instanceof HTMLElement) {
                    renderTreeNodes(childrenSlot, node.children);
                }
            } else {
                if (currentList === null) {
                    const list = $.clone(parent, "#file-row-list");
                    if (list instanceof HTMLElement) currentList = list;
                }
                if (currentList !== null) {
                    appendFileRow(currentList, node.file, node.name);
                }
            }
        }
    }

    function renderFileBrowser() {
        syncViewMode();
        if (!(treeRoot instanceof HTMLElement)) return;
        snapshotExpandedDirs();
        for (const dir of pendingExpandDirs) expandedDirs.add(dir);
        pendingExpandDirs.clear();
        treeRoot.replaceChildren();

        const needle = filterQuery.trim().toLowerCase();
        const visible = needle === ""
            ? files
            : files.filter((f) => f.path.toLowerCase().includes(needle));

        if (emptyFilesEl instanceof HTMLElement) {
            emptyFilesEl.hidden = visible.length > 0;
            the(emptyFilesEl, "files-empty-label",
                needle !== ""
                    ? "No matching workspace files."
                    : "No files in this workspace yet. Upload or create a file to begin.",
            );
        }
        if (visible.length === 0) return;

        if (needle !== "") {
            const list = $.clone(treeRoot, "#file-row-list");
            if (list instanceof HTMLElement) {
                for (const file of visible.toSorted((a, b) => a.path.localeCompare(b.path))) {
                    appendFileRow(list, file, file.path);
                }
            }
            return;
        }
        const tree = buildFileTree(visible, "");
        renderTreeNodes(treeRoot, tree);
    }

    function hideInlineDialogs() {
        if (newForm instanceof HTMLFormElement) newForm.hidden = true;
        if (moveForm instanceof HTMLFormElement) moveForm.hidden = true;
        if (deleteConfirm instanceof HTMLElement) deleteConfirm.hidden = true;
        pendingDeletePath = null;
        pendingDeleteRevision = null;
        pendingMoveFrom = null;
        pendingMoveRevision = null;
    }

    /**
     * @param {string} path
     * @param {{ readonly force?: boolean }} [opts]
     */
    async function openFile(path, { force = false } = {}) {
        const cleanPath = path.trim().replace(/^\/+/u, "");
        if (!cleanPath) return;
        if (openPath === cleanPath && !force) {
            if (editorTextarea instanceof HTMLTextAreaElement) editorTextarea.focus();
            return;
        }
        if (openPath !== null && openPath !== cleanPath && isDirty() && !force) {
            setSyncStatus("Discard or save unsaved changes before opening another file, or click Revert first.");
            return;
        }
        hideInlineDialogs();
        const seq = ++openSeq;
        try {
            const raw = await invoke("workspace.files.read", { path: cleanPath });
            if (seq !== openSeq || getContext().signal.aborted) return;
            if (!isRecord(raw) || typeof raw.content !== "string") {
                throw new Error("Unexpected response from workspace.files.read.");
            }
            const rev = parseRevision(raw.revision);
            openPath = typeof raw.path === "string" ? raw.path : cleanPath;
            openMimetype = typeof raw.mimetype === "string" ? raw.mimetype : "text/plain";
            openWritable = raw.writable !== false;
            baseText = raw.content;
            baseRevision = rev;
            draftText = raw.content;
            conflict = null;
            editorMode = isMarkdownFile(openPath, openMimetype) ? "split" : "edit";
            if (editorTextarea instanceof HTMLTextAreaElement) {
                editorTextarea.value = draftText;
            }
            setSyncStatus("");
            syncViewMode();
            syncEditorControls();
            onFileChange?.(openPath);
            if (isMarkdownFile(openPath, openMimetype)) {
                void renderMarkdownPreview();
            }
            if (editorTextarea instanceof HTMLTextAreaElement) {
                editorTextarea.focus();
            }
        } catch (error) {
            if (seq !== openSeq || getContext().signal.aborted) return;
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, message, recovery, "error");
        }
    }

    function closeEditor() {
        if (isDirty()) {
            setSyncStatus("Discard or save unsaved changes before closing, or click Revert first.");
            return;
        }
        openSeq += 1;
        openPath = null;
        baseText = "";
        baseRevision = null;
        draftText = "";
        conflict = null;
        setSyncStatus("");
        syncViewMode();
        onFileChange?.(null);
        void refreshList(false);
    }

    /**
     * Reconcile the open editor against the latest saved revision on the daemon using `node-diff3`.
     * @param {string} source
     */
    async function reconcileOpenFile(source) {
        if (openPath === null) return;
        if (saving || syncInFlight) {
            pendingSyncSource = source;
            return;
        }
        syncInFlight = true;
        const targetPath = openPath;
        try {
            const raw = await invoke("workspace.files.read", { path: targetPath });
            if (getContext().signal.aborted || openPath !== targetPath || saving) {
                if (saving) pendingSyncSource = source;
                return;
            }
            if (!isRecord(raw) || typeof raw.content !== "string") return;
            const latestRevision = parseRevision(raw.revision);
            const latestText = raw.content;
            if (latestRevision === null) return;

            // Ignore self-echo of our own save (falling back to fingerprint for >2 MiB files where hash is null).
            if (baseRevision !== null && revisionsEqual(latestRevision, baseRevision)) {
                return;
            }

            if (draftText === baseText) {
                // Clean buffer: silently advance base + draft while preserving cursor line.
                const prevPos = editorTextarea instanceof HTMLTextAreaElement
                    ? offsetToLineColumn(draftText, editorTextarea.selectionStart)
                    : { line: 0, column: 0 };
                baseText = latestText;
                baseRevision = latestRevision;
                draftText = latestText;
                conflict = null;
                if (editorTextarea instanceof HTMLTextAreaElement) {
                    const prevScroll = editorTextarea.scrollTop;
                    editorTextarea.value = latestText;
                    const nextOff = lineColumnToOffset(latestText, prevPos.line, prevPos.column);
                    editorTextarea.setSelectionRange(nextOff, nextOff);
                    editorTextarea.scrollTop = prevScroll;
                }
                setSyncStatus(`Updated by ${formatSourceLabel(source)}.`);
                syncEditorControls();
                scheduleMarkdownPreview();
                return;
            }

            const merged = mergeThreeWay(baseText, draftText, latestText);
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
                setSyncStatus(`Merged updates from ${formatSourceLabel(source)} — review and Save.`);
                syncEditorControls();
                scheduleMarkdownPreview();
            } else {
                conflict = {
                    theirsText: latestText,
                    theirsRevision: latestRevision,
                    source,
                    conflictCount: merged.conflictCount,
                    markedText: merged.markedText,
                    diffText: merged.diffText,
                };
                setSyncStatus(`Conflict with changes from ${formatSourceLabel(source)} — resolve above before saving.`);
                syncEditorControls();
            }
        } catch (error) {
            if (openPath !== targetPath || getContext().signal.aborted) return;
            const status = isRecord(error) && typeof error.status === "number" ? error.status : 0;
            const problemStatus = isRecord(error) && isRecord(error.data) && typeof error.data.status === "number"
                ? error.data.status
                : status;
            if (problemStatus === 404) {
                baseRevision = null;
                setSyncStatus(`File was removed or untracked by ${formatSourceLabel(source)}. Save to recreate it.`);
                syncEditorControls();
            }
        } finally {
            syncInFlight = false;
            if (pendingSyncSource !== "") {
                const nextSource = pendingSyncSource;
                pendingSyncSource = "";
                void reconcileOpenFile(nextSource);
            }
        }
    }

    /** @param {{ readonly overrideExpectedRevision?: FileRevision | null }} [opts] */
    async function saveOpenFile({ overrideExpectedRevision } = {}) {
        if (openPath === null || saving || !openWritable) return;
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
            void refreshList(false);
        } catch (error) {
            const revConflict = extractRevisionConflict(error);
            if (revConflict !== null) {
                // Never auto-save on 412: pull latest and run the 3-way merge flow so user reviews.
                saving = false;
                pendingSyncSource = "";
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
                pendingSyncSource = "";
                void reconcileOpenFile(nextSource);
            }
        }
    }

    /**
     * Upload one or more local File objects via streaming `PUT /acp/:workspaceId/files`.
     * @param {FileList | readonly File[]} selectedFiles
     * @param {string} [targetPrefix]
     */
    async function uploadFiles(selectedFiles, targetPrefix = "") {
        const list = [...selectedFiles];
        if (list.length === 0) return;
        const cleanPrefix = targetPrefix.trim().replace(/^\/+|\/+$/gu, "");
        const { workspaceId, signal } = getContext();
        let uploadedCount = 0;
        setFeedback(true, `Uploading ${list.length === 1 ? list[0].name : `${list.length} files`}…`, "", "info");
        try {
            for (const file of list) {
                signal.throwIfAborted();
                const safeName = file.name.replaceAll("\\", "/").split("/").filter((s) => s !== "" && s !== "." && s !== "..").join("/");
                if (!safeName) continue;
                const destPath = cleanPrefix ? `${cleanPrefix}/${safeName}` : safeName;
                const url = workspaceFileUrl(workspaceId, destPath);
                const sendPut = async () => {
                    const headers = await accessHeaders(signal);
                    return fetch(url, {
                        method: "PUT",
                        credentials: "same-origin",
                        headers: {
                            ...headers,
                            "content-type": file.type || "application/octet-stream",
                            "if-none-match": "*",
                        },
                        body: file,
                        signal,
                    });
                };
                let res = await sendPut();
                if (res.status === 401) {
                    const rec = await recoverFromUnauthorized({ redirectOnDiscovery: false });
                    if (rec.status === "refreshed") {
                        res = await sendPut();
                    }
                }
                if (!res.ok) {
                    let detail = `Upload failed (${res.status}) for ${destPath}.`;
                    let recovery = "";
                    try {
                        const body = await res.json();
                        if (isRecord(body)) {
                            if (typeof body.detail === "string" && body.detail !== "") detail = body.detail;
                            if (typeof body.recovery === "string") recovery = body.recovery;
                        }
                    } catch {
                        // Keep status summary when body is not JSON.
                    }
                    if (res.status === 412 && recovery === "") {
                        recovery = "Rename the file before uploading or replace it after removing the existing copy.";
                    }
                    setFeedback(false, detail, recovery, "error");
                    if (uploadedCount > 0) await refreshList(false);
                    return;
                }
                uploadedCount += 1;
            }
            if (cleanPrefix !== "") expandDirPath(cleanPrefix);
            setFeedback(
                false,
                uploadedCount === 1 ? `Uploaded ${list[0].name}.` : `Uploaded ${uploadedCount} files.`,
                "",
                "success",
            );
            await refreshList(false);
        } catch (error) {
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, signal.aborted ? "Upload cancelled." : message, recovery, "error");
        }
    }

    /** @param {boolean} [openInitial] */
    async function refreshList(openInitial = false) {
        const ctx = getContext();
        if (ctx.workspaceId <= 0 || ctx.hasProjectRoot === false) {
            projectRootKind = "headless";
            files = [];
            renderFileBrowser();
            return;
        }
        try {
            /** @type {WorkspaceFileEntry[]} */
            const collected = [];
            let offset = 0;
            /** @type {"headless" | "project"} */
            let resolvedKind = "project";
            for (let page = 0; page < MAX_FILES_PAGES; page += 1) {
                const raw = await invoke("workspace.files.list", { limit: FILES_PAGE_LIMIT, offset });
                if (ctx.signal.aborted) return;
                if (!isRecord(raw)) return;
                if (raw.projectRootKind === "headless") {
                    resolvedKind = "headless";
                    break;
                }
                if (Array.isArray(raw.items)) {
                    for (const item of raw.items) {
                        const parsedItem = parseFileSummary(item);
                        if (parsedItem !== null) collected.push(parsedItem);
                    }
                }
                if (typeof raw.nextOffset === "number" && raw.nextOffset > offset) {
                    offset = raw.nextOffset;
                } else {
                    break;
                }
            }
            projectRootKind = resolvedKind;
            files = collected;
            renderFileBrowser();
            if (openInitial && pendingInitialFile !== "" && projectRootKind === "project") {
                const target = pendingInitialFile;
                pendingInitialFile = "";
                await openFile(target);
            }
        } catch (error) {
            if (ctx.signal.aborted) return;
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, message, recovery, "error");
        }
    }

    /** @param {string} prefix */
    function openNewFileForm(prefix) {
        hideInlineDialogs();
        if (newForm instanceof HTMLFormElement) {
            newForm.hidden = false;
            const input = $(newForm, 'input[name="path"]');
            if (input instanceof HTMLInputElement) {
                const clean = prefix.replace(/^\/+|\/+$/gu, "");
                input.value = clean ? `${clean}/` : "";
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
            }
        }
    }

    // ─── Event Delegation (100% OTM) ───
    const offs = [
        on(panel, "input", "input[data-files-filter]", (_event, input) => {
            if (!(input instanceof HTMLInputElement)) return;
            filterQuery = input.value;
            renderFileBrowser();
        }),
        on(panel, "click", "[data-files-refresh]", () => {
            void refreshList(false);
        }),
        on(panel, "click", "[data-files-upload-trigger]", () => {
            pendingUploadPrefix = "";
            if (uploadInput instanceof HTMLInputElement) {
                uploadInput.value = "";
                uploadInput.click();
            }
        }),
        on(panel, "click", "[data-dir-upload]", (event, btn) => {
            event.preventDefault();
            event.stopPropagation();
            if (!(btn instanceof HTMLButtonElement)) return;
            pendingUploadPrefix = btn.dataset.dirUpload ?? "";
            if (uploadInput instanceof HTMLInputElement) {
                uploadInput.value = "";
                uploadInput.click();
            }
        }),
        on(panel, "click", "[data-dir-new]", (event, btn) => {
            event.preventDefault();
            event.stopPropagation();
            if (!(btn instanceof HTMLButtonElement)) return;
            openNewFileForm(btn.dataset.dirNew ?? "");
        }),
        on(panel, "change", "input[data-files-upload-input]", (_event, input) => {
            if (input instanceof HTMLInputElement && input.files && input.files.length > 0) {
                const prefix = pendingUploadPrefix;
                pendingUploadPrefix = "";
                void uploadFiles(input.files, prefix);
            }
        }),
        on(panel, "dragover", "[data-dir-dropzone]", (event, zone) => {
            event.preventDefault();
            event.stopPropagation();
            if (browserWrap instanceof HTMLElement) delete browserWrap.dataset.dropActive;
            if (zone instanceof HTMLElement) zone.dataset.dropActive = "true";
        }),
        on(panel, "dragleave", "[data-dir-dropzone]", (event, zone) => {
            event.stopPropagation();
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
        }),
        on(panel, "drop", "[data-dir-dropzone]", (event, zone) => {
            event.preventDefault();
            event.stopPropagation();
            if (browserWrap instanceof HTMLElement) delete browserWrap.dataset.dropActive;
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
            const prefix = zone instanceof HTMLElement ? (zone.dataset.dirDropzone ?? "") : "";
            if (event instanceof DragEvent && event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
                void uploadFiles(event.dataTransfer.files, prefix);
            }
        }),
        on(panel, "dragover", "[data-files-dropzone]", (event, zone) => {
            event.preventDefault();
            if (zone instanceof HTMLElement) zone.dataset.dropActive = "true";
        }),
        on(panel, "dragleave", "[data-files-dropzone]", (_event, zone) => {
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
        }),
        on(panel, "drop", "[data-files-dropzone]", (event, zone) => {
            event.preventDefault();
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
            if (event instanceof DragEvent && event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
                void uploadFiles(event.dataTransfer.files, "");
            }
        }),
        on(panel, "click", "[data-files-new-trigger]", () => {
            openNewFileForm("");
        }),
        on(panel, "click", "[data-files-new-cancel]", () => {
            hideInlineDialogs();
        }),
        on(panel, "pointerdown", "a[data-file-download], a[data-file-editor-download]", (_event, anchor) => {
            if (!(anchor instanceof HTMLAnchorElement)) return;
            const dlPath = anchor.dataset.downloadPath ?? openPath ?? "";
            if (!dlPath || !hasActiveOidcGrant()) return;
            void ensureValidAccessToken().then((token) => {
                if (token !== null) anchor.href = buildDownloadHref(dlPath, token);
            });
        }),
        on(panel, "focusin", "a[data-file-download], a[data-file-editor-download]", (_event, anchor) => {
            if (!(anchor instanceof HTMLAnchorElement)) return;
            const dlPath = anchor.dataset.downloadPath ?? openPath ?? "";
            if (!dlPath || !hasActiveOidcGrant()) return;
            void ensureValidAccessToken().then((token) => {
                if (token !== null) anchor.href = buildDownloadHref(dlPath, token);
            });
        }),
        on(panel, "submit", "form[data-files-new-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement)) return;
            const input = $(form, 'input[name="path"]');
            const rawPath = input instanceof HTMLInputElement ? input.value.trim().replace(/^\/+/u, "") : "";
            if (!rawPath) return;
            void runMutation(async () => {
                const created = await invoke("workspace.files.write", {
                    path: rawPath,
                    content: "",
                    createOnly: true,
                });
                hideInlineDialogs();
                const finalPath = isRecord(created) && typeof created.path === "string" ? created.path : rawPath;
                expandAncestors(finalPath);
                await refreshList(false);
                await openFile(finalPath, { force: true });
                return `Created ${finalPath}.`;
            });
        }),
        on(panel, "click", "[data-file-open]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const path = btn.dataset.fileOpen;
            if (path) void openFile(path);
        }),
        on(panel, "click", "[data-file-move]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const from = btn.dataset.fileMove ?? "";
            const entry = files.find((f) => f.path === from);
            if (!from || !entry) return;
            hideInlineDialogs();
            pendingMoveFrom = from;
            pendingMoveRevision = entry.revision;
            if (moveForm instanceof HTMLFormElement) {
                moveForm.hidden = false;
                the(moveForm, "move-from-path", from);
                const toInput = $(moveForm, 'input[name="to"]');
                if (toInput instanceof HTMLInputElement) {
                    toInput.value = from;
                    toInput.focus();
                    toInput.select();
                }
            }
        }),
        on(panel, "click", "[data-files-move-cancel]", () => {
            hideInlineDialogs();
        }),
        on(panel, "submit", "form[data-files-move-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || pendingMoveFrom === null) return;
            const toInput = $(form, 'input[name="to"]');
            const to = toInput instanceof HTMLInputElement ? toInput.value.trim().replace(/^\/+/u, "") : "";
            const from = pendingMoveFrom;
            const expectedRevision = pendingMoveRevision;
            if (!to || to === from) return;
            void runMutation(async () => {
                await invoke("workspace.files.move", {
                    from,
                    to,
                    ...(expectedRevision !== null ? { expectedRevision } : {}),
                });
                hideInlineDialogs();
                expandAncestors(to);
                await refreshList(false);
                return `Moved ${from} to ${to}.`;
            });
        }),
        on(panel, "click", "[data-file-untrack]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const path = btn.dataset.fileUntrack ?? "";
            if (!path) return;
            void runMutation(async () => {
                const res = await invoke("workspace.files.untrack", { path });
                const mode = isRecord(res) && res.mode === "excluded" ? "excluded via rule" : "removed from workspace";
                await refreshList(false);
                await onRefreshRules?.();
                return `Untracked ${path} (${mode}; file kept on disk).`;
            });
        }),
        on(panel, "click", "[data-file-delete]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const path = btn.dataset.fileDelete ?? "";
            const entry = files.find((f) => f.path === path);
            if (!path || !entry) return;
            hideInlineDialogs();
            pendingDeletePath = path;
            pendingDeleteRevision = entry.revision;
            if (deleteConfirm instanceof HTMLElement) {
                deleteConfirm.hidden = false;
                the(deleteConfirm, "delete-target-path", path);
                const confirmBtn = $(deleteConfirm, "button[data-files-delete-confirm-btn]");
                if (confirmBtn instanceof HTMLButtonElement) confirmBtn.focus();
            }
        }),
        on(panel, "click", "[data-files-delete-cancel]", () => {
            hideInlineDialogs();
        }),
        on(panel, "click", "[data-files-delete-confirm-btn]", () => {
            if (pendingDeletePath === null) return;
            const path = pendingDeletePath;
            const expectedRevision = pendingDeleteRevision;
            void runMutation(async () => {
                const res = await invoke("workspace.files.delete", {
                    path,
                    ...(expectedRevision !== null ? { expectedRevision } : {}),
                });
                hideInlineDialogs();
                const reclaimed = isRecord(res) && typeof res.reclaimedBytes === "number"
                    ? ` (${formatFileSize(res.reclaimedBytes)} freed)`
                    : "";
                await refreshList(false);
                return `Deleted ${path}${reclaimed}.`;
            });
        }),
        // Editor controls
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
        /** Initial/subsequent refresh of project files. */
        async load(isInitial = false) {
            await refreshList(isInitial);
        },
        /** Open a specific project file path inside the editor. @param {string} path */
        openFile(path) {
            if (projectRootKind === "loading") {
                pendingInitialFile = path;
                return;
            }
            void openFile(path);
        },
        /** Close the active file editor back to the file tree when clean. */
        closeFile() {
            pendingInitialFile = "";
            if (openPath !== null) closeEditor();
        },
        /** Handle live Watch SSE `workspace/file-changed` notifications. @param {unknown} raw */
        handleFileChanged(raw) {
            if (!isRecord(raw)) return;
            const paths = Array.isArray(raw.paths) ? raw.paths.filter((p) => typeof p === "string") : [];
            const source = typeof raw.source === "string" ? raw.source : "client";
            if (openPath !== null && paths.includes(openPath)) {
                void reconcileOpenFile(source);
            }
            if (openPath === null) {
                void refreshList(false);
            }
        },
        dispose() {
            if (previewTimer !== null) {
                clearTimeout(previewTimer);
                previewTimer = null;
            }
            for (const off of offs) off();
        },
    };
}
