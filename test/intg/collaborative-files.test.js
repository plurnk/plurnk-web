import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { directoryPath } from "../../src/directory-addresses.js";
import browserDiagnostics, { httpFailure } from "../browser-diagnostics.js";
import createDaemonTestAgent from "../daemon-action.js";
import { acquireSharedDaemon, getDaemonHarness } from "../daemon-fixture.js";
import { engines } from "../engines.js";

const run = promisify(execFile);

const INITIAL_BYLAWS = [
    "# Association Bylaws",
    "",
    "Article 1: Meetings are held quarterly.",
    "",
    "Article 2: Quorum requires **five** members.",
    "",
].join("\n");

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Initialize a real Git repository on disk so the daemon's membership index tracks its files natively.
 * @param {string} projectRoot
 */
async function seedCollabProjectRepo(projectRoot) {
    await mkdir(projectRoot, { recursive: true });
    for (const [relPath, content] of /** @type {const} */ ([
        ["docs/bylaws.md", INITIAL_BYLAWS],
        ["README.md", "# Collab Workspace\n\nWelcome.\n"],
        ["assets/logo.png", PNG_HEADER],
    ])) {
        const abs = join(projectRoot, relPath);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content);
    }
    await run("git", ["init", "-q"], { cwd: projectRoot });
    await run("git", ["config", "user.name", "Test"], { cwd: projectRoot });
    await run("git", ["config", "user.email", "test@example.invalid"], { cwd: projectRoot });
    await run("git", ["config", "commit.gpgsign", "false"], { cwd: projectRoot });
    await run("git", ["config", "core.hooksPath", "/dev/null"], { cwd: projectRoot });
    await run("git", ["add", "."], { cwd: projectRoot });
    await run("git", ["commit", "-q", "--no-verify", "-m", "chore: seed"], { cwd: projectRoot });
}

/**
 * Read the plain-text document from the mounted CodeMirror 6 editor (stripping remote Yjs caret widgets).
 * @param {import("playwright").Page} page
 */
async function readEditorText(page) {
    return await page.evaluate(() => {
        const lines = [...document.querySelectorAll("[data-file-editor] .cm-line")];
        return lines.map((line) => {
            const clone = line.cloneNode(true);
            if (clone instanceof Element) {
                for (const widget of clone.querySelectorAll(".cm-ySelectionCaret")) {
                    widget.remove();
                }
            }
            return clone.textContent ?? "";
        }).join("\n");
    });
}

/**
 * Wait until the mounted CodeMirror 6 editor contains every substring in `snippets`.
 * @param {import("playwright").Page} page
 * @param {readonly string[]} snippets
 */
async function waitForEditorSnippets(page, snippets) {
    await page.waitForFunction((expected) => {
        const lines = [...document.querySelectorAll("[data-file-editor] .cm-line")];
        if (lines.length === 0) return false;
        const text = lines.map((line) => {
            const clone = line.cloneNode(true);
            if (clone instanceof Element) {
                for (const widget of clone.querySelectorAll(".cm-ySelectionCaret")) {
                    widget.remove();
                }
            }
            return clone.textContent ?? "";
        }).join("\n");
        return expected.every((s) => text.includes(s));
    }, [...snippets]);
}

/**
 * Replace the text inside the mounted CodeMirror 6 editor via native Select-All + Paste.
 * @param {import("playwright").Page} page
 * @param {string} nextText
 */
async function replaceEditorText(page, nextText) {
    const textbox = page.locator('[data-file-editor] [role="textbox"]').first();
    await textbox.waitFor({ state: "visible" });
    await textbox.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    if (nextText.length > 0) {
        const lines = nextText.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
            if (lines[i].length > 0) {
                await page.keyboard.insertText(lines[i]);
            }
            if (i < lines.length - 1) {
                await page.keyboard.press("Enter");
            }
        }
    }
}

