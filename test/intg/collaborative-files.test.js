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

test("{§web-workspace-files} {§web-companion-pane} collaborative project files, 3-way merge, and dockable companion pane on the daemon across engines", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    const { model, base } = await acquireSharedDaemon(withDaemon, false);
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
     * Create a fresh rooted workspace on the real daemon backed by a real Git repository on disk.
     * @param {string} label
     */
    const createCollabWorkspace = async (label) => {
        const wsName = `collab-${label}-${crypto.randomUUID().slice(0, 8)}`;
        const projectRoot = join(sandboxRoot, wsName);
        await seedCollabProjectRepo(projectRoot);
        const creator = createDaemonTestAgent({ url: new URL("/acp", base).href });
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
                        await page.goto(`${base}settings/members?workspace=${encodeURIComponent(headlessWs)}`);
                        const headlessNotice = page.locator("[data-files-headless]");
                        await headlessNotice.waitFor({ state: "visible" });
                        assert.match(await headlessNotice.textContent() ?? "", /This workspace has no project folder/u);
                        assert.equal(await page.locator("[data-files-browser]").isVisible(), false);
                        assert.equal(await page.locator("[data-files-editor-view]").isVisible(), false);
                        assert.equal(await page.locator("details[data-members-rules]").isVisible(), false);
                        assert.doesNotMatch(await page.locator('[data-settings-panel="members"]').textContent() ?? "", /workspace:\/\/|session:\/\//u);
                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                });

                await t.test("{§web-workspace-files} rooted Files browser starts collapsed at top level and supports per-folder upload/new, filter, 507 handling, move, untrack, delete confirmation, and button-styled download", async () => {
                    const { wsName, workspaceId, projectRoot } = await createCollabWorkspace(`${engine.name()}-tree`);
                    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    try {
                        await page.goto(`${base}settings/members?workspace=${encodeURIComponent(wsName)}`);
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
                        assert.equal((await binaryRow.locator("button[data-file-untrack]").textContent())?.trim(), "Untrack");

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

                        // Untrack removes from workspace membership while keeping file on disk
                        await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"] button[data-file-untrack]').click();
                        await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"]').waitFor({ state: "detached" });
                        await page.waitForFunction(() =>
                            /kept on disk/u.test(document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? ""),
                        );
                        assert.equal(await readFile(join(projectRoot, "docs/notes-renamed.txt"), "utf8"), "Meeting notes\n");

                        // Contextual per-folder New file prefills folder prefix, opens editor -> save -> back to files
                        await docsDir.locator('button[data-dir-new="docs"]').click();
                        const newForm = page.locator("form[data-files-new-form]");
                        await newForm.waitFor({ state: "visible" });
                        assert.equal(await newForm.locator('input[name="path"]').inputValue(), "docs/");
                        await newForm.locator('input[name="path"]').fill("draft.md");
                        await newForm.locator('button[type="submit"]').click();
                        await page.locator("textarea[data-file-editor]").waitFor({ state: "visible" });
                        await page.locator("textarea[data-file-editor]").fill("# Draft\n");
                        await page.locator("button[data-file-save]").click();
                        await page.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");

                        // Typing while an in-flight real save is held at the network boundary preserves subsequent keystrokes and keeps the dirty badge lit.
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
                        await page.locator("textarea[data-file-editor]").fill("# Draft v2\n");
                        await page.locator("button[data-file-save]").click();
                        await writeHoldStarted.promise;
                        await page.locator("textarea[data-file-editor]").fill("# Draft v2\nTyped mid-save\n");
                        releaseWriteHold.resolve(undefined);
                        await page.waitForFunction(() => document.querySelector("button[data-file-save]")?.hasAttribute("disabled") === false);
                        await page.unroute("**/acp", { behavior: "ignoreErrors" });
                        assert.equal(await page.locator("textarea[data-file-editor]").inputValue(), "# Draft v2\nTyped mid-save\n");
                        assert.equal(await page.locator("[data-file-dirty-badge]").isVisible(), true, "mid-save edits keep buffer dirty");
                        await page.locator("button[data-file-save]").click();
                        await page.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        await page.locator("button[data-file-back]").click();
                        await page.locator('li[data-file-row][data-file-path="draft.md"]').waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector('[data-settings-panel="members"]')?.getAttribute("data-files-refreshing") !== "true");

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

                await t.test("{§web-workspace-files} multi-tab collaborative editing merges non-overlapping edits from humans and model cleanly and surfaces non-destructive 4-action conflict banner", async () => {
                    const { wsName, projectRoot } = await createCollabWorkspace(`${engine.name()}-merge`);
                    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const tabA = await context.newPage();
                    const tabB = await context.newPage();
                    try {
                        const targetUrl = `${base}settings/members?workspace=${encodeURIComponent(wsName)}&file=docs%2Fbylaws.md`;
                        await Promise.all([tabA.goto(targetUrl), tabB.goto(targetUrl)]);
                        const editorA = tabA.locator("textarea[data-file-editor]");
                        const editorB = tabB.locator("textarea[data-file-editor]");
                        await Promise.all([
                            editorA.waitFor({ state: "visible" }),
                            editorB.waitFor({ state: "visible" }),
                        ]);

                        // Tab B edits Article 2 (line 5) locally and stays unsaved.
                        const initialText = await editorB.inputValue();
                        const bDraft = initialText.replace("**five**", "**seven**");
                        await editorB.fill(bDraft);
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true);

                        // Tab A edits heading (line 1) and saves -> real daemon Watch SSE triggers clean 3-way merge in Tab B.
                        const aDraft = initialText.replace("# Association Bylaws", "# Rockford Association Bylaws");
                        await editorA.fill(aDraft);
                        await tabA.locator("button[data-file-save]").click();
                        await tabA.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");

                        await tabB.waitForFunction(() => {
                            const el = document.querySelector("textarea[data-file-editor]");
                            return el instanceof HTMLTextAreaElement
                                && el.value.includes("# Rockford Association Bylaws")
                                && el.value.includes("**seven**");
                        });
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true, "Clean merge stays dirty for user review, never auto-saving");
                        assert.match(await tabB.locator("[data-file-sync-status]").textContent() ?? "", /Merged updates from another collaborator/u);

                        // Real model turn edits Article 1 (line 3) via plurnk.edit -> Tab B cleanly merges model update too.
                        const afterA = await readFile(join(projectRoot, "docs/bylaws.md"), "utf8");
                        await runRealModelFileEdit(wsName, projectRoot, "docs/bylaws.md", afterA.replace("quarterly", "monthly"));
                        await tabB.waitForFunction(() => {
                            const el = document.querySelector("textarea[data-file-editor]");
                            return el instanceof HTMLTextAreaElement
                                && el.value.includes("monthly")
                                && el.value.includes("**seven**")
                                && el.value.includes("# Rockford Association Bylaws");
                        });
                        assert.match(await tabB.locator("[data-file-sync-status]").textContent() ?? "", /Merged updates from the model/u);

                        // Tab B saves merged result -> Tab A (clean buffer) silently advances.
                        await tabB.locator("button[data-file-save]").click();
                        await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        await tabA.waitForFunction(() => {
                            const el = document.querySelector("textarea[data-file-editor]");
                            return el instanceof HTMLTextAreaElement && el.value.includes("**seven**") && el.value.includes("monthly");
                        });

                        // Overlapping conflict on Article 2 (line 5): Tab B edits locally, real model edits same line.
                        const synced = await editorB.inputValue();
                        await editorB.fill(synced.replace("**seven**", "**nine**"));
                        await runRealModelFileEdit(wsName, projectRoot, "docs/bylaws.md", synced.replace("**seven**", "**eleven**"));

                        const banner = tabB.locator("aside[data-file-conflict-banner]");
                        await banner.waitFor({ state: "visible" });
                        await banner.locator('button[data-conflict-action="diff"]').click();
                        const diffPre = banner.locator("pre[data-file-conflict-diff]");
                        await diffPre.waitFor({ state: "visible" });
                        assert.match(await diffPre.textContent() ?? "", /\*\*nine\*\*/u);
                        assert.match(await diffPre.textContent() ?? "", /\*\*eleven\*\*/u);
                        assert.ok((await editorB.inputValue()).includes("**nine**"), "Conflict banner preserves local draft intact");

                        // Insert conflict markers updates draft in-place without auto-saving.
                        await banner.locator('button[data-conflict-action="markers"]').click();
                        await banner.waitFor({ state: "hidden" });
                        const marked = await editorB.inputValue();
                        assert.ok(marked.includes("<<<<<<< Mine") && marked.includes("=======") && marked.includes(">>>>>>> Latest"));
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true);

                        // Real 412 race on Save (out-of-band filesystem write before list refresh): never auto-saves, triggers conflict banner.
                        await editorB.fill(synced.replace("**seven**", "**ten**"));
                        await writeFile(join(projectRoot, "docs/bylaws.md"), synced.replace("**seven**", "**twelve**"), "utf8");
                        await tabB.locator("button[data-file-save]").click();
                        await banner.waitFor({ state: "visible" });
                        assert.ok((await editorB.inputValue()).includes("**ten**"));

                        // Keep mine & save resolves conflict explicitly using latest revision on disk.
                        await banner.locator('button[data-conflict-action="keep-mine"]').click();
                        await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                        assert.ok((await readFile(join(projectRoot, "docs/bylaws.md"), "utf8")).includes("**ten**"));

                        // Discard mine & load latest path.
                        const afterKeep = await editorB.inputValue();
                        await editorB.fill(afterKeep.replace("**ten**", "**draft-discarded**"));
                        await runRealModelFileEdit(wsName, projectRoot, "docs/bylaws.md", afterKeep.replace("**ten**", "**fifteen**"));
                        await banner.waitFor({ state: "visible" });
                        await banner.locator('button[data-conflict-action="load-latest"]').click();
                        await banner.waitFor({ state: "hidden" });
                        assert.ok((await editorB.inputValue()).includes("**fifteen**"));
                        assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), false);

                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                });

                await t.test("{§web-companion-pane} {§web-workspace-files} dockable [Chat | Companion Pane] and [Chat | [Edit | Preview]] keep zero WebSocket drops across docking, tabs, resize, deep links, Back/Forward, and responsive viewports", async () => {
                    const { wsName, workspaceId, projectRoot } = await createCollabWorkspace(`${engine.name()}-dock`);
                    const sessionHref = directoryPath({ kind: "session", workspace: wsName, session: "session1" });
                    const wsPath = directoryPath({ kind: "workspace", workspace: wsName });
                    model.setCollabLink(`${wsPath}?pane=members&file=docs%2Fbylaws.md#session1`);

                    // Seed a real conversation reply containing the deep link to docs/bylaws.md on session1.
                    const seeder = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: "session1" });
                    try {
                        const setModel = await seeder.send({
                            workspace: wsName,
                            action: { kind: "session/set_config_option", configId: "model", value: "browser" },
                        });
                        assert.equal(setModel.result.ok, true, JSON.stringify(setModel.result));
                        const turnRes = await seeder.send({
                            workspace: wsName,
                            message: { id: crypto.randomUUID(), role: "user", content: "Lifecycle fixture: collab-bylaws-link." },
                        });
                        assert.equal(turnRes.stopReason, "end_turn");
                    } finally {
                        seeder.close();
                    }

                    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    let wsConnectCount = 0;
                    page.on("websocket", (ws) => {
                        if (new URL(ws.url()).pathname === "/acp") {
                            wsConnectCount += 1;
                        }
                    });
                    try {
                        await page.goto(new URL(sessionHref, base).href);
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                        assert.equal(wsConnectCount, 1);
                        assert.equal(await page.locator("#companion-pane").count(), 0, "Companion pane defaults closed");

                        // 1. Clicking chat deep link to docs/bylaws.md opens docked editor directly with ZERO WS teardown.
                        const chatFileLink = page.locator('#session-conversation a[href*="pane=members"]');
                        await chatFileLink.waitFor({ state: "visible" });
                        await chatFileLink.click();
                        await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                        assert.equal(wsConnectCount, 1, "Opening companion pane via chat link must not reconnect chat WebSocket");
                        assert.match(page.url(), /\?pane=members&file=docs%2Fbylaws\.md#session1$/u);
                        assert.equal(await page.evaluate(() => document.body.dataset.companionOpen), "true");

                        // 2. Switching companion tabs (Models -> Files) keeps WS intact.
                        await page.locator('#companion-pane button[data-companion-tab="models"]').click();
                        await page.locator('#companion-pane [data-settings-panel="models"]').waitFor({ state: "visible" });
                        assert.equal(wsConnectCount, 1);
                        await page.locator('#companion-pane button[data-companion-tab="members"]').click();
                        await page.locator('#companion-pane details[data-files-dir][data-dir-path="docs"] > summary').click();
                        await page.locator('#companion-pane li[data-file-row][data-file-path="docs/bylaws.md"] button[data-file-open]').click();
                        await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                        assert.equal(wsConnectCount, 1);

                        // 3. Keyboard resizing on #companion-splitter adjusts discrete data-split-ratio & sessionStorage.
                        const splitter = page.locator("#companion-splitter");
                        await splitter.focus();
                        await splitter.press("ArrowLeft");
                        assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "45");
                        await splitter.press("Home");
                        assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "30");
                        await splitter.press("End");
                        assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "70");
                        await splitter.press("Enter");
                        assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "50");
                        await splitter.press("ArrowLeft");
                        await splitter.press("ArrowLeft");
                        assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "40");
                        assert.equal(await page.evaluate(() => sessionStorage.getItem("plurnk_companion_split")), "40");
                        assert.equal(wsConnectCount, 1);

                        // 4. Ultrawide [Chat | [Edit | Preview]] composition at 1920x1080 with 40/60 split (companion >= 52rem).
                        await page.setViewportSize({ width: 1920, height: 1080 });
                        await page.locator("#companion-pane article[data-file-preview] h1").waitFor({ state: "visible" });
                        const layoutBoxes = await page.evaluate(() => {
                            const chat = document.querySelector("#main")?.getBoundingClientRect();
                            const editor = document.querySelector("#companion-pane textarea[data-file-editor]")?.getBoundingClientRect();
                            const preview = document.querySelector("#companion-pane article[data-file-preview]")?.getBoundingClientRect();
                            return {
                                chatRight: chat?.right ?? 0,
                                editorLeft: editor?.left ?? 0,
                                editorRight: editor?.right ?? 0,
                                previewLeft: preview?.left ?? 0,
                                previewWidth: preview?.width ?? 0,
                                overflow: document.documentElement.scrollWidth > window.innerWidth,
                            };
                        });
                        assert.ok(layoutBoxes.chatRight <= layoutBoxes.editorLeft + 16, `Chat and editor overlap: ${JSON.stringify(layoutBoxes)}`);
                        assert.ok(layoutBoxes.editorRight <= layoutBoxes.previewLeft + 8, `Editor and preview not side-by-side: ${JSON.stringify(layoutBoxes)}`);
                        assert.ok(layoutBoxes.previewWidth > 200, `Preview column too narrow: ${JSON.stringify(layoutBoxes)}`);
                        assert.equal(layoutBoxes.overflow, false, "1920px [Chat | [Edit | Preview]] has zero horizontal overflow");
                        assert.equal(await page.locator("#companion-pane article[data-file-preview] strong").textContent(), "five");

                        // 5. Browser Back closes/reverts docked pane with zero WS reconnect.
                        const beforeBackWs = wsConnectCount;
                        await page.goBack();
                        await page.locator('#companion-pane [data-settings-panel="models"]').waitFor({ state: "visible" });
                        await page.goBack();
                        await page.goBack();
                        await page.waitForFunction(() => document.querySelector("#companion-pane") === null);
                        assert.equal(wsConnectCount, beforeBackWs, "popstate Back/Forward must never drop chat WebSocket");

                        // 6. Unified docking: #header-place carries only workspace/session, #session-model docks Models, #session-workspace docks Workspace, #header-companion toggles Files — all with ZERO WS drop.
                        assert.deepEqual(await page.locator("#header-place > a").evaluateAll((links) => links.map((a) => a.id)), ["session-workspace", "header-session"]);
                        await page.locator("#session-model").click();
                        await page.locator('#companion-pane [data-settings-panel="models"]').waitFor({ state: "visible" });
                        assert.equal(wsConnectCount, beforeBackWs);
                        await page.locator("#session-workspace").click();
                        await page.locator('#companion-pane [data-settings-panel="workspaces"]').waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("#companion-pane #workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await page.locator('#companion-pane form#workspace-rename input[name="name"]').inputValue(), wsName);
                        const labelText = await page.locator('#companion-pane [data-settings-folder] [data-text="project-label"]').textContent() ?? "";
                        assert.ok(labelText.endsWith(`/${wsName}`) || labelText === projectRoot, `Unexpected project label: ${labelText}`);
                        assert.equal(await page.locator("#companion-pane [data-workspace-archive-btn]").isVisible(), true);
                        assert.equal(await page.locator("#companion-pane [data-workspace-delete-btn]").isVisible(), true);
                        assert.equal(wsConnectCount, beforeBackWs);

                        // Clicking #header-session docks full Session management card directly beside chat with zero WS drop.
                        await page.locator("#header-session").click();
                        await page.locator('#companion-pane [data-settings-panel="sessions"] form#session-title').waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("#companion-pane #workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await page.locator('#companion-pane [data-text="session-heading-code"]').textContent(), "#session1");
                        assert.equal(await page.locator("#companion-pane [data-session-fork]").isVisible(), true);
                        assert.equal(await page.locator("#companion-pane [data-session-archive-btn]").isVisible(), true);
                        const nextTitle = `${engine.name()} Bylaws`;
                        await page.locator('#companion-pane form#session-title input[name="title"]').fill(nextTitle);
                        await page.locator('#companion-pane form#session-title button[type="submit"]:not([form])').click();
                        await page.waitForFunction(
                            (expected) => (document.querySelector('#companion-pane [data-text="ws-settings-message"]')?.textContent ?? "").includes(`Title: ${expected}.`),
                            nextTitle,
                        );
                        assert.equal(await page.locator('#companion-pane form#session-title input[name="title"]').inputValue(), nextTitle);
                        assert.equal(wsConnectCount, beforeBackWs);

                        // Docked multi-scope bar switches Session -> Workspace -> Service in-place, and docked Help includes #about.
                        await page.locator('#companion-pane button[data-companion-tab="models"]').click();
                        await page.locator('#companion-pane [data-service-scope-bar][data-active-scope="session"]').waitFor({ state: "visible" });
                        await page.locator('#companion-pane a[data-scope-link="workspace"]').click();
                        await page.locator('#companion-pane [data-service-scope-bar][data-active-scope="workspace"]').waitFor({ state: "visible" });
                        assert.match(page.url(), /\?pane=models&scope=workspace#session1$/u);
                        await page.locator('#companion-pane a[data-scope-link="service"]').click();
                        await page.locator('#companion-pane [data-service-scope-bar][data-active-scope="service"]').waitFor({ state: "visible" });
                        assert.match(page.url(), /\?pane=models&scope=service#session1$/u);
                        assert.equal(await page.locator('#companion-pane a[data-scope-link="workspace"]').isVisible(), true, "Docked Service scope retains visible workspace breadcrumb link");
                        assert.equal(
                            await page.evaluate(() => {
                                const closeBtn = document.querySelector("#companion-pane [data-companion-close]")?.getBoundingClientRect();
                                return Boolean(closeBtn && closeBtn.right <= window.innerWidth + 1);
                            }),
                            true,
                            "Companion close control stays within viewport bounds",
                        );
                        await page.locator('#companion-pane button[data-companion-tab="help"]').click();
                        await page.locator("#companion-pane [data-about-section]").waitFor({ state: "visible" });
                        await page.locator('#companion-pane [data-help-filter]').fill("nonexistent-command-xyz");
                        await page.locator('#companion-pane [data-help-empty]').waitFor({ state: "visible" });
                        await page.locator('#companion-pane [data-help-filter]').fill("");
                        await page.locator('#companion-pane [data-help-empty]').waitFor({ state: "hidden" });
                        assert.equal(wsConnectCount, beforeBackWs);

                        await page.locator("#header-companion").click();
                        await page.waitForFunction(() => document.querySelector("#companion-pane") === null);
                        await page.locator("#header-companion").click();
                        await page.locator('#companion-pane [data-settings-panel="members"]').waitFor({ state: "visible" });
                        assert.equal(wsConnectCount, beforeBackWs);

                        await chatFileLink.click();
                        await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                        await page.goBack();
                        await page.locator("#companion-pane [data-files-browser]").waitFor({ state: "visible" });
                        assert.equal(await page.locator("#companion-pane textarea[data-file-editor]").isVisible(), false);
                        await page.goForward();
                        await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });

                        // 7. Reload restores `?pane=members&file=docs%2Fbylaws.md#session1` and split ratio from sessionStorage.
                        await page.reload();
                        await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                        assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "40");

                        // 8. Inline tab × archive:
                        //    (a) transient 503 Problem surfaces diagnostic without hiding tab or leaving × disabled;
                        //    (b) archiving an actively running session cancels its subtree work on the real daemon and lands on #workspace-empty.
                        await page.evaluate(() => {
                            const orig = window.fetch.bind(window);
                            let failed = false;
                            window.fetch = async (input, init) => {
                                const body = typeof init?.body === "string" ? init.body : "";
                                if (!failed && body.includes('"session/archive"')) {
                                    failed = true;
                                    window.fetch = orig;
                                    return new Response(JSON.stringify({
                                        type: "https://problems.plurnk.xyz/http/503",
                                        title: "Service Unavailable",
                                        status: 503,
                                        detail: "Daemon temporarily busy.",
                                    }), {
                                        status: 503,
                                        headers: { "content-type": "application/problem+json" },
                                    });
                                }
                                return orig(input, init);
                            };
                        });
                        await page.locator('#workspace-tabs button[data-tab-archive="session1"]').click();
                        await page.locator('#session-diagnostics [data-diagnostic-level="error"]').waitFor({ state: "visible" });
                        assert.equal(await page.locator('#workspace-tabs a[data-tab-session="session1"]').count(), 1, "refused archive keeps tab intact");
                        assert.equal(await page.locator('#workspace-tabs button[data-tab-archive="session1"]').isDisabled(), false, "refused archive re-enables button");

                        const heldName = `held-collab-archive-${engine.name()}`;
                        const runner = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: "session1" });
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

                        await page.locator('#workspace-tabs button[data-tab-archive="session1"]').click();
                        await page.locator("#workspace-empty").waitFor({ state: "visible" });
                        assert.equal(await page.locator("#workspace-tabs").getAttribute("data-tab-count"), "0");
                        runAbort.abort();
                        runner.close();
                        await runPromise.catch(() => {});

                        // Verify on the real daemon that session1 was archived and its active work cancelled.
                        const checker = createDaemonTestAgent({ url: new URL("/acp", base).href });
                        const listedAfterArchive = await checker.send({
                            workspace: wsName,
                            action: { kind: "workspace.sessions", workspaceId, includeArchived: true },
                        });
                        checker.close();
                        const archivedRow = listedAfterArchive.result.result.sessions.find((/** @type {any} */ s) => s.name === "session1");
                        assert.ok(archivedRow?.archivedAt, "real daemon archived session1");
                        assert.equal(archivedRow?.lifecycle, "cancelled", "real daemon session/archive cancelled active subtree work");

                        // Unarchive session1 via real ACP so we can open `?pane=members&file=docs%2Fbylaws.md#session1` cleanly.
                        const unarchiver = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: `${workspaceId}#session1` });
                        await unarchiver.send({ workspace: wsName, action: { kind: "session/unarchive" } });
                        unarchiver.close();

                        await page.goto(new URL(`${wsPath}?pane=members&file=docs%2Fbylaws.md#session1`, base).href);
                        await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });

                        // 9. Expand (↗) navigates to full-screen /settings/members preserving ?file=, where Dock (◫) is visible on >= 64rem and hidden on narrow viewports.
                        await page.locator("#companion-pane a[data-companion-expand]").click();
                        await page.waitForURL((url) => url.pathname === "/settings/members" && url.searchParams.get("file") === "docs/bylaws.md");
                        await page.locator("textarea[data-file-editor]").waitFor({ state: "visible" });
                        assert.equal(await page.locator("a[data-settings-dock]").isVisible(), true);

                        for (const [width, height, expectDockVisible] of /** @type {const} */ ([
                            [1024, 768, true],
                            [768, 900, false],
                            [320, 700, false],
                        ])) {
                            await page.setViewportSize({ width, height });
                            assert.equal(
                                await page.locator("a[data-settings-dock]").isVisible(),
                                expectDockVisible,
                                `Dock button visibility at ${width}px`,
                            );
                            const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
                            assert.equal(overflow, false, `No horizontal overflow on /settings/members at ${width}px`);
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
