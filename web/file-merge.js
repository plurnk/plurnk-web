// {§web-workspace-files} Pure 3-way line merge (node-diff3), conflict-marker/diff formatting,
// cursor-line mapping, file-type classification, and directory-tree projection for project files.

import { diff3Merge, diffComm } from "node-diff3";

/**
 * @typedef {{
 *   readonly path: string,
 *   readonly sizeBytes: number,
 *   readonly mimetype: string,
 *   readonly editable: boolean,
 *   readonly writable: boolean,
 *   readonly rule: string,
 *   readonly mtimeMs: number,
 *   readonly revision: { readonly hash: string | null, readonly fingerprint: string },
 * }} WorkspaceFileEntry
 */

/**
 * @typedef {{
 *   readonly kind: "clean",
 *   readonly text: string,
 *   readonly changedMine: boolean,
 *   readonly mapCursorLine: (mineLine: number) => number,
 * }} CleanMergeOutcome
 */

/**
 * @typedef {{
 *   readonly kind: "conflict",
 *   readonly conflictCount: number,
 *   readonly markedText: string,
 *   readonly diffText: string,
 * }} ConflictMergeOutcome
 */

/** @typedef {CleanMergeOutcome | ConflictMergeOutcome} ThreeWayMergeOutcome */

/**
 * @typedef {{
 *   readonly kind: "dir",
 *   readonly name: string,
 *   readonly path: string,
 *   readonly children: readonly FileTreeNode[],
 *   readonly fileCount: number,
 * }} FileTreeDir
 */

/**
 * @typedef {{
 *   readonly kind: "file",
 *   readonly name: string,
 *   readonly file: WorkspaceFileEntry,
 * }} FileTreeFile
 */

/** @typedef {FileTreeDir | FileTreeFile} FileTreeNode */

const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdown|mkd|mdx)$/iu;
const PROSE_EXT_RE = /\.(?:md|markdown|mdown|mkd|mdx|txt|text|rst|adoc|org)$/iu;

/**
 * Strip one trailing line terminator (`\r\n` or `\n`) so editor buffers present logical lines
 * without a phantom empty line at EOF while preserving POSIX `endofline` fidelity on disk.
 * @param {string} raw
 * @returns {{ readonly logical: string, readonly eol: "\r\n" | "\n" | "" }}
 */
export function splitTrailingEol(raw) {
    if (raw.length === 0) return { logical: "", eol: "\n" };
    if (raw.endsWith("\r\n")) return { logical: raw.slice(0, -2), eol: "\r\n" };
    if (raw.endsWith("\n")) return { logical: raw.slice(0, -1), eol: "\n" };
    return { logical: raw, eol: "" };
}

/**
 * Re-attach the file's trailing line terminator when serializing non-empty logical text to disk.
 * @param {string} logical
 * @param {"\r\n" | "\n" | ""} eol
 * @returns {string}
 */
export function joinTrailingEol(logical, eol) {
    if (logical.length === 0) return "";
    return logical + eol;
}

/**
 * Split UTF-8 text into line units preserving trailing newline presence and CRLF style.
 * Each logical line excludes its separator; a trailing empty string is NOT fabricated when
 * the input ends with a newline, avoiding phantom blank-line conflicts at EOF.
 * @param {string} text
 * @returns {{ readonly lines: string[], readonly eol: "\r\n" | "\n", readonly trailingNewline: boolean }}
 */
export function splitFileLines(text) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    if (text.length === 0) {
        return { lines: [], eol, trailingNewline: false };
    }
    const normalized = text.replaceAll("\r\n", "\n");
    const trailingNewline = normalized.endsWith("\n");
    const body = trailingNewline ? normalized.slice(0, -1) : normalized;
    return {
        lines: body.length === 0 && trailingNewline ? [""] : body.split("\n"),
        eol,
        trailingNewline,
    };
}

