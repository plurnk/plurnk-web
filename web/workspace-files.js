// {§web-workspace-files} Collaborative project-file (`file:///`) tree browser, HTTP upload/download, and file lifecycle controller.

import { $, $$, on, the } from "on_the_money";
import { settingsPath } from "../src/directory-addresses.js";
import accessHeaders from "./access-headers.js";
import { boundedFetch, readBodyBounded } from "./deadline.js";
import { acpOrigin, canManageWorkspaceMembers, workspaceFileUrl } from "./endpoints.js";
import describeFailure, { formatProblemRecord } from "./failure.js";
import { buildFileTree, formatFileSize } from "./file-merge.js";
import {
    hasActiveOidcGrant,
    recoverFromUnauthorized,
} from "./oidc.js";
import { navigateTo } from "./page-lifetime.js";
import problemFromResponse from "./problem-response.js";
import { readAssumedScope } from "./role-preview.js";
import { downloadAuthenticatedBlob } from "./share-download.js";
import { isRasterImageFile, mountWorkspaceFileEditor, parseRevision } from "./workspace-file-editor.js";
import { isRecord } from "./workspace-records.js";

/** @typedef {import("./file-merge.js").WorkspaceFileEntry} WorkspaceFileEntry */
/** @typedef {import("./file-merge.js").FileTreeNode} FileTreeNode */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-file-editor.js").FileRevision} FileRevision */

const FILES_PAGE_LIMIT = 500;
const MAX_FILES_PAGES = 20;
const FILE_UPLOAD_TIMEOUT_MS = 60_000;
const FILE_DOWNLOAD_OPEN_TIMEOUT_MS = 60_000;
const FILE_DOWNLOAD_BODY_TIMEOUT_MS = 120_000;
const UPLOAD_ERROR_BODY_TIMEOUT_MS = 5_000;

/** @param {unknown} raw @returns {WorkspaceFileEntry | null} */
function parseFileSummary(raw) {
    if (!isRecord(raw) || typeof raw.path !== "string") return null;
    const revision = parseRevision(raw.revision);
    if (revision === null) return null;
    const rule = typeof raw.rule === "string" && raw.rule.length > 0 ? raw.rule : "git:**";
    return {
        path: raw.path,
        sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
        mimetype: typeof raw.mimetype === "string" ? raw.mimetype : "application/octet-stream",
        editable: raw.editable === true,
        writable: raw.writable === true,
        rule,
        mtimeMs: typeof raw.mtimeMs === "number" ? raw.mtimeMs : 0,
        revision,
    };
}

/**
 * {§web-workspace-files} Mount the collaborative Files browser and editor inside `/files/<workspace>`.
 * @param {HTMLElement} panel
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext & { readonly canManageRules?: boolean },
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly initialFile?: string,
 *   readonly onFileChange?: (path: string | null) => void,
 * }} deps
 */
