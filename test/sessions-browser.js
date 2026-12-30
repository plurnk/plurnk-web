import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { WEB_VERSION } from "../src/documents.js";
import browserDiagnostics, { httpFailure, networkFailure } from "./browser-diagnostics.js";
import createDaemonTestAgent from "./daemon-action.js";
import { launchBrowser } from "./engines.js";
import startMockOidcIdp from "./mock-oidc-idp.js";
import startModel from "./model-fixture.js";
import verifyPageShell from "./page-shell.js";
import verifySessionDirectory from "./session-directory-browser.js";

/**
 * @param {string} base
 * @param {string} [sessionId]
 * @param {Record<string, string>} [headers]
 */
function createAgent(base, sessionId = "", headers = {}) {
    return createDaemonTestAgent({
        url: new URL("/acp", base).href,
        ...(sessionId ? { sessionId } : {}),
        headers,
    });
}

/**
 * Read daemon workspace & session census strictly over public `/acp`.
 * @param {string} base
 * @param {Record<string, string>} [headers]
 */
async function readAcpCensus(base, headers = {}) {
    const agent = createAgent(base, "", headers);
    try {
        const listed = await agent.send({ action: { kind: "workspace.list", includeArchived: true } });
        assert.equal(listed.result.ok, true, JSON.stringify(listed.result));
        const workspaces = /** @type {any[]} */ (listed.result.result.workspaces ?? []);
        const enriched = [];
        for (const ws of workspaces) {
            const sessAgent = createAgent(base, "", headers);
            const sessRes = await sessAgent.send({
                workspace: ws.name,
                action: { kind: "workspace.sessions", workspaceId: ws.id, includeArchived: true },
            });
            sessAgent.close();
            assert.equal(sessRes.result.ok, true, JSON.stringify(sessRes.result));
            const sessions = [];
            for (const s of sessRes.result.result.sessions ?? []) {
                let loops = [];
                if (s.origin === "model") {
                    const loopsAgent = createAgent(base, `${ws.id}#${s.name}`, headers);
                    const loopsRes = await loopsAgent.send({
                        action: { kind: "session.loops", workspaceId: ws.id, session: s.name },
                    });
                    loopsAgent.close();
                    if (loopsRes.result.ok) {
                        loops = loopsRes.result.result.items ?? [];
                    }
                }
                sessions.push({ ...s, loops });
            }
            enriched.push({ ...ws, sessions });
        }
        return enriched;
    } finally {
        agent.close();
    }
}

