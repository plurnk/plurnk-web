import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build } from "vite";
import { chromium } from "playwright";
import Documents from "../src/documents.js";
import browserDiagnostics from "./browser-diagnostics.js";
import { buildPreseededSessionDocument } from "./conversation-fixture.js";

test("{§web-page-shell} compact header stays on one row and long workspace places scroll cleanly", async (t) => {
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    const assets = new Map(await Promise.all(inventory.map(async ([path, file, contentType]) =>
        [path, { body: await readFile(new URL(`../dist/${file}`, import.meta.url)), contentType }])));
    const rawTemplate = assets.get("/index.html").body.toString();
    const documents = new Documents(rawTemplate, { overviewSessions: 128 });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const checkBrowser = browserDiagnostics(context);
    try {
        /** @type {Buffer} */
        let html;
        await context.route("http://web.test/**", (route) => {
            const path = new URL(route.request().url()).pathname;
            if (/^\/assets\/workspace-workbench-[^/]+\.js$/u.test(path)) {
                return route.fulfill({ contentType: "text/javascript", body: "export default async function () {}\n" });
            }
            return route.fulfill(path === "/~/workspace" ? { body: html, contentType: "text/html" } : assets.get(path));
        });
        const page = await context.newPage();
        for (const authenticated of [false, true]) {
            for (const name of ["w", "~/ptl/project", `~/project/${"long-name-".repeat(20)}`]) {
                html = buildPreseededSessionDocument(documents, rawTemplate, { workspaceName: name, sessionName: "session1" });
                await page.goto("http://web.test/~/workspace#session1");
                await page.evaluate((withGrant) => {
                    if (withGrant) {
                        localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                            acpOrigin: "http://web.test",
                            issuer: "http://idp.test",
                            clientId: "plurnk-web",
                            tokenEndpoint: "http://idp.test/token",
                            accessToken: "hdr.payload.sig",
                        }));
                    } else {
                        localStorage.removeItem("plurnk_oidc_grant");
                    }
                }, authenticated);
                await page.reload();
                assert.equal(await page.locator("header > #header-place").count(), 1);
                assert.equal(await page.locator('main nav[aria-label="breadcrumb"]').count(), 0);
                assert.equal(await page.locator("header [data-oidc-sign-out]").count(), authenticated ? 1 : 0);
                const measure = () => page.evaluate(() => {
                    const header = document.querySelector("body > header");
                    const place = header.querySelector("#header-place");
                    const searchLink = header.querySelector('[data-nav="search"]');
                    const searchIcon = searchLink.querySelector("svg");
                    return {
                        header: header.getBoundingClientRect().toJSON(),
                        search: searchLink.getBoundingClientRect().toJSON(),
                        glyph: searchIcon.getBoundingClientRect().toJSON(),
                        menu: header.querySelector('nav[aria-label="Main navigation"]').getBoundingClientRect().toJSON(),
                        place: place.getBoundingClientRect().toJSON(),
                        font: parseFloat(getComputedStyle(header).fontSize),
                        scrollable: place.scrollWidth > place.clientWidth,
                        verticalOverflow: place.scrollHeight > place.clientHeight + 1,
                        overflow: document.documentElement.scrollWidth > innerWidth,
                        labelsVisible: [...header.querySelectorAll("[data-header-label]")].every((el) => getComputedStyle(el).display !== "none"),
                    };
                });
                for (const width of [500, 320, 768, 1024, 500]) {
                    await page.setViewportSize({ width, height: 700 });
                    const { search, glyph, menu, place, header, overflow, font, scrollable, verticalOverflow, labelsVisible } = await measure();
                    assert.ok(glyph.width > 0 && glyph.height > 0, "far-left Search icon renders cleanly");
                    assert.equal(overflow, false);
                    assert.equal(verticalOverflow, false, "place controls fit their scroll area vertically");
                    assert.equal(labelsVisible, width >= 1024, `${width}px collapses header button text labels below 1024px`);
                    assert.equal(await page.locator('#session-workspace [data-text="workspace-name"]').textContent(), name);
                    assert.equal(await page.locator('#workspace-tabs a[aria-current="true"]').getAttribute("data-tab-session"), "session1");
                    assert.ok(place.y < search.bottom && place.bottom > search.y, "place shares the far-left Search row");
                    if (menu.width > 0) {
                        assert.ok(menu.y < search.bottom && menu.bottom > search.y, "menu shares the Search row");
                    }
                    assert.ok(place.x >= search.right - 1 && place.right <= menu.x + 1, "the place remains between far-left Search and navigation controls");
                    assert.ok(header.height <= Math.max(search.height, menu.height, place.height) + font, "header padding is at most one text line in total");
                    await page.locator("#session-workspace").focus();
                    assert.equal(await page.locator("#session-workspace").evaluate((btn) => {
                        const style = getComputedStyle(btn);
                        return document.activeElement === btn && style.boxShadow.includes("inset");
                    }), true, "keyboard focus stays visible inside the header place scroll area");
                    if (name.length > 100) {
                        assert.equal(scrollable, true, "long names are retained in a locally scrollable header place");
                        assert.equal(await page.locator("#header-place").evaluate((el) => {
                            el.scrollLeft = el.scrollWidth;
                            return el.scrollLeft > 0;
                        }), true);
                    }
                }
                if (name === "~/ptl/project") {
                    await page.setViewportSize({ width: 768, height: 700 });
                    await page.evaluate(() => { document.documentElement.style.fontSize = "48px"; });
                    const { search, glyph, menu, place, overflow, verticalOverflow } = await measure();
                    assert.ok(glyph.width > 0 && glyph.height > 0);
                    assert.ok(place.y < search.bottom && place.bottom > search.y, "large text still has one header row");
                    assert.ok(place.x >= search.right - 1 && place.right <= menu.x + 1);
                    assert.equal(overflow, false);
                    assert.equal(verticalOverflow, false, "large text introduces no vertical header place scroll");
                    await page.evaluate(() => { document.documentElement.style.removeProperty("font-size"); });
                }
            }
        }
        checkBrowser();
    } finally {
        await context.close();
    }
});

