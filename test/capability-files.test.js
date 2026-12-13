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
            return { result: { projectRootKind: "project", items, total: items.length, offset: 0, limit: 500 } };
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
            const path = String(actionParams.path ?? "");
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
                id: eventSeq,
                event: "workspace/file-changed",
                timestamp: Date.now(),
                workspaceId,
                sessionId: null,
                data,
            };
            const frame = `id: ${eventSeq}\nevent: workspace/file-changed\ndata: ${JSON.stringify(envelope)}\n\n`;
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
        await page.waitForURL((u) => new URL(u).pathname === "/~/solo-docs");
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("#workspace-tabs").isVisible(), false, "No session tab strip");
        assert.equal(await page.locator('header a[data-nav="search"]').isVisible(), false, "Search hidden in files-only mode");
        assert.equal(await page.locator("header [data-header-settings]").isVisible(), false, "Settings gear hidden in files-only mode");
        assert.equal(await page.locator("header select[data-header-workspace-select]").isVisible(), false, "No workspace switcher for single workspace");
        assert.equal(await page.locator("details[data-members-rules]").isVisible(), false, "Rules disclosure withheld in files-only mode");
        assert.equal(singleFx.seenMethods.some((m) => m.startsWith("session/") || m.includes("workspace.members")), false);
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

        // 2. Click docs-rw -> full-width primary Files surface with RW mutations + workspace switcher (no + New workspace).
        await page.locator('li[data-workspace-name="docs-rw"] a[data-files-workspace-link]').click();
        await page.waitForURL((u) => new URL(u).pathname === "/~/docs-rw");
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), true);
        assert.equal(await page.locator("button[data-files-new-trigger]").isVisible(), true);
        assert.equal(await page.locator('li[data-file-path="notes.md"] button[data-file-move]').isVisible(), true);
        assert.equal(await page.locator('li[data-file-path="notes.md"] button[data-file-rule]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="notes.md"] button[data-file-delete]').isVisible(), true);
        assert.equal(await page.locator('li[data-file-path="notes.md"] [data-file-row-actions] > *').count(), 3);
        assert.equal(await page.locator("details[data-members-rules]").isVisible(), false);
        const switcherValues = await page.locator("header select[data-header-workspace-select] option").evaluateAll(
            (opts) => opts.map((o) => /** @type {HTMLOptionElement} */ (o).value),
        );
        assert.equal(switcherValues.includes("__new__"), false, "Files-only switcher omits + New workspace…");
        assert.deepEqual(switcherValues.filter(Boolean), ["docs-rw", "docs-ro"]);

        // 3. Open notes.md on RW workspace and verify lazy CodeMirror 6 mount + ephemeral actor attribution in clean update + conflict banner without HTML injection.
        /** @type {string[]} */
        const rwAssetUrls = [];
        const onRwRequest = (/** @type {import("playwright").Request} */ req) => { rwAssetUrls.push(req.url()); };
        page.on("request", onRwRequest);
        await page.locator('button[data-file-open="notes.md"]').click();
        const editor = page.locator('[data-file-editor] [role="textbox"]');
        await editor.waitFor({ state: "visible" });
        page.off("request", onRwRequest);
        assert.equal(rwAssetUrls.some((u) => u.includes("live-collab-editor")), true, "files:write lazy-loads live-collab-editor chunk on demand");
        assert.equal(await page.locator("button[data-file-save]").isVisible(), true);
        assert.equal(await page.locator("button[data-file-revert]").isVisible(), true);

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

        // Discard changes so switching workspace proceeds cleanly.
        await conflictBanner.locator('button[data-conflict-action="load-latest"]').click();
        await conflictBanner.waitFor({ state: "hidden" });

        // 4. Switch to RO workspace docs-ro via workspace switcher.
        await page.locator("header select[data-header-workspace-select]").selectOption("docs-ro");
        await page.waitForURL((u) => new URL(u).pathname === "/~/docs-ro");
        await page.locator('li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });

        // All mutating controls withheld on RO workspace.
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), false);
        assert.equal(await page.locator("button[data-files-new-trigger]").isVisible(), false);
        assert.equal(await page.locator("details[data-members-rules]").isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] button[data-file-move]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] button[data-file-rule]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] button[data-file-delete]').isVisible(), false);
        assert.equal(await page.locator('li[data-file-path="README.md"] a[data-file-download]').isVisible(), true);
        assert.equal(await page.locator('details[data-files-dir][data-dir-path="src"] button[data-dir-upload]').isVisible(), false);
        assert.equal(await page.locator('details[data-files-dir][data-dir-path="src"] button[data-dir-new]').isVisible(), false);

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

        // 8. Fresh read-only context loads 0 KB of CodeMirror/Yjs across direct `/settings/members?workspace=docs-ro` browsing and previews.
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
            await roPage.goto(`${fx.base}/settings/members?workspace=docs-ro&file=README.md`);
            await roPage.locator("article[data-file-preview] h1").waitFor({ state: "visible" });
            assert.equal(roRequests.some((u) => u.includes("live-collab-editor")), false, "files:read loads 0 KB of CodeMirror/Yjs");
            checkRoBrowser();
        } finally {
            await roOnlyCtx.close();
        }

        // Direct `/settings/members?workspace=docs-ro` presents Files directly as full-width primary surface without unreachable settings chrome.
        await page.goto(`${fx.base}/settings/members?workspace=docs-ro`);
        await page.locator('li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });
        assert.equal(await page.locator('header [data-scope-link="service"]').isVisible(), false);
        assert.equal(await page.locator('header [data-scope-segment="session"]').isVisible(), false);
        assert.equal(await page.locator("[data-service-subnav-wrap]").isVisible(), false);
        assert.equal(await page.locator("[data-settings-close]").isVisible(), false);
        assert.equal(await page.locator("button[data-files-upload-trigger]").isVisible(), false);

        // 9. Navigating to unreachable `/settings/service` and `/settings/models` renders terminal 403 Forbidden.
        for (const unreachable of ["/settings/service", "/settings/models?workspace=docs-rw"]) {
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
        await page.goto(`${writeRefusedFx.base}/~/docs-rw`);
        await page.locator('button[data-file-open="notes.md"]').click();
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

        await page.goto(`${fx.base}/settings/members?workspace=full-ws`);
        await page.locator('li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
        assert.equal(await page.evaluate(() => document.body.dataset.policyMode ?? null), null);
        assert.equal(await page.locator('header [data-scope-link="service"]').isVisible(), true);
        assert.equal(await page.locator("header a[data-settings-close]").isVisible(), true);
        assert.equal(await page.locator("details[data-members-rules]").isVisible(), true);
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
        await page.goto(`${fx.base}/settings/members?workspace=diag-ws`);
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
});