export default async function verifySessions({ t, consumer, withDaemon, webPackage }) {
    const projectRoot = consumer
        ? join(consumer, "directory-project")
        : await mkdtemp(join(tmpdir(), "plurnk-web-directory-project-"));
    await mkdir(projectRoot, { recursive: true });
    t.after(() => rm(projectRoot, { recursive: true, force: true }));

    await t.test("{§web-arrival} {§web-directory-documents} {§web-search} {§web-workspace-creation} {§web-session-creation} {§web-workspace-rename} {§web-workspace-settings} pure-ACP arrival, /search directory, inline create disclosures, rename/archive, Help/About, and 404 safety", { timeout: 120_000 }, async () => {
        await withDaemon({ PLURNK_WEB_OVERVIEW_SESSIONS: "6" }, async (base) => {
            const names = ['~/repo with space/@%2F/<script>&"', "folderless", "分析", `~/project/${"long-name-".repeat(8)}`];
            for (const name of names) {
                const wsRoot = name === names[0] ? projectRoot : null;
                const creator = createAgent(base);
                const createdWs = await creator.send({
                    action: { kind: "workspace.create", name, projectRoot: wsRoot },
                });
                assert.equal(createdWs.result.ok, true, JSON.stringify(createdWs.result));
                const wsId = createdWs.result.result.workspaceId;
                creator.close();

                const sUser = createAgent(base, "user");
                const initUser = await sUser.send({ workspace: name, action: { kind: "session/new" } });
                assert.equal(initUser.result.ok, true, JSON.stringify(initUser.result));
                sUser.close();

                if (name !== "folderless") {
                    const titler = createAgent(base, `${wsId}#user`);
                    const titled = await titler.send({ action: { kind: "session/set_title", title: "Workspace chat" } });
                    assert.equal(titled.result.ok, true, JSON.stringify(titled.result));
                    titler.close();
                }

                if (name === names[0]) {
                    const sPrimary = createAgent(base, "primary");
                    assert.equal((await sPrimary.send({ workspace: name, action: { kind: "session/new" } })).result.ok, true);
                    sPrimary.close();
                    const titlerPrimary = createAgent(base, `${wsId}#primary`);
                    assert.equal((await titlerPrimary.send({ action: { kind: "session/set_title", title: "Primary work" } })).result.ok, true);
                    titlerPrimary.close();

                    const fReview = createAgent(base, `${wsId}#primary`);
                    assert.equal((await fReview.send({ action: { kind: "session/fork", name: "review" } })).result.ok, true);
                    fReview.close();
                    const tReview = createAgent(base, `${wsId}#review`);
                    assert.equal((await tReview.send({ action: { kind: "session/set_title", title: "Review branch" } })).result.ok, true);
                    tReview.close();

                    const fEvidence = createAgent(base, `${wsId}#review`);
                    assert.equal((await fEvidence.send({ action: { kind: "session/fork", name: "evidence" } })).result.ok, true);
                    fEvidence.close();
                    const tEvidence = createAgent(base, `${wsId}#evidence`);
                    assert.equal((await tEvidence.send({ action: { kind: "session/set_title", title: "Evidence leaf" } })).result.ok, true);
                    tEvidence.close();

                    const sIdle = createAgent(base, "idle-empty");
                    assert.equal((await sIdle.send({ workspace: name, action: { kind: "session/new" } })).result.ok, true);
                    sIdle.close();
                }
            }

            const initial = await readAcpCensus(base);
            const browser = await launchBrowser(chromium);
            try {
                const context = await browser.newContext();
                const checkBrowser = browserDiagnostics(context);
                try {
                    const page = await context.newPage();
                    page.setDefaultTimeout(10_000);

                    // 1. GET / arrives over /acp; GET /~/ redirects 303 to /search
                    await page.goto(base);
                    await page.waitForURL((url) => new URL(url).pathname.startsWith("/~/"));
                    await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                    assert.equal(await page.getByRole("button", { name: "Sign out", exact: true }).count(), 0, "loopback access renders no Sign out button");
                    assert.deepEqual(await context.cookies(), [], "pure-ACP web client sets zero cookies");

                    const tildeRes = await fetch(new URL("/~/", base), { redirect: "manual" });
                    assert.equal(tildeRes.status, 303);
                    assert.equal(tildeRes.headers.get("location"), "/search");

                    // 2. /search directory bounded overview, workspace markers, and tree verification
                    await page.getByRole("banner").getByRole("link", { name: "Search", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/search");
                    await page.locator('main[data-connection="connected"]').waitFor();
                    assert.ok(new URL(page.url()).searchParams.get("workspace"), "banner Search preserves active workspace return context");
                    await page.goto(new URL("/search", base).href);
                    await page.locator('main[data-connection="connected"]').waitFor();
                    await verifyPageShell(page, { title: "Search — Plurnk", kind: "search" });
                    assert.equal(await page.locator("main h1").count(), 1);

                    for (const ws of initial) {
                        const wsEntry = page.locator(`#search-workspaces > ul > li[data-workspace-id="${ws.id}"] > article`);
                        await wsEntry.waitFor();
                        assert.equal(
                            await wsEntry.locator(":scope > header").evaluate((el) => getComputedStyle(el, "::before").content.match(/☁️|🗂️/u)?.[0]),
                            ws.projectRoot === null ? "☁️" : "🗂️",
                        );
                        assert.equal(await wsEntry.getAttribute("aria-label"), ws.projectRoot === null ? "Folderless workspace" : "Project workspace");
                    }

                    const primaryWs = initial.find((ws) => ws.name === names[0]);
                    assert.ok(primaryWs);
                    await page.goto(new URL(`/search?${new URLSearchParams({ filterWorkspace: primaryWs.name })}`, base).href);
                    await page.locator('main[data-connection="connected"]').waitFor();
                    await verifySessionDirectory(page, primaryWs);
                    // 3. Missing /~/missing/ renders in-page 404 without creating a workspace on the daemon
                    await page.goto(new URL("/~/missing", base).href);
                    await page.locator("#error-title").waitFor();
                    await verifyPageShell(page, { title: "404 Not Found — Plurnk", kind: "error" });
                    await page.setViewportSize({ width: 1280, height: 800 });
                    const afterMissing = await readAcpCensus(base);
                    assert.equal(afterMissing.some((ws) => ws.name === "missing"), false, "missing /~/<workspace> never allocates a workspace");

                    // 4. Archive & inline Unarchive over /acp on /search?status=archived
                    const shelved = initial.find((ws) => ws.name === "folderless");
                    assert.ok(shelved);
                    const archiver = createAgent(base);
                    assert.equal((await archiver.send({ workspace: shelved.name, action: { kind: "workspace.archive", workspaceId: shelved.id, archived: true } })).result.ok, true);
                    archiver.close();

                    await page.goto(new URL("/search", base).href);
                    await page.locator('main[data-connection="connected"]').waitFor();
                    const activeNames = await page.locator("#search-workspaces > ul > li > article > header > a[data-text='name']").allTextContents();
                    assert.equal(activeNames.includes("folderless"), false, "archived workspace leaves active /search");

                    await page.goto(new URL("/search?status=archived", base).href);
                    await page.locator('main[data-connection="connected"]').waitFor();
                    const unarchiveForm = page.locator('#search-workspaces form[data-inline-unarchive="workspace"]').filter({
                        has: page.locator('input[name="workspace"][value="folderless"]'),
                    });
                    await unarchiveForm.waitFor();
                    await unarchiveForm.getByRole("button", { name: "Unarchive", exact: true }).click();
                    await page.waitForFunction(() => document.querySelectorAll('#search-workspaces form[data-inline-unarchive="workspace"]').length === 0);

                    // 5. Standalone New workspace via dropdown (+ New workspace… -> /settings/workspaces?new=1), standalone New session on /settings/sessions?new=1, rename, 409 error recovery, and /settings/help#about
                    await page.goto(new URL("/settings/service", base).href);
                    const settingsArticle = page.locator("#workspace-settings");
                    await settingsArticle.waitFor({ state: "visible" });
                    await settingsArticle.locator("[data-workspaces-rows] > li").first().waitFor({ state: "visible" });
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    await page.locator("header select[data-scope-workspace-select]").selectOption("__new__");
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces" && new URL(url).searchParams.get("new") === "1");
                    const wsCreateForm = settingsArticle.locator("form#workspace-create");
                    await wsCreateForm.waitFor({ state: "visible" });
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    assert.equal(await settingsArticle.locator("[data-service-subnav-wrap]").isVisible(), false, "standalone New workspace hides sub-tabs");
                    assert.equal(await wsCreateForm.locator("input[data-toggle-project-folder]").isChecked(), false);
                    assert.equal(await wsCreateForm.locator("input[data-project-folder-input]").isVisible(), false);

                    // 409 duplicate workspace name keeps draft in standalone form and displays inline Problem
                    await wsCreateForm.locator('input[name="name"]').fill("folderless");
                    await wsCreateForm.getByRole("button", { name: "Create workspace", exact: true }).click();
                    await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("already in use"));
                    assert.equal(await wsCreateForm.locator('input[name="name"]').inputValue(), "folderless");

                    // Clear name -> sequential workspace1 + #session1 over /acp
                    await wsCreateForm.locator('input[name="name"]').fill("");
                    await wsCreateForm.getByRole("button", { name: "Create workspace", exact: true }).click();
                    await page.waitForURL((url) => /^\/~\/workspace\d+$/u.test(new URL(url).pathname));
                    await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                    const createdWsName = new URL(page.url()).pathname.slice(3);
                    assert.match(createdWsName, /^workspace\d+$/u);

                    // + button -> /settings/sessions?…&new=1 standalone view: 409 conflict recovery + added-session
                    await page.locator("#workspace-tabs a[data-tab-new]").click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions" && new URL(url).searchParams.get("new") === "1");
                    const sessCreateForm = page.locator("#workspace-settings form#session-create");
                    await sessCreateForm.waitFor({ state: "visible" });
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    assert.equal(await page.locator("#workspace-settings [data-service-subnav-wrap]").isVisible(), false, "standalone New session hides sub-tabs");
                    await sessCreateForm.locator('input[name="name"]').fill("session1");
                    await sessCreateForm.getByRole("button", { name: "Create session", exact: true }).click();
                    await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("already in use"));
                    await sessCreateForm.locator('input[name="name"]').fill("added-session");
                    await sessCreateForm.locator('input[name="title"]').fill("Added title");
                    await sessCreateForm.getByRole("button", { name: "Create session", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === `/~/${createdWsName}` && new URL(url).hash === "#added-session");
                    await page.waitForFunction(() => document.querySelector('#workspace-tabs a[aria-current="true"]')?.getAttribute("data-tab-session") === "added-session");

                    // Desktop [ ⚙ ] on folderless workspace opens /settings/workspaces; Service scope opens Help & About; Workspace scope offers Rename
                    await page.locator('header a[data-nav="settings"]').click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
                    await settingsArticle.waitFor({ state: "visible" });
                    await page.locator('header [data-scope-link="service"]').click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/service");

                    await settingsArticle.locator('[data-service-subnav] a[data-settings-section="help"]').click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/help");
                    const aboutPanel = settingsArticle.locator("[data-about-section]");
                    await aboutPanel.waitFor({ state: "visible" });
                    await page.waitForFunction(() => /^\d+\.\d+\.\d+/u.test(document.querySelector('#workspace-settings [data-text="about-service-version"]')?.textContent ?? ""));
                    assert.equal(await aboutPanel.locator('[data-text="about-web-version"]').textContent(), WEB_VERSION);
                    assert.match((await aboutPanel.locator('[data-text="about-service-version"]').textContent()) ?? "", /^\d+\.\d+\.\d+/u);
                    assert.match(await aboutPanel.innerText(), /MIT/u);
                    assert.equal(
                        await aboutPanel.locator('a[href="https://github.com/plurnk/plurnk/issues"]').count(),
                        1,
                    );

                    await page.locator("header select[data-scope-workspace-select]").selectOption(createdWsName);
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    const renameForm = settingsArticle.locator("form#workspace-rename");
                    await renameForm.waitFor({ state: "visible" });
                    await renameForm.locator('input[name="name"]').fill("folderless");
                    await renameForm.getByRole("button", { name: "Rename", exact: true }).click();
                    await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("already in use"));
                    await renameForm.locator('input[name="name"]').fill("renamed-pure-acp");
                    await renameForm.getByRole("button", { name: "Rename", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/~/renamed-pure-acp");

                    checkBrowser();
                } finally {
                    await context.close();
                }
            } finally {
                await browser.close();
            }
        });

        await withDaemon({ PLURNK_SERVICE_PROJECT_ROOT_BASE: "none" }, async (base) => {
            const browser = await launchBrowser(chromium);
            try {
                const context = await browser.newContext();
                const checkBrowser = browserDiagnostics(context);
                try {
                    const page = await context.newPage();
                    await page.goto(new URL("/settings/workspaces?new=1", base).href);
                    await page.locator("#workspace-settings").waitFor({ state: "visible" });
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    const wsCreateForm = page.locator("#workspace-settings form#workspace-create");
                    assert.equal(await wsCreateForm.locator("[data-project-folder-toggle]").isVisible(), false, "PLURNK_SERVICE_PROJECT_ROOT_BASE=none hides project folder toggle");
                    assert.equal(await wsCreateForm.locator("[data-project-folder-input]").isVisible(), false, "PLURNK_SERVICE_PROJECT_ROOT_BASE=none hides project folder input");
                    checkBrowser();
                } finally {
                    await context.close();
                }
            } finally {
                await browser.close();
            }
        });
    });

    await t.test("{§web-host} {§web-configuration} {§web-browser-security} standalone 2-port cross-origin deployment connects /acp and /notifications to PLURNK_ACP_URL with zero ApplicationPort backdoors", { timeout: 90_000 }, async () => {
        const model = await startModel();
        const savedAcpUrl = process.env.PLURNK_ACP_URL;
        /** @type {import("node:http").Server | null} */
        let webServer = null;
        /** @type {Awaited<ReturnType<any>> | null} */
        let standaloneModule = null;
        try {
            webServer = createServer();
            await new Promise((resolve) => webServer.listen(0, "127.0.0.1", resolve));
            const webAddress = /** @type {import("node:net").AddressInfo} */ (webServer.address());
            const originA = `http://127.0.0.1:${webAddress.port}`;

            await withDaemon({
                ...model.env,
                PLURNK_ACP_ALLOW_ORIGIN: originA,
                PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN: originA,
            }, async (daemonBase) => {
                const acpEndpoint = new URL("/acp", daemonBase).href;
                const originB = new URL(daemonBase).origin;
                const wsOriginB = originB.replace(/^http:/u, "ws:");
                process.env.PLURNK_ACP_URL = acpEndpoint;

                const { default: createModule } = await import(`${pathToFileURL(join(webPackage, "src", "module.js")).href}?standalone=${Date.now()}`);
                let handler = null;
                standaloneModule = createModule();
                await standaloneModule.start({
                    registerHttpRoute(_mount, fn) {
                        handler = fn;
                    },
                });
                assert.equal(typeof handler, "function");
                webServer.on("request", (req, res) => handler(req, res));

                // Verify dynamic CSP headers on port A authorize HTTP + WS to port B while keeping script-src 'self'
                const shellRes = await fetch(originA);
                assert.equal(shellRes.status, 200);
                const csp = shellRes.headers.get("content-security-policy") ?? "";
                assert.match(csp, /script-src 'self'/u);
                assert.ok(csp.includes(`connect-src 'self' ${originB} ${wsOriginB}`), `expected cross-origin connect-src in CSP: ${csp}`);
                assert.ok(csp.includes(`img-src 'self' ${originB} data: blob:`), `expected cross-origin img-src in CSP: ${csp}`);
                const shellHtml = await shellRes.text();
                assert.ok(shellHtml.includes(`data-acp-url="${acpEndpoint}"`), "HTML stamps data-acp-url without inline script");

                // Seed model on starter workspace1#session1 via daemon port B
                const setup = createAgent(daemonBase, "session1");
                assert.equal((await setup.send({
                    workspace: "workspace1",
                    action: { kind: "session/set_config_option", configId: "model", value: "browser" },
                })).result.ok, true);
                setup.close();

                const browser = await launchBrowser(chromium);
                try {
                    const context = await browser.newContext();
                    const checkBrowser = browserDiagnostics(context);
                    try {
                        const page = await context.newPage();
                        page.setDefaultTimeout(10_000);
                        /** @type {string[]} */
                        const mermaidOrigins = [];
                        page.on("request", (req) => {
                            const u = new URL(req.url());
                            if (u.pathname === "/render/mermaid") mermaidOrigins.push(u.origin);
                        });

                        await page.goto(originA);
                        await page.waitForURL(`${originA}/~/workspace1#session1`);
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                        await page.waitForFunction(() => document.querySelector("#workspace-tabs")?.dataset.notifications === "connected");

                        const composer = page.getByRole("textbox", { name: "Message", exact: true });
                        await composer.fill("Lifecycle fixture: diagrams.");
                        await page.getByRole("button", { name: "Send", exact: true }).click();
                        const figure = page.locator('[data-message-role="assistant"] [data-diagram]:not([hidden])');
                        await figure.waitFor();
                        assert.equal(
                            await figure.locator("img").evaluate((img) => img.complete && img.naturalWidth > 0),
                            true,
                        );
                        assert.deepEqual(mermaidOrigins, [originA], "POST /render/mermaid stays same-origin on port A");

                        await page.getByRole("banner").getByRole("link", { name: "Search", exact: true }).click();
                        await page.waitForURL(`${originA}/search?workspace=workspace1&session=session1`);
                        await page.locator('main[data-connection="connected"]').waitFor();
                        const session1Card = page.locator('#search-workspaces a[data-session-link][aria-label="session1"]');
                        await session1Card.waitFor();
                        assert.equal(await session1Card.count(), 1);

                        await page.goto(`${originA}/settings/about?workspace=workspace1&session=session1`);
                        await page.waitForURL(`${originA}/settings/help?workspace=workspace1&session=session1#about`);
                        const aboutPanel = page.locator("#workspace-settings [data-about-section]");
                        await aboutPanel.waitFor({ state: "visible" });
                        await page.waitForFunction(() => /^\d+\.\d+\.\d+/u.test(document.querySelector('#workspace-settings [data-text="about-service-version"]')?.textContent ?? ""));
                        assert.match((await aboutPanel.locator('[data-text="about-service-version"]').textContent()) ?? "", /^\d+\.\d+\.\d+/u);

                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                } finally {
                    await browser.close();
                }
            });
        } finally {
            if (savedAcpUrl === undefined) delete process.env.PLURNK_ACP_URL;
            else process.env.PLURNK_ACP_URL = savedAcpUrl;
            standaloneModule?.stop?.();
            await standaloneModule?.close?.().catch(() => {});
            if (webServer) {
                webServer.closeAllConnections();
                await new Promise((resolve) => webServer.close(resolve));
            }
            await model.close();
        }
    });

    await t.test("{§web-oidc} {§web-diagram-content} {§web-directory-documents} {§web-workspace-files} end-to-end OIDC Authorization Code + PKCE S256 via data-oauth-client-id without metadata client_id, Accept: application/problem+json errors, Bearer Blob downloads, Mermaid admission, and independent browser Sign out", { timeout: 90_000 }, async () => {
        const model = await startModel();
        const idp = await startMockOidcIdp({ clientId: "web-client", autoApprove: false });
        const filesRoot = await mkdtemp(join(tmpdir(), "plurnk-web-oidc-files-"));
        try {
            await withDaemon({
                ...model.env,
                PLURNK_AUTH_ISSUER: idp.issuer,
                PLURNK_AUTH_CLIENT_ID: "web-client",
            }, async (base) => {
                // 1. Non-Mermaid 404 routes honor Accept: application/problem+json while preserving HTML error shells for browsers.
                const problem404 = await fetch(new URL("/missing-route", base), {
                    headers: { accept: "application/problem+json" },
                });
                assert.equal(problem404.status, 404);
                assert.equal(problem404.headers.get("content-type"), "application/problem+json; charset=utf-8");
                const problemBody = await problem404.json();
                assert.equal(problemBody.type, "https://problems.plurnk.xyz/web/route-not-found");
                assert.equal(problemBody.status, 404);

                const rootShellHtml = await (await fetch(base)).text();
                assert.ok(rootShellHtml.includes('data-oauth-client-id="web-client"'), "daemon projects PLURNK_AUTH_CLIENT_ID onto <html data-oauth-client-id>");

                const driverToken = idp.mintToken();
                const setup = createAgent(base, "session1", { Authorization: `Bearer ${driverToken}` });
                assert.equal((await setup.send({
                    workspace: "workspace1",
                    action: { kind: "session/set_config_option", configId: "model", value: "browser" },
                })).result.ok, true);
                assert.equal((await setup.send({
                    action: { kind: "workspace.create", name: "files-ws", projectRoot: filesRoot },
                })).result.ok, true);
                setup.close();
                const seedFiles = createAgent(base, "", { Authorization: `Bearer ${driverToken}` });
                assert.equal((await seedFiles.send({
                    workspace: "files-ws",
                    action: {
                        kind: "workspace.files.write",
                        path: "notes.txt",
                        content: "Authenticated Blob download payload.\n",
                        createOnly: true,
                    },
                })).result.ok, true);
                seedFiles.close();

                const browser = await launchBrowser(chromium);
                try {
                    const context = await browser.newContext();
                    const other = await browser.newContext();
                    const checkBrowser = browserDiagnostics(context);
                    const checkOther = browserDiagnostics(other);
                    try {
                        // Browser 1: GET / -> 401 -> OIDC PKCE S256 redirect -> IdP Continue -> /auth/callback -> /~/workspace1#session1
                        const page = await context.newPage();
                        page.setDefaultTimeout(10_000);
                        await page.goto(base);
                        await page.waitForURL((url) => new URL(url).origin === idp.issuer && new URL(url).pathname === "/authorize");
                        const authUrl = new URL(page.url());
                        assert.equal(authUrl.searchParams.get("client_id"), "web-client");
                        assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
                        assert.equal(authUrl.searchParams.get("redirect_uri"), new URL("/auth/callback", base).href);

                        await page.getByRole("button", { name: "Continue", exact: true }).click();
                        await page.waitForURL(`${new URL("/~/workspace1", base).href}#session1`);
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                            Object.assign(networkFailure("/acp"), { optional: true }),
                        ]);

                        const storageSnapshot = await page.evaluate(() => ({
                            localKeys: Object.keys(localStorage),
                            sessionKeys: Object.keys(sessionStorage),
                            grant: JSON.parse(localStorage.getItem("plurnk_oidc_grant") ?? "null"),
                        }));
                        assert.deepEqual(storageSnapshot.localKeys, ["plurnk_oidc_grant"]);
                        assert.deepEqual(storageSnapshot.sessionKeys, [], "ephemeral plurnk_oidc_pkce cleared after /auth/callback");
                        assert.equal(storageSnapshot.grant?.clientId, "web-client");
                        assert.equal(storageSnapshot.grant?.issuer, idp.issuer);

                        // Live prompt with Mermaid diagram rendering authenticated via Bearer JWT
                        const composer = page.getByRole("textbox", { name: "Message", exact: true });
                        await composer.fill("Lifecycle fixture: diagrams.");
                        await page.getByRole("button", { name: "Send", exact: true }).click();
                        const figure = page.locator('[data-message-role="assistant"] [data-diagram]:not([hidden])');
                        await figure.waitFor();
                        assert.equal(await figure.locator("img").evaluate((img) => img.complete && img.naturalWidth > 0), true);

                        // Browser 1 navigates to /files/files-ws and downloads notes.txt via Authorization: Bearer Blob URL (zero ?access_token=).
                        /** @type {Array<{ url: string, auth: string | undefined }>} */
                        const authedFileDownloads = [];
                        const recordFileReq = (/** @type {import("playwright").Request} */ req) => {
                            if (req.url().includes("/files?") && req.url().includes("download=1")) {
                                authedFileDownloads.push({ url: req.url(), auth: req.headers().authorization });
                            }
                        };
                        page.on("request", recordFileReq);
                        try {
                            await page.goto(new URL("/files/files-ws", base).href);
                            const notesDl = page.locator('li[data-file-path="notes.txt"] a[data-file-download]');
                            await notesDl.waitFor({ state: "visible" });
                            assert.equal((await notesDl.getAttribute("href") ?? "").includes("access_token"), false);
                            const [dl] = await Promise.all([
                                page.waitForEvent("download"),
                                notesDl.click(),
                            ]);
                            assert.equal(dl.suggestedFilename(), "notes.txt");
                            const dlStream = await dl.createReadStream();
                            const dlBody = Buffer.concat(await Array.fromAsync(dlStream)).toString("utf8");
                            assert.equal(dlBody, "Authenticated Blob download payload.\n");
                            assert.equal(authedFileDownloads.length, 1);
                            assert.equal(authedFileDownloads[0].url.includes("access_token"), false);
                            assert.match(authedFileDownloads[0].auth ?? "", /^Bearer\s+\S+$/u);
                        } finally {
                            page.off("request", recordFileReq);
                        }

                        // Browser 2 signs into /search independently against pure RFC 9728 metadata (with client_id stripped from /.well-known/oauth-protected-resource),
                        // proving <html data-oauth-client-id="web-client"> alone satisfies PKCE S256 discovery.
                        const second = await other.newPage();
                        second.setDefaultTimeout(10_000);
                        let strippedProtectedResource = 0;
                        await second.route("**/oauth-protected-resource", async (route) => {
                            const upstream = await route.fetch();
                            const json = await upstream.json();
                            delete json.client_id;
                            strippedProtectedResource += 1;
                            await route.fulfill({
                                status: upstream.status(),
                                headers: { ...upstream.headers(), "content-type": "application/json" },
                                body: JSON.stringify(json),
                            });
                        });
                        await second.goto(new URL("/search", base).href);
                        await second.waitForURL((url) => new URL(url).origin === idp.issuer && new URL(url).pathname === "/authorize");
                        assert.equal(strippedProtectedResource, 1);
                        assert.equal(new URL(second.url()).searchParams.get("client_id"), "web-client");
                        await second.getByRole("button", { name: "Continue", exact: true }).click();
                        await second.waitForURL(new URL("/search", base).href);
                        await second.locator('main[data-connection="connected"]').waitFor();
                        checkOther([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                        ]);

                        // Browser 1 clicks header Sign out -> clears plurnk_oidc_grant and redirects to IdP; Browser 2 remains signed in
                        const signOutBtn = page.getByRole("banner").getByRole("button", { name: "Sign out", exact: true });
                        assert.equal(await signOutBtn.isVisible(), true);
                        await signOutBtn.click();
                        await page.waitForURL((url) => new URL(url).origin === idp.issuer && new URL(url).pathname === "/authorize");
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                        ]);

                        await second.reload();
                        await second.locator('main[data-connection="connected"]').waitFor();
                        assert.equal(new URL(second.url()).pathname, "/search", "independent browser context retains its own OIDC grant");

                        checkBrowser();
                        checkOther();
                    } finally {
                        await context.close();
                        await other.close();
                    }
                } finally {
                    await browser.close();
                }
            });
        } finally {
            await Promise.allSettled([model.close(), idp.close(), rm(filesRoot, { recursive: true, force: true })]);
        }
    });
}