/**
 * Join line units back into text with the chosen line separator and trailing-newline flag.
 * @param {readonly string[]} lines
 * @param {"\r\n" | "\n"} eol
 * @param {boolean} trailingNewline
 * @returns {string}
 */
export function joinFileLines(lines, eol, trailingNewline) {
    if (lines.length === 0) return "";
    return lines.join(eol) + (trailingNewline ? eol : "");
}

/**
 * Compute a compact, read-only unified-style diff between `mine` and `theirs` lines using `diffComm`.
 * @param {readonly string[]} mineLines
 * @param {readonly string[]} theirsLines
 * @param {{ readonly contextLines?: number }} [options]
 * @returns {string}
 */
export function formatLineDiff(mineLines, theirsLines, { contextLines = 3 } = {}) {
    const chunks = diffComm(mineLines, theirsLines);
    /** @type {string[]} */
    const out = [];
    let hasChanges = false;
    for (let idx = 0; idx < chunks.length; idx += 1) {
        const chunk = chunks[idx];
        if (chunk.common !== undefined) {
            const common = chunk.common;
            const isFirst = idx === 0;
            const isLast = idx === chunks.length - 1;
            if (isFirst && isLast) continue;
            if (isFirst) {
                const start = Math.max(0, common.length - contextLines);
                if (start > 0) out.push("@@ ... @@");
                for (let i = start; i < common.length; i += 1) out.push(`  ${common[i]}`);
            } else if (isLast) {
                const end = Math.min(common.length, contextLines);
                for (let i = 0; i < end; i += 1) out.push(`  ${common[i]}`);
                if (end < common.length) out.push("@@ ... @@");
            } else if (common.length <= contextLines * 2) {
                for (const line of common) out.push(`  ${line}`);
            } else {
                for (let i = 0; i < contextLines; i += 1) out.push(`  ${common[i]}`);
                out.push("@@ ... @@");
                for (let i = common.length - contextLines; i < common.length; i += 1) out.push(`  ${common[i]}`);
            }
        } else {
            hasChanges = true;
            for (const line of chunk.buffer1) out.push(`- ${line}`);
            for (const line of chunk.buffer2) out.push(`+ ${line}`);
        }
    }
    if (!hasChanges) return "(No line differences.)";
    return out.join("\n");
}

/**
 * Build a 0-based line mapper from `mine` line index to merged output line index using `diffComm`.
 * @param {readonly string[]} mineLines
 * @param {readonly string[]} mergedLines
 * @returns {(mineLine: number) => number}
 */
function buildCursorLineMapper(mineLines, mergedLines) {
    const comm = diffComm(mineLines, mergedLines);
    /** @type {Array<{ readonly mineStart: number, readonly mineEnd: number, readonly outStart: number, readonly outEnd: number }>} */
    const mapSegments = [];
    let mPos = 0;
    let oPos = 0;
    for (const part of comm) {
        if (part.common !== undefined) {
            const len = part.common.length;
            mapSegments.push({ mineStart: mPos, mineEnd: mPos + len, outStart: oPos, outEnd: oPos + len });
            mPos += len;
            oPos += len;
        } else {
            const mLen = part.buffer1.length;
            const oLen = part.buffer2.length;
            mapSegments.push({ mineStart: mPos, mineEnd: mPos + mLen, outStart: oPos, outEnd: oPos + oLen });
            mPos += mLen;
            oPos += oLen;
        }
    }

    return (mineLine) => {
        const clamped = Math.max(0, Math.floor(mineLine));
        if (mapSegments.length === 0) return 0;
        for (const seg of mapSegments) {
            if (clamped < seg.mineEnd) {
                const offset = Math.max(0, clamped - seg.mineStart);
                return Math.min(seg.outEnd, seg.outStart + offset);
            }
        }
        return Math.max(0, mergedLines.length - 1);
    };
}

