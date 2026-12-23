import assert from "node:assert/strict";
import { test } from "node:test";
import {
    buildFileTree,
    formatFileSize,
    formatLineDiff,
    isMarkdownFile,
    isProseFile,
    joinTrailingEol,
    lineColumnToOffset,
    mergeThreeWay,
    offsetToLineColumn,
    splitTrailingEol,
} from "../web/file-merge.js";
import { formatSourceLabel, isRasterImageFile } from "../web/workspace-file-editor.js";

test("{§web-workspace-files} mergeThreeWay cleanly merges disjoint edits, false conflicts, and sequential X-way revisions", () => {
    const base = "# Bylaws\n\nArticle 1: Name\nOriginal text.\n\nArticle 2: Quorum\nTen members.\n";
    const mine = "# Bylaws\n\nArticle 1: Name\nOriginal text.\n\nArticle 2: Quorum\nTwelve members.\n";
    const gary = "# Bylaws (Draft 2)\n\nArticle 1: Name\nUpdated by Gary.\n\nArticle 2: Quorum\nTen members.\n";

    // Disjoint human edits merge cleanly and adjust cursor line downward/upward accurately.
    const step1 = mergeThreeWay(base, mine, gary);
    assert.equal(step1.kind, "clean");
    if (step1.kind !== "clean") return;
    assert.equal(step1.changedMine, true);
    assert.equal(
        step1.text,
        "# Bylaws (Draft 2)\n\nArticle 1: Name\nUpdated by Gary.\n\nArticle 2: Quorum\nTwelve members.\n",
    );
    assert.equal(step1.mapCursorLine(6), 6);

    // Sequential model insertion above user's cursor shifts cursor line down cleanly.
    const modelInsert = "# Bylaws (Draft 2)\n\nPreamble line 1.\nPreamble line 2.\n\nArticle 1: Name\nUpdated by Gary.\n\nArticle 2: Quorum\nTen members.\n";
    const step2 = mergeThreeWay(gary, step1.text, modelInsert);
    assert.equal(step2.kind, "clean");
    if (step2.kind !== "clean") return;
    assert.equal(
        step2.text,
        "# Bylaws (Draft 2)\n\nPreamble line 1.\nPreamble line 2.\n\nArticle 1: Name\nUpdated by Gary.\n\nArticle 2: Quorum\nTwelve members.\n",
    );
    assert.equal(step2.mapCursorLine(6), 9);

    // Identical concurrent changes (false conflict) merge cleanly without conflict markers.
    const sameChange = "# Bylaws\n\nArticle 1: Name\nAgreed wording.\n\nArticle 2: Quorum\nTen members.\n";
    const falseConflict = mergeThreeWay(base, sameChange, sameChange);
    assert.equal(falseConflict.kind, "clean");
    if (falseConflict.kind === "clean") {
        assert.equal(falseConflict.text, sameChange);
        assert.equal(falseConflict.changedMine, false);
    }

    // CRLF and missing trailing newline are preserved faithfully.
    const crlfBase = "a\r\nb\r\nc";
    const crlfMine = "a\r\nb\r\nc-mine";
    const crlfTheirs = "a-theirs\r\nb\r\nc";
    const crlfMerged = mergeThreeWay(crlfBase, crlfMine, crlfTheirs);
    assert.equal(crlfMerged.kind, "clean");
    if (crlfMerged.kind === "clean") {
        assert.equal(crlfMerged.text, "a-theirs\r\nb\r\nc-mine");
    }
});

test("{§web-workspace-files} mergeThreeWay surfaces non-destructive conflict markers and diff on overlapping edits", () => {
    const base = "Line 1\nArticle 2: Ten members.\nLine 3\n";
    const mine = "Line 1\nArticle 2: Twelve members.\nLine 3\n";
    const theirs = "Line 1\nArticle 2: Fifteen members.\nLine 3\n";

    const outcome = mergeThreeWay(base, mine, theirs);
    assert.equal(outcome.kind, "conflict");
    if (outcome.kind !== "conflict") return;
    assert.equal(outcome.conflictCount, 1);
    assert.equal(
        outcome.markedText,
        "Line 1\n<<<<<<< Mine\nArticle 2: Twelve members.\n=======\nArticle 2: Fifteen members.\n>>>>>>> Latest\nLine 3\n",
    );
    assert.match(outcome.diffText, /- Article 2: Twelve members\./u);
    assert.match(outcome.diffText, /\+ Article 2: Fifteen members\./u);

    assert.equal(formatLineDiff(["a"], ["a"]), "(No line differences.)");
});