test("{§web-page-shell} disconnection is a named header glyph between Search and Sign out, following observed transport state only", async (t) => {
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    const assets = new Map(await Promise.all(inventory.map(async ([path, file, contentType]) =>
        [path, { body: await readFile(new URL(`../dist/${file}`, import.meta.url)), contentType }])));
    const rawTemplate = assets.get("/index.html").body.toString();
    const documents = new Documents(rawTemplate, { overviewSessions: 128 });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 320, height: 700 } });
    const checkBrowser = browserDiagnostics(context);
    try {
        /** @type {Buffer} */
        let html;
        await context.route("http://web.test/**", (route) => {
            const path = new URL(route.request().url()).pathname;
            if (/^\/assets\/workspace-workbench-[^/]+\.js$/u.test(path)) {
                return route.fulfill({ contentType: "text/javascript", body: "export default async function () {}\n" });
            }
            return route.fulfill(path === "/~/project" ? { body: html, contentType: "text/html" } : assets.get(path));
        });
        const page = await context.newPage();
        for (const authenticated of [false, true]) {
            html = buildPreseededSessionDocument(documents, rawTemplate, { workspaceName: "project", sessionName: "session1" });
            await page.goto("http://web.test/~/project#session1");
            await page.evaluate((withGrant) => {
                if (withGrant) {
                    localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                        acpOrigin: "http://web.test",
                        issuer: "http://idp.test",
                        clientId: "plurnk-web",
                        tokenEndpoint: "http://idp.test/token",
                        accessToken: "hdr.payload.sig",
                    }));
                } else {
                    localStorage.removeItem("plurnk_oidc_grant");
                }
            }, authenticated);
            await page.reload();
            const indicator = page.getByRole("img", { name: "Disconnected", exact: true, includeHidden: true });
            assert.equal(await indicator.count(), 1);
            assert.equal(await indicator.getAttribute("title"), "Disconnected");
            assert.equal(await indicator.locator("svg").count(), 1);
            for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
                await page.emulateMedia({ colorScheme });
                for (const state of ["initial", "connecting", "connected", "interrupted", "disconnected", "signed-out", "connected"]) {
                    await page.locator("#session-status").evaluate((element, nextState) => { element.dataset.connection = nextState; }, state);
                    assert.equal(await indicator.isVisible(), ["disconnected", "signed-out"].includes(state), `${state}: the header follows observed transport state only`);
                    if (await indicator.isVisible()) {
                        const box = await indicator.boundingBox();
                        const search = await page.getByRole("link", { name: "Search", exact: true }).boundingBox();
                        assert.ok(search.x + search.width <= box.x, "far-left Search precedes the right-side Disconnected glyph");
                        assert.ok(Math.abs(box.y + box.height / 2 - search.y - search.height / 2) < 2);
                        if (authenticated) {
                            const signOut = await page.getByRole("button", { name: "Sign out", exact: true }).boundingBox();
                            assert.ok(box.x + box.width <= signOut.x + 1, "the plug sits left of Sign out on the same row");
                        }
                    }
                    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                }
            }
            html = documents.home();
            await page.goto("http://web.test/~/project");
            assert.equal(await indicator.isVisible(), false, "a document without an active observation never claims disconnection");
        }
        checkBrowser();
    } finally {
        await context.close();
    }
});