/**
 * {§web-workspace-files} Perform GNU-style 3-way line merge (`node-diff3`) over `(base, mine, theirs)`.
 * Never silently discards overlapping conflicts; returns either a clean merge or structured conflict markers + diff.
 * @param {string} baseText
 * @param {string} mineText
 * @param {string} theirsText
 * @param {{ readonly mineLabel?: string, readonly theirsLabel?: string }} [options]
 * @returns {ThreeWayMergeOutcome}
 */
export function mergeThreeWay(baseText, mineText, theirsText, {
    mineLabel = "Mine",
    theirsLabel = "Latest",
} = {}) {
    if (mineText === theirsText) {
        return {
            kind: "clean",
            text: mineText,
            changedMine: false,
            mapCursorLine: (line) => Math.max(0, Math.floor(line)),
        };
    }
    if (baseText === theirsText) {
        return {
            kind: "clean",
            text: mineText,
            changedMine: false,
            mapCursorLine: (line) => Math.max(0, Math.floor(line)),
        };
    }
    if (baseText === mineText) {
        const theirsParts = splitFileLines(theirsText);
        const maxLine = Math.max(0, theirsParts.lines.length - 1);
        return {
            kind: "clean",
            text: theirsText,
            changedMine: true,
            mapCursorLine: (line) => Math.min(maxLine, Math.max(0, Math.floor(line))),
        };
    }

    const base = splitFileLines(baseText);
    const mine = splitFileLines(mineText);
    const theirs = splitFileLines(theirsText);
    const eol = mine.eol === "\r\n" || (base.eol === "\r\n" && theirs.eol === "\r\n") ? "\r\n" : "\n";
    const trailingNewline = mine.trailingNewline || theirs.trailingNewline;

    const merged = diff3Merge(mine.lines, base.lines, theirs.lines, { excludeFalseConflicts: true });
    let conflictCount = 0;
    /** @type {string[]} */
    const outputLines = [];
    for (const block of merged) {
        if (block.ok !== undefined) {
            outputLines.push(...block.ok);
        } else {
            conflictCount += 1;
            outputLines.push(`<<<<<<< ${mineLabel}`);
            outputLines.push(...block.conflict.a);
            outputLines.push("=======");
            outputLines.push(...block.conflict.b);
            outputLines.push(`>>>>>>> ${theirsLabel}`);
        }
    }

    if (conflictCount === 0) {
        const mergedText = joinFileLines(outputLines, eol, trailingNewline);
        return {
            kind: "clean",
            text: mergedText,
            changedMine: mergedText !== mineText,
            mapCursorLine: buildCursorLineMapper(mine.lines, outputLines),
        };
    }

    return {
        kind: "conflict",
        conflictCount,
        markedText: joinFileLines(outputLines, eol, trailingNewline),
        diffText: formatLineDiff(mine.lines, theirs.lines),
    };
}

/**
 * Convert a character selection offset in `text` to `{ line, column }` (both 0-based).
 * @param {string} text
 * @param {number} offset
 * @returns {{ readonly line: number, readonly column: number }}
 */
export function offsetToLineColumn(text, offset) {
    const bounded = Math.max(0, Math.min(text.length, Math.floor(offset)));
    let line = 0;
    let lastBreak = -1;
    for (let i = 0; i < bounded; i += 1) {
        if (text.charCodeAt(i) === 10) {
            line += 1;
            lastBreak = i;
        }
    }
    return { line, column: bounded - (lastBreak + 1) };
}

/**
 * Convert 0-based `{ line, column }` back into a clamped character offset in `text`.
 * @param {string} text
 * @param {number} targetLine
 * @param {number} targetColumn
 * @returns {number}
 */
export function lineColumnToOffset(text, targetLine, targetColumn) {
    if (text.length === 0) return 0;
    const clampedLine = Math.max(0, Math.floor(targetLine));
    let line = 0;
    let start = 0;
    for (let i = 0; i < text.length && line < clampedLine; i += 1) {
        if (text.charCodeAt(i) === 10) {
            line += 1;
            start = i + 1;
        }
    }
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
    return Math.min(end, start + Math.max(0, Math.floor(targetColumn)));
}