test("{§web-workspace-files} cursor coordinates, file classification, tree sorting, and sizes", () => {
    const sample = "alpha\nbeta\ngamma\n";
    assert.deepEqual(offsetToLineColumn(sample, 8), { line: 1, column: 2 });
    assert.equal(lineColumnToOffset(sample, 1, 2), 8);
    assert.equal(lineColumnToOffset(sample, 1, 99), 10);

    assert.equal(isMarkdownFile("docs/bylaws.md"), true);
    assert.equal(isMarkdownFile("notes", "text/markdown; charset=utf-8"), true);
    assert.equal(isMarkdownFile("src/app.js", "text/javascript"), false);
    assert.equal(isProseFile("notes.txt"), true);
    assert.equal(isProseFile("src/app.js", "text/javascript"), false);

    assert.equal(formatFileSize(0), "0 B");
    assert.equal(formatFileSize(2048), "2.0 KiB");
    assert.equal(formatFileSize(2 * 1024 * 1024), "2.0 MiB");

    const rev = { hash: "h", fingerprint: "1:1:1" };
    const mk = (path) => ({
        path,
        sizeBytes: 10,
        mimetype: "text/markdown",
        editable: true,
        writable: true,
        rule: "git:**",
        mtimeMs: 1,
        revision: rev,
    });
    const tree = buildFileTree(
        [mk("README.md"), mk("src/index.js"), mk("docs/bylaws.md"), mk("docs/a.md")],
        "",
        ["archive", "docs/empty-sub/2026"],
    );
    // Directories (including empty folders) sorted before root files, lexicographically.
    assert.deepEqual(tree.map((n) => `${n.kind}:${n.name}`), ["dir:archive", "dir:docs", "dir:src", "file:README.md"]);
    const archiveDir = tree[0];
    assert.equal(archiveDir.kind, "dir");
    if (archiveDir.kind === "dir") {
        assert.equal(archiveDir.fileCount, 0);
        assert.deepEqual(archiveDir.children, []);
    }
    const docsDir = tree[1];
    assert.equal(docsDir.kind, "dir");
    if (docsDir.kind === "dir") {
        assert.equal(docsDir.fileCount, 2);
        assert.deepEqual(docsDir.children.map((c) => `${c.kind}:${c.name}`), ["dir:empty-sub", "file:a.md", "file:bylaws.md"]);
        const emptySub = docsDir.children[0];
        assert.equal(emptySub.kind, "dir");
        if (emptySub.kind === "dir") {
            assert.equal(emptySub.path, "docs/empty-sub");
            assert.equal(emptySub.fileCount, 0);
            assert.deepEqual(
                emptySub.children.map((c) => (c.kind === "dir" ? `dir:${c.path}` : `file:${c.file.path}`)),
                ["dir:docs/empty-sub/2026"],
            );
        }
    }
    const prefixedEmpty = buildFileTree([], "docs", ["archive", "docs/empty-sub"]);
    assert.deepEqual(
        prefixedEmpty.map((n) => (n.kind === "dir" ? `dir:${n.path}` : `file:${n.file.path}`)),
        ["dir:docs/empty-sub"],
    );

    assert.deepEqual(splitTrailingEol(""), { logical: "", eol: "\n" });
    assert.equal(joinTrailingEol("", "\n"), "");
    assert.equal(joinTrailingEol("first line", "\n"), "first line\n");
    assert.deepEqual(splitTrailingEol("a\nb\n"), { logical: "a\nb", eol: "\n" });
    assert.equal(joinTrailingEol("a\nb", "\n"), "a\nb\n");
    assert.deepEqual(splitTrailingEol("a\r\nb\r\n"), { logical: "a\r\nb", eol: "\r\n" });
    assert.equal(joinTrailingEol("a\r\nb", "\r\n"), "a\r\nb\r\n");
    assert.deepEqual(splitTrailingEol("noeol"), { logical: "noeol", eol: "" });
    assert.equal(joinTrailingEol("noeol", ""), "noeol");
});

test("{§web-workspace-files} {§web-inline-images} formatSourceLabel surfaces plain-text actor safely and isRasterImageFile restricts to verified raster formats", () => {
    assert.equal(formatSourceLabel("client"), "another collaborator");
    assert.equal(formatSourceLabel("model"), "the model");
    assert.equal(formatSourceLabel("external"), "an external edit");
    assert.equal(formatSourceLabel("client", "Alice"), "Alice");
    assert.equal(formatSourceLabel("client", "  Alice\u0000\u202E<script>  "), "Alice <script>");
    assert.equal(formatSourceLabel("client", "   "), "another collaborator");

    assert.equal(isRasterImageFile("assets/logo.png", "image/png"), true);
    assert.equal(isRasterImageFile("photo.webp", "application/octet-stream"), true);
    assert.equal(isRasterImageFile("icon.svg", "image/svg+xml"), false);
    assert.equal(isRasterImageFile("notes.md", "text/markdown"), false);
    assert.equal(isRasterImageFile("archive.zip", "application/zip"), false);
});