export function mountWorkspaceFilesPanel(panel, {
    getContext,
    invoke,
    runMutation,
    setFeedback,
    initialFile = "",
    onFileChange,
}) {
    /** @type {"loading" | "headless" | "project"} */
    let projectRootKind = "loading";
    /** @type {WorkspaceFileEntry[]} */
    let files = [];
    /** @type {string[]} */
    let directories = [];
    /** @type {Set<string>} */
    const expandedDirs = new Set();
    /** @type {Set<string>} */
    const pendingExpandDirs = new Set();
    let pendingUploadPrefix = "";
    let filterQuery = "";
    let pendingInitialFile = initialFile.trim();
    let uploading = false;
    let refreshSeq = 0;

    /** @type {string | null} */
    let pendingDeletePath = null;
    /** @type {FileRevision | null} */
    let pendingDeleteRevision = null;
    /** @type {string | null} */
    let pendingMoveFrom = null;
    /** @type {FileRevision | null} */
    let pendingMoveRevision = null;

    const browserWrap = $(panel, "[data-files-browser]");
    const headlessNotice = $(panel, "[data-files-headless]");
    const editorView = $(panel, "[data-files-editor-view]");
    const treeRoot = $(panel, "[data-files-tree]");
    const emptyFilesEl = $(panel, "[data-files-empty]");
    const uploadInput = $(panel, "input[data-files-upload-input]");
    const uploadTrigger = $(panel, "button[data-files-upload-trigger]");
    const newTrigger = $(panel, "button[data-files-new-trigger]");
    const newFolderTrigger = $(panel, "button[data-files-new-folder-trigger]");
    const newForm = $(panel, "form[data-files-new-form]");
    const newFolderForm = $(panel, "form[data-files-new-folder-form]");
    const moveForm = $(panel, "form[data-files-move-form]");
    const deleteConfirm = $(panel, "[data-files-delete-confirm]");
    const rulesLink = $(panel, "a[data-files-rules-link]");

    const isReadOnly = () => getContext().fileAccess === "read";
    const canManageRules = () => {
        const ctx = getContext();
        if (typeof ctx.canManageRules === "boolean") return ctx.canManageRules;
        return !isReadOnly() && canManageWorkspaceMembers({ projectRoot: ctx.hasProjectRoot ? "." : null });
    };
    const hidesRulesLink = () => !canManageRules();

    /** @param {string} path @returns {string} */
    function buildDownloadHref(path) {
        const { workspaceId } = getContext();
        return workspaceFileUrl(workspaceId, path, { download: true });
    }

    function hideInlineDialogs() {
        if (newForm instanceof HTMLFormElement) newForm.hidden = true;
        if (newFolderForm instanceof HTMLFormElement) newFolderForm.hidden = true;
        if (moveForm instanceof HTMLFormElement) moveForm.hidden = true;
        if (deleteConfirm instanceof HTMLElement) deleteConfirm.hidden = true;
        pendingDeletePath = null;
        pendingDeleteRevision = null;
        pendingMoveFrom = null;
        pendingMoveRevision = null;
    }

    const editor = mountWorkspaceFileEditor(panel, {
        getContext,
        invoke,
        setFeedback,
        buildDownloadHref,
        syncViewMode,
        hideInlineDialogs,
        onFileSaved(path, revision, mimetype, sizeBytes) {
            const idx = files.findIndex((f) => f.path === path);
            if (idx >= 0) {
                files[idx] = {
                    ...files[idx],
                    ...(revision !== null ? { revision } : {}),
                    ...(mimetype ? { mimetype } : {}),
                    sizeBytes,
                };
                renderFileBrowser();
            } else {
                void refreshList(false);
            }
        },
        onFileChange,
    });

    function syncViewMode() {
        const isHeadless = projectRootKind === "headless";
        const hasOpenEditor = editor.getOpenPath() !== null;
        const readOnly = isReadOnly();
        panel.dataset.projectRootKind = projectRootKind;
        panel.dataset.filesView = hasOpenEditor ? "editor" : "browser";
        if (readOnly) panel.dataset.filesReadOnly = "true";
        else delete panel.dataset.filesReadOnly;
        if (headlessNotice instanceof HTMLElement) headlessNotice.hidden = !isHeadless;
        if (browserWrap instanceof HTMLElement) browserWrap.hidden = isHeadless || hasOpenEditor;
        if (editorView instanceof HTMLElement) editorView.hidden = isHeadless || !hasOpenEditor;
        if (uploadTrigger instanceof HTMLButtonElement) uploadTrigger.hidden = readOnly;
        if (newTrigger instanceof HTMLButtonElement) newTrigger.hidden = readOnly;
        if (newFolderTrigger instanceof HTMLButtonElement) newFolderTrigger.hidden = readOnly;
        if (rulesLink instanceof HTMLAnchorElement) {
            const hideRules = isHeadless || hasOpenEditor || hidesRulesLink();
            rulesLink.hidden = hideRules;
            if (!hideRules) {
                const ctx = getContext();
                rulesLink.href = settingsPath("members", { workspace: ctx.workspaceName || null }) ?? "/settings/members";
            }
        }
    }

    /** @param {string} relPath */
    function expandAncestors(relPath) {
        const parts = relPath.split("/").filter(Boolean);
        let acc = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
            acc = acc === "" ? parts[i] : `${acc}/${parts[i]}`;
            pendingExpandDirs.add(acc);
        }
    }

    /** @param {string} dirPath */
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
        const readOnly = isReadOnly();
        const effectiveWritable = !readOnly && file.writable;
        const previewable = file.editable || (readOnly && isRasterImageFile(file.path, file.mimetype));
        row.dataset.filePath = file.path;
        row.dataset.fileEditable = file.editable ? "true" : "false";
        row.dataset.fileWritable = effectiveWritable ? "true" : "false";
        const openBtn = $(row, "button[data-file-open]");
        const staticName = $(row, "[data-file-static-name]");
        if (previewable) {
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
            moveBtn.hidden = !effectiveWritable;
        }
        const deleteBtn = $(row, "button[data-file-delete]");
        if (deleteBtn instanceof HTMLButtonElement) {
            deleteBtn.dataset.fileDelete = file.path;
            deleteBtn.hidden = !effectiveWritable;
        }
        const hideRules = hidesRulesLink();
        const ruleBtn = $(row, "button[data-file-rule]");
        if (ruleBtn instanceof HTMLButtonElement) {
            ruleBtn.hidden = hideRules;
            ruleBtn.dataset.fileRule = file.rule;
        }
        const readOnlyPill = $(row, "[data-file-readonly-pill]");
        if (readOnlyPill instanceof HTMLElement) {
            readOnlyPill.hidden = effectiveWritable;
        }
        the(row, {
            "file-name": displayName,
            "file-size": formatFileSize(file.sizeBytes),
            "file-rule": file.rule,
            "file-rule-title": `Included by rule ${file.rule} — manage in File rules`,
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
                const readOnly = isReadOnly();
                const dirActions = $(dirEl, "[data-dir-actions]");
                if (dirActions instanceof HTMLElement) dirActions.hidden = readOnly;
                const uploadBtn = $(dirEl, "button[data-dir-upload]");
                if (uploadBtn instanceof HTMLButtonElement) {
                    uploadBtn.hidden = readOnly;
                    uploadBtn.dataset.dirUpload = node.path;
                    uploadBtn.setAttribute("aria-label", `Upload into ${node.path}`);
                    uploadBtn.title = `Upload into ${node.path}`;
                }
                const newBtn = $(dirEl, "button[data-dir-new]");
                if (newBtn instanceof HTMLButtonElement) {
                    newBtn.hidden = readOnly;
                    newBtn.dataset.dirNew = node.path;
                    newBtn.setAttribute("aria-label", `New file in ${node.path}`);
                    newBtn.title = `New file in ${node.path}`;
                }
                const newFolderBtn = $(dirEl, "button[data-dir-new-folder]");
                if (newFolderBtn instanceof HTMLButtonElement) {
                    newFolderBtn.hidden = readOnly;
                    newFolderBtn.dataset.dirNewFolder = node.path;
                    newFolderBtn.setAttribute("aria-label", `New folder in ${node.path}`);
                    newFolderBtn.title = `New folder in ${node.path}`;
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
        const hasEntries = visible.length > 0 || (needle === "" && directories.length > 0);

        if (emptyFilesEl instanceof HTMLElement) {
            emptyFilesEl.hidden = hasEntries;
            the(emptyFilesEl, "files-empty-label",
                needle !== ""
                    ? "No matching workspace files."
                    : isReadOnly()
                        ? "No files in this workspace."
                        : "No files in this workspace yet. Upload or create a file to begin.",
            );
        }
        if (!hasEntries) return;

        if (needle !== "") {
            const list = $.clone(treeRoot, "#file-row-list");
            if (list instanceof HTMLElement) {
                for (const file of visible.toSorted((a, b) => a.path.localeCompare(b.path))) {
                    appendFileRow(list, file, file.path);
                }
            }
            return;
        }
        const tree = buildFileTree(visible, "", directories);
        renderTreeNodes(treeRoot, tree);
    }

    /**
     * Upload one or more local File objects via bounded `PUT /acp/:workspaceId/files`.
     * @param {FileList | readonly File[]} selectedFiles
     * @param {string} [targetPrefix]
     */
    async function uploadFiles(selectedFiles, targetPrefix = "") {
        if (uploading || isReadOnly()) return;
        const list = [...selectedFiles];
        if (list.length === 0) return;
        const cleanPrefix = targetPrefix.trim().replace(/^\/+|\/+$/gu, "");
        const { workspaceId, signal } = getContext();
        uploading = true;
        let uploadedCount = 0;
        let settledFeedback = false;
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
                    const fetched = await boundedFetch(url, {
                        method: "PUT",
                        credentials: "same-origin",
                        headers: {
                            ...headers,
                            "content-type": file.type || "application/octet-stream",
                            "if-none-match": "*",
                        },
                        body: file,
                    }, {
                        signals: [signal],
                        openTimeoutMs: FILE_UPLOAD_TIMEOUT_MS,
                    });
                    return fetched;
                };
                let fetched = await sendPut();
                if (fetched.response.status === 401 && !signal.aborted) {
                    fetched.cleanup();
                    const rec = await recoverFromUnauthorized({ signal, redirectOnDiscovery: false });
                    if (rec.status === "refreshed") {
                        fetched = await sendPut();
                    } else {
                        throw Object.assign(new Error("Sign-in required to upload files."), { status: 401 });
                    }
                }
                const { response } = fetched;
                try {
                    if (!response.ok) {
                        let detail = `Upload failed (${response.status}) for ${destPath}.`;
                        let recovery = "";
                        const refusalError = await problemFromResponse(response.clone(), {
                            allowJson: true,
                            timeoutMs: UPLOAD_ERROR_BODY_TIMEOUT_MS,
                            signals: [signal],
                        });
                        if (refusalError) {
                            const described = await describeFailure(refusalError);
                            if (described.message) detail = described.message;
                            recovery = described.recovery;
                        } else {
                            try {
                                const body = await readBodyBounded(() => response.json(), {
                                    timeoutMs: UPLOAD_ERROR_BODY_TIMEOUT_MS,
                                    signals: [signal],
                                });
                                if (isRecord(body)) {
                                    const formatted = formatProblemRecord(body);
                                    if (formatted.message) detail = formatted.message;
                                    if (formatted.recovery) recovery = formatted.recovery;
                                }
                            } catch {
                                // Keep status summary when body is not JSON.
                            }
                        }
                        if (response.status === 412 && recovery === "") {
                            recovery = "Rename the file before uploading or replace it after removing the existing copy.";
                        }
                        setFeedback(false, detail, recovery, "error");
                        settledFeedback = true;
                        if (uploadedCount > 0) await refreshList(false);
                        return;
                    }
                    await readBodyBounded(() => response.arrayBuffer(), {
                        timeoutMs: UPLOAD_ERROR_BODY_TIMEOUT_MS,
                        signals: [signal],
                    }).catch(() => {});
                } finally {
                    fetched.cleanup();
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
            settledFeedback = true;
            uploading = false;
            await refreshList(false);
        } catch (error) {
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, signal.aborted ? "Upload cancelled." : message, recovery, "error");
            settledFeedback = true;
        } finally {
            uploading = false;
            if (!settledFeedback) {
                setFeedback(false, "", "", "idle");
            }
        }
    }

    /** @param {boolean} [openInitial] */
    async function refreshList(openInitial = false) {
        const ctx = getContext();
        const seq = ++refreshSeq;
        if (ctx.workspaceId <= 0 || ctx.hasProjectRoot === false) {
            delete panel.dataset.filesRefreshing;
            projectRootKind = "headless";
            files = [];
            directories = [];
            renderFileBrowser();
            return;
        }
        panel.dataset.filesRefreshing = "true";
        try {
            /** @type {WorkspaceFileEntry[]} */
            const collected = [];
            /** @type {string[]} */
            const collectedDirs = [];
            let sawServerDirectories = false;
            let offset = 0;
            /** @type {"headless" | "project"} */
            let resolvedKind = "project";
            for (let page = 0; page < MAX_FILES_PAGES; page += 1) {
                const raw = await invoke("workspace.files.list", { limit: FILES_PAGE_LIMIT, offset });
                if (seq !== refreshSeq || ctx.signal.aborted) return;
                if (!isRecord(raw)) return;
                if (raw.projectRootKind === "headless") {
                    resolvedKind = "headless";
                    break;
                }
                if (offset === 0 && Array.isArray(raw.directories)) {
                    sawServerDirectories = true;
                    for (const dir of raw.directories) {
                        if (typeof dir === "string" && dir.trim() !== "") {
                            collectedDirs.push(dir.trim());
                        }
                    }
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
            if (seq !== refreshSeq || ctx.signal.aborted) return;
            projectRootKind = resolvedKind;
            files = collected;
            if (resolvedKind === "headless") {
                directories = [];
            } else if (sawServerDirectories) {
                directories = collectedDirs;
            }
            if (pendingDeletePath !== null) {
                const match = files.find((f) => f.path === pendingDeletePath);
                if (match) pendingDeleteRevision = match.revision;
            }
            if (pendingMoveFrom !== null) {
                const match = files.find((f) => f.path === pendingMoveFrom);
                if (match) pendingMoveRevision = match.revision;
            }
            renderFileBrowser();
            if (openInitial && pendingInitialFile !== "" && projectRootKind === "project") {
                const target = pendingInitialFile;
                pendingInitialFile = "";
                const entry = files.find((f) => f.path === target);
                await editor.openFile(target, entry ? { mimetype: entry.mimetype } : undefined);
            }
        } catch (error) {
            if (seq !== refreshSeq || ctx.signal.aborted) return;
            const { message, recovery } = await describeFailure(error);
            setFeedback(false, message, recovery, "error");
        } finally {
            if (seq === refreshSeq) {
                delete panel.dataset.filesRefreshing;
            }
        }
    }

    /** @param {string} prefix */
    function openNewFileForm(prefix) {
        if (isReadOnly()) return;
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

    /** @param {string} prefix */
    function openNewFolderForm(prefix) {
        if (isReadOnly()) return;
        hideInlineDialogs();
        if (newFolderForm instanceof HTMLFormElement) {
            newFolderForm.hidden = false;
            const input = $(newFolderForm, 'input[name="path"]');
            if (input instanceof HTMLInputElement) {
                const clean = prefix.replace(/^\/+|\/+$/gu, "");
                input.value = clean ? `${clean}/` : "";
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
            }
        }
    }

    function shouldFetchDownloadBlob() {
        if (hasActiveOidcGrant() || readAssumedScope() !== null) return true;
        const locOrigin = globalThis.location?.origin;
        return typeof locOrigin === "string" && locOrigin !== "" && locOrigin !== "null" && acpOrigin() !== locOrigin;
    }

    /** @param {HTMLAnchorElement} anchor */
    async function downloadWorkspaceFile(anchor) {
        const dlPath = anchor.dataset.downloadPath ?? editor.getOpenPath() ?? "";
        if (!dlPath || anchor.dataset.downloading === "true") return;
        const { signal } = getContext();
        const fallbackFilename = dlPath.split("/").pop() || "file";
        anchor.dataset.downloading = "true";
        anchor.setAttribute("aria-busy", "true");
        try {
            await downloadAuthenticatedBlob(buildDownloadHref(dlPath), fallbackFilename, signal, {
                openTimeoutMs: FILE_DOWNLOAD_OPEN_TIMEOUT_MS,
                bodyTimeoutMs: FILE_DOWNLOAD_BODY_TIMEOUT_MS,
            });
        } catch (error) {
            if (!signal.aborted) {
                const { message, recovery } = await describeFailure(error);
                setFeedback(false, message, recovery, "error");
            }
        } finally {
            delete anchor.dataset.downloading;
            anchor.removeAttribute("aria-busy");
        }
    }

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
            if (isReadOnly()) return;
            pendingUploadPrefix = "";
            if (uploadInput instanceof HTMLInputElement) {
                uploadInput.value = "";
                uploadInput.click();
            }
        }),
        on(panel, "click", "[data-dir-upload]", (event, btn) => {
            event.preventDefault();
            event.stopPropagation();
            if (isReadOnly() || !(btn instanceof HTMLButtonElement)) return;
            pendingUploadPrefix = btn.dataset.dirUpload ?? "";
            if (uploadInput instanceof HTMLInputElement) {
                uploadInput.value = "";
                uploadInput.click();
            }
        }),
        on(panel, "click", "[data-dir-new]", (event, btn) => {
            event.preventDefault();
            event.stopPropagation();
            if (isReadOnly() || !(btn instanceof HTMLButtonElement)) return;
            openNewFileForm(btn.dataset.dirNew ?? "");
        }),
        on(panel, "click", "[data-dir-new-folder]", (event, btn) => {
            event.preventDefault();
            event.stopPropagation();
            if (isReadOnly() || !(btn instanceof HTMLButtonElement)) return;
            openNewFolderForm(btn.dataset.dirNewFolder ?? "");
        }),
        on(panel, "change", "input[data-files-upload-input]", (_event, input) => {
            if (isReadOnly()) return;
            if (input instanceof HTMLInputElement && input.files && input.files.length > 0) {
                const prefix = pendingUploadPrefix;
                pendingUploadPrefix = "";
                void uploadFiles(input.files, prefix);
            }
        }),
        on(panel, "dragover", "[data-dir-dropzone]", (event, zone) => {
            if (isReadOnly()) return;
            event.preventDefault();
            event.stopPropagation();
            if (browserWrap instanceof HTMLElement) delete browserWrap.dataset.dropActive;
            if (zone instanceof HTMLElement) zone.dataset.dropActive = "true";
        }),
        on(panel, "dragleave", "[data-dir-dropzone]", (event, zone) => {
            if (isReadOnly()) return;
            event.stopPropagation();
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
        }),
        on(panel, "drop", "[data-dir-dropzone]", (event, zone) => {
            if (isReadOnly()) return;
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
            if (isReadOnly()) return;
            event.preventDefault();
            if (zone instanceof HTMLElement) zone.dataset.dropActive = "true";
        }),
        on(panel, "dragleave", "[data-files-dropzone]", (_event, zone) => {
            if (isReadOnly()) return;
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
        }),
        on(panel, "drop", "[data-files-dropzone]", (event, zone) => {
            if (isReadOnly()) return;
            event.preventDefault();
            if (zone instanceof HTMLElement) delete zone.dataset.dropActive;
            if (event instanceof DragEvent && event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
                void uploadFiles(event.dataTransfer.files, "");
            }
        }),
        on(panel, "click", "[data-files-new-trigger]", () => {
            openNewFileForm("");
        }),
        on(panel, "click", "[data-files-new-folder-trigger]", () => {
            openNewFolderForm("");
        }),
        on(panel, "click", "[data-files-new-cancel], [data-files-new-folder-cancel]", () => {
            hideInlineDialogs();
        }),
        on(panel, "click", "a[data-file-download], a[data-file-editor-download]", (event, anchor) => {
            if (!(anchor instanceof HTMLAnchorElement)) return;
            if (event instanceof MouseEvent && event.button !== 0) return;
            if (!shouldFetchDownloadBlob()) {
                const dlPath = anchor.dataset.downloadPath ?? editor.getOpenPath() ?? "";
                if (dlPath) anchor.href = buildDownloadHref(dlPath);
                return;
            }
            event.preventDefault();
            void downloadWorkspaceFile(anchor);
        }),
        on(panel, "submit", "form[data-files-new-folder-form]", (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement)) return;
            const input = $(form, 'input[name="path"]');
            const rawPath = input instanceof HTMLInputElement ? input.value.trim().replace(/^\/+|\/+$/gu, "") : "";
            if (!rawPath) return;
            void runMutation(async () => {
                const created = await invoke("workspace.files.write", {
                    path: rawPath,
                    directory: true,
                    createOnly: true,
                });
                hideInlineDialogs();
                const finalPath = isRecord(created) && typeof created.path === "string"
                    ? created.path.replace(/^\/+|\/+$/gu, "")
                    : rawPath;
                expandDirPath(finalPath);
                if (!directories.includes(finalPath)) {
                    directories = [...directories, finalPath];
                }
                await refreshList(false);
                return `Created folder ${finalPath}.`;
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
                await editor.openFile(finalPath, { force: true });
                return `Created ${finalPath}.`;
            });
        }),
        on(panel, "click", "[data-file-open]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement)) return;
            const path = btn.dataset.fileOpen;
            if (path) {
                const entry = files.find((f) => f.path === path);
                void editor.openFile(path, entry ? { mimetype: entry.mimetype } : undefined);
            }
        }),
        on(panel, "click", "[data-file-move]", (_event, btn) => {
            if (isReadOnly() || !(btn instanceof HTMLButtonElement)) return;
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
        on(panel, "click", "[data-file-rule]", (_event, btn) => {
            if (!(btn instanceof HTMLButtonElement) || hidesRulesLink()) return;
            const ctx = getContext();
            const dest = settingsPath("members", { workspace: ctx.workspaceName || null });
            if (dest !== null) navigateTo(dest);
        }),
        on(panel, "click", "[data-file-delete]", (_event, btn) => {
            if (isReadOnly() || !(btn instanceof HTMLButtonElement)) return;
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
    ];

    return {
        isDirty: editor.isDirty,
        confirmDiscardIfDirty: editor.confirmDiscardIfDirty,
        async load(isInitial = false) {
            await refreshList(isInitial);
            if (!isInitial && editor.getOpenPath() !== null) {
                await editor.reconcileOpenFile("client");
            }
        },
        /** @param {string} path */
        openFile(path) {
            if (projectRootKind === "loading") {
                pendingInitialFile = path;
                return;
            }
            const entry = files.find((f) => f.path === path);
            void editor.openFile(path, entry ? { mimetype: entry.mimetype } : undefined);
        },
        closeFile() {
            pendingInitialFile = "";
            if (editor.getOpenPath() !== null) {
                editor.closeEditor();
            }
        },
        /** @param {unknown} raw */
        handleFileChanged(raw) {
            if (!isRecord(raw)) return;
            const paths = Array.isArray(raw.paths) ? raw.paths.filter((p) => typeof p === "string") : [];
            const source = typeof raw.source === "string" ? raw.source : "client";
            const actor = typeof raw.actor === "string" && raw.actor.trim() !== "" ? raw.actor.trim() : null;
            const openPath = editor.getOpenPath();
            if (openPath !== null && paths.includes(openPath)) {
                void editor.reconcileOpenFile(source, actor);
            }
            if (openPath === null) {
                void refreshList(false);
            }
        },
        dispose() {
            editor.dispose();
            for (const off of offs) off();
        },
    };
}