/**
 * @param {string} path
 * @param {string} [mimetype]
 * @returns {boolean}
 */
export function isMarkdownFile(path, mimetype = "") {
    const essence = mimetype.split(";", 1)[0].trim().toLowerCase();
    return essence === "text/markdown" || essence === "text/x-markdown" || MARKDOWN_EXT_RE.test(path);
}

/**
 * @param {string} path
 * @param {string} [mimetype]
 * @returns {boolean}
 */
export function isProseFile(path, mimetype = "") {
    if (isMarkdownFile(path, mimetype)) return true;
    const essence = mimetype.split(";", 1)[0].trim().toLowerCase();
    return essence === "text/plain" || PROSE_EXT_RE.test(path);
}

/**
 * Build a sorted (directories-first, then lexicographical) tree of member files and directories rooted at optional `prefix`.
 * @param {readonly WorkspaceFileEntry[]} items
 * @param {string} [prefix]
 * @param {readonly string[]} [directories]
 * @returns {readonly FileTreeNode[]}
 */
export function buildFileTree(items, prefix = "", directories = []) {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/gu, "");
    const prefixSlash = cleanPrefix === "" ? "" : `${cleanPrefix}/`;

    /**
     * @typedef {{
     *   readonly name: string,
     *   readonly path: string,
     *   readonly dirs: Map<string, MutableDir>,
     *   readonly files: FileTreeFile[],
     * }} MutableDir
     */

    /** @type {MutableDir} */
    const root = { name: "", path: cleanPrefix, dirs: new Map(), files: [] };

    /** @param {readonly string[]} segments @returns {MutableDir} */
    const ensureDirChain = (segments) => {
        let current = root;
        for (const seg of segments) {
            if (!seg) continue;
            const dirPath = current.path === "" ? seg : `${current.path}/${seg}`;
            let child = current.dirs.get(seg);
            if (!child) {
                child = { name: seg, path: dirPath, dirs: new Map(), files: [] };
                current.dirs.set(seg, child);
            }
            current = child;
        }
        return current;
    };

    for (const file of items) {
        if (prefixSlash !== "" && !file.path.startsWith(prefixSlash)) continue;
        const remainder = prefixSlash === "" ? file.path : file.path.slice(prefixSlash.length);
        if (remainder === "") continue;
        const segments = remainder.split("/");
        const parent = ensureDirChain(segments.slice(0, -1));
        parent.files.push({
            kind: "file",
            name: segments[segments.length - 1],
            file,
        });
    }

    for (const rawDir of directories) {
        const cleanDir = typeof rawDir === "string" ? rawDir.replace(/^\/+|\/+$/gu, "") : "";
        if (cleanDir === "") continue;
        if (prefixSlash !== "" && !cleanDir.startsWith(prefixSlash)) continue;
        const remainder = prefixSlash === "" ? cleanDir : cleanDir.slice(prefixSlash.length);
        if (remainder === "") continue;
        ensureDirChain(remainder.split("/"));
    }

    /** @param {MutableDir} node @returns {{ readonly children: readonly FileTreeNode[], readonly fileCount: number }} */
    const finalize = (node) => {
        const sortedDirs = [...node.dirs.values()]
            .toSorted((a, b) => a.name.localeCompare(b.name))
            .map((dir) => {
                const sub = finalize(dir);
                /** @type {FileTreeDir} */
                return {
                    kind: "dir",
                    name: dir.name,
                    path: dir.path,
                    children: sub.children,
                    fileCount: sub.fileCount,
                };
            });
        const sortedFiles = node.files.toSorted((a, b) => a.name.localeCompare(b.name));
        const fileCount = sortedFiles.length + sortedDirs.reduce((sum, d) => sum + d.fileCount, 0);
        return { children: [...sortedDirs, ...sortedFiles], fileCount };
    };

    return finalize(root).children;
}

/**
 * Format compact human-readable byte counts for file rows.
 * @param {number} bytes
 * @returns {string}
 */
export function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
