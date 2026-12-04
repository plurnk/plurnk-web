import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, get as httpGet } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { chromium } from "playwright";
import { build, createServer, preview } from "vite";
import createDevModule from "../scripts/dev-module.mjs";
import Documents from "../src/documents.js";
import { createAcpServerFixture } from "./acp-server-fixture.js";
import verifyDirectories from "./directories.js";
import browserDiagnostics from "./browser-diagnostics.js";

const execFileAsync = promisify(execFile);

async function copySources(directory) {
    const root = join(directory, "web");
    await cp(new URL("../package.json", import.meta.url), join(directory, "package.json"));
    await cp(new URL("../web/", import.meta.url), root, { recursive: true });
    await mkdir(join(directory, "src"));
    for (const name of ["directory-addresses.js", "index-document.js"]) {
        await cp(new URL(`../src/${name}`, import.meta.url), join(directory, "src", name));
    }
    return root;
}

test("{§web-build} development reloads HTML and hot-updates CSS without the daemon", { timeout: 30_000 }, async () => {
    const directory = await mkdtemp(new URL("../.vite-test-", import.meta.url));
    let server;
    let browser;
    try {
        const root = await copySources(directory);
        server = await createServer({
            configFile: fileURLToPath(new URL("../vite.config.js", import.meta.url)),
            root,
            cacheDir: join(directory, ".cache"),
            logLevel: "error",
            server: { port: 0 },
        });
        await server.listen();
        const address = server.httpServer.address();
        assert.equal(address.address, "127.0.0.1");
        browser = await chromium.launch();
        const page = await browser.newPage();
        const checkBrowser = browserDiagnostics(page.context());
        const connected = page.waitForEvent("console", { predicate: (message) => message.text().includes("[vite] connected") });
        await page.goto(`http://127.0.0.1:${address.port}/`);
        await connected;
        assert.equal(await page.locator("main").innerText(), "");
        assert.equal(await page.title(), "Plurnk");
        assert.equal(await page.locator('script[src="/@vite/client"]').count(), 1);
        assert.deepEqual(await page.locator('link[rel="stylesheet"]').evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
            ["/styles/index.css"]);
        const entry = await readFile(join(root, "styles", "index.css"), "utf8");
        assert.deepEqual([...entry.matchAll(/@import url\("(.+)"\);/gu)].map((match) => match[1]), [
            "on_the_money/css/schema",
            "on_the_money/css/schemes/green",
            "./app-structure.css",
            "./app-style.css",
            "./primitives-state.css",
            "./overview-state.css",
            "./conversation-state.css",
            "./session-state.css",
            "./settings-state.css",
            "./schedule-state.css",
            "./files-state.css",
            "./shell-state.css",
        ]);
        assert.equal(await page.locator("template#workspace-card").count(), 1, "build/dev HTML partial assembly inlines overview templates");
        assert.equal(await page.locator("template#workspace-settings-schedule").count(), 1, "build/dev HTML partial assembly inlines schedule templates");

        const html = join(root, "index.html");
        await writeFile(html, (await readFile(html, "utf8")).replace("</main>", '<p data-text="reload">Live reload works</p></main>'));
        await page.waitForFunction(() => document.querySelector("main p")?.textContent === "Live reload works");
        const partial = join(root, "templates", "overview.html");
        await writeFile(partial, (await readFile(partial, "utf8")).replace("No matching sessions.", "No matching partial sessions."));
        await page.waitForFunction(() => {
            const tpl = document.querySelector("template#overview-empty");
            return tpl instanceof HTMLTemplateElement && Boolean(tpl.content.textContent?.includes("No matching partial sessions."));
        });
        await page.evaluate(() => { document.body.dataset.reloadSentinel = "unchanged"; });
        const styles = join(root, "styles", "app-style.css");
        await writeFile(styles, (await readFile(styles, "utf8")) + "\n:root { --live-test: ready; }\n");
        await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--live-test").trim() === "ready");
        assert.equal(await page.locator("body").getAttribute("data-reload-sentinel"), "unchanged", "CSS updates preserve the page");
        assert.equal((await page.request.get(new URL("/manifest.webmanifest", page.url()).href)).status(), 200);
        checkBrowser();
    } finally {
        await browser?.close();
        await server?.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("{§web-index-documents} Vite dev and compiled preview preserve native directory navigation", { timeout: 60_000 }, async () => {
    const directory = await mkdtemp(new URL("../.vite-test-", import.meta.url));
    const root = join(directory, "web");
    const outDir = join(directory, "dist");
    const configFile = fileURLToPath(new URL("../vite.config.js", import.meta.url));
    let development;
    let compiled;
    let browser;
    try {
        await copySources(directory);
        const template = await readFile(join(root, "index.html"), "utf8");
        await writeFile(join(root, "index.html"), template.replace("</main>", '<a href="nested/?q=one%2Ftwo#greeting" data-i18n="child">Nested document</a></main>'));
        await mkdir(join(root, "nested"));
        await mkdir(join(root, "public", "nested"));
        await writeFile(join(root, "nested", "index.html"), template.replace("</main>", '<h1 id="greeting" data-i18n="greeting">Nested document</h1>'
            + '<a href="./index.html" data-i18n="index">Explicit index</a><a href="child.txt" data-i18n="asset">Child resource</a><a href="../" data-i18n="parent">Parent</a></main>'));
        await writeFile(join(root, "public", "nested", "child.txt"), "Child resource\n");
        development = await createServer({ configFile, root, cacheDir: join(directory, ".cache"), logLevel: "error", server: { port: 0 } });
        await development.listen();
        await build({
            configFile, root, logLevel: "error",
            build: { outDir, rolldownOptions: { input: [join(root, "index.html"), join(root, "nested", "index.html")] } },
        });
        compiled = await preview({ configFile, root, logLevel: "error", build: { outDir }, preview: { port: 0 } });
        browser = await chromium.launch();
        for (const server of [development, compiled]) {
            const base = `http://127.0.0.1:${server.httpServer.address().port}`;
            await verifyDirectories(base);
            const context = await browser.newContext();
            const checkBrowser = browserDiagnostics(context);
            try {
                const page = await context.newPage();
                const navigations = [];
                page.on("request", (request) => { if (request.isNavigationRequest()) navigations.push(request.url()); });
                await page.goto(`${base}/`);
                await page.evaluate(() => import(document.querySelector('script[type="module"]').src));
                await page.getByRole("link", { name: "Nested document" }).click();
                await page.waitForURL(`${base}/nested/?q=one%2Ftwo#greeting`);
                assert.equal(await page.locator("h1").innerText(), "Nested document");
                assert.ok(navigations.some((url) => url.includes("/nested/?q=")), "link requests the document instead of replacing it in JavaScript");
                await page.reload();
                assert.equal(await page.locator("h1").innerText(), "Nested document");
                await page.getByRole("link", { name: "Explicit index" }).click();
                await page.waitForURL(`${base}/nested/index.html`);
                assert.equal(await page.locator("h1").innerText(), "Nested document");
                await page.getByRole("link", { name: "Child resource" }).click();
                await page.waitForURL(`${base}/nested/child.txt`);
                assert.match(await page.locator("body").innerText(), /Child resource/u);
                await page.goBack();
                assert.equal(page.url(), `${base}/nested/index.html`);
                await page.goForward();
                assert.equal(page.url(), `${base}/nested/child.txt`);
                await page.goBack();
                await page.getByRole("link", { name: "Parent" }).click();
                await page.waitForURL(`${base}/`);
                assert.equal(await page.locator("main h1").count(), 0);
                assert.equal(await page.title(), "Plurnk");
                checkBrowser();
            } finally {
                await context.close();
            }
        }
    } finally {
        await browser?.close();
        await development?.close();
        if (compiled) {
            await new Promise((resolve, reject) => {
                compiled.httpServer.close((error) => error ? reject(error) : resolve());
                if ("closeAllConnections" in compiled.httpServer) {
                    compiled.httpServer.closeAllConnections();
                }
            });
        }
        await rm(directory, { recursive: true, force: true });
    }
});

test("{§web-build} {§web-assets} dev-loader and dev-module serve live source edits on a mounted daemon without restarting", { timeout: 60_000 }, async () => {
    const loaderPath = fileURLToPath(new URL("../scripts/dev-loader.mjs", import.meta.url));
    const expectedModule = new URL("../scripts/dev-module.mjs", import.meta.url).href;
    const expectedManifest = new URL("../package.json", import.meta.url).href;
    const { stdout } = await execFileAsync(process.execPath, [
        "--import", loaderPath,
        "--input-type=module",
        "-e",
        'console.log(JSON.stringify([import.meta.resolve("@plurnk/plurnk-web/module"), import.meta.resolve("@plurnk/plurnk-web/package.json")]))',
    ]);
    assert.deepEqual(JSON.parse(stdout.trim()), [expectedModule, expectedManifest]);

    const directory = await mkdtemp(new URL("../.vite-test-", import.meta.url));
    let mod;
    let acp;
    let httpServer;
    let browser;
    try {
        const root = await copySources(directory);
        for (const name of ["brand.js", "documents.js", "http.js"]) {
            await cp(new URL(`../src/${name}`, import.meta.url), join(directory, "src", name));
        }
        const documentsFile = join(directory, "src", "documents.js");
        mod = createDevModule({
            webRoot: pathToFileURL(`${root}/`),
            documentsUrl: pathToFileURL(documentsFile),
        });

        await mod.setup({});

        let routeHandler = null;
        await mod.start({
            credentials: null,
            registerHttpRoute(_mount, handler) { routeHandler = handler; },
        });
        assert.equal(typeof routeHandler, "function");

        acp = createAcpServerFixture({ defaultWorkspaces: [], defaultSessions: [] });
        acp.onAcp((msg) => {
            if (msg.method === "session/list") return { result: { sessions: [] } };
            return { result: { workspaces: [], sessions: [] } };
        });

        httpServer = createHttpServer((req, res) => {
            if (req.url?.startsWith("/acp")) {
                acp.handleHttp(req, res);
                return;
            }
            if (req.url?.startsWith("/notifications")) {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(":\n\n");
                return;
            }
            routeHandler(req, res);
        });
        await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${httpServer.address().port}`;

        browser = await chromium.launch();
        const context = await browser.newContext();
        const checkBrowser = browserDiagnostics(context);
        const page = await context.newPage();

        await page.goto(`${base}/settings/search`);
        assert.equal(
            await page.locator('#search-controls input[name="q"]').getAttribute("placeholder"),
            "Search workspaces and sessions…",
        );
        const stylesheetPath = Documents.stylesheet(await (await fetch(`${base}/settings/search`)).text());
        const initialCss = await page.request.get(`${base}${stylesheetPath}`);
        assert.equal(initialCss.status(), 200);

        const htmlFile = join(root, "index.html");
        await writeFile(htmlFile, (await readFile(htmlFile, "utf8")).replace('title="Search (Ctrl+K)"', 'title="Live search"'));
        const stylesFile = join(root, "styles", "app-style.css");
        await writeFile(
            stylesFile,
            (await readFile(stylesFile, "utf8")).replace(/\}\s*$/u, "    :root { --dev-live-probe: 17px; }\n}\n"),
        );
        await writeFile(documentsFile, (await readFile(documentsFile, "utf8")).replaceAll("Search workspaces and sessions…", "Filter live workspaces…"));

        await page.reload();
        assert.equal(await page.locator('header a[title="Live search"]').count(), 1);
        assert.equal(
            await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--dev-live-probe").trim()),
            "17px",
        );
        assert.equal(
            await page.locator('#search-controls input[name="q"]').getAttribute("placeholder"),
            "Filter live workspaces…",
        );

        const rawGet = (url, encoding) => new Promise((resolve, reject) => {
            httpGet(url, { headers: { "accept-encoding": encoding } }, (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
                res.on("error", reject);
            }).on("error", reject);
        });

        const updatedStylesheetPath = Documents.stylesheet(await (await fetch(`${base}/settings/search`)).text());
        const updatedCss = await rawGet(`${base}${updatedStylesheetPath}`, "br");
        assert.equal(updatedCss.status, 200);
        assert.equal(updatedCss.headers["content-encoding"], "br");
        const cssText = brotliDecompressSync(updatedCss.body).toString("utf8");
        assert.match(cssText, /--dev-live-probe:\s*17px/u);

        const gzipCss = await rawGet(`${base}${updatedStylesheetPath}`, "gzip");
        assert.equal(gzipCss.status, 200);
        assert.equal(gzipCss.headers["content-encoding"], "gzip");
        assert.equal(gunzipSync(gzipCss.body).toString("utf8"), cssText);

        checkBrowser();
        await context.close();
    } finally {
        await browser?.close();
        await acp?.close();
        if (httpServer) {
            httpServer.closeAllConnections();
            await new Promise((resolve) => httpServer.close(() => resolve()));
        }
        await mod?.close();
        await rm(directory, { recursive: true, force: true });
    }
});
