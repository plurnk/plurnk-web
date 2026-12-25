import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import browserDiagnostics from "../browser-diagnostics.js";
import createDaemonTestAgent from "../daemon-action.js";
import { getDaemonHarness } from "../daemon-fixture.js";
import { engines } from "../engines.js";
import startMockOidcIdp from "../mock-oidc-idp.js";
import startModel from "../model-fixture.js";

test("{§web-workspace-settings} Service tab, storage quota, workspace delete, multi-scope Environment cascade, and Help/About on the daemon across engines", { timeout: 240_000 }, async (t) => {
    const { withDaemon, workDir } = await getDaemonHarness();
    const model = await startModel();
    const idp = await startMockOidcIdp({ autoApprove: true });
    t.after(async () => {
        await Promise.allSettled([model.close(), idp.close()]);
    });

    await withDaemon({
        ...model.env,
        ...idp.env,
        PLURNK_MODELS_RETRY_MAX: "4",
        PLURNK_SERVICE_WAIT_SEC: "450",
        OPENAI_BASE_URL: "https://gateway.openai.example/v1",
        PLURNK_SERVICE_STORAGE_QUOTA_BYTES: String(20 * 1024 * 1024),
        PLURNK_SERVICE_STORAGE_QUOTA_SCOPE: "all",
        PLURNK_SERVICE_STORAGE_PRESSURE: "50%",
    }, async (base) => {
        const bearerToken = idp.mintToken({ ttlSec: 3600 });
        const headers = { Authorization: `Bearer ${bearerToken}` };

        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                // Reset mutable service config between engines so each engine observes clean service state.
                {
                    const cleaner = createDaemonTestAgent({ url: new URL("/acp", base).href, headers });
                    await cleaner.send({ action: { kind: "service.config.unset", params: { key: "PLURNK_SERVICE_MAX_TURNS" } } }).catch(() => {});
                    await cleaner.send({ action: { kind: "service.env.remove", params: { alias: "SVC_DEFAULT_TZ" } } }).catch(() => {});
                    const listed = await cleaner.send({ action: { kind: "workspace.list", includeArchived: true } });
                    for (const ws of listed.result?.result?.workspaces ?? []) {
                        await cleaner.send({ action: { kind: "workspace.delete", workspaceId: ws.id } }).catch(() => {});
                    }
                    cleaner.close();
                }

                const wsConv = `conv-${engine.name()}`;
                const wsSandbox = `sandbox-${engine.name()}`;
                const wsRetired = `retired-${engine.name()}`;
                const convRoot = join(workDir, `proj-${engine.name()}`);
                {
                    const { mkdir } = await import("node:fs/promises");
                    await mkdir(convRoot, { recursive: true });
                    // Write 11 MiB file inside convRoot so real storage status enters Low space ("pressure" >= 50% of 20 MiB)!
                    await writeFile(join(convRoot, "dataset.bin"), Buffer.alloc(11 * 1024 * 1024, 0x61));
                }

                const setup = createDaemonTestAgent({ url: new URL("/acp", base).href, headers });
                try {
                    const c1 = await setup.send({ action: { kind: "workspace.create", name: wsConv, projectRoot: convRoot } });
                    assert.equal(c1.result.ok, true, JSON.stringify(c1.result));
                    const convId = c1.result.result.workspaceId;

                    // Trigger file indexing so storage breakdown measures convRoot's 1.2 MiB file.
                    await setup.send({ action: { kind: "workspace.files.list", workspaceId: convId, params: {} } });

                    const c2 = await setup.send({ action: { kind: "workspace.create", name: wsSandbox, projectRoot: null } });
                    assert.equal(c2.result.ok, true);

                    const c3 = await setup.send({ action: { kind: "workspace.create", name: wsRetired, projectRoot: null } });
                    assert.equal(c3.result.ok, true);
                    await setup.send({ action: { kind: "workspace.archive", workspaceId: c3.result.result.workspaceId, params: { archived: true } } });

                    // Seed sessions #user, #ops (fork), and archived #old-sess in wsConv, plus masked env tokens.
                    setup.sessionId = "user";
                    await setup.send({ workspace: wsConv, action: { kind: "session/new" } });
                    setup.sessionId = `${convId}#user`;
                    await setup.send({ action: { kind: "session/fork", name: "ops" } });
                    setup.sessionId = "old-sess";
                    await setup.send({ workspace: wsConv, action: { kind: "session/new" } });
                    setup.sessionId = `${convId}#old-sess`;
                    await setup.send({ action: { kind: "session/archive" } });

                    setup.sessionId = null;
                    await setup.send({
                        workspace: wsConv,
                        action: { kind: "workspace.env.replace", params: { alias: "WS_TOKEN", value: "ws-secret-value" } },
                    });
                    setup.sessionId = `${convId}#user`;
                    await setup.send({
                        workspace: wsConv,
                        action: { kind: "session.env.replace", params: { alias: "SESS_TOKEN", value: "sess-secret-value" } },
                    });
                } finally {
                    setup.close();
                }

                const browser = await engine.launch();
                try {
                    const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const acpOrigin = new URL(base).origin;
                    await context.addInitScript(({ origin, issuer, clientId, token }) => {
                        if (location.protocol === "about:") return;
                        localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                            acpOrigin: origin,
                            issuer,
                            clientId,
                            tokenEndpoint: `${issuer}/token`,
                            accessToken: token,
                        }));
                    }, { origin: acpOrigin, issuer: idp.issuer, clientId: idp.clientId, token: bearerToken });

                    const page = await context.newPage();
                    /** @type {string[]} */
                    const recordedActionKinds = [];
                    page.on("request", (req) => {
                        if (new URL(req.url()).pathname === "/acp" && req.method() === "POST") {
                            try {
                                const rpc = req.postDataJSON();
                                assert.notEqual(rpc?.method, "session/resume", "/settings/ must never call session/resume");
                                if (rpc?.method === "_plurnk/action" && typeof rpc.params?.kind === "string") {
                                    recordedActionKinds.push(rpc.params.kind);
                                }
                            } catch { /* ignore */ }
                        }
                    });

                    try {
                        // 1. Service tab (/settings/service): nav layout, zero <dialog> modals, real Low space storage badge, Active/Archived filter, Unarchive/Archive, and Delete confirm!
                        await page.goto(new URL("/settings/service", base).href);
                        const settingsArticle = page.locator("#workspace-settings");
                        await settingsArticle.waitFor({ state: "visible" });
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 2,
                        );
                        assert.equal(await page.locator("#workspace-settings dialog").count(), 0, "settings tabs mount zero stacked <dialog> modals");
                        assert.equal(await settingsArticle.locator('[data-settings-panel="service"] dl').count(), 0);
                        assert.equal(await page.locator('header [data-scope-segment="session"]').isVisible(), false);
                        assert.equal(await page.locator('header [data-scope-link="workspace"]').isVisible(), false);
                        assert.deepEqual(
                            await settingsArticle.locator("[data-service-subnav] a[data-settings-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-settings-section"))),
                            ["service", "models", "personas", "skills", "mcp", "env", "help"],
                        );

                        await page.setViewportSize({ width: 1280, height: 740 });
                        const selectAlign = await page.evaluate(() => {
                            const wsSelect = document.querySelector("header select[data-scope-workspace-select]");
                            return wsSelect ? getComputedStyle(wsSelect).textAlign : "";
                        });
                        assert.equal(selectAlign === "start" || selectAlign === "left", true, "scope select text is start-aligned, never centered");
                        await page.setViewportSize({ width: 320, height: 740 });

                        const svcPanel = settingsArticle.locator('[data-settings-panel="service"]');
                        const storageCard = svcPanel.locator("[data-service-storage]");
                        await storageCard.waitFor({ state: "visible" });
                        assert.equal(await storageCard.locator('[data-text="storage-state"]').textContent(), "Low space");
                        assert.match(await storageCard.locator('[data-text="storage-usage"]').textContent() ?? "", /MiB \/ 20\.0 MiB/u);
                        const headerStorageBadge = page.locator("header [data-storage-indicator] > a");
                        await headerStorageBadge.waitFor({ state: "visible" });
                        assert.equal(await headerStorageBadge.getAttribute("data-badge"), "warn");
                        assert.equal(await headerStorageBadge.getAttribute("href"), "/settings/service");
                        assert.equal(await storageCard.locator("[data-storage-reclaim]").count(), 0);
                        const svcOrderOk = await svcPanel.evaluate((panel) => {
                            const wsRows = panel.querySelector("[data-workspaces-rows]");
                            const storage = panel.querySelector("[data-service-storage]");
                            const exp = panel.querySelector("[data-service-export]");
                            return Boolean(
                                wsRows && storage && exp
                                && (wsRows.compareDocumentPosition(storage) & Node.DOCUMENT_POSITION_FOLLOWING)
                                && (storage.compareDocumentPosition(exp) & Node.DOCUMENT_POSITION_FOLLOWING),
                            );
                        });
                        assert.equal(svcOrderOk, true, "Service panel orders Workspaces -> Storage -> Export");

                        const serviceExportCard = svcPanel.locator("[data-service-export]");
                        await serviceExportCard.waitFor({ state: "visible" });
                        assert.match(await serviceExportCard.locator("[data-export-notice]").textContent() ?? "", /unredacted prompts and outputs/u);
                        const [dbDownload] = await Promise.all([
                            page.waitForEvent("download"),
                            serviceExportCard.locator('[data-export-service="sqlite"]').click(),
                        ]);
                        assert.match(dbDownload.suggestedFilename(), /^plurnk-.*\.db$/u);
                        const dbPath = await dbDownload.path();
                        assert.ok(dbPath, "downloaded sqlite snapshot path exists");
                        const dbBytes = await readFile(dbPath);
                        assert.equal(dbBytes.subarray(0, 15).toString("utf8"), "SQLite format 3");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && /Downloaded plurnk-.*\.db/u.test(document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? ""),
                        );

                        // Workspaces Active/Archived filter, row Unarchive/Archive, and row Delete confirmation
                        const wsStateSelect = svcPanel.locator('[data-collection-filter-form] select[name="state"]');
                        await wsStateSelect.selectOption("archived");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 1,
                        );
                        assert.match(await svcPanel.locator("[data-workspaces-rows] > li").first().textContent() ?? "", new RegExp(wsRetired, "u"));
                        await svcPanel.locator("[data-workspaces-rows] > li").first().getByRole("button", { name: "Unarchive", exact: true }).click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 0,
                        );
                        await wsStateSelect.selectOption("active");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 3,
                        );
                        await svcPanel.locator("[data-workspaces-rows] > li", { hasText: wsRetired }).getByRole("button", { name: "Archive", exact: true }).click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 2,
                        );

                        await wsStateSelect.selectOption("archived");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 1,
                        );
                        page.once("dialog", (dialog) => { void dialog.dismiss(); });
                        await svcPanel.locator("[data-workspaces-rows] > li", { hasText: wsRetired }).getByRole("button", { name: "Delete", exact: true }).click();
                        assert.equal(await svcPanel.locator("[data-workspaces-rows] > li", { hasText: wsRetired }).count(), 1, "dismissing confirm keeps workspace");
                        let deletePrompt = "";
                        page.once("dialog", (dialog) => {
                            deletePrompt = dialog.message();
                            void dialog.accept();
                        });
                        await svcPanel.locator("[data-workspaces-rows] > li", { hasText: wsRetired }).getByRole("button", { name: "Delete", exact: true }).click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 0,
                        );
                        assert.match(deletePrompt, new RegExp(`Delete workspace '${wsRetired}' permanently\\?`, "u"));
                        assert.match(await settingsArticle.locator('[data-text="ws-settings-message"]').textContent() ?? "", new RegExp(`Deleted ${wsRetired}`, "u"));
                        await wsStateSelect.selectOption("active");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-workspaces-rows] > li").length === 2,
                        );

                        // 2. Service › Environment (/settings/env): host-locked PLURNK_PORT hidden until Show read-only + inline override on PLURNK_SERVICE_MAX_TURNS
                        await settingsArticle.locator('[data-service-subnav] a[data-settings-section="env"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).search === "");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelector('#workspace-settings li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]') !== null,
                        );
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_PORT"]').count(), 0);
                        const svcShowReadOnly = settingsArticle.locator("input[data-env-show-readonly]");
                        await svcShowReadOnly.check();
                        await settingsArticle.locator('li[data-env-alias="PLURNK_PORT"]').waitFor({ state: "visible" });
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_PORT"]').getAttribute("data-env-readonly"), "true");
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_PORT"] [data-text="env-status"]').textContent(), "locked (host)");
                        await svcShowReadOnly.uncheck();
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_PORT"]').count(), 0);

                        const svcMaxTurnsRow = settingsArticle.locator('li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]');
                        await svcMaxTurnsRow.locator("[data-env-override]").click();
                        await svcMaxTurnsRow.locator("input[data-env-inline-input]").fill("25");
                        await svcMaxTurnsRow.locator("[data-env-inline-save]").click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("PLURNK_SERVICE_MAX_TURNS: 25"));

                        // 3. Workspace › Environment (/settings/env?workspace=...): inherited Service group, Show read-only, override & reset, masked WS_TOKEN, discovery prefill, upward Service travel
                        await page.locator("header select[data-scope-workspace-select]").selectOption(wsConv);
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).searchParams.get("workspace") === wsConv);
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await settingsArticle.locator('section[data-env-scope-group="service"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"] [data-text="env-value"]').textContent(), "25");
                        assert.equal(await settingsArticle.locator('li[data-env-alias="OPENAI_BASE_URL"]').getAttribute("data-env-readonly"), "false");
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_SERVICE_WAIT_SEC"]').count(), 0);
                        await settingsArticle.locator("input[data-env-show-readonly]").check();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelector('#workspace-settings li[data-env-alias="PLURNK_SERVICE_WAIT_SEC"]') !== null,
                        );
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_SERVICE_WAIT_SEC"]').getAttribute("data-env-readonly"), "true");
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_SERVICE_WAIT_SEC"] [data-text="env-status"]').textContent(), "inherited (host · service-only)");
                        assert.equal(await settingsArticle.locator('li[data-env-alias="PLURNK_MODELS_RETRY_MAX"] [data-text="env-status"]').textContent(), "locked (host)");
                        await settingsArticle.locator("input[data-env-show-readonly]").uncheck();

                        const wsProposalsRow = settingsArticle.locator('li[data-env-alias="PLURNK_SERVICE_PROPOSALS"]');
                        await wsProposalsRow.locator("[data-env-override]").click();
                        await wsProposalsRow.locator("select[data-env-inline-select]").selectOption("accept");
                        await wsProposalsRow.locator("[data-env-inline-save]").click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("PLURNK_SERVICE_PROPOSALS: accept"));
                        await wsProposalsRow.locator("[data-env-reset]").click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("PLURNK_SERVICE_PROPOSALS  reset"));

                        const envSection = settingsArticle.locator('[data-settings-panel="env"]');
                        assert.equal(await page.locator('header [data-scope-link="session"]').isVisible(), false);
                        assert.doesNotMatch(await envSection.textContent() ?? "", /ws-secret-value/u);
                        const envDisclosure = envSection.locator('details[data-family-disclosure="env"]');
                        await envDisclosure.locator("> summary").click();
                        assert.equal(await envDisclosure.locator('input[name="secret"][data-env-set-secret]').count(), 1);
                        assert.equal(await envDisclosure.locator("[data-family-discover-form]").count(), 0);
                        assert.equal(await envDisclosure.locator("form[data-env-set-form]").isVisible(), true);

                        await page.locator('header [data-scope-link="service"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).search === "");
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"]')?.getAttribute("data-panel-scope") === "service" && document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.deepEqual(
                            await settingsArticle.locator("[data-service-subnav] a[data-settings-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-settings-section"))),
                            ["service", "models", "personas", "skills", "mcp", "env", "help"],
                        );
                        await envDisclosure.locator("> summary").click();
                        await envDisclosure.locator('[data-env-set-form] input[name="alias"]').fill("SVC_DEFAULT_TZ");
                        await envDisclosure.locator('[data-env-set-form] input[name="value"]').fill("UTC");
                        await envDisclosure.locator('[data-env-set-form] button[type="submit"]').click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="SVC_DEFAULT_TZ"]') !== null,
                        );

                        // 4. Workspace entity tab (/settings/workspaces): 9 sub-tabs, archived sessions filter & row Unarchive
                        await page.locator("header select[data-scope-workspace-select]").selectOption(wsConv);
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).searchParams.get("workspace") === wsConv);
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        await settingsArticle.locator('[data-service-subnav] a[data-settings-section="workspaces"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null && document.querySelectorAll("#workspace-settings [data-sessions-rows] > li").length === 2);
                        assert.deepEqual(
                            await settingsArticle.locator("[data-service-subnav] a[data-settings-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-settings-section"))),
                            ["workspaces", "actors", "models", "personas", "skills", "mcp", "env", "schedule", "members"],
                        );
                        const wsPanel = settingsArticle.locator('[data-settings-panel="workspaces"]');
                        const wsExportBox = wsPanel.locator("[data-workspace-export]");
                        await wsExportBox.waitFor({ state: "visible" });
                        assert.match(await wsExportBox.locator("[data-export-notice]").textContent() ?? "", /unredacted prompts and outputs/u);
                        const [wsDigestDownload] = await Promise.all([
                            page.waitForEvent("download"),
                            wsExportBox.locator('[data-export-workspace="digest-tar"]').click(),
                        ]);
                        assert.match(wsDigestDownload.suggestedFilename(), /^plurnk-share-.*\.tar\.gz$/u);
                        const wsDigestPath = await wsDigestDownload.path();
                        assert.ok(wsDigestPath, "downloaded workspace digest archive path exists");
                        const wsDigestBytes = await readFile(wsDigestPath);
                        assert.equal(wsDigestBytes[0], 0x1f);
                        assert.equal(wsDigestBytes[1], 0x8b);
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && /Downloaded plurnk-share-.*\.tar\.gz/u.test(document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? ""),
                        );
                        const sessStateSelect = wsPanel.locator('[data-collection-filter-form] select[name="state"]');
                        await sessStateSelect.selectOption("archived");
                        await page.waitForFunction(() => document.querySelectorAll("#workspace-settings [data-sessions-rows] > li").length === 1);
                        assert.match(await wsPanel.locator("[data-sessions-rows] > li").first().textContent() ?? "", /\bold-sess\b/u);
                        await wsPanel.locator("[data-sessions-rows] > li").first().getByRole("button", { name: "Unarchive", exact: true }).click();
                        await page.waitForFunction(() => document.querySelectorAll("#workspace-settings [data-sessions-rows] > li").length === 0);
                        await sessStateSelect.selectOption("active");
                        await page.waitForFunction(() => document.querySelectorAll("#workspace-settings [data-sessions-rows] > li").length === 3);

                        // 5. Session › Environment (/settings/env?workspace=...&session=user): lazy read-only fetch, layout geometry, faded opacity, zero extra RPCs on uncheck
                        await settingsArticle.getByRole("link", { name: "Environment", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).searchParams.get("workspace") === wsConv);
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const beforeSessEnvIdx = recordedActionKinds.length;
                        await page.locator("header select[data-scope-session-select]").selectOption("user");
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).searchParams.get("session") === "user");
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="SESS_TOKEN"]') !== null,
                        );
                        const sessEnvKinds = recordedActionKinds.slice(beforeSessEnvIdx);
                        assert.equal(sessEnvKinds.includes("service.config.list"), false);
                        assert.equal(sessEnvKinds.includes("workspace.config.list"), false);
                        assert.doesNotMatch(await envSection.textContent() ?? "", /ws-secret-value|sess-secret-value/u);
                        assert.equal(await envSection.locator('li[data-env-alias="WS_TOKEN"] [data-env-unset]').isVisible(), false);
                        assert.equal(await envSection.locator('li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]').count(), 0);

                        await page.setViewportSize({ width: 1280, height: 800 });
                        const scopeBarMetrics = await page.evaluate(() => {
                            const bar = document.querySelector("header [data-service-scope-bar]")?.getBoundingClientRect();
                            const wsSel = document.querySelector("header select[data-scope-workspace-select]")?.getBoundingClientRect();
                            const sessSel = document.querySelector("header select[data-scope-session-select]")?.getBoundingClientRect();
                            return {
                                barHeight: bar?.height ?? 999,
                                wsSelectWidth: wsSel?.width ?? 999,
                                sessSelectWidth: sessSel?.width ?? 999,
                            };
                        });
                        assert.ok(scopeBarMetrics.barHeight < 64);
                        assert.ok(scopeBarMetrics.wsSelectWidth <= 44 && scopeBarMetrics.sessSelectWidth <= 44);
                        const sessProposalsRow = envSection.locator('li[data-env-alias="PLURNK_SERVICE_PROPOSALS"]');
                        await sessProposalsRow.locator("[data-env-override]").click();
                        const inlineEditMetrics = await sessProposalsRow.evaluate((li) => {
                            const save = li.querySelector("[data-env-inline-save]")?.getBoundingClientRect();
                            const cancel = li.querySelector("[data-env-inline-cancel]")?.getBoundingClientRect();
                            const listWrap = li.closest("ul[data-entity-list]")?.getBoundingClientRect();
                            return {
                                saveVisible: Boolean(save && save.width > 0 && save.right <= window.innerWidth),
                                cancelVisible: Boolean(cancel && cancel.width > 0 && cancel.right <= window.innerWidth),
                                fitsListWrap: Boolean(cancel && listWrap && cancel.right <= listWrap.right + 2),
                            };
                        });
                        assert.equal(inlineEditMetrics.saveVisible, true);
                        assert.equal(inlineEditMetrics.cancelVisible, true);
                        assert.equal(inlineEditMetrics.fitsListWrap, true);
                        await sessProposalsRow.locator("select[data-env-inline-select]").selectOption("accept");
                        await sessProposalsRow.locator("[data-env-inline-save]").click();
                        await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("PLURNK_SERVICE_PROPOSALS: accept"));

                        await page.setViewportSize({ width: 390, height: 844 });
                        const mobileScopeLinkWidth = await page.evaluate(() =>
                            document.querySelector('header [data-scope-link="workspace"]')?.getBoundingClientRect().width ?? 0);
                        assert.ok(mobileScopeLinkWidth >= 80, `Mobile workspace breadcrumb pill stays readable (width=${mobileScopeLinkWidth})`);
                        await page.setViewportSize({ width: 1280, height: 800 });

                        await envSection.locator("input[data-env-show-readonly]").check();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]') !== null,
                        );
                        const readOnlyRow = envSection.locator('li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]');
                        assert.equal(await readOnlyRow.getAttribute("data-env-readonly"), "true");
                        assert.equal(await readOnlyRow.locator("[data-env-override]").isVisible(), false);
                        assert.equal(await readOnlyRow.locator('[data-text="env-status"]').textContent(), "inherited (service · workspace-only)");
                        const readOnlyOpacity = await readOnlyRow.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity));
                        assert.ok(readOnlyOpacity < 0.8 && readOnlyOpacity > 0.3);
                        assert.equal(await envSection.locator('li[data-env-alias="OPENAI_BASE_URL"] [data-text="env-status"]').textContent(), "inherited (host · workspace-only)");
                        assert.equal(await envSection.locator('li[data-env-alias="PLURNK_SERVICE_WAIT_SEC"] [data-text="env-status"]').textContent(), "inherited (host · service-only)");
                        assert.equal(await envSection.locator('li[data-env-alias="PLURNK_MODELS_RETRY_MAX"] [data-text="env-status"]').textContent(), "locked (host)");
                        assert.equal(await envSection.locator('li[data-env-alias="PLURNK_PORT"] [data-text="env-status"]').textContent(), "locked (host)");
                        const beforeUncheckIdx = recordedActionKinds.length;
                        await envSection.locator("input[data-env-show-readonly]").uncheck();
                        assert.equal(await envSection.locator('li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]').count(), 0);
                        assert.equal(recordedActionKinds.length, beforeUncheckIdx, "Unchecking Show read-only re-renders locally without extra RPCs");

                        // 6. Help & About (/settings/help and /settings/about -> 303 /settings/help#about)
                        await page.locator('header [data-scope-link="service"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && !new URL(url).searchParams.has("workspace"));
                        await settingsArticle.getByRole("link", { name: "Help", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/help");
                        assert.equal(await page.locator("header [data-service-scope-bar]").getAttribute("data-active-scope"), "service");
                        assert.equal(await settingsArticle.locator('[data-service-subnav] a[data-settings-section="help"]').getAttribute("aria-current"), "page");
                        const helpPanel = settingsArticle.locator('[data-settings-panel="help"]');
                        await helpPanel.locator('dl[aria-label="Keyboard shortcuts"]').waitFor({ state: "visible" });
                        const helpFilter = helpPanel.getByRole("searchbox", { name: "Filter commands", exact: true });
                        await helpFilter.fill("rewind");
                        assert.deepEqual(
                            await helpPanel.locator("[data-command-name]:not([hidden])").evaluateAll((els) => els.map((el) => el.getAttribute("data-command-name"))),
                            ["rewind"],
                        );
                        const aboutPanel = settingsArticle.locator("[data-about-section]");
                        await aboutPanel.waitFor({ state: "visible" });
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && /^\d+\.\d+\.\d+/u.test(document.querySelector('#workspace-settings [data-text="about-service-version"]')?.textContent ?? ""),
                        );
                        assert.equal(await aboutPanel.locator("[data-about-service-term]").isVisible(), true);
                        assert.match(await aboutPanel.locator('[data-text="about-web-version"]').textContent() ?? "", /^\d+\.\d+\.\d+$/u);
                        assert.equal(await aboutPanel.locator('a[href="https://github.com/plurnk/plurnk/issues"]').count(), 1);
                        await page.goto(new URL(`/settings/about?workspace=${encodeURIComponent(wsConv)}`, base).href);
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/help" && new URL(url).hash === "#about");
                        await aboutPanel.waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

                        checkBrowser();
                    } finally {
                        await context.close();
                    }
                } finally {
                    await browser.close();
                }
            });
        }
    });
});