test("{§web-build} production HTML references compiled assets, not development modules", async () => {
    const html = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
    assert.match(html, /src="\/assets\/[^"]+\.js"/u);
    assert.match(html, /href="\/assets\/[^"]+\.css"/u);
    assert.doesNotMatch(html, /@vite\/client|\/app\.js|\/styles\/app-|@include\s/u);
    for (const id of ["workspace-card", "workspace-tab-item", "settings-panel-models", "workspace-settings-schedule", "session-controls", "conversation-diagram"]) {
        assert.match(html, new RegExp(`<template id="${id}"(?:\\s|>)`, "u"), `production HTML inlines static partial template #${id}`);
    }
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    for (const asset of [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gu)].map((match) => match[1])) {
        assert.ok(inventory.some(([path]) => path === asset), `inventory includes ${asset}`);
    }
    assert.ok(inventory.some(([path, , type]) => path === "/index.html" && type === "text/html"));
    assert.ok(inventory.some(([path]) => path === "/manifest.webmanifest"));
    const license = await readFile(new URL("../dist/vendor/DEPENDENCIES-LICENSE.txt", import.meta.url), "utf8");
    assert.match(license, /@agentclientprotocol\/sdk/u);
    assert.match(license, /temml - 0\.14\.0 \(MIT\)/u);
    assert.doesNotMatch(license, /beautiful-mermaid|ondine|piscina|elkjs/u, "diagram compilation is absent from browser dependencies");
    assert.match(license, /marked-footnote - 1\.4\.0 \(MIT\)/u);
    assert.match(license, /MIT/u);
    const footnoteLicense = await readFile(new URL("../dist/vendor/MARKED-FOOTNOTE-LICENSE.txt", import.meta.url), "utf8");
    assert.match(footnoteLicense, /Copyright \(c\) 2023-2024 Stilearning/u);
    assert.match(footnoteLicense, /The above copyright notice and this permission notice shall be included/u);
    assert.ok(inventory.some(([path]) => path === "/vendor/MARKED-FOOTNOTE-LICENSE.txt"));
    // {§web-assets} Every bundled package's entry carries its license text, or names the text retained beside it.
    const bare = [...license.matchAll(/^## (\S+) - \S+ \(.*\)\n\n(?=## |$)/gmu)].map(([, name]) => name);
    const retained = (name) => `/vendor/${name.replace(/^@/u, "").replaceAll("/", "-").toUpperCase()}-LICENSE.txt`;
    assert.deepEqual(bare.filter((name) => !inventory.some(([path]) => path === retained(name))), [], "a bundled package without its license text");
    for (const name of bare) {
        const text = await readFile(new URL(`../dist${retained(name)}`, import.meta.url), "utf8");
        assert.ok(text.startsWith(`${name} `) && /Permission|Licensed under|Redistribution/u.test(text), `${retained(name)} holds ${name}'s license`);
    }
    assert.ok(inventory.some(([path, , type]) => /\/Temml-[^/]+\.woff2$/u.test(path) && type === "font/woff2"));
    assert.ok(inventory.some(([path]) => /\/math-renderer-[^/]+\.js$/u.test(path)), "math remains a separate lazy chunk");
    assert.ok(inventory.some(([path]) => /\/math-renderer-[^/]+\.css$/u.test(path)), "renderer styles remain separate from the application stylesheet");
    // {§web-code-content} The highlighter and its palette are their own lazy chunk.
    assert.ok(inventory.some(([path]) => /\/code-highlight-renderer-[^/]+\.js$/u.test(path)), "the highlighter is a separate lazy chunk");
    assert.ok(inventory.some(([path]) => /\/code-highlight-renderer-[^/]+\.css$/u.test(path)), "the palette is separate from the application stylesheet");
    assert.match(license, /highlight\.js - 11\.\d+\.\d+ \(BSD-3-Clause\)/u);
    assert.ok(!inventory.some(([path]) => /mermaid-renderer|\.wasm$/u.test(path)), "no browser diagram compiler or WASM asset");
});

test("{§web-build} {§web-document} production compiles the 5-S cascade and retains native state selectors", async () => {
    const bundle = await build({
        configFile: fileURLToPath(new URL("../vite.config.js", import.meta.url)),
        logLevel: "error",
        build: { write: false },
    });
    const [{ output }] = /** @type {{ output: any[] }[]} */ (Array.isArray(bundle) ? bundle : [bundle]);
    const indexCss = output.find((entry) => entry.type === "asset" && /^assets\/index-[^/]+\.css$/u.test(entry.fileName));
    assert.ok(indexCss, "compiled output includes the root index stylesheet");
    const css = String(indexCss.source);
    const layerPositions = ["schema", "scheme", "structure", "style", "state"].map((layer) => css.indexOf(`@layer ${layer}{`));
    assert.ok(layerPositions.every((pos, i) => pos >= 0 && (i === 0 || pos > layerPositions[i - 1])),
        `5-S cascade layers appear in canonical order: ${JSON.stringify(layerPositions)}`);
    assert.match(css, /aria-invalid/u);
    assert.match(css, /aria-busy/u);
    assert.match(css, /light-dark\(/u);
    assert.match(css, /prefers-reduced-motion/u);
    assert.ok(css.includes("focus-visible"), "native keyboard-focus selectors survive production compilation");
    assert.match(css, /details\[open\]|\[open\]>summary/u, "native disclosure state survives production compilation");
    assert.match(css, /#session-conversation\s+:where\(details\s*>\s*ul\)\s*>\s*li[\s\S]*?list-style:\s*none/u, "conversation loop and operation list resets survive production compilation");
});

test("{§web-asset-encoding} the build records only useful, lossless static representations", async () => {
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    for (const [path, file, mediaType, encoded] of inventory) {
        assert.doesNotMatch(path, /\.(br|gz)$/u, "encoded files have no separate public address");
        const original = await readFile(new URL(`../dist/${file}`, import.meta.url));
        if (mediaType === "text/html") assert.deepEqual(encoded, {});
        for (const [coding, representation] of Object.entries(encoded)) {
            assert.ok(["br", "gzip"].includes(coding));
            const bytes = await readFile(new URL(`../dist/${representation}`, import.meta.url));
            assert.ok(bytes.byteLength < original.byteLength, `${path} ${coding}`);
            assert.deepEqual(coding === "br" ? brotliDecompressSync(bytes) : gunzipSync(bytes), original);
        }
        if (/\/session-[^/]+\.js$/u.test(path)) assert.deepEqual(Object.keys(encoded).sort(), ["br", "gzip"]);
    }
});

test("{§web-language} source-only build declares and packages no dictionary", async () => {
    const html = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
    assert.doesNotMatch(html, /<meta\b[^>]*name="i18n"/u);
    assert.match(html, /<title data-text="page-title">Plurnk<\/title>/u);
    assert.match(html, /<main\b[^>]*data-page="home"[^>]*>\s*<\/main>/u);
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    assert.ok(!inventory.some(([path]) => path.startsWith("/locales/")));
});

test("{§web-installation} {§web-page-shell} standalone manifest, raster PNG icons, apple-touch-icon, viewport-fit=cover and safe-area insets survive without legacy mobile meta tags", async () => {
    const manifest = JSON.parse(await readFile(new URL("../dist/manifest.webmanifest", import.meta.url), "utf8"));
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.theme_color, "#148800");
    assert.deepEqual(manifest.icons.map(({ src, type, sizes, purpose }) => ({ src, type, sizes, purpose })), [
        { src: "/icons/plurnk.svg", type: "image/svg+xml", sizes: "any", purpose: "any" },
        { src: "/icons/plurnk-192.png", type: "image/png", sizes: "192x192", purpose: "any" },
        { src: "/icons/plurnk-512.png", type: "image/png", sizes: "512x512", purpose: "any" },
        { src: "/icons/plurnk-maskable.svg", type: "image/svg+xml", sizes: "any", purpose: "maskable" },
        { src: "/icons/plurnk-maskable-512.png", type: "image/png", sizes: "512x512", purpose: "maskable" },
    ]);
    const html = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
    assert.match(html, /<meta\b[^>]*name="viewport"[^>]*content="width=device-width,\s*initial-scale=1,\s*viewport-fit=cover"/u);
    assert.match(html, /<link\b[^>]*rel="apple-touch-icon"[^>]*sizes="180x180"[^>]*href="\/icons\/apple-touch-icon\.png"/u);
    assert.doesNotMatch(html, /apple-mobile-web-app|mobile-web-app-capable/u);
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    const packedPngs = inventory.filter(([path]) => path.endsWith(".png")).map(([path]) => path).toSorted();
    assert.deepEqual(packedPngs, [
        "/icons/apple-touch-icon.png",
        "/icons/plurnk-192.png",
        "/icons/plurnk-512.png",
        "/icons/plurnk-maskable-512.png",
    ]);
    const [, stylesheetFile] = inventory.find(([path]) => path === Documents.stylesheet(html));
    const css = await readFile(new URL(`../dist/${stylesheetFile}`, import.meta.url), "utf8");
    for (const edge of ["top", "right", "bottom", "left"]) {
        assert.match(css, new RegExp(`env\\(safe-area-inset-${edge}`, "u"), `compiled CSS preserves safe-area-inset-${edge}`);
    }
});

test("{§web-build} compilation removes stale output and emits no source maps", async () => {
    const output = await mkdtemp(join(tmpdir(), "plurnk-web-build-"));
    try {
        await writeFile(join(output, "stale.js"), "obsolete");
        await build({
            configFile: fileURLToPath(new URL("../vite.config.js", import.meta.url)),
            logLevel: "error",
            build: { outDir: output },
        });
        await assert.rejects(readFile(join(output, "stale.js")), { code: "ENOENT" });
        const html = await readFile(join(output, "index.html"), "utf8");
        assert.match(html, /\/assets\//u);
        assert.ok(!(await readdir(output, { recursive: true })).some((file) => file.endsWith(".map")));
    } finally {
        await rm(output, { recursive: true, force: true });
    }
});

test("{§web-page-shell} /acp initialize _meta.plurnk.surfaces renders header launcher links before Sign out across 320px and desktop viewports", async (t) => {
    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
    const assets = new Map(await Promise.all(inventory.map(async ([path, file, contentType]) =>
        [path, { body: await readFile(new URL(`../dist/${file}`, import.meta.url)), contentType }])));
    const rawTemplate = assets.get("/index.html").body.toString();
    const documents = new Documents(rawTemplate);
    const helpHtml = documents.settings("help");

    /** @type {Map<string, { res: import("node:http").ServerResponse | null, queue: string[] }>} */
    const sse = new Map();
    const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/acp") {
            if (req.method === "GET") {
                const connId = String(req.headers["acp-connection-id"] ?? "");
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(":\n\n");
                const entry = sse.get(connId) ?? { res: null, queue: [] };
                entry.res = res;
                sse.set(connId, entry);
                for (const frame of entry.queue.splice(0)) res.write(frame);
                return;
            }
            if (req.method === "DELETE") {
                res.writeHead(202).end();
                return;
            }
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (rpc.method === "initialize") {
                res.writeHead(200, { "content-type": "application/json", "acp-connection-id": "c1" });
                res.end(JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpc.id,
                    result: {
                        protocolVersion: 2,
                        capabilities: {},
                        info: { name: "@plurnk/plurnk-service", version: "10.0.1" },
                        _meta: {
                            plurnk: {
                                surfaces: [{ id: "xr", path: "/xr/", label: "Watch room", glyph: "🥽" }],
                            },
                        },
                    },
                }));
                return;
            }
            res.writeHead(202).end();
            const connId = String(req.headers["acp-connection-id"] ?? "c1");
            const payload = rpc.method === "_plurnk/action" && rpc.params?.kind === "workspace.list"
                ? { ok: true, result: { workspaces: [] } }
                : {};
            const frame = `data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: payload })}\n\n`;
            const entry = sse.get(connId) ?? { res: null, queue: [] };
            sse.set(connId, entry);
            if (entry.res) entry.res.write(frame);
            else entry.queue.push(frame);
            return;
        }
        if (url.pathname === "/settings/help") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(helpHtml);
            return;
        }
        const asset = assets.get(url.pathname);
        if (asset) {
            res.writeHead(200, { "content-type": asset.contentType });
            res.end(asset.body);
            return;
        }
        res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
    }));
    const base = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const checkBrowser = browserDiagnostics(context);
    try {
        const page = await context.newPage();
        await page.goto(`${base}/settings/help`);
        await page.evaluate((origin) => {
            localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                acpOrigin: origin,
                issuer: "http://idp.test",
                clientId: "plurnk-web",
                tokenEndpoint: "http://idp.test/token",
                accessToken: "hdr.payload.sig",
            }));
        }, base);
        await page.reload();
        const launcher = page.locator('header nav[aria-label="Main navigation"] li[data-module-surface="xr"] > a');
        await launcher.waitFor({ state: "visible" });
        assert.equal(await launcher.getAttribute("href"), "/xr/");
        assert.equal(await launcher.getAttribute("target"), "_blank");
        assert.equal(await launcher.getAttribute("rel"), "noopener");
        assert.equal(await launcher.getAttribute("aria-label"), "Watch room");
        assert.match((await launcher.innerText()).trim(), /🥽\s*Watch room/u);

        const navOrder = await page.locator('header nav[aria-label="Main navigation"] > ul > li').evaluateAll(
            (items) => items.map((li) => li.dataset.moduleSurface || (li.hasAttribute("data-oidc-sign-out") ? "sign-out" : "other")),
        );
        assert.ok(navOrder.indexOf("xr") < navOrder.indexOf("sign-out"), "module surface launcher precedes Sign out");

        await page.setViewportSize({ width: 320, height: 700 });
        assert.equal((await launcher.innerText()).trim(), "🥽", "320px collapses surface label while keeping glyph visible");
        assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
            false,
            "320px header fits with zero horizontal overflow",
        );
        checkBrowser();
    } finally {
        await context.close();
    }
});
