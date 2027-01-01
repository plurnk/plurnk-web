import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { Problems } from "@plurnk/plurnk-contracts";
import { chromium } from "playwright";
import createModule from "../src/module.js";
import { createAcpServerFixture } from "./acp-server-fixture.js";
import browserDiagnostics from "./browser-diagnostics.js";
import { launchBrowser } from "./engines.js";

// Valid 1x1 transparent PNG.
const VALID_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
);

/**
 * Start an isolated web module + official-SDK ACP server + `/notifications` + `/acp/:id/files` HTTP fixture.
 * @param {import("node:test").TestContext} t
 * @param {{
 *   policy?: Record<string, unknown> | null,
 *   workspaces?: readonly Record<string, unknown>[],
 *   sessions?: readonly Record<string, unknown>[],
 *   filesByWorkspace?: Record<number, Record<string, { content: string | Buffer, mimetype: string, editable: boolean, writable: boolean, hash: string }>>,
 *   requireAuth?: boolean,
 *   onHttpAcp?: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => boolean,
 *   onFileAction?: (kind: string, workspaceId: number, params: Record<string, unknown>) => unknown,
 * }} [options]
 */
async function startCapabilityFixture(t, options = {}) {
    const acp = createAcpServerFixture({
        defaultWorkspaces: options.workspaces ?? [],
        defaultSessions: options.sessions ?? [],
    });
    if (options.policy !== undefined) acp.setPolicy(options.policy);

    /** @type {Record<number, Record<string, { content: string | Buffer, mimetype: string, editable: boolean, writable: boolean, hash: string }>>} */
    const filesByWs = options.filesByWorkspace ?? {};
    /** @type {Record<number, Set<string>>} */
    const dirsByWs = {};
    /** @type {string[]} */
    const seenMethods = [];
    /** @type {string[]} */
    const putUploads = [];
    let acpHttpRequests = 0;

    acp.onAcp((msg) => {
        const paramsRec = typeof msg.params === "object" && msg.params !== null ? msg.params : {};
        const kind = typeof paramsRec.kind === "string" ? paramsRec.kind : "";
        seenMethods.push(kind ? `${msg.method}:${kind}` : String(msg.method ?? ""));

        if (msg.method === "session/list") {
            const policy = options.policy;
            if (policy && typeof policy.capabilities === "object" && policy.capabilities !== null && Reflect.get(policy.capabilities, "acp") === false) {
                const problem = Problems.create("acp", "insufficient-scope", 403, "Bearer token lacks required scope `acp`.", {
                    recovery: "Sign in with an account granted `acp` access.",
                });
                return { error: { code: -32000, message: problem.detail, data: { problem } } };
            }
            return { result: { sessions: options.sessions ?? [] } };
        }

        if (msg.method === "providers/list") {
            if (options.onFileAction) {
                const plurnkMeta = typeof paramsRec._meta === "object" && paramsRec._meta !== null
                    ? Reflect.get(paramsRec._meta, "plurnk")
                    : null;
                const wsId = typeof plurnkMeta === "object" && plurnkMeta !== null && typeof Reflect.get(plurnkMeta, "workspaceId") === "number"
                    ? Reflect.get(plurnkMeta, "workspaceId")
                    : 0;
                const override = options.onFileAction("providers/list", wsId, paramsRec);
                if (override !== undefined) return override;
            }
            return { result: { providers: [] } };
        }
        if (msg.method !== "_plurnk/action") return { result: {} };
        const actionParams = typeof paramsRec.params === "object" && paramsRec.params !== null ? paramsRec.params : {};
        const wsId = typeof paramsRec.workspaceId === "number"
            ? paramsRec.workspaceId
            : typeof actionParams.workspaceId === "number"
                ? actionParams.workspaceId
                : 0;

        if (options.onFileAction) {
            const override = options.onFileAction(kind, wsId, actionParams);
            if (override !== undefined) return override;
        }

        if (kind === "workspace.list") {
            return { result: { workspaces: options.workspaces ?? [] } };
        }
        if (kind === "workspace.sessions") {
            return { result: { sessions: options.sessions ?? [] } };
        }
        if (kind === "workspace.members.list") {
            return { result: { items: [], total: 0, offset: 0, limit: 10 } };
        }
        if (kind === "workspace.files.list") {
            const store = filesByWs[wsId] ?? {};
            const items = Object.entries(store).map(([path, entry]) => ({
                path,
                sizeBytes: Buffer.isBuffer(entry.content) ? entry.content.byteLength : Buffer.byteLength(entry.content),
                mimetype: entry.mimetype,
                editable: entry.editable,
                writable: entry.writable,
                rule: "git:**",
                mtimeMs: 1_700_000_000_000,
                revision: { hash: entry.hash, fingerprint: entry.hash },
            }));
            const directories = [...(dirsByWs[wsId] ?? new Set())].toSorted();
            return { result: { projectRootKind: "project", items, directories, total: items.length, offset: 0, limit: 500 } };
        }
        if (kind === "workspace.files.read") {
            const path = String(actionParams.path ?? "");
            const entry = filesByWs[wsId]?.[path];
            if (!entry || Buffer.isBuffer(entry.content)) {
                const problem = Problems.create("core", "not-found", 404, `File ${path} not found.`);
                return { error: { code: -32000, message: problem.detail, data: { problem } } };
            }
            return {
                result: {
                    path,
                    content: entry.content,
                    mimetype: entry.mimetype,
                    writable: entry.writable,
                    revision: { hash: entry.hash, fingerprint: entry.hash },
                },
            };
        }
        if (kind === "workspace.files.write") {
            const path = String(actionParams.path ?? "").replace(/^\/+|\/+$/gu, "");
            if (actionParams.directory === true) {
                dirsByWs[wsId] ??= new Set();
                const parts = path.split("/").filter(Boolean);
                let acc = "";
                for (const part of parts) {
                    acc = acc === "" ? part : `${acc}/${part}`;
                    dirsByWs[wsId].add(acc);
                }
                return {
                    result: {
                        path,
                        mimetype: "inode/directory",
                        sizeBytes: 0,
                        revision: { hash: null, fingerprint: `dir:${path}` },
                    },
                };
            }
            const content = String(actionParams.content ?? "");
            const nextHash = `h-${Date.now()}-${content.length}`;
            filesByWs[wsId] ??= {};
            filesByWs[wsId][path] = {
                content,
                mimetype: path.endsWith(".md") ? "text/markdown" : "text/plain",
                editable: true,
                writable: true,
                hash: nextHash,
            };
            return {
                result: {
                    path,
                    mimetype: filesByWs[wsId][path].mimetype,
                    revision: { hash: nextHash, fingerprint: nextHash },
                },
            };
        }
        return { result: {} };
    });

    const credentials = options.requireAuth
        ? {
            face: () => ({
                issuer: () => "http://test.invalid",
                scopesSupported: ["openid", "acp", "files:read", "files:write"],
            }),
            verify: async (/** @type {string} */ token) => (
                token === "files-ro-token"
                    ? { subject: "reader", clientId: "plurnk-web", scopes: ["openid", "files:read:2"] }
                    : token === "files-rw-token"
                        ? { subject: "writer", clientId: "plurnk-web", scopes: ["openid", "files:write:1", "files:read:2"] }
                        : null
            ),
        }
        : null;

    const mod = createModule();
    /** @type {import("node:http").RequestListener | undefined} */
    let webHandler;
    await mod.start({
        credentials,
        registerHttpRoute(_prefix, serve) { webHandler = serve; },
    });

    /** @type {Set<import("node:http").ServerResponse>} */
    const sseClients = new Set();
    let eventSeq = 1;

    const server = createServer((req, res) => {
        const rawUrl = req.url ?? "/";
        const parsed = new URL(rawUrl, "http://127.0.0.1");
        if (parsed.pathname === "/acp") {
            acpHttpRequests += 1;
            if (options.onHttpAcp && options.onHttpAcp(req, res)) return;
            acp.handleHttp(req, res);
            return;
        }
        const filesMatch = /^\/acp\/(\d+)\/files$/u.exec(parsed.pathname);
        if (filesMatch) {
            const wsId = Number(filesMatch[1]);
            const relPath = parsed.searchParams.get("path") ?? "";
            if (req.method === "PUT") {
                putUploads.push(`${wsId}:${relPath}`);
                const problem = {
                    ...Problems.create("acp", "insufficient-scope", 403, `Write scope required for ${relPath}.`, {
                        recovery: "Switch to a writable workspace or request files:write access.",
                    }),
                    diagnostic: `missing scope files:write:${wsId}`,
                };
                const body = JSON.stringify(problem);
                res.writeHead(403, { "content-type": "application/problem+json", "content-length": Buffer.byteLength(body) });
                res.end(body);
                return;
            }
            const entry = filesByWs[wsId]?.[relPath];
            if (!entry) {
                res.writeHead(404).end();
                return;
            }
            const bytes = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
            res.writeHead(200, {
                "content-type": entry.mimetype,
                "content-length": bytes.byteLength,
                ...(parsed.searchParams.get("download") === "1" ? { "content-disposition": `attachment; filename="${relPath.split("/").pop()}"` } : {}),
            });
            res.end(bytes);
            return;
        }
        if (parsed.pathname === "/notifications") {
            res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
            });
            res.write(": connected\n\n");
            sseClients.add(res);
            req.on("close", () => sseClients.delete(res));
            return;
        }
        webHandler?.(req, res);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;

    t.after(async () => {
        for (const client of sseClients) {
            if (!client.writableEnded) client.end();
        }
        sseClients.clear();
        await acp.close();
        await mod.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    return {
        base,
        seenMethods,
        putUploads,
        getAcpHttpRequests: () => acpHttpRequests,
        emitFileChanged(/** @type {number} */ workspaceId, /** @type {Record<string, unknown>} */ data) {
            eventSeq += 1;
            const envelope = {
                specversion: "1.0",
                id: String(eventSeq),
                source: `plurnk:///workspaces/${workspaceId}`,
                type: "xyz.plurnk.workspace.file-changed",
                time: new Date().toISOString(),
                datacontenttype: "application/json",
                workspaceid: workspaceId,
                data,
            };
            const frame = `id: ${eventSeq}\nevent: xyz.plurnk.workspace.file-changed\ndata: ${JSON.stringify(envelope)}\n\n`;
            for (const client of sseClients) {
                if (!client.writableEnded) client.write(frame);
            }
        },
        setFile(
            /** @type {number} */ workspaceId,
            /** @type {string} */ path,
            /** @type {{ content: string | Buffer, mimetype: string, editable: boolean, writable: boolean, hash: string }} */ entry,
        ) {
            filesByWs[workspaceId] ??= {};
            filesByWs[workspaceId][path] = entry;
        },
    };
}

/**
 * Replace the text inside the mounted CodeMirror 6 file editor via native Select-All + Paste.
 * @param {import("playwright").Page} page
 * @param {string} nextText
 */
async function replaceFileEditorText(page, nextText) {
    const textbox = page.locator('[data-file-editor] [role="textbox"]');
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

test("{§web-workspace-files} {§web-arrival} {§web-configuration} {§web-diagram-service} files-only arrival, mixed-role RW/RO switching, read-only previews, actor attribution, 403 refusals, and full-authority parity", { timeout: 90_000 }, async (t) => {
    const browser = await launchBrowser(chromium);
    t.after(async () => { await browser.close(); });

    await t.test("{§web-arrival} {§web-workspace-files} files-only / renders honest empty state for 0 workspaces and auto-enters single accessible workspace", async (t) => {
        const emptyFx = await startCapabilityFixture(t, {
            policy: { projectRoot: "confined", capabilities: { acp: false, files: "read" }, families: [], familyScopes: {} },
            workspaces: [],
        });
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        t.after(async () => { await context.close(); });
        const checkBrowser = browserDiagnostics(context);
        const page = await context.newPage();

        await page.goto(`${emptyFx.base}/`);
        await page.locator("[data-files-home-empty]").waitFor({ state: "visible" });
        assert.match(await page.locator("[data-files-home-empty]").textContent() ?? "", /No accessible workspaces/u);
        assert.equal(await page.locator('header a[data-nav="search"]').isVisible(), false, "Search hidden in files-only mode");
        assert.equal(emptyFx.seenMethods.some((m) => m.startsWith("session/")), false, "Zero session RPCs issued in files-only mode");

        await page.goto(`${emptyFx.base}/~/`);
        await page.locator("[data-files-home-empty]").waitFor({ state: "visible" });
        assert.equal(new URL(page.url()).pathname, "/", "/~/ -> /search redirects files-only principals cleanly to /");
        assert.equal(emptyFx.seenMethods.some((m) => m.startsWith("session/")), false, "/search issues zero session RPCs in files-only mode");

        const singleFx = await startCapabilityFixture(t, {
            policy: { projectRoot: "confined", capabilities: { acp: false, files: "write" }, families: [], familyScopes: {} },
            workspaces: [
                { id: 1, name: "solo-docs", projectRoot: "/srv/solo-docs", projectLabel: "solo-docs", archivedAt: null, capabilities: ["files:read", "files:write"] },
            ],
            filesByWorkspace: {
                1: {
                    "notes.md": { content: "# Solo\n", mimetype: "text/markdown", editable: true, writable: true, hash: "h1" },
                },
            },
        });
        await page.goto(`${singleFx.base}/`);
        await page.waitForURL((u) => new URL(u).pathname === "/files/solo-docs");
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("#workspace-tabs").isVisible(), false, "No session tab strip");
        assert.equal(await page.locator('header a[data-nav="search"]').isVisible(), false, "Search hidden in files-only mode");
        assert.equal(await page.locator("header [data-header-chat]").isVisible(), false, "Chat hidden in files-only mode");
        assert.equal(await page.locator("header [data-header-files] a[data-nav='files']").getAttribute("aria-current"), "page");
        assert.equal(await page.locator("header [data-header-settings]").isVisible(), false, "Settings gear hidden in files-only mode");
        assert.equal(await page.locator("header select[data-header-workspace-select]").isVisible(), false, "No workspace switcher for single workspace");
        assert.equal(await page.locator("a[data-files-rules-link]").isVisible(), false, "File rules link withheld in files-only mode");
        assert.equal(singleFx.seenMethods.some((m) => m.startsWith("session/") || m.includes("workspace.members")), false);

        // Navigating to /~/solo-docs without chat access redirects cleanly to /files/solo-docs.
        await page.goto(`${singleFx.base}/~/solo-docs`);
        await page.waitForURL((u) => new URL(u).pathname === "/files/solo-docs");
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        checkBrowser();
    });

    await t.test("{§web-workspace-files} {§web-diagram-service} {§web-arrival} mixed-role RW vs RO workspace switching, read-only Markdown/Mermaid/code/image previews, withheld mutations, unreachable settings 403, and safe actor attribution", async (t) => {
        const fx = await startCapabilityFixture(t, {
            requireAuth: true,
            policy: { projectRoot: "confined", capabilities: { acp: false, files: "write" }, families: [], familyScopes: {} },
            workspaces: [
                { id: 1, name: "docs-rw", projectRoot: "/srv/docs-rw", projectLabel: "docs-rw", archivedAt: null, capabilities: ["files:read", "files:write"] },
                { id: 2, name: "docs-ro", projectRoot: "/srv/docs-ro", projectLabel: "docs-ro", archivedAt: null, capabilities: ["files:read"] },
            ],
            filesByWorkspace: {
                1: {
                    "notes.md": { content: "# Notes\n\nLine 1.\nLine 2.\n", mimetype: "text/markdown", editable: true, writable: true, hash: "rw-1" },
                    "src/index.js": { content: "export const answer = 42;\n", mimetype: "text/javascript", editable: true, writable: true, hash: "rw-js-1" },
                },
                2: {
                    "README.md": {
                        content: "# Read Only Docs\n\n```mermaid\nflowchart LR\n  A[Reader] --> B[Diagram]\n```\n",
                        mimetype: "text/markdown",
                        editable: true,
                        writable: false,
                        hash: "ro-md-1",
                    },
                    "src/app.js": {
                        content: "export const greeting = 'hello';\n",
                        mimetype: "text/javascript",
                        editable: true,
                        writable: false,
                        hash: "ro-js-1",
                    },
                    "assets/logo.png": {
                        content: VALID_PNG,
                        mimetype: "image/png",
                        editable: false,
                        writable: false,
                        hash: "ro-png-1",
                    },
                },
            },
        });

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        t.after(async () => { await context.close(); });
        const checkBrowser = browserDiagnostics(context);
        const page = await context.newPage();

        // Seed active OIDC grant for files-rw-token so POST /render/mermaid exercises admitBearerRequest with a files-scoped bearer token.
        await page.addInitScript((origin) => {
            localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                acpOrigin: origin,
                issuer: "http://test.invalid",
                clientId: "plurnk-web",
                tokenEndpoint: "http://test.invalid/token",
                accessToken: "files-rw-token",
            }));
        }, fx.base);

        // 1. `/` lists both workspaces with links to Files and Read-only badge on docs-ro.
        await page.goto(`${fx.base}/`);
        await page.locator('ul[data-files-workspace-list] > li[data-workspace-name="docs-rw"]').waitFor({ state: "visible" });
        await page.locator('ul[data-files-workspace-list] > li[data-workspace-name="docs-ro"]').waitFor({ state: "visible" });
        assert.equal(await page.locator('header a[data-nav="search"]').isVisible(), false);
        assert.equal(await page.locator('li[data-workspace-name="docs-ro"] [data-files-access-badge]').textContent(), "Read-only");
        assert.equal(await page.locator('li[data-workspace-name="docs-rw"] [data-files-access-badge]').textContent(), "Read & write");

        // Ctrl+K stays on / rather than navigating to /search.
        await page.keyboard.press("Control+k");
        assert.equal(new URL(page.url()).pathname, "/");

        // 2. Click docs-rw -> full-width primary Files surface (/files/docs-rw) with RW mutations + workspace switcher (no + New workspace).
        await page.locator('li[data-workspace-name="docs-rw"] a[data-files-workspace-link]').click();
        await page.waitForURL((u) => new URL(u).pathname === "/files/docs-rw");
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), true);
        assert.equal(await page.locator("button[data-files-new-trigger]").isVisible(), true);
        assert.equal(await page.locator("button[data-files-new-folder-trigger]").isVisible(), true);
        await page.locator("button[data-files-new-folder-trigger]").click();
        const newFolderForm = page.locator("form[data-files-new-folder-form]");
        await newFolderForm.waitFor({ state: "visible" });
        await newFolderForm.locator('input[name="path"]').fill("archive");
        await newFolderForm.locator('button[type="submit"]').click();
        const archiveDir = page.locator('details[data-files-dir][data-dir-path="archive"]');
        await archiveDir.waitFor({ state: "visible" });
        assert.equal(await archiveDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "created folder auto-expands without opening editor");
        assert.equal(await page.locator("[data-file-editor]").isVisible(), false);
        await archiveDir.locator('button[data-dir-new-folder="archive"]').click();
        await newFolderForm.waitFor({ state: "visible" });
        assert.equal(await newFolderForm.locator('input[name="path"]').inputValue(), "archive/");
        await newFolderForm.locator('input[name="path"]').fill("archive/2026");
        await newFolderForm.locator('button[type="submit"]').click();
        await page.locator('details[data-files-dir][data-dir-path="archive/2026"]').waitFor({ state: "visible" });
        assert.equal(await page.locator('li[data-file-path="notes.md"] button[data-file-move]').isVisible(), true);
        assert.equal(await page.locator('li[data-file-path="notes.md"] button[data-file-rule]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="notes.md"] button[data-file-delete]').isVisible(), true);
        assert.equal(await page.locator('li[data-file-path="notes.md"] [data-file-row-actions] > *').count(), 3);
        assert.equal(await page.locator("a[data-files-rules-link]").isVisible(), false);
        const switcherValues = await page.locator("header select[data-header-workspace-select] option").evaluateAll(
            (opts) => opts.map((o) => /** @type {HTMLOptionElement} */ (o).value),
        );
        assert.equal(switcherValues.includes("__new__"), false, "Files-only switcher omits + New workspace…");
        assert.deepEqual(switcherValues.filter(Boolean), ["docs-rw", "docs-ro"]);

        // 3. Open notes.md on RW workspace: verify read-first default (0 KB CodeMirror/Yjs), mode buttons ([edit] / [read] / [split]) across desktop & mobile, dark-mode cursor contrast, and safe actor attribution.
        /** @type {string[]} */
        const rwReadUrls = [];
        const onRwReadReq = (/** @type {import("playwright").Request} */ req) => { rwReadUrls.push(req.url()); };
        page.on("request", onRwReadReq);
        await page.locator('button[data-file-open="notes.md"]').click();
        await page.locator("article[data-file-preview] h1").waitFor({ state: "visible" });
        page.off("request", onRwReadReq);
        assert.equal(rwReadUrls.some((u) => u.includes("live-collab-editor")), false, "Default read mode loads 0 KB of CodeMirror/Yjs");
        assert.equal(await page.locator("[data-file-editor-surface]").getAttribute("data-editor-mode"), "read");
        assert.equal(await page.locator("[data-file-editor]").isVisible(), false);
        assert.equal(await page.locator('button[data-editor-mode-btn="edit"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="read"]').isVisible(), false);
        assert.equal(await page.locator('button[data-editor-mode-btn="split"]').isVisible(), false);

        /** @type {string[]} */
        const rwEditUrls = [];
        const onRwEditReq = (/** @type {import("playwright").Request} */ req) => { rwEditUrls.push(req.url()); };
        page.on("request", onRwEditReq);
        await page.locator('button[data-editor-mode-btn="edit"]').click();
        const editor = page.locator('[data-file-editor] [role="textbox"]');
        await editor.waitFor({ state: "visible" });
        page.off("request", onRwEditReq);
        assert.equal(rwEditUrls.some((u) => u.includes("live-collab-editor")), true, "Switching to edit mode lazy-loads live-collab-editor chunk");
        assert.equal(await page.locator("[data-file-editor-surface]").getAttribute("data-editor-mode"), "edit");
        assert.equal(await page.locator('button[data-editor-mode-btn="edit"]').isVisible(), false);
        assert.equal(await page.locator('button[data-editor-mode-btn="read"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="split"]').isVisible(), true);
        assert.equal(await page.locator("button[data-file-save]").isVisible(), true);
        assert.equal(await page.locator("button[data-file-revert]").isVisible(), true);

        // Dark-mode synthetic CodeMirror cursor uses theme foreground token rather than @codemirror/view default black.
        await page.emulateMedia({ colorScheme: "dark" });
        await editor.click();
        const darkCursorColor = await page.evaluate(() => {
            const cursor = document.querySelector("[data-file-editor] .cm-cursor");
            return {
                cursorBorder: cursor ? getComputedStyle(cursor).borderLeftColor : null,
                themeColor: getComputedStyle(document.body).color,
            };
        });
        assert.notEqual(darkCursorColor.cursorBorder, "rgb(0, 0, 0)", "Dark-mode CodeMirror cursor is never black");
        if (darkCursorColor.cursorBorder !== null) {
            assert.equal(darkCursorColor.cursorBorder, darkCursorColor.themeColor);
        }
        await page.emulateMedia({ colorScheme: "light" });

        // Desktop Split mode shows [read] and [edit]; narrow (< 52rem) viewport hides [split] and collapses to single-column edit with [read] only.
        await page.locator('button[data-editor-mode-btn="split"]').click();
        assert.equal(await page.locator("[data-file-editor-surface]").getAttribute("data-editor-mode"), "split");
        assert.equal(await page.locator("article[data-file-preview]").isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="read"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="edit"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="split"]').isVisible(), false);

        await page.setViewportSize({ width: 375, height: 700 });
        await page.waitForFunction(() => document.querySelector("[data-file-editor-surface]")?.getAttribute("data-editor-mode") === "edit");
        assert.equal(await page.locator('button[data-editor-mode-btn="split"]').isVisible(), false);
        assert.equal(await page.locator('button[data-editor-mode-btn="read"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="edit"]').isVisible(), false);
        await page.setViewportSize({ width: 1280, height: 800 });

        const xssActor = "Alice <img src=x onerror=alert(1)>";
        fx.setFile(1, "notes.md", {
            content: "# Notes\n\nLine 1.\nLine 2 by Alice.\n",
            mimetype: "text/markdown",
            editable: true,
            writable: true,
            hash: "rw-2",
        });
        fx.emitFileChanged(1, { paths: ["notes.md"], source: "client", actor: xssActor });
        await page.waitForFunction((expected) => (document.querySelector("[data-file-sync-status]")?.textContent ?? "").includes(expected), xssActor);
        assert.equal(await page.locator("[data-file-sync-status] img").count(), 0, "Actor text never injects HTML into sync status");

        // Now create an overlapping local edit and emit a conflicting update with a second actor.
        await replaceFileEditorText(page, "# Notes\n\nLine 1.\nLine 2 local edit.\n");
        const bobActor = "Bob <b>Admin</b>";
        fx.setFile(1, "notes.md", {
            content: "# Notes\n\nLine 1.\nLine 2 Bob edit.\n",
            mimetype: "text/markdown",
            editable: true,
            writable: true,
            hash: "rw-3",
        });
        fx.emitFileChanged(1, { paths: ["notes.md"], source: "client", actor: bobActor });
        const conflictBanner = page.locator("[data-file-conflict-banner]");
        await conflictBanner.waitFor({ state: "visible" });
        const bannerText = await conflictBanner.locator('[data-text="editor-conflict-message"]').textContent() ?? "";
        assert.match(bannerText, /Conflict with Bob <b>Admin<\/b>'s edit/u);
        assert.equal(await conflictBanner.locator("b").count(), 0, "Actor text never injects HTML into conflict banner");

        // Discard changes, switch back to Read mode, and verify non-Markdown code file mode controls on desktop ([edit] in Read, [read] only in Edit).
        await conflictBanner.locator('button[data-conflict-action="load-latest"]').click();
        await conflictBanner.waitFor({ state: "hidden" });
        await page.locator('button[data-editor-mode-btn="read"]').click();
        assert.equal(await page.locator("[data-file-editor-surface]").getAttribute("data-editor-mode"), "read");
        assert.match(await page.locator("article[data-file-preview]").textContent() ?? "", /Line 2 Bob edit/u);
        await page.locator("button[data-file-back]").click();
        await page.locator('details[data-files-dir][data-dir-path="src"] > summary').click();
        await page.locator('button[data-file-open="src/index.js"]').click();
        await page.locator('article[data-file-preview] pre[data-file-code-preview] code[data-code-lang="js"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("article[data-file-preview] code").textContent(), "export const answer = 42;", "Read-mode code preview strips POSIX trailing newline without extra blank line");
        assert.equal(await page.locator('button[data-editor-mode-btn="edit"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="split"]').isVisible(), false);
        await page.locator('button[data-editor-mode-btn="edit"]').click();
        await editor.waitFor({ state: "visible" });
        assert.equal(await page.locator('button[data-editor-mode-btn="read"]').isVisible(), true);
        assert.equal(await page.locator('button[data-editor-mode-btn="split"]').isVisible(), false, "Non-Markdown code files omit [split] on desktop");
        assert.equal(await page.locator('button[data-editor-mode-btn="edit"]').isVisible(), false);

        // 4. Switch to RO workspace docs-ro via workspace switcher.
        await page.locator("header select[data-header-workspace-select]").selectOption("docs-ro");
        await page.waitForURL((u) => new URL(u).pathname === "/files/docs-ro");
        await page.locator('li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });

        // All mutating controls withheld on RO workspace.
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), false);
        assert.equal(await page.locator("button[data-files-new-trigger]").isVisible(), false);
        assert.equal(await page.locator("button[data-files-new-folder-trigger]").isVisible(), false);
        assert.equal(await page.locator("a[data-files-rules-link]").isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] button[data-file-move]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] button[data-file-rule]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] button[data-file-delete]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] a[data-file-download]').isVisible(), true);
        assert.equal(await page.locator('details[data-files-dir][data-dir-path="src"] button[data-dir-upload]').isVisible(), false);
        assert.equal(await page.locator('details[data-files-dir][data-dir-path="src"] button[data-dir-new]').isVisible(), false);
        assert.equal(await page.locator('details[data-files-dir][data-dir-path="src"] button[data-dir-new-folder]').isVisible(), false);

        // Drag-and-drop upload is ignored in RO mode.
        await page.locator("[data-files-dropzone]").evaluate((el) => {
            const dt = new DataTransfer();
            dt.items.add(new File(["blocked"], "blocked.txt", { type: "text/plain" }));
            el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
        });
        assert.deepEqual(fx.putUploads, [], "Drag-and-drop upload withheld in read-only mode");

        // 5. Open Markdown file -> opens Preview + Download directly (with Mermaid compiled via admitBearerRequest), NO editable editor/Save/Revert.
        await page.locator('button[data-file-open="README.md"]').click();
        await page.locator("article[data-file-preview] h1").waitFor({ state: "visible" });
        await page.locator('article[data-file-preview] img[src^="data:image/svg+xml"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("[data-file-editor]").isVisible(), false);
        assert.equal(await page.locator("button[data-file-save]").isVisible(), false);
        assert.equal(await page.locator("button[data-file-revert]").isVisible(), false);
        assert.equal(await page.locator("[data-editor-mode-controls]").isVisible(), false);
        assert.equal(await page.locator("a[data-file-editor-download]").isVisible(), true);
        assert.equal(await page.locator("[data-file-readonly-badge]").isVisible(), true);

        // 6. Back -> filter + open code file -> syntax-highlighted code preview directly, NO editable editor.
        await page.locator("button[data-file-back]").click();
        await page.locator("input[data-files-filter]").fill("app.js");
        await page.locator('button[data-file-open="src/app.js"]').click();
        await page.locator('article[data-file-preview] pre[data-file-code-preview] code[data-code-lang="js"]').waitFor({ state: "visible" });
        assert.match(await page.locator("article[data-file-preview] code").textContent() ?? "", /greeting/u);
        assert.equal(await page.locator("[data-file-editor]").isVisible(), false);

        // 7. Back -> open raster PNG image -> verified data:image/png preview + Download directly, NO editable editor.
        await page.locator("button[data-file-back]").click();
        await page.locator("input[data-files-filter]").fill("logo.png");
        await page.locator('button[data-file-open="assets/logo.png"]').click();
        await page.locator('article[data-file-preview] figure[data-file-image-preview] img[src^="data:image/png;base64,"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("[data-file-editor]").isVisible(), false);
        assert.equal(await page.locator("a[data-file-editor-download]").isVisible(), true);

        // 7b. Header-authenticated Blob downloads on both editor and tree download controls attach Authorization: Bearer without ?access_token= in href or request URLs (#281).
        /** @type {Array<{ url: string, auth: string | undefined }>} */
        const fileDownloadRequests = [];
        const onDownloadReq = (/** @type {import("playwright").Request} */ req) => {
            if (req.url().includes("/files?") && req.url().includes("download=1")) {
                fileDownloadRequests.push({ url: req.url(), auth: req.headers().authorization });
            }
        };
        await page.evaluate(() => {
            const created = /** @type {string[]} */ ([]);
            const origCreate = URL.createObjectURL.bind(URL);
            URL.createObjectURL = (obj) => {
                const u = origCreate(obj);
                created.push(u);
                return u;
            };
            /** @type {any} */ (window).__createdBlobUrls = created;
        });
        page.on("request", onDownloadReq);
        try {
            const editorDl = page.locator("a[data-file-editor-download]");
            await editorDl.focus();
            const editorHref = await editorDl.getAttribute("href") ?? "";
            assert.equal(editorHref.includes("access_token"), false, `editor download href must not leak access_token: ${editorHref}`);
            const [editorDownload] = await Promise.all([
                page.waitForEvent("download"),
                editorDl.click(),
            ]);
            assert.equal(editorDownload.suggestedFilename(), "logo.png");
            const editorStream = await editorDownload.createReadStream();
            const editorBytes = Buffer.concat(await Array.fromAsync(editorStream));
            assert.deepEqual(editorBytes, VALID_PNG);

            await page.locator("button[data-file-back]").click();
            await page.locator("input[data-files-filter]").fill("");
            const rowDl = page.locator('li[data-file-path="README.md"] a[data-file-download]');
            await rowDl.focus();
            const rowHref = await rowDl.getAttribute("href") ?? "";
            assert.equal(rowHref.includes("access_token"), false, `row download href must not leak access_token: ${rowHref}`);
            const [rowDownload] = await Promise.all([
                page.waitForEvent("download"),
                rowDl.click(),
            ]);
            assert.equal(rowDownload.suggestedFilename(), "README.md");
            const rowStream = await rowDownload.createReadStream();
            const rowText = Buffer.concat(await Array.fromAsync(rowStream)).toString("utf8");
            assert.match(rowText, /^# Read Only Docs/u);

            const createdBlobUrls = await page.evaluate(() => /** @type {string[]} */ (/** @type {any} */ (window).__createdBlobUrls));
            assert.equal(createdBlobUrls.length, 2);
            for (const blobUrl of createdBlobUrls) {
                assert.equal(blobUrl.startsWith("blob:"), true, `expected blob: URL, got ${blobUrl}`);
            }

            assert.equal(fileDownloadRequests.length, 2);
            for (const seen of fileDownloadRequests) {
                assert.equal(seen.url.includes("access_token"), false, `download request URL leaked access_token: ${seen.url}`);
                assert.equal(seen.auth, "Bearer files-rw-token");
            }
        } finally {
            page.off("request", onDownloadReq);
        }

        // 8. Fresh read-only context loads 0 KB of CodeMirror/Yjs across direct `/files/docs-ro` browsing and previews.
        const roOnlyCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        try {
            const checkRoBrowser = browserDiagnostics(roOnlyCtx);
            const roPage = await roOnlyCtx.newPage();
            /** @type {string[]} */
            const roRequests = [];
            roPage.on("request", (req) => { roRequests.push(req.url()); });
            await roPage.addInitScript((origin) => {
                localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                    acpOrigin: origin,
                    issuer: "http://test.invalid",
                    clientId: "plurnk-web",
                    tokenEndpoint: "http://test.invalid/token",
                    accessToken: "files-ro-token",
                }));
            }, fx.base);
            await roPage.goto(`${fx.base}/files/docs-ro?file=README.md`);
            await roPage.locator("article[data-file-preview] h1").waitFor({ state: "visible" });
            assert.equal(roRequests.some((u) => u.includes("live-collab-editor")), false, "files:read loads 0 KB of CodeMirror/Yjs");
            checkRoBrowser();
        } finally {
            await roOnlyCtx.close();
        }

        // Direct `/files/docs-ro` presents Files directly as full-width primary surface without unreachable settings or chat chrome.
        await page.goto(`${fx.base}/files/docs-ro`);
        await page.locator('li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("header [data-header-chat]").isVisible(), false);
        assert.equal(await page.locator("header [data-header-settings]").isVisible(), false);
        assert.equal(await page.locator("header [data-header-files] a[data-nav='files']").getAttribute("aria-current"), "page");
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), false);

        // 9. Navigating to unreachable `/settings/service`, `/settings/members`, `/settings/models`, and `/settings/actors` renders terminal 403 Forbidden.
        for (const unreachable of ["/settings/service", "/settings/members?workspace=docs-ro", "/settings/models?workspace=docs-rw", "/settings/actors?workspace=docs-ro"]) {
            await page.goto(`${fx.base}${unreachable}`);
            await page.locator("#error-title").waitFor({ state: "visible" });
            assert.match(await page.locator("#error-title").textContent() ?? "", /403 Forbidden/u, unreachable);
            assert.equal(await page.locator('header a[data-nav="search"]').isVisible(), false, unreachable);
        }

        checkBrowser();
    });

    await t.test("{§web-workspace-files} {§web-configuration} 403 insufficient_scope renders RFC 9457 detail and recovery terminally without retry loops", async (t) => {
        // 1. Terminal 403 on initial /acp admission (e.g. malformed or identity-only token).
        const initRefusedFx = await startCapabilityFixture(t, {
            onHttpAcp(_req, res) {
                const problem = Problems.create(
                    "acp:http",
                    "insufficient-scope",
                    403,
                    "The bearer token has no granted PLURNK capability scopes.",
                    { recovery: "Request an access token with `acp` or `files:read` scope." },
                );
                const body = JSON.stringify(problem);
                res.writeHead(403, {
                    "content-type": "application/problem+json",
                    "www-authenticate": 'Bearer realm="plurnk", error="insufficient_scope", scope="acp files:read"',
                    "content-length": Buffer.byteLength(body),
                });
                res.end(body);
                return true;
            },
        });
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        t.after(async () => { await context.close(); });
        const page = await context.newPage();

        await page.goto(`${initRefusedFx.base}/`);
        await page.locator("#error-title").waitFor({ state: "visible" });
        assert.match(await page.locator("#error-title").textContent() ?? "", /403 Forbidden/u);
        assert.match(await page.locator('[data-text="error-message"]').textContent() ?? "", /no granted PLURNK capability scopes/u);
        assert.match(await page.locator('[data-text="error-recovery"]').textContent() ?? "", /files:read/u);
        const initialCount = initRefusedFx.getAcpHttpRequests();
        await page.waitForTimeout(300);
        assert.equal(initRefusedFx.getAcpHttpRequests(), initialCount, "Terminal 403 never enters a retry loop");

        // 2. Terminal 403 on mid-session file save surfaces Problem detail + recovery in settings feedback without retry.
        let writeAttempts = 0;
        const writeRefusedFx = await startCapabilityFixture(t, {
            policy: { projectRoot: "confined", capabilities: { acp: false, files: "write" }, families: [], familyScopes: {} },
            workspaces: [
                { id: 1, name: "docs-rw", projectRoot: "/srv/docs-rw", projectLabel: "docs-rw", archivedAt: null, capabilities: ["files:read", "files:write"] },
            ],
            filesByWorkspace: {
                1: { "notes.md": { content: "initial\n", mimetype: "text/markdown", editable: true, writable: true, hash: "w1" } },
            },
            onFileAction(kind) {
                if (kind === "workspace.files.write") {
                    writeAttempts += 1;
                    const problem = Problems.create(
                        "acp",
                        "insufficient-scope",
                        403,
                        "Token lacks files:write:1 scope after policy revocation.",
                        { recovery: "Re-authenticate with write permission for this workspace." },
                    );
                    return { error: { code: -32000, message: problem.detail, data: { problem } } };
                }
                return undefined;
            },
        });
        await page.goto(`${writeRefusedFx.base}/files/docs-rw`);
        await page.locator('button[data-file-open="notes.md"]').click();
        await page.locator('button[data-editor-mode-btn="edit"]').click();
        await replaceFileEditorText(page, "updated\n");
        await page.locator("button[data-file-save]").click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("files:write:1"));
        assert.match(await page.locator('[data-text="ws-settings-recovery"]').textContent() ?? "", /Re-authenticate with write permission/u);
        await page.waitForTimeout(250);
        assert.equal(writeAttempts, 1, "403 file save refusal never auto-retries");
    });

    await t.test("{§web-configuration} {§web-workspace-files} full-authority principals retain byte-identical chrome, rules disclosure, binary rows, and workbench", async (t) => {
        const fx = await startCapabilityFixture(t, {
            policy: { projectRoot: "unrestricted", families: ["members", "env", "mcp"], familyScopes: { members: ["workspace"] } },
            workspaces: [
                { id: 7, name: "full-ws", projectRoot: "/srv/full-ws", projectLabel: "full-ws", archivedAt: null },
            ],
            filesByWorkspace: {
                7: {
                    "notes.md": { content: "# Full\n", mimetype: "text/markdown", editable: true, writable: true, hash: "f1" },
                    "assets/logo.png": { content: VALID_PNG, mimetype: "image/png", editable: false, writable: true, hash: "f2" },
                },
            },
        });

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        t.after(async () => { await context.close(); });
        const checkBrowser = browserDiagnostics(context);
        const page = await context.newPage();

        await page.goto(`${fx.base}/files/full-ws`);
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        assert.equal(await page.evaluate(() => document.body.dataset.policyMode ?? null), null);
        assert.equal(await page.locator('header a[data-nav="chat"]').isVisible(), true);
        assert.equal(await page.locator('header a[data-nav="files"]').getAttribute("aria-current"), "page");
        assert.equal(await page.locator('header a[data-nav="settings"]').isVisible(), true);
        assert.equal(await page.locator("a[data-files-rules-link]").getAttribute("href"), "/settings/members?workspace=full-ws");
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), true);
        await page.locator('details[data-files-dir][data-dir-path="assets"] > summary').click();
        const logoRow = page.locator('li[data-file-row][data-file-path="assets/logo.png"]');
        assert.equal(await logoRow.locator("button[data-file-open]").isVisible(), false);
        assert.equal(await logoRow.locator("[data-file-static-name]").isVisible(), true);
        checkBrowser();
    });

    await t.test("{§web-workspace-settings} {§web-workspace-files} HTTP file uploads, unavailable family rows, and schedule rows/receipts surface distinct ProblemDetails diagnostic and recovery", async (t) => {
        let runCallCount = 0;
        const fx = await startCapabilityFixture(t, {
            policy: {
                projectRoot: "unrestricted",
                families: ["members", "mcp", "schedule"],
                familyScopes: {
                    members: ["workspace"],
                    mcp: ["workspace"],
                    schedule: ["workspace"],
                },
            },
            workspaces: [
                { id: 7, name: "diag-ws", projectRoot: "/srv/diag-ws", projectLabel: "diag-ws", archivedAt: null },
            ],
            filesByWorkspace: {
                7: { "notes.md": { content: "hi\n", mimetype: "text/markdown", editable: true, writable: true, hash: "d1" } },
            },
            onFileAction(kind) {
                if (kind === "workspace.mcp.list") {
                    return {
                        result: {
                            definitions: [{
                                alias: "broken-mcp",
                                origin: "workspace",
                                state: "unavailable",
                                definition: { type: "streamable-http", url: "https://mcp.invalid/endpoint" },
                                problem: {
                                    ...Problems.create("mcp", "connect-failed", 502, "Cannot reach MCP server.", {
                                        recovery: "Verify the endpoint URL and retry.",
                                    }),
                                    diagnostic: "TLS handshake failed on mcp.invalid:443",
                                },
                            }],
                            total: 1,
                            offset: 0,
                            limit: 10,
                        },
                    };
                }
                if (kind === "workspace.schedule.list") {
                    return {
                        result: {
                            definitions: [{
                                alias: "nightly-macro",
                                origin: "workspace",
                                state: "unavailable",
                                definition: {
                                    rule: "manual",
                                    run: [{ server: "broken-mcp", tool: "sync", arguments: {} }],
                                },
                                detail: { kind: "run", rule: "manual", status: "fail" },
                                problem: {
                                    ...Problems.create("schedule", "macro-failed", 502, "Last macro run failed.", {
                                        recovery: "Re-enable broken-mcp and run again.",
                                    }),
                                    diagnostic: "step 1 returned 502",
                                },
                            }],
                            total: 1,
                            offset: 0,
                            limit: 10,
                        },
                    };
                }
                if (kind === "workspace.schedule.run") {
                    runCallCount += 1;
                    if (runCallCount === 1) {
                        return {
                            result: {
                                alias: "nightly-macro",
                                status: "fail",
                                results: [{
                                    index: 0,
                                    server: "broken-mcp",
                                    tool: "sync",
                                    status: 502,
                                    problem: {
                                        title: "Bad Gateway",
                                        detail: "Upstream sync failed.",
                                        diagnostic: "HTTP 502 from /v1/sync",
                                        recovery: "Check upstream credentials.",
                                    },
                                }],
                            },
                        };
                    }
                    const problem = {
                        ...Problems.create("schedule", "run-aborted", 409, "Macro execution refused.", {
                            recovery: "Wait for active macro lock to clear.",
                        }),
                        diagnostic: "lock held by worker-2",
                    };
                    return { error: { code: -32000, message: problem.detail, data: { plurnk: { problem } } } };
                }
                return undefined;
            },
        });

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        t.after(async () => { await context.close(); });
        const page = await context.newPage();

        // 1. HTTP PUT upload ProblemDetails surfaces both `detail — diagnostic` and `recovery`.
        await page.goto(`${fx.base}/files/diag-ws`);
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        await page.locator("input[data-files-upload-input]").setInputFiles({
            name: "denied.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("denied"),
        });
        await page.waitForFunction(() =>
            (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("missing scope files:write:7"),
        );
        assert.equal(
            await page.locator('[data-text="ws-settings-message"]').textContent(),
            "Write scope required for denied.txt. — missing scope files:write:7",
        );
        assert.equal(
            await page.locator('[data-text="ws-settings-recovery"]').textContent(),
            "Switch to a writable workspace or request files:write access.",
        );

        // 2. Unavailable family row renders `detail — diagnostic recovery` in `[data-text="family-problem-detail"]`.
        await page.goto(`${fx.base}/settings/mcp?workspace=diag-ws`);
        const mcpRow = page.locator('li[data-family-alias="broken-mcp"]');
        await mcpRow.waitFor({ state: "visible" });
        await mcpRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(
            await mcpRow.locator('[data-text="family-problem-detail"]').textContent(),
            "Cannot reach MCP server. — TLS handshake failed on mcp.invalid:443 Verify the endpoint URL and retry.",
        );

        // 3. Schedule row status, step receipt `[data-receipt-step-problem]`, and failed `runScheduleNow` summary all surface distinct `diagnostic` and `recovery`.
        await page.goto(`${fx.base}/settings/schedule?workspace=diag-ws`);
        const schedRow = page.locator('li[data-sched-alias="nightly-macro"]');
        await schedRow.waitFor({ state: "visible" });
        assert.equal(
            await schedRow.locator('[data-text="sched-status"]').textContent(),
            "fail: Last macro run failed. — step 1 returned 502",
        );
        await schedRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(
            await schedRow.locator('[data-text="sched-status-detail"]').textContent(),
            "fail: Last macro run failed. — step 1 returned 502 Re-enable broken-mcp and run again.",
        );

        await schedRow.locator("button[data-schedule-run]").click();
        const stepProblem = page.locator("[data-schedule-receipt] [data-receipt-step-problem]");
        await stepProblem.waitFor({ state: "visible" });
        assert.equal(
            await stepProblem.textContent(),
            "Upstream sync failed. — HTTP 502 from /v1/sync Check upstream credentials.",
        );

        await schedRow.locator("button[data-schedule-run]").click();
        await page.waitForFunction(() =>
            (document.querySelector('[data-schedule-receipt] [data-text="receipt-summary"]')?.textContent ?? "").includes("lock held by worker-2"),
        );
        assert.equal(
            await page.locator('[data-schedule-receipt] [data-text="receipt-summary"]').textContent(),
            "Macro execution refused. — lock held by worker-2 Wait for active macro lock to clear.",
        );
    });

    await t.test("{§web-workspace-settings} {§web-workspace-tabs} Workspace Sessions ordering, unprefixed session names, Providers readyCount=0 auto-open and Set/Change/Clear, Environment without discovery, scope-owned Edit guard, and Persona outputSchema", async (t) => {
        /** @type {Array<{ alias: string, origin: string, state: string, definition: Record<string, unknown>, detail?: Record<string, unknown> }>} */
        let personasStore = [
            {
                alias: "inherited-persona",
                origin: "service",
                state: "active",
                definition: { description: "Service persona", body: "Service instructions." },
            },
        ];
        /** @type {Array<Record<string, unknown>>} */
        let actorsStore = [];
        let openrouterStored = false;
        let providersReadyZero = true;
        let lockedHostDefaultOnly = false;
        /** @type {Map<string, { value: string, secret: boolean }>} */
        const wsConfig = new Map();
        /** @type {Array<{ kind: string, params: Record<string, unknown> }>} */
        const mutations = [];

        const fx = await startCapabilityFixture(t, {
            policy: {
                projectRoot: "unrestricted",
                families: ["members", "env", "mcp", "skills", "personas", "schedule"],
                familyScopes: {
                    members: ["workspace"],
                    env: ["service", "workspace", "session"],
                    mcp: ["service", "workspace"],
                    skills: ["service", "workspace"],
                    personas: ["service", "workspace"],
                    schedule: ["workspace"],
                },
            },
            workspaces: [
                { id: 7, name: "ux-ws", projectRoot: null, projectLabel: null, archivedAt: null },
            ],
            sessions: [
                { id: 1, sessionId: "7#session1", name: "session1", origin: "model", workspaceId: 7, workspaceName: "ux-ws", kind: "root", lifecycle: "idle", archivedAt: null },
            ],
            onFileAction(kind, wsId, params) {
                if (kind === "providers/list") {
                    const providers = [];
                    if (wsId === 7) {
                        for (const [k, entry] of wsConfig) {
                            if (k.startsWith("PLURNK_MODEL_") && k !== "PLURNK_MODEL_CHILD") {
                                const alias = k.slice("PLURNK_MODEL_".length);
                                const [provider = "custom", ...rest] = entry.value.split("/");
                                providers.push({
                                    providerId: alias,
                                    supported: [provider],
                                    required: false,
                                    _meta: {
                                        plurnk: {
                                            alias,
                                            provider,
                                            model: rest.join("/") || "model",
                                            active: false,
                                        },
                                    },
                                });
                            }
                        }
                    }
                    return { result: { providers } };
                }
                if (kind === "session/options") {
                    return { result: { configOptions: [] } };
                }
                if (kind === "models.providers") {
                    if (params.workspaceId === 7) {
                        const wsOpenRouter = wsConfig.has("OPENROUTER_API_KEY");
                        const customAdapter = wsConfig.get("PLURNK_PROVIDERS_PROVIDER_VLLM_GW_ADAPTER")?.value;
                        const customUrl = wsConfig.get("PLURNK_PROVIDERS_PROVIDER_VLLM_GW_BASE_URL")?.value;
                        const customKeyEnv = wsConfig.get("PLURNK_PROVIDERS_PROVIDER_VLLM_GW_API_KEY_ENV")?.value;
                        const wsProviders = [
                            {
                                provider: "anthropic",
                                providerName: "Anthropic",
                                ready: true,
                                readiness: { ready: true },
                                credentialKeys: [
                                    { key: "ANTHROPIC_API_KEY", secret: true, configured: true, origin: "host", editable: false },
                                ],
                            },
                            {
                                provider: "openai",
                                providerName: "OpenAI",
                                ready: true,
                                readiness: { ready: true },
                                credentialKeys: [
                                    { key: "OPENAI_API_KEY", secret: true, configured: true, origin: "service", editable: true },
                                ],
                            },
                            {
                                provider: "openrouter",
                                providerName: "OpenRouter",
                                ready: wsOpenRouter,
                                readiness: wsOpenRouter
                                    ? { ready: true }
                                    : { ready: false, causes: [{ alternatives: [["OPENROUTER_API_KEY"]] }] },
                                credentialKeys: [
                                    {
                                        key: "OPENROUTER_API_KEY",
                                        secret: true,
                                        configured: wsOpenRouter,
                                        ...(wsOpenRouter ? { origin: "workspace" } : {}),
                                        editable: true,
                                    },
                                ],
                            },
                        ];
                        if (customAdapter && customUrl) {
                            wsProviders.push({
                                provider: "vllm-gw",
                                providerName: "vllm-gw",
                                ready: Boolean(customKeyEnv && wsConfig.has(customKeyEnv)),
                                readiness: { ready: Boolean(customKeyEnv && wsConfig.has(customKeyEnv)) },
                                credentialKeys: customKeyEnv
                                    ? [{ key: customKeyEnv, secret: true, configured: wsConfig.has(customKeyEnv), origin: "workspace", editable: true }]
                                    : [],
                                baseUrlKey: {
                                    key: "PLURNK_PROVIDERS_PROVIDER_VLLM_GW_BASE_URL",
                                    secret: false,
                                    configured: true,
                                    origin: "workspace",
                                    value: customUrl,
                                    editable: true,
                                },
                            });
                        }
                        return { result: { providers: wsProviders } };
                    }
                    if (lockedHostDefaultOnly) {
                        return {
                            result: {
                                providers: [
                                    {
                                        provider: "anthropic",
                                        providerName: "Anthropic",
                                        ready: true,
                                        readiness: { ready: true },
                                        credentialKeys: [
                                            { key: "ANTHROPIC_API_KEY", secret: true, configured: true, origin: "host", editable: false },
                                        ],
                                    },
                                    {
                                        provider: "openrouter",
                                        providerName: "OpenRouter",
                                        ready: false,
                                        readiness: { ready: false, causes: [{ alternatives: [["OPENROUTER_API_KEY"]] }] },
                                        credentialKeys: [
                                            { key: "OPENROUTER_API_KEY", secret: true, configured: false, editable: true },
                                        ],
                                    },
                                ],
                            },
                        };
                    }
                    if (providersReadyZero) {
                        return {
                            result: {
                                providers: [
                                    {
                                        provider: "openrouter",
                                        providerName: "OpenRouter",
                                        ready: false,
                                        readiness: { ready: false, causes: [{ alternatives: [["OPENROUTER_API_KEY"]] }] },
                                        credentialKeys: [
                                            { key: "OPENROUTER_API_KEY", secret: true, configured: false, editable: true },
                                        ],
                                    },
                                ],
                            },
                        };
                    }
                    return {
                        result: {
                            providers: [
                                {
                                    provider: "anthropic",
                                    providerName: "Anthropic",
                                    ready: true,
                                    readiness: { ready: true },
                                    credentialKeys: [
                                        { key: "ANTHROPIC_API_KEY", secret: true, configured: true, origin: "host", editable: true },
                                    ],
                                },
                                {
                                    provider: "openrouter",
                                    providerName: "OpenRouter",
                                    ready: openrouterStored,
                                    readiness: openrouterStored
                                        ? { ready: true }
                                        : { ready: false, causes: [{ alternatives: [["OPENROUTER_API_KEY"]] }] },
                                    credentialKeys: [
                                        {
                                            key: "OPENROUTER_API_KEY",
                                            secret: true,
                                            configured: openrouterStored,
                                            ...(openrouterStored ? { origin: "service" } : {}),
                                            editable: true,
                                        },
                                    ],
                                },
                            ],
                        },
                    };
                }
                if (kind === "models.list") {
                    return { result: { items: [], total: 0, offset: 0, providers: ["anthropic", "openrouter"] } };
                }
                if (kind === "service.config.list") {
                    return { result: { entries: [] } };
                }
                if (kind === "workspace.config.list") {
                    const entries = [...wsConfig.entries()].map(([key, entry]) => ({
                        key,
                        value: entry.secret ? "<redacted>" : entry.value,
                        secret: entry.secret,
                        origin: "workspace",
                        source: "workspace",
                        editable: true,
                    }));
                    if (!wsConfig.has("PLURNK_ACTORS_POLICY")) {
                        entries.push({
                            key: "PLURNK_ACTORS_POLICY",
                            value: "",
                            secret: false,
                            origin: "default",
                            source: "default",
                            editable: true,
                        });
                    }
                    return { result: { entries } };
                }
                if (kind === "workspace.config.set") {
                    mutations.push({ kind, params });
                    wsConfig.set(String(params.key ?? ""), {
                        value: String(params.value ?? ""),
                        secret: params.secret === true || String(params.key ?? "").endsWith("_KEY"),
                    });
                    return { result: {} };
                }
                if (kind === "workspace.config.unset") {
                    mutations.push({ kind, params });
                    wsConfig.delete(String(params.key ?? ""));
                    return { result: {} };
                }
                if (kind === "service.config.set") {
                    mutations.push({ kind, params });
                    if (params.key === "OPENROUTER_API_KEY") {
                        openrouterStored = true;
                        providersReadyZero = false;
                    }
                    return { result: {} };
                }
                if (kind === "service.config.unset") {
                    mutations.push({ kind, params });
                    if (params.key === "OPENROUTER_API_KEY") {
                        openrouterStored = false;
                    }
                    return { result: {} };
                }
                if (kind === "workspace.env.list") {
                    return {
                        result: {
                            definitions: [
                                {
                                    alias: "SVC_LOCKED_TOKEN",
                                    origin: "service",
                                    state: "disabled",
                                    disabledBy: "service",
                                },
                                {
                                    alias: "WS_LOCAL_DISABLED",
                                    origin: "workspace",
                                    state: "disabled",
                                    disabledBy: "client",
                                },
                            ],
                            total: 2,
                            offset: 0,
                            limit: 50,
                        },
                    };
                }
                if (kind === "workspace.mcp.list") {
                    return {
                        result: {
                            definitions: [
                                {
                                    alias: "host-disabled-mcp",
                                    origin: "host",
                                    state: "disabled",
                                    disabledBy: "host",
                                    definition: { type: "streamable-http", url: "https://mcp.example.com/host", authorization: { type: "oauth" } },
                                },
                                {
                                    alias: "svc-disabled-mcp",
                                    origin: "service",
                                    state: "disabled",
                                    disabledBy: "service",
                                    definition: { type: "stdio", command: "npx", args: ["-y", "svc-mcp"] },
                                },
                                {
                                    alias: "ws-disabled-mcp",
                                    origin: "workspace",
                                    state: "disabled",
                                    disabledBy: "client",
                                    definition: { type: "stdio", command: "npx", args: ["-y", "ws-mcp"] },
                                },
                            ],
                            total: 3,
                            offset: 0,
                            limit: 10,
                        },
                    };
                }
                if (kind === "workspace.mcp.secrets.list") {
                    return { result: { byServer: {} } };
                }
                if (kind === "workspace.schedule.list") {
                    return {
                        result: {
                            definitions: [
                                {
                                    alias: "host-locked-job",
                                    origin: "host",
                                    state: "disabled",
                                    disabledBy: "host",
                                    definition: { rule: "manual", target: "session1", prompt: "Ping" },
                                    detail: { kind: "prompt", rule: "manual", status: "open" },
                                },
                                {
                                    alias: "ws-paused-job",
                                    origin: "workspace",
                                    state: "disabled",
                                    disabledBy: "model",
                                    definition: { rule: "manual", target: "session1", prompt: "Check" },
                                    detail: { kind: "prompt", rule: "manual", status: "open" },
                                },
                            ],
                            total: 2,
                            offset: 0,
                            limit: 10,
                        },
                    };
                }
                if (kind === "workspace.skills.list") {
                    return {
                        result: {
                            definitions: [
                                {
                                    alias: "plurnk",
                                    origin: "host",
                                    state: "active",
                                    definition: { description: "Built-in Plurnk skill" },
                                },
                                {
                                    alias: "svc-skill",
                                    origin: "service",
                                    state: "active",
                                    definition: { source: "https://example.invalid/svc-skill.git" },
                                },
                                {
                                    alias: "ws-skill",
                                    origin: "workspace",
                                    state: "active",
                                    definition: { source: "https://example.invalid/ws-skill.git" },
                                },
                            ],
                            total: 3,
                            offset: 0,
                            limit: 10,
                        },
                    };
                }
                if (kind === "workspace.personas.list") {
                    return {
                        result: {
                            definitions: personasStore,
                            total: personasStore.length,
                            offset: 0,
                            limit: 10,
                        },
                    };
                }
                if (kind === "workspace.personas.replace") {
                    mutations.push({ kind, params });
                    const alias = String(params.alias ?? "");
                    personasStore = [
                        ...personasStore.filter((item) => !(item.alias === alias && item.origin === "workspace")),
                        {
                            alias,
                            origin: "workspace",
                            state: "active",
                            definition: {
                                ...(typeof params.description === "string" ? { description: params.description } : {}),
                                ...(typeof params.body === "string" ? { body: params.body } : {}),
                                ...(typeof params.visibility === "string" ? { visibility: params.visibility } : {}),
                                ...(Array.isArray(params.scopes) ? { scopes: params.scopes } : {}),
                                ...(params.outputSchema !== undefined ? { outputSchema: params.outputSchema } : {}),
                            },
                        },
                    ];
                    return { result: { status: 201 } };
                }
                if (kind === "workspace.actors.list") {
                    const policyVal = wsConfig.get("PLURNK_ACTORS_POLICY")?.value === "closed" ? "closed" : "open";
                    const includeInactive = params.includeInactive === true;
                    const visible = includeInactive ? actorsStore : actorsStore.filter((a) => a.active !== false);
                    return { result: { policy: policyVal, actors: visible } };
                }
                if (kind === "workspace.actors.set") {
                    mutations.push({ kind, params });
                    const incoming = typeof params.actor === "object" && params.actor !== null
                        ? /** @type {Record<string, unknown>} */ (params.actor)
                        : {};
                    const id = String(incoming.id ?? "");
                    const prev = actorsStore.find((a) => a.id === id);
                    const nextActor = params.merge === true && prev
                        ? { ...prev, ...incoming }
                        : { active: true, ...incoming };
                    actorsStore = [...actorsStore.filter((a) => a.id !== id), nextActor];
                    return { result: { actor: nextActor } };
                }
                if (kind === "workspace.actors.remove") {
                    mutations.push({ kind, params });
                    const id = String(params.id ?? "");
                    const existed = actorsStore.some((a) => a.id === id);
                    actorsStore = actorsStore.filter((a) => a.id !== id);
                    return { result: { id, removed: existed } };
                }
                return undefined;
            },
        });

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        t.after(async () => { await context.close(); });
        const checkBrowser = browserDiagnostics(context);
        const page = await context.newPage();

        // 1. Workspace panel orders Sessions above Current workspace card and renders session names without '#'.
        await page.goto(`${fx.base}/settings/workspaces?workspace=ux-ws`);
        await page.locator('#workspace-settings [data-sessions-rows] > li').first().waitFor({ state: "visible" });
        const wsOrdering = await page.evaluate(() => {
            const sessions = document.querySelector("#workspace-settings [data-sessions-rows]");
            const wsCard = document.querySelector("#workspace-settings [data-active-workspace-card]");
            return Boolean(sessions && wsCard && (sessions.compareDocumentPosition(wsCard) & Node.DOCUMENT_POSITION_FOLLOWING));
        });
        assert.equal(wsOrdering, true, "Workspace panel places Sessions above Current workspace Rename/Export/Archive card");
        assert.equal(await page.locator('#workspace-settings [data-sessions-rows] a[data-session-link]').first().textContent(), "session1");
        assert.equal(await page.locator('#workspace-settings [data-sessions-rows] a[data-session-link]').first().getAttribute("href"), "/~/ux-ws#session1");

        // 2. Service › Models auto-opens Providers & API keys when readyCount === 0, respects manual toggle, and simplifies actions to Set/Change + Clear.
        await page.goto(`${fx.base}/settings/models`);
        const providersDisc = page.locator("details[data-providers-disclosure]");
        await providersDisc.waitFor({ state: "visible" });
        await page.waitForFunction(() => document.querySelector('[data-text="providers-ready-summary"]')?.textContent === "(0 ready)");
        assert.equal(await providersDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "Providers disclosure auto-opens when 0 providers are ready");
        assert.equal(await providersDisc.locator("[data-provider-key-override], [data-provider-key-edit], [data-provider-key-reset]").count(), 0);

        assert.equal(await providersDisc.locator("input[data-providers-show-unconfigured]").isChecked(), true, "Show unconfigured defaults to checked");
        const openrouterRow = providersDisc.locator('li[data-provider-id="openrouter"]');
        await openrouterRow.waitFor({ state: "visible" });
        await openrouterRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(await openrouterRow.locator("[data-provider-key-set]").textContent(), "Set");
        assert.equal(await openrouterRow.locator("[data-provider-key-clear]").isVisible(), false);
        await openrouterRow.locator("[data-provider-key-set]").click();
        await openrouterRow.locator("input[data-provider-key-input]").fill("sk-or-unit-key");
        await openrouterRow.locator('form[data-provider-key-form] button[type="submit"]').click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Saved OPENROUTER_API_KEY"));

        const anthropicRow = providersDisc.locator('li[data-provider-id="anthropic"]');
        await anthropicRow.waitFor({ state: "visible" });
        await anthropicRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(await anthropicRow.locator('[data-text="provider-key-source"]').textContent(), "Set in host environment");
        assert.equal(await anthropicRow.locator("[data-provider-key-set]").textContent(), "Change");
        assert.equal(await anthropicRow.locator("[data-provider-key-clear]").isVisible(), false, "Host-inherited key omits Clear");

        if (!(await openrouterRow.locator("details[data-entity-disclosure]").evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open))) {
            await openrouterRow.locator("details[data-entity-disclosure] > summary").click();
        }
        assert.equal(await openrouterRow.locator("[data-provider-key-set]").textContent(), "Change");
        assert.equal(await openrouterRow.locator("[data-provider-key-clear]").isVisible(), true);
        await openrouterRow.locator("[data-provider-key-clear]").click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Cleared OPENROUTER_API_KEY"));

        // Manual close of Providers disclosure is respected across subsequent refreshes even when readyCount === 0.
        providersReadyZero = true;
        await providersDisc.locator("> summary").click();
        assert.equal(await providersDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);
        const aliasDisc = page.locator('details[data-family-disclosure="model-alias"]');
        await aliasDisc.locator("> summary").click();
        await aliasDisc.locator('input[name="alias"]').fill("fast");
        await aliasDisc.locator('input[name="route"]').fill("anthropic/claude-sonnet-4-6");
        await aliasDisc.locator('input[name="route"]').press("Escape");
        await aliasDisc.locator('form[data-model-alias-save-form] button[type="submit"]').click();
        await page.waitForFunction(() => document.querySelector('[data-text="providers-ready-summary"]')?.textContent === "(0 ready)");
        assert.equal(await providersDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

        // 3. Environment panel omits Discover declared variables RPC form while preserving + Set variable, and suppresses Enable/Override on outer-disabled subprocess entries while keeping Enable on locally disabled entries.
        await page.goto(`${fx.base}/settings/env?workspace=ux-ws`);
        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
        const envDisc = page.locator('#workspace-settings [data-settings-panel="env"] details[data-family-disclosure="env"]');
        await envDisc.waitFor({ state: "visible" });
        assert.equal(await page.locator('#workspace-settings [data-settings-panel="env"] [data-family-discover-form]').count(), 0);
        await envDisc.locator("> summary").click();
        assert.equal(await envDisc.locator("form[data-env-set-form]").isVisible(), true);
        const lockedEnvRow = page.locator('#workspace-settings [data-settings-panel="env"] li[data-env-alias="SVC_LOCKED_TOKEN"]');
        await lockedEnvRow.waitFor({ state: "visible" });
        assert.equal(await lockedEnvRow.getAttribute("data-env-readonly"), "true");
        assert.equal(await lockedEnvRow.locator('[data-text="env-status"]').textContent(), "disabled (service)");
        assert.equal(await lockedEnvRow.locator("button[data-env-enable]").isVisible(), false);
        assert.equal(await lockedEnvRow.locator("button[data-env-override]").isVisible(), false);
        assert.equal(await lockedEnvRow.locator("button[data-env-edit]").isVisible(), false);
        assert.equal(await lockedEnvRow.locator("button[data-env-unset]").isVisible(), false);
        const localEnvRow = page.locator('#workspace-settings [data-settings-panel="env"] li[data-env-alias="WS_LOCAL_DISABLED"]');
        await localEnvRow.waitFor({ state: "visible" });
        assert.equal(await localEnvRow.getAttribute("data-env-readonly"), "false");
        assert.equal(await localEnvRow.locator('[data-text="env-status"]').textContent(), "disabled");
        assert.equal(await localEnvRow.locator("button[data-env-enable]").isVisible(), true);
        assert.equal(await localEnvRow.locator("button[data-env-edit]").isVisible(), true);
        assert.equal(await localEnvRow.locator("button[data-env-unset]").isVisible(), true);

        // 3b. MCP & Schedule panels suppress Enable/Override/Edit/Remove/Authorize/Secrets on outer-disabled entries (`disabledBy: "host" | "service"`) while preserving Manage in Service on service-disabled rows and local controls on workspace-disabled rows.
        await page.goto(`${fx.base}/settings/mcp?workspace=ux-ws`);
        await page.locator('#workspace-settings [data-settings-panel="mcp"] li[data-family-alias="host-disabled-mcp"]').waitFor({ state: "visible" });
        for (const [alias, expectedStatus, expectedEnable, expectedEdit, expectedRemove, expectedSecrets, expectedManageSvc] of /** @type {const} */ ([
            ["host-disabled-mcp", "disabled (host)", false, false, false, false, false],
            ["svc-disabled-mcp", "disabled (service)", false, false, false, false, true],
            ["ws-disabled-mcp", "disabled", true, true, true, true, false],
        ])) {
            const mcpRow = page.locator(`#workspace-settings [data-settings-panel="mcp"] li[data-family-alias="${alias}"]`);
            assert.equal(await mcpRow.locator('[data-text="family-status"]').textContent(), expectedStatus, `mcp ${alias} status`);
            await mcpRow.locator("details[data-entity-disclosure] > summary").click();
            assert.equal(await mcpRow.locator("button[data-family-enable]").isVisible(), expectedEnable, `mcp ${alias} enable`);
            assert.equal(await mcpRow.locator("button[data-family-override]").isVisible(), false, `mcp ${alias} override`);
            assert.equal(await mcpRow.locator("button[data-family-edit]").isVisible(), expectedEdit, `mcp ${alias} edit`);
            assert.equal(await mcpRow.locator("button[data-family-remove]").isVisible(), expectedRemove, `mcp ${alias} remove`);
            assert.equal(await mcpRow.locator("button[data-family-authorize]").isVisible(), false, `mcp ${alias} authorize`);
            assert.equal(await mcpRow.locator("[data-mcp-inline-secrets]").isVisible(), expectedSecrets, `mcp ${alias} secrets`);
            assert.equal(await mcpRow.locator("a[data-family-manage-service]").isVisible(), expectedManageSvc, `mcp ${alias} manage-in-service`);
        }

        await page.goto(`${fx.base}/settings/schedule?workspace=ux-ws`);
        await page.locator('#workspace-settings [data-settings-panel="schedule"] li[data-sched-alias="host-locked-job"]').waitFor({ state: "visible" });
        const hostSchedRow = page.locator('#workspace-settings [data-settings-panel="schedule"] li[data-sched-alias="host-locked-job"]');
        assert.equal(await hostSchedRow.locator('[data-text="sched-status"]').textContent(), "disabled (host)");
        await hostSchedRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(await hostSchedRow.locator("button[data-schedule-run]").isDisabled(), true);
        assert.equal(await hostSchedRow.locator("button[data-schedule-edit]").isVisible(), false);
        assert.equal(await hostSchedRow.locator("button[data-schedule-mark-done]").isVisible(), false);
        assert.equal(await hostSchedRow.locator("button[data-family-enable]").isVisible(), false);
        assert.equal(await hostSchedRow.locator("button[data-family-remove]").isVisible(), false);
        const wsSchedRow = page.locator('#workspace-settings [data-settings-panel="schedule"] li[data-sched-alias="ws-paused-job"]');
        assert.equal(await wsSchedRow.locator('[data-text="sched-status"]').textContent(), "disabled");
        await wsSchedRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(await wsSchedRow.locator("button[data-schedule-edit]").isVisible(), true);
        assert.equal(await wsSchedRow.locator("button[data-schedule-mark-done]").isVisible(), true);
        assert.equal(await wsSchedRow.locator("button[data-family-enable]").isVisible(), true);
        assert.equal(await wsSchedRow.locator("button[data-family-remove]").isVisible(), true);

        // 4. Skills panel shows Edit ONLY on scope-owned rows (origin === scope), while inherited service rows surface Override and Manage in Service.
        await page.goto(`${fx.base}/settings/skills?workspace=ux-ws`);
        await page.locator('#workspace-settings [data-settings-panel="skills"] li[data-family-alias="plurnk"]').waitFor({ state: "visible" });
        for (const [alias, expectedEditable, expectedOverride, expectedManageSvc] of /** @type {const} */ ([
            ["plurnk", false, false, false],
            ["svc-skill", false, true, true],
            ["ws-skill", true, false, false],
        ])) {
            const skillRow = page.locator(`#workspace-settings [data-settings-panel="skills"] li[data-family-alias="${alias}"]`);
            await skillRow.locator("details[data-entity-disclosure] > summary").click();
            assert.equal(await skillRow.locator("button[data-family-edit]").isVisible(), expectedEditable, `skill ${alias} edit visibility`);
            assert.equal(await skillRow.locator("button[data-family-override]").isVisible(), expectedOverride, `skill ${alias} override visibility`);
            assert.equal(await skillRow.locator("a[data-family-manage-service]").isVisible(), expectedManageSvc, `skill ${alias} manage-in-service visibility`);
        }

        // 5. Personas panel validates optional Output schema JSON Schema object, saves it, renders it in details, pre-fills formatted JSON on Edit, and supports Override on inherited service persona.
        await page.goto(`${fx.base}/settings/personas?workspace=ux-ws`);
        const personasPanel = page.locator('#workspace-settings [data-settings-panel="personas"]');
        await personasPanel.locator('li[data-family-alias="inherited-persona"]').waitFor({ state: "visible" });
        await personasPanel.locator('li[data-family-alias="inherited-persona"] details[data-entity-disclosure] > summary').click();
        assert.equal(await personasPanel.locator('li[data-family-alias="inherited-persona"] button[data-family-edit]').isVisible(), false, "Inherited service persona withholds Edit at workspace scope");
        assert.equal(await personasPanel.locator('li[data-family-alias="inherited-persona"] button[data-family-override]').isVisible(), true);
        assert.equal(await personasPanel.locator('li[data-family-alias="inherited-persona"] a[data-family-manage-service]').getAttribute("href"), "/settings/personas");

        const personaDisc = personasPanel.locator('details[data-family-disclosure="personas"]');
        await personasPanel.locator('li[data-family-alias="inherited-persona"] button[data-family-override]').click();
        assert.equal(await personaDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
        assert.equal(await personaDisc.locator('input[name="alias"]').inputValue(), "inherited-persona");
        assert.equal(await personaDisc.locator('input[name="description"]').inputValue(), "Service persona");
        assert.equal(await personaDisc.locator('textarea[name="body"]').inputValue(), "Service instructions.");
        await personaDisc.locator('input[name="alias"]').fill("structured-bot");
        await personaDisc.locator('input[name="description"]').fill("Returns structured JSON");
        await personaDisc.locator('textarea[name="body"]').fill("Reply strictly conforming to schema.");
        const schemaDisc = personaDisc.locator("details[data-persona-output-schema-disclosure]");
        await schemaDisc.locator("> summary").click();
        const schemaField = schemaDisc.locator('textarea[name="outputSchema"]');

        const beforeSaveCount = mutations.filter((m) => m.kind === "workspace.personas.replace").length;
        await schemaField.fill("{bad json");
        await personaDisc.getByRole("button", { name: "Save persona", exact: true }).click();
        assert.match(await page.locator('[data-text="ws-settings-message"]').textContent() ?? "", /Output schema must be valid JSON/u);
        assert.equal(mutations.filter((m) => m.kind === "workspace.personas.replace").length, beforeSaveCount);

        await schemaField.fill("[1, 2, 3]");
        await personaDisc.getByRole("button", { name: "Save persona", exact: true }).click();
        assert.match(await page.locator('[data-text="ws-settings-message"]').textContent() ?? "", /Output schema must be a JSON Schema object/u);
        assert.equal(mutations.filter((m) => m.kind === "workspace.personas.replace").length, beforeSaveCount);

        const visibilityField = personaDisc.locator('select[name="visibility"]');
        const scopesField = personaDisc.locator('input[name="scopes"]');
        await visibilityField.selectOption("actor");
        await scopesField.fill("files:read:999");
        await schemaField.fill("");
        await personaDisc.getByRole("button", { name: "Save persona", exact: true }).click();
        assert.match(await page.locator('[data-text="ws-settings-message"]').textContent() ?? "", /Invalid --scopes capability token/u);
        assert.equal(mutations.filter((m) => m.kind === "workspace.personas.replace").length, beforeSaveCount);

        const validSchema = {
            type: "object",
            required: ["verdict"],
            properties: { verdict: { type: "string" } },
            additionalProperties: false,
        };
        await scopesField.fill("[]");
        await schemaField.fill(JSON.stringify(validSchema));
        await personaDisc.getByRole("button", { name: "Save persona", exact: true }).click();
        const structuredRow = personasPanel.locator('li[data-family-alias="structured-bot"]');
        await structuredRow.waitFor({ state: "visible" });
        assert.deepEqual(mutations.at(-1)?.params?.outputSchema, validSchema);
        assert.equal(mutations.at(-1)?.params?.visibility, "actor");
        assert.deepEqual(mutations.at(-1)?.params?.scopes, []);
        assert.match(await structuredRow.locator('[data-text="family-summary"]').textContent() ?? "", /visibility: actor, scopes: \[\], #json/u);

        await structuredRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(await structuredRow.locator("[data-family-schema-fact]").isVisible(), true);
        assert.equal(await structuredRow.locator("pre[data-family-schema-preview]").textContent(), JSON.stringify(validSchema, null, 2));
        assert.match(await structuredRow.locator('[data-text="family-details-full"]').textContent() ?? "", /visibility: actor[\s\S]*scopes: \[\] \(zero-I\/O\)/u);

        await structuredRow.locator("button[data-family-edit]").click();
        assert.equal(await schemaDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
        assert.equal(await schemaField.inputValue(), JSON.stringify(validSchema, null, 2));
        assert.equal(await visibilityField.inputValue(), "actor");
        assert.equal(await scopesField.inputValue(), "[]");

        // 5b. Workspace › Actors (/settings/actors?workspace=ux-ws) manages PLURNK_ACTORS_POLICY and SCIM 2.0 actor roster (create, edit, deactivate/activate, filter, remove).
        await page.goto(`${fx.base}/settings/actors?workspace=ux-ws`);
        const actorsPanel = page.locator('#workspace-settings [data-settings-panel="actors"]');
        await actorsPanel.waitFor({ state: "visible" });
        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
        assert.equal(await actorsPanel.locator('[data-text="actors-policy-pill"]').textContent(), "policy: open");
        const policyForm = actorsPanel.locator("form[data-actors-policy-form]");
        await policyForm.waitFor({ state: "visible" });
        await policyForm.locator('select[name="policy"]').selectOption("closed");
        await policyForm.locator("button[data-actors-policy-apply]").click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Actor admission policy: closed."));
        assert.equal(await actorsPanel.locator('[data-text="actors-policy-pill"]').textContent(), "policy: closed");
        await policyForm.locator("button[data-actors-policy-reset]").click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Actor admission policy override reset."));
        assert.equal(await actorsPanel.locator('[data-text="actors-policy-pill"]').textContent(), "policy: open");

        const actorDisc = actorsPanel.locator('details[data-family-disclosure="actors"]');
        await actorDisc.locator("> summary").click();
        const actorForm = actorDisc.locator("form[data-actors-save-form]");
        await actorForm.locator('input[name="id"]').fill("maya");
        await actorForm.locator('input[name="userName"]').fill("maya");
        await actorForm.locator('input[name="displayName"]').fill("Maya Lin");
        await actorForm.locator('input[name="email"]').fill("maya@example.com");
        await actorForm.locator('input[name="roles"]').fill("parent, reviewer");
        await actorForm.locator('input[name="timezone"]').fill("America/Indiana/Indianapolis");
        await actorForm.locator('input[name="title"]').fill("Homeschool Steward");
        await actorForm.locator('button[type="submit"]').click();

        const mayaRow = actorsPanel.locator('li[data-actor-id="maya"]');
        await mayaRow.waitFor({ state: "visible" });
        assert.equal(await actorDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);
        assert.equal(await mayaRow.locator('[data-text="actor-primary"]').textContent(), "Maya Lin");
        assert.equal(await mayaRow.locator('[data-text="actor-handle"]').textContent(), "@maya");
        assert.match(await mayaRow.locator('[data-text="actor-details"]').textContent() ?? "", /Homeschool Steward · roles: parent, reviewer · maya@example\.com · America\/Indiana\/Indianapolis/u);
        assert.equal(await mayaRow.locator('[data-text="actor-status"]').textContent(), "active");

        await mayaRow.locator("button[data-actor-edit]").click();
        assert.equal(await actorDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
        assert.equal(await actorForm.locator('input[name="displayName"]').inputValue(), "Maya Lin");
        assert.equal(await actorForm.locator('input[name="roles"]').inputValue(), "parent, reviewer");
        await actorDisc.locator("> summary").click();

        await mayaRow.locator("button[data-actor-deactivate]").click();
        await page.waitForFunction(() => document.querySelector('li[data-actor-id="maya"] [data-text="actor-status"]')?.textContent === "inactive");
        await actorsPanel.locator("input[data-actors-show-inactive]").uncheck();
        assert.equal(await actorsPanel.locator('li[data-actor-id="maya"]').count(), 0);
        await actorsPanel.locator("input[data-actors-show-inactive]").check();
        await mayaRow.waitFor({ state: "visible" });
        await mayaRow.locator("button[data-actor-activate]").click();
        await page.waitForFunction(() => document.querySelector('li[data-actor-id="maya"] [data-text="actor-status"]')?.textContent === "active");
        await mayaRow.locator("button[data-actor-remove]").click();
        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="actors"] [data-actors-rows] > li').length === 0);

        // 6. Locked host default provider (readyCount === 1, editable === false) auto-opens Providers & API keys and auto-enables Show unconfigured for BYOK onboarding.
        providersReadyZero = false;
        lockedHostDefaultOnly = true;
        await page.goto(`${fx.base}/settings/models`);
        const byokDisc = page.locator("details[data-providers-disclosure]");
        await byokDisc.waitFor({ state: "visible" });
        await page.waitForFunction(() => document.querySelector('[data-text="providers-ready-summary"]')?.textContent === "(1 ready)");
        assert.equal(await byokDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "Auto-opens when only a locked host provider is configured");
        assert.equal(await byokDisc.locator("input[data-providers-show-unconfigured]").isChecked(), true, "Auto-enables Show unconfigured so BYOK providers are immediately visible");
        await byokDisc.locator('li[data-provider-id="openrouter"]').waitFor({ state: "visible" });
        lockedHostDefaultOnly = false;

        // 7. Workspace › Models (/settings/models?workspace=ux-ws) exposes workspace-scoped Providers & API keys (inherited provenance + Clear), + Add custom endpoint with arbitrary secret key, and workspace aliases; Session › Models renders navigable Workspace/Service links.
        await page.goto(`${fx.base}/settings/models?workspace=ux-ws`);
        const wsProvidersDisc = page.locator("details[data-providers-disclosure]");
        await wsProvidersDisc.waitFor({ state: "visible" });
        assert.equal(await page.locator("[data-models-service-note]").isVisible(), false);
        await wsProvidersDisc.locator("> summary").click();
        const wsOpenaiRow = wsProvidersDisc.locator('li[data-provider-id="openai"]');
        await wsOpenaiRow.waitFor({ state: "visible" });
        await wsOpenaiRow.locator("details[data-entity-disclosure] > summary").click();
        assert.equal(await wsOpenaiRow.locator('[data-text="provider-key-source"]').textContent(), "inherited (service)");
        assert.equal(await wsOpenaiRow.locator("[data-provider-key-clear]").isVisible(), false, "Service-inherited key omits Clear at workspace scope");

        const customEndpointDisc = wsProvidersDisc.locator("details[data-custom-provider-disclosure]");
        await customEndpointDisc.locator("> summary").click();
        const customForm = customEndpointDisc.locator("form[data-custom-provider-form]");
        await customForm.locator('input[name="providerId"]').fill("vllm-gw");
        await customForm.locator('input[name="baseUrl"]').fill("https://vllm.example.com/v1");
        await customForm.locator('input[name="apiKey"]').fill("sk-vllm-secret");
        await customForm.locator('input[name="apiKeyEnv"]').fill("ACME_VLLM_CRED");
        await customForm.locator('input[name="modelId"]').fill("qwen3-coder");
        await customForm.locator('input[name="alias"]').fill("gw");
        await customForm.locator('button[type="submit"]').click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Saved endpoint vllm-gw"));
        assert.equal(
            mutations.some((m) => m.kind === "workspace.config.set" && m.params.key === "ACME_VLLM_CRED" && m.params.secret === true),
            true,
            "Custom endpoint writes arbitrary API key variable with { secret: true }",
        );
        assert.equal(
            mutations.some((m) => m.kind === "workspace.config.set" && m.params.key === "PLURNK_PROVIDERS_PROVIDER_VLLM_GW_API_KEY_ENV" && m.params.value === "ACME_VLLM_CRED"),
            true,
        );
        const gwAliasRow = page.locator("[data-models-alias-rows] > li", { hasText: "gw" });
        await gwAliasRow.waitFor({ state: "visible" });
        assert.equal(await gwAliasRow.locator("[data-model-remove-alias]").isVisible(), true);
        await gwAliasRow.locator("[data-model-remove-alias]").click();
        await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Removed alias gw"));

        await page.goto(`${fx.base}/settings/models?workspace=ux-ws&session=session1`);
        const sessNote = page.locator("[data-models-service-note]");
        await sessNote.waitFor({ state: "visible" });
        assert.equal(await sessNote.locator("a[data-models-workspace-link]").getAttribute("href"), "/settings/models?workspace=ux-ws");
        assert.equal(await sessNote.locator('a[href="/settings/models"]').count(), 1);

        checkBrowser();
    });
});