test("{§web-workspace-files} {§web-browser-security} live Yjs + CodeMirror 6 collaborative editing, gentle idle room resting, offline 3-way merge, Split preview, and Settings navigation across engines", { timeout: 300_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    const { model, base } = await acquireSharedDaemon(withDaemon, false);
    const shortIdleDaemon = await acquireSharedDaemon(withDaemon, false, {
        PLURNK_SERVICE_FILE_ROOM_FLUSH_MS: "120",
        PLURNK_SERVICE_FILE_ROOM_IDLE_MS: "450",
    });
    const sandboxRoot = await mkdtemp(join(tmpdir(), "plurnk-web-collab-"));
    t.after(() => rm(sandboxRoot, { recursive: true, force: true }));

    const headlessWs = `folderless-${crypto.randomUUID().slice(0, 8)}`;
    {
        const creator = createDaemonTestAgent({ url: new URL("/acp", base).href });
        const created = await creator.send({
            action: { kind: "workspace.create", name: headlessWs, projectRoot: null },
        });
        creator.close();
        assert.equal(created.result.ok, true, JSON.stringify(created.result));
    }

    let editSeq = 0;

    /**
     * Create a fresh rooted workspace on `targetBase` backed by a real Git repository on disk.
     * @param {string} label
     * @param {string} [targetBase]
     */
    const createCollabWorkspace = async (label, targetBase = base) => {
        const wsName = `collab-${label}-${crypto.randomUUID().slice(0, 8)}`;
        const projectRoot = join(sandboxRoot, wsName);
        await seedCollabProjectRepo(projectRoot);
        const creator = createDaemonTestAgent({ url: new URL("/acp", targetBase).href });
        const created = await creator.send({
            action: { kind: "workspace.create", name: wsName, projectRoot },
        });
        creator.close();
        assert.equal(created.result.ok, true, JSON.stringify(created.result));
        const workspaceId = /** @type {number} */ (created.result.result.workspaceId);
        return { wsName, workspaceId, projectRoot };
    };

    /**
     * Execute a real model turn on the daemon that edits `relPath` via `plurnk.edit`, emitting a real `source: "model"` Watch event.
     * @param {string} wsName
     * @param {string} projectRoot
     * @param {string} relPath
     * @param {string} content
     */
    const runRealModelFileEdit = async (wsName, projectRoot, relPath, content) => {
        const tag = `collab-write-${++editSeq}`;
        model.setCollabWrite(relPath, content);
        const writer = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: "model-writer" });
        try {
            const setModel = await writer.send({
                workspace: wsName,
                action: { kind: "session/set_config_option", configId: "model", value: "browser" },
            });
            assert.equal(setModel.result.ok, true, JSON.stringify(setModel.result));
            const turnRes = await writer.send({
                workspace: wsName,
                message: { id: crypto.randomUUID(), role: "user", content: `Lifecycle fixture: ${tag}.` },
            });
            assert.equal(turnRes.stopReason, "end_turn");
            assert.equal(await readFile(join(projectRoot, relPath), "utf8"), content, `model turn ${tag} wrote expected content`);
        } finally {
            writer.close();
        }
    };

    for (const engine of engines) {
        await t.test(engine.name(), async (t) => {
            const browser = await engine.launch();
            try {
                await t.test("{§web-workspace-files} folderless workspaces present an honest empty state without exposing Extended Storage", async () => {
                    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    try {
                        await page.goto(`${base}files/${encodeURIComponent(headlessWs)}`);
                        const headlessNotice = page.locator("[data-files-headless]");
                        await headlessNotice.waitFor({ state: "visible" });
                        assert.match(await headlessNotice.textContent() ?? "", /This workspace has no project folder/u);
                        assert.equal(await page.locator("[data-files-browser]").isVisible(), false);
                        assert.equal(await page.locator("[data-files-editor-view]").isVisible(), false);
                        assert.equal(await page.locator("a[data-files-rules-link]").isVisible(), false);
                        assert.doesNotMatch(await page.locator("#workspace-files").textContent() ?? "", /workspace:\/\/|session:\/\//u);
                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                });

                await t.test("{§web-workspace-files} rooted Files browser starts collapsed at top level and supports per-folder upload/new, filter, 507 handling, move, rule-link removal, delete confirmation, and button-styled download", async () => {
                    const { wsName, workspaceId, projectRoot } = await createCollabWorkspace(`${engine.name()}-tree`);
                    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    try {
                        await page.goto(`${base}files/${encodeURIComponent(wsName)}`);
                        await page.locator('[data-files-tree] li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });

                        const docsDir = page.locator('details[data-files-dir][data-dir-path="docs"]');
                        const assetsDir = page.locator('details[data-files-dir][data-dir-path="assets"]');
                        assert.equal(await docsDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false, "top-level folders start collapsed");
                        assert.equal(await assetsDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

                        await assetsDir.locator("> summary").click();
                        const binaryRow = page.locator('li[data-file-row][data-file-path="assets/logo.png"]');
                        await binaryRow.waitFor({ state: "visible" });
                        assert.equal(await binaryRow.locator("button[data-file-open]").isVisible(), false);
                        assert.equal(await binaryRow.locator("[data-file-static-name]").isVisible(), true);
                        const downloadLink = binaryRow.locator("a[data-file-download]");
                        const downloadHref = await downloadLink.getAttribute("href");
                        assert.ok(downloadHref?.includes(`/acp/${workspaceId}/files?path=assets%2Flogo.png&download=1`), `Unexpected download href: ${downloadHref}`);
                        const downloadBorder = await downloadLink.evaluate((el) => getComputedStyle(el).borderTopWidth);
                        assert.notEqual(downloadBorder, "0px", "Download anchor renders with uniform button border");
                        assert.equal((await binaryRow.locator("button[data-file-rule]").textContent())?.trim(), "git:**");
                        assert.equal(await binaryRow.locator("[data-file-row-actions] > *").count(), 3);

                        // Root & nested New folder create real directories via workspace.files.write ({ directory: true }), persist across refresh, and accept uploads.
                        await page.locator("button[data-files-new-folder-trigger]").click();
                        const newFolderForm = page.locator("form[data-files-new-folder-form]");
                        await newFolderForm.waitFor({ state: "visible" });
                        await newFolderForm.locator('input[name="path"]').fill("archive/2026");
                        await newFolderForm.locator('button[type="submit"]').click();
                        const archive2026Dir = page.locator('details[data-files-dir][data-dir-path="archive/2026"]');
                        await archive2026Dir.waitFor({ state: "visible" });
                        assert.equal(await archive2026Dir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                        await page.locator("button[data-files-refresh]").click();
                        await page.waitForFunction(() => document.querySelector("[data-workspace-files-panel]")?.getAttribute("data-files-refreshing") === null);
                        await archive2026Dir.waitFor({ state: "visible" });
                        await archive2026Dir.locator('button[data-dir-upload="archive/2026"]').click();
                        await page.locator("input[data-files-upload-input]").setInputFiles({
                            name: "minutes.txt",
                            mimeType: "text/plain",
                            buffer: Buffer.from("Minutes\n", "utf8"),
                        });
                        await page.locator('li[data-file-row][data-file-path="archive/2026/minutes.txt"]').waitFor({ state: "visible" });
                        assert.equal(await readFile(join(projectRoot, "archive/2026/minutes.txt"), "utf8"), "Minutes\n");

                        // Contextual per-folder Upload writes real file to disk via daemon HTTP PUT and auto-expands docs/.
                        await docsDir.locator('button[data-dir-upload="docs"]').click();
                        await page.locator("input[data-files-upload-input]").setInputFiles({
                            name: "agenda.txt",
                            mimeType: "text/plain",
                            buffer: Buffer.from("Agenda\n", "utf8"),
                        });
                        await page.locator('li[data-file-row][data-file-path="docs/agenda.txt"]').waitFor({ state: "visible" });
                        assert.equal(await readFile(join(projectRoot, "docs/agenda.txt"), "utf8"), "Agenda\n");
                        assert.equal(await assetsDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "previously expanded folder stays open across refresh");

                        // Flat path search filter finds nested files across all depths.
                        await page.locator("input[data-files-filter]").fill("bylaws");
                        assert.equal(await page.locator("li[data-file-row]").count(), 1);
                        assert.equal(await page.locator('li[data-file-row][data-file-path="docs/bylaws.md"]').count(), 1);
                        await page.locator("input[data-files-filter]").fill("");

                        // Root HTTP PUT Upload (real daemon success + 507 quota Problem response)
                        await page.locator("input[data-files-upload-input]").setInputFiles({
                            name: "notes.txt",
                            mimeType: "text/plain",
                            buffer: Buffer.from("Meeting notes\n", "utf8"),
                        });
                        await page.locator('li[data-file-row][data-file-path="notes.txt"]').waitFor({ state: "visible" });
                        assert.equal(await readFile(join(projectRoot, "notes.txt"), "utf8"), "Meeting notes\n");

                        let injected507 = false;
                        const uploadPattern = `**/acp/${workspaceId}/files*`;
                        await page.route(uploadPattern, async (route) => {
                            if (!injected507 && route.request().method() === "PUT") {
                                injected507 = true;
                                await route.fulfill({
                                    status: 507,
                                    contentType: "application/problem+json",
                                    body: JSON.stringify({
                                        type: "https://problems.plurnk.xyz/storage/quota-exceeded",
                                        title: "Insufficient Storage",
                                        status: 507,
                                        detail: "Storage quota exceeded while uploading file.",
                                        recovery: "Delete unused files or free workspace storage before retrying.",
                                    }),
                                });
                                return;
                            }
                            await route.continue();
                        });
                        await page.locator("input[data-files-upload-input]").setInputFiles({
                            name: "huge.txt",
                            mimeType: "text/plain",
                            buffer: Buffer.from("Over quota\n", "utf8"),
                        });
                        await page.waitForFunction(() =>
                            (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Storage quota exceeded"),
                        );
                        await page.unroute(uploadPattern);
                        checkBrowser([httpFailure(`/acp/${workspaceId}/files`, 507)]);

                        // Move / Rename on real filesystem
                        await page.locator('li[data-file-row][data-file-path="notes.txt"] button[data-file-move]').click();
                        const moveForm = page.locator("form[data-files-move-form]");
                        await moveForm.waitFor({ state: "visible" });
                        await moveForm.locator('input[name="to"]').fill("docs/notes-renamed.txt");
                        await moveForm.locator('button[type="submit"]').click();
                        await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"]').waitFor({ state: "visible" });
                        assert.equal(await readFile(join(projectRoot, "docs/notes-renamed.txt"), "utf8"), "Meeting notes\n");

                        // Clicking governing rule pill navigates to /settings/members (`File rules`), removing the rule drops membership while keeping the file on disk, and Open Files returns to /files/<workspace>.
                        const renamedRuleBtn = page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"] button[data-file-rule]');
                        assert.equal((await renamedRuleBtn.textContent())?.trim(), "docs/notes-renamed.txt");
                        await renamedRuleBtn.click();
                        await page.waitForURL((u) => new URL(u).pathname === "/settings/members" && new URL(u).searchParams.get("workspace") === wsName);
                        const membersPanel = page.locator('#workspace-settings [data-settings-panel="members"]');
                        const ruleRow = membersPanel.locator('li[data-family-alias="docs/notes-renamed.txt"]');
                        await ruleRow.waitFor({ state: "visible" });
                        await ruleRow.locator("details[data-entity-disclosure] > summary").click();
                        await ruleRow.locator("button[data-family-remove]").click();
                        await ruleRow.waitFor({ state: "detached" });
                        await membersPanel.locator("a[data-members-open-files]").click();
                        await page.waitForURL((u) => new URL(u).pathname === `/files/${wsName}`);
                        await page.locator('[data-files-tree] li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });
                        assert.equal(await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"]').count(), 0);
                        assert.equal(await readFile(join(projectRoot, "docs/notes-renamed.txt"), "utf8"), "Meeting notes\n");

                        // Contextual per-folder New file prefills folder prefix, opens CodeMirror 6 editor -> save -> back to files.
                        // Force offline HTTP-save fallback for draft.md so we also verify held HTTP workspace.files.write dirty-badge retention.
                        await page.routeWebSocket("**/files/live*", (ws) => {
                            ws.close({ code: 1000, reason: "test-http-save-race" });
                        });
                        await docsDir.locator('button[data-dir-new="docs"]').click();
                        const newForm = page.locator("form[data-files-new-form]");
                        await newForm.waitFor({ state: "visible" });
                        assert.equal(await newForm.locator('input[name="path"]').inputValue(), "docs/");
                        await newForm.locator('input[name="path"]').fill("draft.md");
                        await newForm.locator('button[type="submit"]').click();
                        await page.locator('button[data-editor-mode-btn="edit"]').waitFor({ state: "visible" });
                        await page.locator('button[data-editor-mode-btn="edit"]').click();
                        await page.locator('[data-file-editor] [role="textbox"]').waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "offline");
                        const surfaceYBeforeSave = (await page.locator("[data-file-editor-surface]").boundingBox())?.y ?? 0;
                        await replaceEditorText(page, "# Draft");
                        await page.locator("button[data-file-save]").click();
                        await page.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        const surfaceYAfterSave = (await page.locator("[data-file-editor-surface]").boundingBox())?.y ?? 0;
                        assert.equal(Math.abs(surfaceYAfterSave - surfaceYBeforeSave), 0, "Inline sync status produces 0px vertical layout jump");
                        assert.equal(await readFile(join(projectRoot, "draft.md"), "utf8"), "# Draft\n");

                        // Typing while an in-flight HTTP save is held at the network boundary preserves subsequent keystrokes and keeps the dirty badge lit.
                        const writeHoldStarted = Promise.withResolvers();
                        const releaseWriteHold = Promise.withResolvers();
                        let heldWriteOnce = false;
                        await page.route("**/acp", async (route) => {
                            const req = route.request();
                            const body = req.method() === "POST" ? (req.postData() ?? "") : "";
                            if (!heldWriteOnce && body.includes('"workspace.files.write"')) {
                                heldWriteOnce = true;
                                writeHoldStarted.resolve(undefined);
                                await releaseWriteHold.promise;
                            }
                            await route.continue();
                        });
                        await replaceEditorText(page, "# Draft v2");
                        await page.locator("button[data-file-save]").click();
                        await writeHoldStarted.promise;
                        await replaceEditorText(page, "# Draft v2\nTyped mid-save");
                        releaseWriteHold.resolve(undefined);
                        await page.waitForFunction(() => document.querySelector("button[data-file-save]")?.hasAttribute("disabled") === false);
                        await page.unroute("**/acp", { behavior: "ignoreErrors" });
                        assert.equal(await readEditorText(page), "# Draft v2\nTyped mid-save");
                        assert.equal(await page.locator("[data-file-dirty-badge]").isVisible(), true, "mid-save edits keep buffer dirty");
                        await page.locator("button[data-file-save]").click();
                        await page.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        assert.equal(await readFile(join(projectRoot, "draft.md"), "utf8"), "# Draft v2\nTyped mid-save\n");
                        await page.locator("button[data-file-back]").click();
                        await page.locator('li[data-file-row][data-file-path="draft.md"]').waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("[data-workspace-files-panel]")?.getAttribute("data-files-refreshing") !== "true");

                        // Confirmation-gated Delete (no window.confirm)
                        let dialogOpened = false;
                        page.on("dialog", () => { dialogOpened = true; });
                        await page.locator('li[data-file-row][data-file-path="draft.md"] button[data-file-delete]').click();
                        const confirmBox = page.locator("aside[data-files-delete-confirm]");
                        await confirmBox.waitFor({ state: "visible" });
                        await confirmBox.locator("button[data-files-delete-confirm-btn]").click();
                        await page.locator('li[data-file-row][data-file-path="draft.md"]').waitFor({ state: "detached" });
                        assert.equal(dialogOpened, false, "Delete uses inline confirmation, never window.confirm");
                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                });

                await t.test("{§web-workspace-files} {§web-browser-security} real-time Yjs multiplayer co-editing, collaborator pills & carets, per-user Undo, live model edit projection, and offline 4-action conflict banner", async () => {
                    const { wsName, projectRoot } = await createCollabWorkspace(`${engine.name()}-live-yjs`);
                    const targetUrl = `${base}files/${encodeURIComponent(wsName)}?file=docs%2Fbylaws.md`;

                    // 1. Live Yjs multiplayer room across two independent browser contexts (Tab A + Tab B + real daemon model turn).
                    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                    ctxA.setDefaultTimeout(12_000);
                    ctxB.setDefaultTimeout(12_000);
                    const checkA = browserDiagnostics(ctxA);
                    const checkB = browserDiagnostics(ctxB);
                    try {
                        const pageA = await ctxA.newPage();
                        await pageA.goto(targetUrl);
                        await pageA.locator('button[data-editor-mode-btn="edit"]').click();
                        const boxA = pageA.locator('[data-file-editor] [role="textbox"]');
                        await boxA.waitFor({ state: "visible" });
                        await pageA.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "live");
                        assert.equal(await pageA.locator("[data-file-live-badge]").isVisible(), true);
                        assert.equal(await pageA.locator("button[data-file-save]").isVisible(), false, "Live editor hides manual Save button");
                        assert.equal(await pageA.locator("ul[data-file-collaborators] li[data-collab-pill]").count(), 0, "Zero phantom collaborator pill when solo");
                        assert.equal(await pageA.locator("[data-file-editor] .cm-line").count(), 5, "POSIX endofline framing renders 5 logical lines without trailing blank line");

                        const pageB = await ctxB.newPage();
                        await pageB.goto(targetUrl);
                        await pageB.locator('button[data-editor-mode-btn="edit"]').click();
                        const boxB = pageB.locator('[data-file-editor] [role="textbox"]');
                        await boxB.waitFor({ state: "visible" });
                        await pageB.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "live");
                        assert.equal(await pageB.locator("[data-file-live-badge]").isVisible(), true);

                        // Both peers see each other's Awareness collaborator pills and remote Yjs carets without clicking Save.
                        await boxA.click();
                        await boxB.click();
                        await Promise.all([
                            pageA.locator("ul[data-file-collaborators] li[data-collab-pill]").first().waitFor({ state: "visible" }),
                            pageB.locator("ul[data-file-collaborators] li[data-collab-pill]").first().waitFor({ state: "visible" }),
                        ]);
                        await pageA.locator("[data-file-editor] .cm-ySelectionCaret").first().waitFor({ state: "attached" });

                        // Tab B types at the end of the document -> streams live into Tab A before disk flush or Save.
                        await boxB.click();
                        await pageB.keyboard.press("Control+End");
                        await pageB.keyboard.press("Enter");
                        await pageB.keyboard.type("Article 3: Live from Tab B.");
                        await waitForEditorSnippets(pageA, ["Article 3: Live from Tab B."]);

                        // Tab A types at the very beginning -> streams live into Tab B while keeping Tab B's Article 3 intact.
                        await boxA.click();
                        await pageA.keyboard.press("Control+Home");
                        await pageA.keyboard.type("DRAFT — ");
                        await waitForEditorSnippets(pageB, ["DRAFT — # Association Bylaws", "Article 3: Live from Tab B."]);

                        // Per-user Y.UndoManager: Ctrl+Z in Tab A undoes ONLY Tab A's "DRAFT — " edit, leaving Tab B's Article 3 untouched!
                        await pageA.keyboard.press("Control+z");
                        await pageB.waitForFunction(() => {
                            const text = [...document.querySelectorAll("[data-file-editor] .cm-line")].map((l) => l.textContent ?? "").join("\n");
                            return !text.includes("DRAFT — ") && text.includes("Article 3: Live from Tab B.");
                        });
                        // Redo in Tab A restores "DRAFT — " across both tabs.
                        await pageA.keyboard.press("Control+y");
                        await waitForEditorSnippets(pageB, ["DRAFT — # Association Bylaws", "Article 3: Live from Tab B."]);

                        // Flush to disk via Ctrl+S and verify disk file has both collaborators' merged live edits.
                        await pageA.keyboard.press("Control+s");
                        await pageA.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        const flushedOnDisk = await readFile(join(projectRoot, "docs/bylaws.md"), "utf8");
                        assert.ok(
                            flushedOnDisk.includes("DRAFT — # Association Bylaws") && flushedOnDisk.includes("Article 3: Live from Tab B."),
                            `Expected merged Yjs content on disk, got: ${flushedOnDisk}`,
                        );

                        // Real daemon model turn (`plurnk.edit`) updates Article 1 on disk -> projects live into BOTH open Y.Doc tabs without conflict banner!
                        await runRealModelFileEdit(
                            wsName,
                            projectRoot,
                            "docs/bylaws.md",
                            flushedOnDisk.replace("quarterly", "monthly"),
                        );
                        await Promise.all([
                            waitForEditorSnippets(pageA, ["monthly", "DRAFT — # Association Bylaws", "Article 3: Live from Tab B."]),
                            waitForEditorSnippets(pageB, ["monthly", "DRAFT — # Association Bylaws", "Article 3: Live from Tab B."]),
                        ]);
                        assert.equal(await pageA.locator("aside[data-file-conflict-banner]").isVisible(), false);
                        assert.equal(await pageB.locator("aside[data-file-conflict-banner]").isVisible(), false);
                        assert.match(await pageA.locator("[data-file-sync-status]").textContent() ?? "", /Updated by the model/u);

                        checkA();
                        checkB();
                    } finally {
                        await Promise.all([ctxA.close(), ctxB.close()]);
                    }

                    // 2. Offline WebSocket fallback exercises linearized 3-way `node-diff3` merge and all 4 conflict-banner actions.
                    const { wsName: offlineWs, projectRoot: offlineRoot } = await createCollabWorkspace(`${engine.name()}-offline-merge`);
                    const offlineContext = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                    offlineContext.setDefaultTimeout(10_000);
                    const checkOffline = browserDiagnostics(offlineContext);
                    const tabA = await offlineContext.newPage();
                    const tabB = await offlineContext.newPage();
                    try {
                        await tabB.routeWebSocket("**/files/live*", (ws) => {
                            ws.close({ code: 1000, reason: "test-offline-merge" });
                        });
                        const offlineUrl = `${base}files/${encodeURIComponent(offlineWs)}?file=docs%2Fbylaws.md`;
                        await Promise.all([tabA.goto(offlineUrl), tabB.goto(offlineUrl)]);
                        await Promise.all([
                            tabA.locator('button[data-editor-mode-btn="edit"]').click(),
                            tabB.locator('button[data-editor-mode-btn="edit"]').click(),
                        ]);
                        await Promise.all([
                            tabA.locator('[data-file-editor] [role="textbox"]').waitFor({ state: "visible" }),
                            tabB.locator('[data-file-editor] [role="textbox"]').waitFor({ state: "visible" }),
                        ]);
                        await tabB.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "offline");

                        const initialText = await readEditorText(tabB);
                        await replaceEditorText(tabB, initialText.replace("**five**", "**seven**"));
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true);

                        await replaceEditorText(tabA, initialText.replace("# Association Bylaws", "# Rockford Association Bylaws"));
                        await tabA.keyboard.press("Control+s");
                        await tabA.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");

                        await waitForEditorSnippets(tabB, ["# Rockford Association Bylaws", "**seven**"]);
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true, "Offline clean merge stays dirty for review");
                        assert.match(await tabB.locator("[data-file-sync-status]").textContent() ?? "", /Merged updates from another collaborator/u);

                        await tabB.locator("button[data-file-save]").click();
                        await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");

                        // Overlapping conflict in offline Tab B against real model edit -> 4-action conflict banner.
                        const synced = await readEditorText(tabB);
                        await replaceEditorText(tabB, synced.replace("**seven**", "**nine**"));
                        await runRealModelFileEdit(offlineWs, offlineRoot, "docs/bylaws.md", `${synced.replace("**seven**", "**eleven**")}\n`);

                        const banner = tabB.locator("aside[data-file-conflict-banner]");
                        await banner.waitFor({ state: "visible" });
                        await banner.locator('button[data-conflict-action="diff"]').click();
                        const diffPre = banner.locator("pre[data-file-conflict-diff]");
                        await diffPre.waitFor({ state: "visible" });
                        assert.match(await diffPre.textContent() ?? "", /\*\*nine\*\*/u);
                        assert.match(await diffPre.textContent() ?? "", /\*\*eleven\*\*/u);
                        assert.ok((await readEditorText(tabB)).includes("**nine**"), "Conflict banner preserves local draft intact");

                        await banner.locator('button[data-conflict-action="markers"]').click();
                        await banner.waitFor({ state: "hidden" });
                        const marked = await readEditorText(tabB);
                        assert.ok(marked.includes("<<<<<<< Mine") && marked.includes("=======") && marked.includes(">>>>>>> Latest"));
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true);

                        // Real 412 race on Save -> Keep mine & save -> Discard mine & load latest.
                        await replaceEditorText(tabB, synced.replace("**seven**", "**ten**"));
                        await writeFile(join(offlineRoot, "docs/bylaws.md"), `${synced.replace("**seven**", "**twelve**")}\n`, "utf8");
                        await tabB.locator("button[data-file-save]").click();
                        await banner.waitFor({ state: "visible" });

                        await banner.locator('button[data-conflict-action="keep-mine"]').click();
                        await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        assert.ok((await readFile(join(offlineRoot, "docs/bylaws.md"), "utf8")).includes("**ten**"));

                        const afterKeep = await readEditorText(tabB);
                        await replaceEditorText(tabB, afterKeep.replace("**ten**", "**draft-discarded**"));
                        await runRealModelFileEdit(offlineWs, offlineRoot, "docs/bylaws.md", `${afterKeep.replace("**ten**", "**fifteen**")}\n`);
                        await banner.waitFor({ state: "visible" });
                        await banner.locator('button[data-conflict-action="load-latest"]').click();
                        await banner.waitFor({ state: "hidden" });
                        assert.ok((await readEditorText(tabB)).includes("**fifteen**"));
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), false);

                        checkOffline();
                    } finally {
                        await offlineContext.close();
                    }
                });

                await t.test("{§web-workspace-files} gentle idle room eviction (4000 room-idle) rests quietly with zero errors and wakes transparently on next edit", async () => {
                    const { wsName, projectRoot } = await createCollabWorkspace(`${engine.name()}-idle-rest`, shortIdleDaemon.base);
                    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    try {
                        await page.goto(`${shortIdleDaemon.base}files/${encodeURIComponent(wsName)}?file=docs%2Fbylaws.md`);
                        await page.locator('button[data-editor-mode-btn="edit"]').click();
                        const textbox = page.locator('[data-file-editor] [role="textbox"]');
                        await textbox.waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "live");

                        // Wait for PLURNK_SERVICE_FILE_ROOM_IDLE_MS (450ms) eviction -> gentle resting state with zero error banners.
                        await page.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "resting");
                        assert.equal(await page.locator("[data-file-live-badge]").isVisible(), false, "Resting room releases Live badge quietly");
                        assert.equal(await page.locator('[data-settings-feedback]').isVisible(), false, "Idle eviction surfaces zero error banners");
                        assert.equal(await page.locator("[data-file-sync-status]").textContent(), "Saved.");

                        // Typing directly into the resting editor wakes a fresh live room epoch and flushes the edit without losing a single character!
                        await page.keyboard.press("Control+End");
                        await page.keyboard.press("Enter");
                        await page.keyboard.type("Article 4: Woke seamlessly from idle rest.");
                        await page.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "live");
                        await page.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        const diskAfterWake = await readFile(join(projectRoot, "docs/bylaws.md"), "utf8");
                        assert.ok(
                            diskAfterWake.includes("Article 1: Meetings are held quarterly.")
                                && diskAfterWake.includes("Article 4: Woke seamlessly from idle rest."),
                            `Expected wake edit persisted without duplication, got: ${diskAfterWake}`,
                        );
                        assert.equal(
                            diskAfterWake.split("# Association Bylaws").length - 1,
                            1,
                            "New-epoch wake never duplicates initial document content",
                        );

                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                });

                await t.test("{§web-workspace-files} {§web-workspace-settings} zero-KB chat lazy boundary, full-width Files Split preview, chat deep links, Settings scope navigation, inline archive, and responsive reflow", async () => {
                    const { wsName, workspaceId, projectRoot } = await createCollabWorkspace(`${engine.name()}-files`);
                    const sessionHref = directoryPath({ kind: "session", workspace: wsName, session: "session1" });
                    const filesDeepHref = `/files/${encodeURIComponent(wsName)}?file=docs%2Fbylaws.md`;
                    model.setCollabLink(filesDeepHref);

                    // Seed a real conversation reply containing the deep link to docs/bylaws.md on session1.
                    const seeder = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: "session1" });
                    try {
                        const setModel = await seeder.send({
                            workspace: wsName,
                            action: { kind: "session/set_config_option", configId: "model", value: "browser" },
                        });
                        assert.equal(setModel.result.ok, true, JSON.stringify(setModel.result));
                        const seeded = await seeder.send({
                            workspace: wsName,
                            message: { id: crypto.randomUUID(), role: "user", content: "Lifecycle fixture: collab-bylaws-link." },
                        });
                        assert.equal(seeded.stopReason, "end_turn");
                    } finally {
                        seeder.close();
                    }

                    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
                    t.after(async () => { await context.close(); });
                    const checkBrowser = browserDiagnostics(context);
                    try {
                        const page = await context.newPage();
                        page.setDefaultTimeout(15_000);

                        /** @type {string[]} */
                        const chatRequests = [];
                        const recordChatReq = (/** @type {import("playwright").Request} */ req) => { chatRequests.push(req.url()); };
                        page.on("request", recordChatReq);
                        await page.goto(new URL(sessionHref, base).href);
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                        page.off("request", recordChatReq);
                        assert.equal(
                            chatRequests.some((u) => u.includes("live-collab-editor")),
                            false,
                            "Chat workbench loads 0 KB of CodeMirror/Yjs",
                        );

                        // 1. Clicking a chat deep link to /files/<workspace> opens Read mode with 0 KB of CodeMirror/Yjs, then [edit] -> [split] lazy-mounts live collaboration.
                        /** @type {string[]} */
                        const readRequests = [];
                        const recordReadReq = (/** @type {import("playwright").Request} */ req) => { readRequests.push(req.url()); };
                        page.on("request", recordReadReq);
                        await page.locator('#session-conversation a[href*="file=docs%2Fbylaws.md"]').first().click();
                        await page.waitForURL((u) => new URL(u).pathname === `/files/${wsName}` && new URL(u).searchParams.get("file") === "docs/bylaws.md");
                        await page.locator("#workspace-files article[data-file-preview] h1").waitFor({ state: "visible" });
                        page.off("request", recordReadReq);
                        assert.equal(
                            readRequests.some((u) => u.includes("live-collab-editor")),
                            false,
                            "Read-first file open loads 0 KB of CodeMirror/Yjs",
                        );
                        assert.equal(await page.locator("#workspace-files [data-file-editor-surface]").getAttribute("data-editor-mode"), "read");
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="edit"]').isVisible(), true);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="read"]').isVisible(), false);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="split"]').isVisible(), false);

                        await page.locator('#workspace-files button[data-editor-mode-btn="edit"]').click();
                        await page.locator('#workspace-files [data-file-editor] [role="textbox"]').waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("#workspace-files [data-file-editor]")?.getAttribute("data-live-state") === "live");
                        assert.equal(await page.locator("#workspace-files [data-file-editor-surface]").getAttribute("data-editor-mode"), "edit");
                        assert.equal(await page.locator("#workspace-files article[data-file-preview]").isVisible(), false);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="read"]').isVisible(), true);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="split"]').isVisible(), true);

                        await page.locator('#workspace-files button[data-editor-mode-btn="split"]').click();
                        assert.equal(await page.locator("#workspace-files [data-file-editor-surface]").getAttribute("data-editor-mode"), "split");
                        assert.equal(await page.locator("#workspace-files article[data-file-preview]").isVisible(), true);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="read"]').isVisible(), true);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="edit"]').isVisible(), true);
                        assert.equal(await page.locator('#workspace-files button[data-editor-mode-btn="split"]').isVisible(), false);

                        // Live model edit projects directly into BOTH the CodeMirror 6 editor and the rendered Split Markdown preview.
                        await runRealModelFileEdit(
                            wsName,
                            projectRoot,
                            "docs/bylaws.md",
                            `${INITIAL_BYLAWS}\nArticle 3: Full-width split live edit.\n`,
                        );
                        await waitForEditorSnippets(page, ["Full-width split live edit"]);
                        await page.waitForFunction(() =>
                            (document.querySelector("#workspace-files article[data-file-preview]")?.textContent ?? "").includes("Full-width split live edit"),
                        );

                        // 2. Persistent [ ⚙ Settings ] and [ 💬 Chat ] header glyphs + Scope bar & single tab strip navigation across Service, Workspace, Session, and Help.
                        await page.locator('header a[data-nav="settings"]').click();
                        await page.waitForURL((u) => new URL(u).pathname === "/settings/workspaces");
                        await page.locator('#workspace-settings [data-service-subnav] a[data-settings-section="models"]').click();
                        await page.waitForURL((u) => new URL(u).pathname === "/settings/models");
                        await page.locator('#workspace-settings [data-settings-panel="models"]').waitFor({ state: "visible" });

                        await page.locator('header [data-scope-link="service"]').click();
                        await page.waitForURL((u) => new URL(u).pathname === "/settings/models" && new URL(u).search === "");
                        await page.locator('#workspace-settings [data-service-subnav] a[data-settings-section="help"]').click();
                        await page.waitForURL((u) => new URL(u).pathname === "/settings/help");
                        await page.locator("#workspace-settings [data-about-section]").waitFor({ state: "visible" });
                        await page.locator("#workspace-settings input[data-help-filter]").fill("rewind");
                        assert.equal(await page.locator('#workspace-settings [data-command-name="rewind"]').isVisible(), true);
                        await page.locator("#workspace-settings input[data-help-filter]").fill("not-a-real-command-xyz");
                        await page.locator("#workspace-settings [data-help-empty]").waitFor({ state: "visible" });

                        await page.locator("header select[data-scope-workspace-select]").selectOption(wsName);
                        await page.waitForURL((u) => new URL(u).pathname === "/settings/workspaces" && new URL(u).searchParams.get("workspace") === wsName);
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

                        await page.locator('header a[data-nav="chat"]').click();
                        await page.waitForURL((u) => new URL(u).pathname === `/~/${wsName}`);
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");

                        // 3. Inline workspace-tab × archive: refusal surfaces in #session-diagnostics; real session/archive cancels active work.
                        const activeTab = (await page.locator('#workspace-tabs a[aria-current="true"]').getAttribute("data-tab-session")) ?? "";
                        assert.ok(activeTab.length > 0, "an active workspace tab is selected");
                        await page.evaluate(() => {
                            const orig = window.fetch.bind(window);
                            let failedOnce = false;
                            window.fetch = async (input, init) => {
                                if (!failedOnce && typeof init?.body === "string" && init.body.includes("session/archive")) {
                                    failedOnce = true;
                                    return new Response(JSON.stringify({
                                        type: "urn:plurnk:problem:archive-refused",
                                        title: "Archive refused",
                                        status: 503,
                                        detail: "Session archive temporarily unavailable.",
                                        recovery: "Retry archiving the session.",
                                    }), { status: 503, headers: { "content-type": "application/problem+json" } });
                                }
                                return orig(input, init);
                            };
                        });
                        await page.locator(`#workspace-tabs button[data-tab-archive="${activeTab}"]`).click();
                        await page.locator('#session-diagnostics [data-diagnostic-level="error"]').waitFor({ state: "visible" });
                        assert.equal(await page.locator(`#workspace-tabs a[data-tab-session="${activeTab}"]`).count(), 1, "refused archive keeps tab intact");
                        assert.equal(await page.locator(`#workspace-tabs button[data-tab-archive="${activeTab}"]`).isDisabled(), false, "refused archive re-enables button");

                        // Real held turn on activeTab cancelled and archived via inline tab × archive.
                        const heldName = `held-collab-archive-${engine.name()}`;
                        const runner = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: activeTab });
                        const runAbort = new AbortController();
                        const thoughtSeen = Promise.withResolvers();
                        const runPromise = runner.send({
                            workspace: wsName,
                            abortController: runAbort,
                            message: { id: crypto.randomUUID(), role: "user", content: `Lifecycle fixture: ${heldName}.` },
                        }, {
                            onThoughtChunk: () => thoughtSeen.resolve(undefined),
                        });
                        await thoughtSeen.promise;
                        await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "running");

                        await page.locator(`#workspace-tabs button[data-tab-archive="${activeTab}"]`).click();
                        while (await page.locator("#workspace-tabs button[data-tab-archive]").count() > 0) {
                            const nextBtn = page.locator("#workspace-tabs button[data-tab-archive]").first();
                            const targetName = await nextBtn.getAttribute("data-tab-archive");
                            await nextBtn.click();
                            await page.waitForFunction(
                                (name) => document.querySelector(`#workspace-tabs a[data-tab-session="${name}"]`) === null,
                                targetName,
                            );
                        }
                        await page.locator("#workspace-empty").waitFor({ state: "visible" });
                        assert.equal(await page.locator("#workspace-tabs").getAttribute("data-tab-count"), "0");
                        runAbort.abort();
                        runner.close();
                        await runPromise.catch(() => {});

                        const checker = createDaemonTestAgent({ url: new URL("/acp", base).href });
                        const listedAfterArchive = await checker.send({
                            workspace: wsName,
                            action: { kind: "workspace.sessions", workspaceId, includeArchived: true },
                        });
                        checker.close();
                        const archivedRow = listedAfterArchive.result.result.sessions.find((/** @type {any} */ s) => s.name === activeTab);
                        assert.ok(archivedRow?.archivedAt, "real daemon archived active session");
                        assert.equal(archivedRow?.lifecycle, "cancelled", "real daemon session/archive cancelled active subtree work");

                        // 4. Full-page /files/<workspace> reflows cleanly across 1024px, 768px, and 320px with zero horizontal overflow.
                        await page.goto(new URL(`/files/${encodeURIComponent(wsName)}?file=docs%2Fbylaws.md`, base).href);
                        await page.locator('#workspace-files button[data-editor-mode-btn="edit"]').click();
                        await page.locator('#workspace-files [data-file-editor] [role="textbox"]').waitFor({ state: "visible" });
                        for (const [width, height] of /** @type {const} */ ([
                            [1024, 768],
                            [768, 900],
                            [320, 700],
                        ])) {
                            await page.setViewportSize({ width, height });
                            const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
                            assert.equal(overflow, false, `No horizontal overflow on /files/${wsName} at ${width}px`);
                        }
                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                });
            } finally {
                await browser.close();
            }
        });
    }
});
