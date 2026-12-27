import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { directoryPath } from "../src/directory-addresses.js";
import browserDiagnostics from "./browser-diagnostics.js";
import createDaemonTestAgent from "./daemon-action.js";
import { launchBrowser } from "./engines.js";
import verifyPageShell from "./page-shell.js";
import { acquireSharedDaemon, onAcpSent } from "./session-input.js";

/**
 * @param {string} base
 * @param {string} [sessionId]
 */
function createAgent(base, sessionId) {
    return createDaemonTestAgent({ url: new URL("/acp", base).href, ...(sessionId ? { sessionId } : {}), headers: {} });
}

// {§web-workspace-settings} End-to-end verification of workspace and session settings against a real packed daemon on zero-session workspace and live Session pages.
export default async function verifyWorkspaceSettings({ t, withDaemon }) {
    await t.test("{§web-workspace-settings} zero-session workspace and live Session tabs manage MCP, schedules, personas, session policies, and masked env without session/resume or stacked modals", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        model.reset();
        const workspace = `ws-settings-${crypto.randomUUID()}`;

        // Create a zero-session workspace explicitly via workspace.create (without creating a session).
        const wsCreator = createAgent(base);
        const createdWs = await wsCreator.send({
            action: { kind: "workspace.create", params: { name: workspace } },
        });
        assert.equal(createdWs.result.ok, true, JSON.stringify(createdWs.result));
        wsCreator.close();

        const browser = await launchBrowser(chromium);
        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const checkBrowser = browserDiagnostics(context);
            const page = await context.newPage();
            page.setDefaultTimeout(10_000);

            /** @type {string[]} */
            const resumedSessions = [];
            onAcpSent(page, (body) => {
                if (body?.method === "session/resume") {
                    resumedSessions.push(String(body.params?.sessionId ?? ""));
                }
            });

            await page.goto(new URL(directoryPath({ kind: "workspace", workspace }), base).href);
            await page.locator("#workspace-empty").waitFor({ state: "visible" });
            assert.equal(await page.locator("#workspace-empty").count(), 1, "zero-session workspace renders #workspace-empty");

            // Clicking [ ⚙ ] navigates to /settings/workspaces on a zero-session workspace.
            await page.locator('header a[data-nav="settings"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
            const settingsArticle = page.locator("#workspace-settings");
            await settingsArticle.waitFor({ state: "visible" });
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await verifyPageShell(page, { title: `${workspace} · Workspace — Plurnk`, kind: "settings" });
            await page.setViewportSize({ width: 1280, height: 800 });

            // 1. Workspace entity tab is active; Service tab lists the workspace (hiding session segment and unselecting workspace); Models at Workspace scope sets workspace default without session/resume; MCP keeps invalid alias draft + inline Problem visible
            assert.equal(await page.locator('header [data-scope-link="workspace"]').getAttribute("aria-current"), "true");
            assert.equal(await settingsArticle.locator('[data-service-subnav] [data-settings-section="workspaces"]').getAttribute("aria-current"), "page");

            await page.locator('header [data-scope-link="service"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/service" && new URL(url).search === "");
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            assert.equal(await page.locator('header [data-scope-segment="session"]').isVisible(), false, "Service scope hides session segment");
            assert.equal(await page.locator('header [data-scope-link="workspace"]').isVisible(), false, "Service scope unselects workspace");
            assert.equal(await settingsArticle.locator("[data-workspaces-rows] > li", { hasText: workspace }).count(), 1);
            const liveStorageCard = settingsArticle.locator('[data-settings-panel="service"] [data-service-storage]');
            if (await liveStorageCard.isVisible()) {
                assert.match(await liveStorageCard.locator('[data-text="storage-usage"]').textContent(), /\b(?:B|KiB|MiB|GiB)\b/u);
                assert.equal(await liveStorageCard.locator("[data-storage-reclaim]").count(), 0);
            }
            await page.locator("header select[data-scope-workspace-select]").selectOption(workspace);
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

            await settingsArticle.getByRole("link", { name: "Models", exact: true }).click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/models");
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            const wsModelsForm = settingsArticle.locator("form[data-models-defaults-form]");
            await wsModelsForm.waitFor({ state: "visible" });
            await wsModelsForm.getByRole("combobox", { name: "Default child session model", exact: true }).fill("browser");
            await wsModelsForm.getByRole("button", { name: "Save workspace defaults", exact: true }).click();
            await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("Child model: browser"));
            await wsModelsForm.getByRole("button", { name: "Reset to inherited", exact: true }).click();
            await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("Reset child model"));

            await settingsArticle.getByRole("link", { name: "MCP", exact: true }).click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/mcp");
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            assert.equal(await settingsArticle.getByRole("link", { name: "MCP", exact: true }).getAttribute("aria-current"), "page");
            const mcpPanel = settingsArticle.locator('[data-settings-panel="mcp"]');
            const mcpDisclosure = mcpPanel.locator('details[data-family-disclosure="mcp"]');
            assert.equal(await mcpPanel.isVisible(), true);
            await mcpDisclosure.locator("> summary").click();
            assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
            await mcpDisclosure.getByRole("textbox", { name: "Server alias", exact: true }).fill("123-invalid");
            await mcpDisclosure.getByRole("textbox", { name: "Server command", exact: true }).fill("echo");
            await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
            await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("123-invalid"));
            assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "daemon Problem keeps MCP disclosure open");
            assert.equal(await mcpDisclosure.getByRole("textbox", { name: "Server command", exact: true }).inputValue(), "echo", "daemon Problem preserves MCP form draft");
            await mcpDisclosure.locator("> summary").click();
            assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

            // 2. Personas: add an inline persona (with display title & extension metadata) via inline disclosure on 0-session workspace, then verify Edit pre-fill round-trip
            await settingsArticle.getByRole("link", { name: "Personas", exact: true }).click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/personas");
            const personasPanel = settingsArticle.locator('[data-settings-panel="personas"]');
            const personasDisclosure = personasPanel.locator('details[data-family-disclosure="personas"]');
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await personasDisclosure.locator("> summary").click();
            await personasDisclosure.getByRole("textbox", { name: "Persona name", exact: true }).fill("reviewer");
            await personasDisclosure.getByRole("textbox", { name: "Persona display title", exact: true }).fill("Code Reviewer");
            await personasDisclosure.getByRole("textbox", { name: "Persona description", exact: true }).fill("Strict code reviewer");
            await personasDisclosure.getByRole("textbox", { name: "Persona instructions", exact: true }).fill("Verify all edge cases before done.");
            await personasDisclosure.getByRole("combobox", { name: "Persona default effort", exact: true }).selectOption("high");
            await personasDisclosure.locator("details[data-persona-metadata-disclosure] > summary").click();
            await personasDisclosure.getByRole("textbox", { name: "Extension metadata (JSON)", exact: true }).fill('{"emoji": "🔍", "tier": "strict"}');
            await personasDisclosure.getByRole("button", { name: "Save persona", exact: true }).click();
            await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="personas"] [data-family-rows] > li').length === 1);
            assert.equal(await personasDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false, "Save persona collapses disclosure");
            const reviewerRow = personasPanel.locator("[data-family-rows] > li").first();
            assert.match(await reviewerRow.textContent(), /reviewer[\s\S]*Code Reviewer — Strict code reviewer \[high, #meta\]/u);
            await reviewerRow.locator("details[data-entity-disclosure] > summary").click();
            assert.match(await reviewerRow.locator("pre[data-family-metadata-preview]").textContent(), /"emoji": "🔍"/u);
            await reviewerRow.getByRole("button", { name: "Edit", exact: true }).click();
            assert.equal(await personasDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "Edit persona opens disclosure");
            assert.equal(await personasDisclosure.getByRole("textbox", { name: "Persona display title", exact: true }).inputValue(), "Code Reviewer");
            assert.match(await personasDisclosure.getByRole("textbox", { name: "Extension metadata (JSON)", exact: true }).inputValue(), /"emoji": "🔍"/u);
            await personasDisclosure.locator("> summary").click();

            // 3. Environment: unified scope-grouped cascade (override PLURNK_SERVICE_MAX_TURNS inline + reset, set masked workspace variable via disclosure) on 0-session workspace
            await settingsArticle.getByRole("link", { name: "Environment", exact: true }).click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/env");
            const envPanel = settingsArticle.locator('[data-settings-panel="env"]');
            const envDisclosure = envPanel.locator('details[data-family-disclosure="env"]');
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            const maxTurnsRow = envPanel.locator('li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]');
            await maxTurnsRow.waitFor({ state: "visible" });
            await maxTurnsRow.locator("[data-env-override]").click();
            await maxTurnsRow.locator("input[data-env-inline-input]").fill("15");
            for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
                await maxTurnsRow.locator("input[data-env-inline-input]").dispatchEvent("keydown", { key: "Escape", ...flags });
            }
            assert.equal(await maxTurnsRow.locator("input[data-env-inline-input]").inputValue(), "15", "IME Escape does not cancel inline environment edit");
            await maxTurnsRow.locator("[data-env-inline-save]").click();
            await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("PLURNK_SERVICE_MAX_TURNS: 15"));
            assert.equal(await envPanel.locator('section[data-env-scope-group="workspace"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"] [data-text="env-value"]').textContent(), "15");
            await maxTurnsRow.locator("[data-env-reset]").click();
            await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("PLURNK_SERVICE_MAX_TURNS  reset"));

            await envDisclosure.locator("> summary").click();
            await envDisclosure.getByRole("textbox", { name: "Variable name", exact: true }).fill("WS_API_KEY");
            await envDisclosure.getByLabel("Variable value", { exact: true }).fill("ultra-secret-overview-token");
            await envDisclosure.getByRole("button", { name: "Set", exact: true }).click();
            await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="WS_API_KEY"]') !== null);
            assert.equal(await envDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false, "Set variable collapses disclosure");
            assert.equal(
                await envPanel.locator('section[data-env-scope-group="workspace"] li[data-env-alias="WS_API_KEY"]').count(),
                1,
            );
            assert.doesNotMatch(await envPanel.textContent(), /ultra-secret-overview-token/u);

            // Travel up to Service scope via containment bar on Environment: save a service default variable, then select workspace to verify Workspace inherits it in the Service group without exposing Unset
            await page.locator('header [data-scope-link="service"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).search === "");
            await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"]')?.getAttribute("data-panel-scope") === "service" && document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await envDisclosure.locator("> summary").click();
            await envDisclosure.getByRole("textbox", { name: "Variable name", exact: true }).fill("SVC_SHARED_REGION");
            await envDisclosure.getByLabel("Variable value", { exact: true }).fill("us-east-1");
            await envDisclosure.getByRole("button", { name: "Set", exact: true }).click();
            await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="SVC_SHARED_REGION"]') !== null);
            await page.locator("header select[data-scope-workspace-select]").selectOption(workspace);
            await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"]')?.getAttribute("data-panel-scope") === "workspace");
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="SVC_SHARED_REGION"]') !== null);
            assert.equal(
                await envPanel.locator('li[data-env-alias="SVC_SHARED_REGION"] [data-env-unset]').isVisible(),
                false,
                "Workspace scope hides Unset on inherited service env variable",
            );

            assert.equal(resumedSessions.length, 0, "0-session workspace mutations never attach or create a session");
            // Unfocused Escape on Settings navigates back to the return destination (/~/workspace).
            await page.locator("#workspace-settings").click({ position: { x: 4, y: 4 } });
            await page.keyboard.press("Escape");
            await page.locator("#workspace-empty").waitFor({ state: "visible" });

            // 4. Create session "session1", jump to /settings/personas from `/personas list`, select session1 in scope dropdown to bind persona, then override PLURNK_SERVICE_PROPOSALS in Session › Environment without session/resume!
            const setup = createAgent(base, "session1");
            const { result: modelRes } = await setup.send({
                workspace,
                action: { kind: "session/set_config_option", configId: "model", value: "browser" },
            });
            assert.equal(modelRes.ok, true);
            setup.close();

            await page.goto(new URL(directoryPath({ kind: "session", workspace, session: "session1" }), base).href);
            await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
            resumedSessions.length = 0;

            const composer = page.getByRole("textbox", { name: "Message", exact: true });
            await composer.fill("/personas list");
            await page.getByRole("button", { name: "Send", exact: true }).click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/personas" && new URL(url).searchParams.get("session") === null);

            await settingsArticle.waitFor({ state: "visible" });
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await page.locator("header select[data-scope-session-select]").selectOption("session1");
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            const sessionPersonaForm = settingsArticle.locator('[data-settings-panel="personas"] form[data-session-persona-form]');
            await sessionPersonaForm.waitFor({ state: "visible" });
            assert.equal(resumedSessions.length, 0, "Session › Personas hydrates via session/options without calling session/resume");
            await sessionPersonaForm.getByRole("combobox", { name: "Active session persona", exact: true }).selectOption("reviewer");
            await sessionPersonaForm.getByRole("button", { name: "Apply", exact: true }).click();
            await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("Persona: reviewer"));

            await settingsArticle.locator('[data-service-subnav] a[data-settings-section="env"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/env" && new URL(url).searchParams.get("session") === "session1");
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            assert.equal(resumedSessions.length, 0, "Session › Environment hydrates via session.config.list without calling session/resume");
            assert.equal(await settingsArticle.locator('[data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]').count(), 0, "Session › Environment hides read-only workspace keys by default");
            const proposalsRow = settingsArticle.locator('[data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_PROPOSALS"]');
            await proposalsRow.waitFor({ state: "visible" });
            await proposalsRow.locator("[data-env-override]").click();
            await proposalsRow.locator("select[data-env-inline-select]").selectOption("accept");
            await proposalsRow.locator("[data-env-inline-save]").click();
            await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("PLURNK_SERVICE_PROPOSALS: accept"));
            assert.equal(await settingsArticle.locator('[data-settings-panel="env"] section[data-env-scope-group="session"] li[data-env-alias="PLURNK_SERVICE_PROPOSALS"] [data-text="env-value"]').textContent(), "accept");
            await proposalsRow.locator("[data-env-reset]").click();
            await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("PLURNK_SERVICE_PROPOSALS  reset"));
            await settingsArticle.locator('[data-settings-panel="env"] input[data-env-show-readonly]').check();
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null && document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]') !== null);
            assert.equal(await settingsArticle.locator('[data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]').getAttribute("data-env-readonly"), "true");
            await settingsArticle.locator('[data-settings-panel="env"] input[data-env-show-readonly]').uncheck();

            // Schedule & Macro Control Panel (Workspace scope): clicking workspace badge travels up to Workspace › Environment (unselecting session), then Schedule!
            await page.locator('header [data-scope-link="workspace"]').click();
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await settingsArticle.locator('[data-service-subnav] a[data-settings-section="schedule"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/schedule");
            const schedulePanel = settingsArticle.locator('[data-settings-panel="schedule"]');
            const scheduleDisclosure = schedulePanel.locator('details[data-family-disclosure="schedule"]');
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await scheduleDisclosure.locator("> summary").click();
            await scheduleDisclosure.getByRole("combobox", { name: "Target session", exact: true }).fill("session1");
            await scheduleDisclosure.getByRole("textbox", { name: "Schedule name", exact: true }).fill("hourly-ping");
            await scheduleDisclosure.getByRole("combobox", { name: "Schedule timing", exact: true }).selectOption("repeating");
            await scheduleDisclosure.getByRole("combobox", { name: "Repeat frequency", exact: true }).selectOption("every-hours");
            await scheduleDisclosure.getByRole("textbox", { name: "Scheduled prompt", exact: true }).fill("Status check.");
            await scheduleDisclosure.getByRole("button", { name: "Save schedule", exact: true }).click();
            await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="schedule"] [data-family-rows] > li').length === 1);
            assert.equal(await scheduleDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false, "Save schedule collapses disclosure");

            // Author a reusable manual 2-step macro (plurnk.edit -> plurnk.sh), run it now, and inspect live per-step receipts!
            await scheduleDisclosure.locator("> summary").click();
            await scheduleDisclosure.getByRole("textbox", { name: "Schedule name", exact: true }).fill("smoke-macro");
            await scheduleDisclosure.getByRole("combobox", { name: "Schedule kind", exact: true }).selectOption("run");
            await scheduleDisclosure.getByRole("combobox", { name: "Schedule timing", exact: true }).selectOption("manual");
            const step1 = scheduleDisclosure.locator("[data-schedule-step]").nth(0);
            await step1.getByRole("combobox", { name: "Step tool", exact: true }).click();
            await step1.locator('[data-schedule-combobox="tool"] [data-combobox-option="edit"]').click();
            await step1.getByLabel("path argument", { exact: true }).fill("workspace:///macro-check.txt");
            await step1.getByLabel("text argument", { exact: true }).fill("hello-from-web-macro");
            await scheduleDisclosure.getByRole("button", { name: "+ Add step", exact: true }).click();
            const step2 = scheduleDisclosure.locator("[data-schedule-step]").nth(1);
            await step2.getByRole("combobox", { name: "Step tool", exact: true }).click();
            await step2.locator('[data-schedule-combobox="tool"] [data-combobox-option="sh"]').click();
            await step2.getByLabel("text argument", { exact: true }).fill("echo live-macro-ok");
            await scheduleDisclosure.getByRole("button", { name: "Save schedule", exact: true }).click();
            await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="schedule"] [data-family-rows] > li').length === 2);

            const macroRow = schedulePanel.locator("[data-family-rows] > li", { hasText: "smoke-macro" });
            await macroRow.locator("details[data-entity-disclosure] > summary").click();
            await macroRow.getByRole("button", { name: "Run now", exact: true }).click();
            const receiptBox = schedulePanel.locator("[data-schedule-receipt]");
            await receiptBox.waitFor({ state: "visible" });
            assert.equal(await receiptBox.getAttribute("data-receipt-status"), "ok");
            assert.equal(await receiptBox.locator("[data-receipt-step]").count(), 2);
            assert.match(await receiptBox.textContent(), /plurnk\.edit[\s\S]*201[\s\S]*plurnk\.sh[\s\S]*200[\s\S]*live-macro-ok/u);

            checkBrowser();
        } finally {
            await browser.close();
        }
    });

    await t.test("{§web-workspace-settings} {§web-workspace-tabs} 7 concurrent browser tabs share one /notifications SSE leader with failover and load Session Environment without HTTP/1.1 deadlock", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        model.reset();
        const workspace = `ws-multitab-${crypto.randomUUID()}`;
        const setup = createAgent(base, "session1");
        const { result: modelRes } = await setup.send({
            workspace,
            action: { kind: "session/set_config_option", configId: "model", value: "browser" },
        });
        assert.equal(modelRes.ok, true);
        setup.close();

        const browser = await launchBrowser(chromium);
        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const checkBrowser = browserDiagnostics(context);
            let notificationOpens = 0;
            /** @type {(() => void) | null} */
            let onNextNotificationOpen = null;
            context.on("request", (req) => {
                const url = new URL(req.url());
                if (req.method() === "GET" && (url.pathname === "/notifications" || url.pathname.startsWith("/notifications/"))) {
                    notificationOpens += 1;
                    if (onNextNotificationOpen !== null) {
                        const notify = onNextNotificationOpen;
                        onNextNotificationOpen = null;
                        notify();
                    }
                }
            });

            // 1. Open leader workbench tab and wait for its WebSocket and shared /notifications leader stream to connect.
            const leaderPage = await context.newPage();
            leaderPage.setDefaultTimeout(10_000);
            await leaderPage.goto(new URL(directoryPath({ kind: "session", workspace, session: "session1" }), base).href);
            await leaderPage.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
            await leaderPage.waitForFunction(() => document.querySelector("#workspace-tabs")?.getAttribute("data-tab-count") === "1");
            const opensAfterLeader = notificationOpens;
            assert.equal(opensAfterLeader, 1, `Leader tab opens exactly 1 /notifications SSE stream (got ${opensAfterLeader})`);

            // 2. Open 6 additional tabs simultaneously (7 total — exceeding HTTP/1.1's 6-connection per-origin limit!),
            //    including two Session › Environment tabs that also toggle Show read-only concurrently.
            const followerUrls = [
                "/settings/service",
                `/settings/workspaces?workspace=${encodeURIComponent(workspace)}`,
                `/settings/models?workspace=${encodeURIComponent(workspace)}&session=session1`,
                `/settings/env?workspace=${encodeURIComponent(workspace)}`,
                `/settings/env?workspace=${encodeURIComponent(workspace)}&session=session1`,
                `/settings/env?workspace=${encodeURIComponent(workspace)}&session=session1`,
            ];
            const followerPages = await Promise.all(followerUrls.map(async (path) => {
                const p = await context.newPage();
                p.setDefaultTimeout(10_000);
                await p.goto(new URL(path, base).href);
                return p;
            }));
            await Promise.all(followerPages.map((p) =>
                p.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null),
            ));
            assert.equal(
                notificationOpens,
                opensAfterLeader,
                `6 follower tabs open 0 extra /notifications SSE sockets (before=${opensAfterLeader}, after=${notificationOpens})`,
            );

            // Both Session › Environment tabs render PLURNK_SERVICE_PROPOSALS and lazily load read-only keys without deadlock!
            for (const envPage of followerPages.slice(-2)) {
                await envPage.locator('#workspace-settings [data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_PROPOSALS"]').waitFor({ state: "visible" });
                await envPage.locator('#workspace-settings [data-settings-panel="env"] input[data-env-show-readonly]').check();
            }
            await Promise.all(followerPages.slice(-2).map((envPage) =>
                envPage.waitForFunction(() =>
                    document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                    && document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="PLURNK_SERVICE_MAX_TURNS"]')?.getAttribute("data-env-readonly") === "true",
                ),
            ));

            // 3. Closing the leader tab promotes a follower seamlessly to own the single shared /notifications stream.
            const failoverTimeoutMs = 8_000;
            const failoverOpened = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    onNextNotificationOpen = null;
                    reject(new Error(`Timed out waiting for promoted follower to open /notifications (total=${notificationOpens})`));
                }, failoverTimeoutMs);
                onNextNotificationOpen = () => {
                    clearTimeout(timer);
                    resolve(undefined);
                };
            });
            await leaderPage.close();
            await failoverOpened;
            assert.equal(notificationOpens, opensAfterLeader + 1, `Closing leader tab promotes exactly one follower to reopen /notifications (total=${notificationOpens})`);

            checkBrowser();
        } finally {
            await browser.close();
        }
    });

    await t.test("{§web-workspace-settings} {§web-workspace-creation} confined packed daemon projects projectRoot, MCP, skills, and personas policy into /settings/<section>", { timeout: 60_000 }, async () => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-web-confined-"));
        const tenantDir = join(scratch, "tenant-a");
        await mkdir(tenantDir, { recursive: true });
        try {
            await withDaemon({
                PLURNK_SERVICE_PROJECT_ROOT_BASE: scratch,
                PLURNK_MCP_WORKSPACE_TRANSPORTS: "streamable-http",
                PLURNK_MCP_PUBLIC_ONLY: "1",
                PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp,local",
                PLURNK_SKILLS_PUBLIC_ONLY: "1",
            }, async (base) => {
                const wsCreator = createAgent(base);
                const created = await wsCreator.send({
                    action: { kind: "workspace.create", params: { name: "confined-ws", projectRoot: tenantDir } },
                });
                assert.equal(created.result.ok, true, JSON.stringify(created.result));
                wsCreator.close();

                const browser = await launchBrowser(chromium);
                try {
                    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    page.setDefaultTimeout(10_000);

                    await page.goto(new URL("/settings/workspaces?workspace=confined-ws", base).href);
                    const settingsArticle = page.locator("#workspace-settings");
                    await settingsArticle.waitFor({ state: "visible" });
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

                    // Rooted workspace under confined mode keeps File rules (/settings/members) visible on Workspace scope and notes confined workspace folder in standalone New workspace view
                    assert.equal(await settingsArticle.locator('[data-settings-section="members"]').isVisible(), true);

                    // Workspace selected from Service scope travels down to Workspace (/settings/workspaces); File rules (/settings/members) links directly to /files/confined-ws ({§web-workspace-settings})
                    await page.locator('header [data-scope-link="service"]').click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/service" && new URL(url).search === "");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    await page.locator("header select[data-scope-workspace-select]").selectOption("confined-ws");
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces" && new URL(url).searchParams.get("workspace") === "confined-ws");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    assert.equal(await settingsArticle.locator('[data-service-subnav] [data-settings-section="workspaces"]').getAttribute("aria-current"), "page");
                    await settingsArticle.getByRole("link", { name: "File rules", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/members" && new URL(url).searchParams.get("workspace") === "confined-ws");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    assert.equal(await settingsArticle.locator("a[data-members-open-files]").getAttribute("href"), "/files/confined-ws");
                    await settingsArticle.getByRole("link", { name: "Workspace", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces" && new URL(url).searchParams.get("workspace") === "confined-ws");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    await page.locator("header select[data-scope-workspace-select]").selectOption("__new__");
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces" && new URL(url).searchParams.get("new") === "1");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    const createForm = settingsArticle.locator("form#workspace-create");
                    await createForm.locator("[data-toggle-project-folder]").check();
                    assert.match(await createForm.locator("[data-project-folder-note]").textContent(), /configured workspace directory/u);
                    assert.doesNotMatch(await createForm.textContent(), new RegExp(scratch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), "must not leak host base path");
                    await page.locator("header select[data-scope-workspace-select]").selectOption("confined-ws");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

                    // /settings/mcp exposes streamable-http only and notes publicOnly
                    await settingsArticle.getByRole("link", { name: "MCP", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/mcp");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    const mcpDisclosure = settingsArticle.locator('details[data-family-disclosure="mcp"]');
                    await mcpDisclosure.locator("> summary").click();
                    assert.equal(await mcpDisclosure.locator('select[name="transport"] option[value="stdio"]').isDisabled(), true);
                    assert.equal(await mcpDisclosure.locator('select[name="transport"]').inputValue(), "streamable-http");
                    assert.match(await mcpDisclosure.locator('[data-policy-note="mcp-http"]').textContent(), /Public HTTP\(S\) endpoints only/u);

                    // /settings/skills keeps local+mcp usable with confined-folder note and hides Git ref
                    await settingsArticle.getByRole("link", { name: "Skills", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/skills");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    const skillsDisclosure = settingsArticle.locator('details[data-family-disclosure="skills"]');
                    await skillsDisclosure.locator("> summary").click();
                    assert.equal(await skillsDisclosure.locator('input[name="ref"]').isVisible(), false);
                    assert.match(await skillsDisclosure.locator('[data-policy-note="skills"]').textContent(), /inside this workspace's project folder/u);

                    // /settings/personas keeps local file-path mode usable under confined rooted workspace
                    await settingsArticle.getByRole("link", { name: "Personas", exact: true }).click();
                    await page.waitForURL((url) => new URL(url).pathname === "/settings/personas");
                    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                    const personasDisclosure = settingsArticle.locator('details[data-family-disclosure="personas"]');
                    await personasDisclosure.locator("> summary").click();
                    assert.equal(await personasDisclosure.locator('select[name="personaMode"] option[value="source"]').isDisabled(), false);
                    await personasDisclosure.locator('select[name="personaMode"]').selectOption("source");
                    assert.match(await personasDisclosure.locator('[data-policy-note="personas-source"]').textContent(), /inside this workspace's project folder/u);

                    checkBrowser();
                } finally {
                    await browser.close();
                }
            });
        } finally {
            await rm(scratch, { recursive: true, force: true });
        }
    });

    await t.test("{§web-workspace-files} packed daemon supports HTTP upload, full-width Split preview, live Watch SSE 3-way merge across tabs, and delete on a rooted workspace", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        model.reset();
        const projectDir = await mkdtemp(join(tmpdir(), "plurnk-web-collab-"));
        await writeFile(join(projectDir, "README.md"), "# Seed\n", "utf8");
        const workspace = `ws-collab-${crypto.randomUUID()}`;
        const setup = createAgent(base, "session1");
        try {
            const created = await setup.send({
                action: { kind: "workspace.create", params: { name: workspace, projectRoot: projectDir } },
            });
            assert.equal(created.result.ok, true, JSON.stringify(created.result));
            const modelSet = await setup.send({
                workspace,
                action: { kind: "session/set_config_option", configId: "model", value: "browser" },
            });
            assert.equal(modelSet.result.ok, true, JSON.stringify(modelSet.result));
            setup.close();

            const browser = await launchBrowser(chromium);
            try {
                const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
                const checkBrowser = browserDiagnostics(context);
                const tabA = await context.newPage();
                const tabB = await context.newPage();
                tabA.setDefaultTimeout(12_000);
                tabB.setDefaultTimeout(12_000);

                // 1. Open workbench in Tab A, navigate via [ 📁 Files ] directly to /files/<workspace>, upload bylaws.md via real HTTP PUT, and verify on disk.
                await tabA.goto(new URL(directoryPath({ kind: "session", workspace, session: "session1" }), base).href);
                await tabA.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                await tabA.locator('header a[data-nav="files"]').click();
                await tabA.waitForURL((url) => new URL(url).pathname === `/files/${workspace}`);
                await tabA.locator("#workspace-files [data-files-browser]").waitFor({ state: "visible" });
                const bylawsSeed = ["# Bylaws", "", "Line 3 original.", "", "Line 5 original.", ""].join("\n");
                await tabA.locator("#workspace-files input[data-files-upload-input]").setInputFiles({
                    name: "bylaws.md",
                    mimeType: "text/markdown",
                    buffer: Buffer.from(bylawsSeed, "utf8"),
                });
                await tabA.locator('#workspace-files li[data-file-row][data-file-path="bylaws.md"]').waitFor({ state: "visible" });
                assert.equal(await readFile(join(projectDir, "bylaws.md"), "utf8"), bylawsSeed);

                /**
                 * @param {import("playwright").Page} page
                 * @param {string} nextText
                 */
                const replaceFileEditor = async (page, nextText) => {
                    const box = page.locator('[data-file-editor] [role="textbox"]').first();
                    await box.waitFor({ state: "visible" });
                    await box.click();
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
                };

                // 2. Open bylaws.md in Tab A (read-first default -> Edit -> Split live Yjs mode) and Tab B (read-first -> Edit offline WS fallback to verify dirty-draft navigation confirmation + 3-way SSE merge).
                await tabA.locator('#workspace-files li[data-file-row][data-file-path="bylaws.md"] button[data-file-open]').click();
                await tabA.locator("#workspace-files article[data-file-preview] h1").waitFor({ state: "visible" });
                assert.equal(await tabA.locator("#workspace-files [data-file-editor-surface]").getAttribute("data-editor-mode"), "read", "Files opens in read mode by default");
                assert.equal(await tabA.locator('#workspace-files button[data-editor-mode-btn="edit"]').isVisible(), true);
                assert.equal(await tabA.locator('#workspace-files button[data-editor-mode-btn="read"]').isVisible(), false);
                assert.equal(await tabA.locator('#workspace-files button[data-editor-mode-btn="split"]').isVisible(), false);
                await tabA.locator('#workspace-files button[data-editor-mode-btn="edit"]').click();
                await tabA.locator('#workspace-files [data-file-editor] [role="textbox"]').waitFor({ state: "visible" });
                assert.equal(await tabA.locator("#workspace-files [data-file-editor-surface]").getAttribute("data-editor-mode"), "edit");
                await tabA.locator('#workspace-files button[data-editor-mode-btn="split"]').click();
                assert.equal(await tabA.locator("#workspace-files [data-file-editor-surface]").getAttribute("data-editor-mode"), "split");
                await tabA.waitForFunction(() => document.querySelector("#workspace-files [data-file-editor]")?.getAttribute("data-live-state") === "live");
                assert.equal(await tabA.locator("#workspace-files button[data-file-save]").isVisible(), false, "Live editor hides redundant manual Save button");

                await tabB.routeWebSocket("**/files/live*", (ws) => {
                    ws.close({ code: 1000, reason: "test-offline-fallback" });
                });
                await tabB.goto(new URL(`/files/${encodeURIComponent(workspace)}?file=bylaws.md`, base).href);
                await tabB.locator("article[data-file-preview] h1").waitFor({ state: "visible" });
                await tabB.locator('button[data-editor-mode-btn="edit"]').click();
                await tabB.locator('[data-file-editor] [role="textbox"]').waitFor({ state: "visible" });
                await tabB.waitForFunction(() => document.querySelector("[data-file-editor]")?.getAttribute("data-live-state") === "offline");
                assert.equal(await tabB.locator("button[data-file-save]").isVisible(), true, "Offline fallback reveals floppy Save button");

                await replaceFileEditor(tabB, bylawsSeed.trimEnd().replace("Line 5 original.", "Line 5 from Tab B."));
                // Cancelling a dirty-draft navigation on [ 💬 Chat ] or [ ⚙ Settings ] preserves the draft AND keeps live Watch SSE active for 3-way merge!
                let dismissedPrompts = 0;
                const dismissOnce = async (/** @type {import("playwright").Dialog} */ dialog) => {
                    dismissedPrompts += 1;
                    await dialog.dismiss();
                };
                tabB.once("dialog", dismissOnce);
                await tabB.locator('header a[data-nav="chat"]').click();
                assert.equal(dismissedPrompts, 1, "clicking [ 💬 Chat ] with unsaved file draft prompts confirmation");
                assert.equal(new URL(tabB.url()).pathname, `/files/${workspace}`, "dismissed Chat navigation keeps editor open");
                tabB.once("dialog", dismissOnce);
                await tabB.locator('header a[data-nav="settings"]').click();
                assert.equal(dismissedPrompts, 2, "clicking [ ⚙ Settings ] with unsaved file draft prompts confirmation");
                assert.equal(new URL(tabB.url()).pathname, `/files/${workspace}`, "dismissed Settings navigation keeps editor open");

                await replaceFileEditor(tabA, bylawsSeed.trimEnd().replace("# Bylaws", "# Rockford Bylaws"));
                await tabA.keyboard.press("Control+s");
                await tabA.waitForFunction(() => document.querySelector("#workspace-files [data-file-sync-status]")?.textContent === "Saved.");

                await tabB.waitForFunction(() => {
                    const text = [...document.querySelectorAll("[data-file-editor] .cm-line")].map((l) => l.textContent ?? "").join("\n");
                    return text.includes("# Rockford Bylaws") && text.includes("Line 5 from Tab B.");
                });
                await tabB.locator("button[data-file-save]").click();
                await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");

                const finalDisk = await readFile(join(projectDir, "bylaws.md"), "utf8");
                assert.ok(finalDisk.includes("# Rockford Bylaws") && finalDisk.includes("Line 5 from Tab B."), `Merged file on disk: ${finalDisk}`);

                // 3. Return to browser in Tab B and permanently delete bylaws.md via inline confirmation.
                await tabB.locator("button[data-file-back]").click();
                await tabB.locator('li[data-file-row][data-file-path="bylaws.md"] button[data-file-delete]').click();
                await tabB.locator("aside[data-files-delete-confirm] button[data-files-delete-confirm-btn]").click();
                await tabB.locator('li[data-file-row][data-file-path="bylaws.md"]').waitFor({ state: "detached" });

                // 4. Operator ?view= role preview exercises real Plurnk-Assume-Scope / assume_scope monotonic attenuation across all 4 roles with zero everyday header chrome!
                const session1Path = directoryPath({ kind: "session", workspace, session: "session1" });
                assert.ok(session1Path);
                await tabA.goto(new URL(session1Path, base).href);
                await tabA.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                assert.equal(await tabA.locator("header [data-role-preview-item], header select[data-role-preview-select]").count(), 0, "no permanent View-as dropdown in header");
                assert.equal(await tabA.locator("body > [data-role-preview-banner]").count(), 0, "no preview banner during normal sessions");

                // 4a. ?view=admin (acp:<workspace>) — Service scope hidden & 403, Workspace + Session settings active, ?view= stripped from URL.
                const wsBasePath = directoryPath({ kind: "workspace", workspace });
                assert.ok(wsBasePath);
                await tabA.goto(new URL(`${wsBasePath}?view=admin#session1`, base).href);
                const previewBanner = tabA.locator("body > [data-role-preview-banner]");
                await previewBanner.waitFor({ state: "visible" });
                assert.equal(new URL(tabA.url()).searchParams.has("view"), false, "?view= parameter stripped after latching");
                assert.match(await previewBanner.textContent() ?? "", /Workspace admin/u);
                await tabA.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                await tabA.locator('header a[data-nav="settings"]').click();
                await tabA.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
                await tabA.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                assert.equal(await tabA.locator('header [data-scope-link="service"]').isVisible(), false, "Workspace admin hides global Service scope link");
                assert.equal(await tabA.locator('#workspace-settings [data-settings-section="mcp"]').isVisible(), true);
                await tabA.goto(new URL("/settings/service", base).href);
                await tabA.locator("#error-title").waitFor({ state: "visible" });
                assert.match(await tabA.locator("#error-title").textContent() ?? "", /403 Forbidden/u);
                assert.equal(await previewBanner.isVisible(), true, "Preview banner stays visible above 403 error card");

                // 4b. ?view=session (session:<workspace> files:read:<workspace>) — admin session1 withheld; Chat + read-only Files + Session settings active; Workspace admin tabs withheld.
                await tabA.goto(new URL(`${wsBasePath}?view=session#session1`, base).href);
                await tabA.waitForURL((url) => new URL(url).pathname === `/~/${workspace}` && new URL(url).search === "");
                await tabA.locator("#workspace-empty").waitFor({ state: "visible" });
                assert.equal(await tabA.locator('header a[data-nav="files"]').isVisible(), true);
                await tabA.locator('header a[data-nav="settings"]').click();
                await tabA.waitForURL((url) => new URL(url).pathname === "/settings/sessions");
                await tabA.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                assert.equal(await tabA.locator('header [data-scope-link="service"]').isVisible(), false);
                assert.equal(await tabA.locator('#workspace-settings [data-settings-section="workspaces"]').isVisible(), false);
                assert.equal(await tabA.locator('#workspace-settings [data-settings-section="mcp"]').isVisible(), false);
                assert.equal(await tabA.locator('#workspace-settings [data-settings-section="sessions"]').isVisible(), true);
                await tabA.locator("header select[data-scope-session-select]").selectOption("__new__");
                await tabA.waitForURL((url) => new URL(url).pathname === "/settings/sessions" && new URL(url).searchParams.get("new") === "1");
                await tabA.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                await tabA.locator('#workspace-settings form#session-create button[type="submit"]').click();
                await tabA.waitForURL((url) => new URL(url).pathname === `/~/${workspace}` && new URL(url).hash === "#session2");
                await tabA.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");

                // 4c. ?view=write (files:write:<workspace>) — redirects /~/<workspace>?view=write directly to /files/<workspace> with write tools; Search, Chat, Settings, and File rules withheld.
                await tabA.goto(new URL(`${wsBasePath}?view=write`, base).href);
                await tabA.waitForURL((url) => new URL(url).pathname === `/files/${workspace}` && new URL(url).search === "");
                await tabA.locator("#workspace-files [data-files-browser]").waitFor({ state: "visible" });
                assert.equal(await tabA.locator("button[data-files-upload-trigger]").isVisible(), true);
                assert.equal(await tabA.locator("button[data-files-new-trigger]").isVisible(), true);
                assert.equal(await tabA.locator('header a[data-nav="search"]').isVisible(), false);
                assert.equal(await tabA.locator("header [data-header-chat]").isVisible(), false);
                assert.equal(await tabA.locator("header [data-header-settings]").isVisible(), false);
                assert.equal(await tabA.locator("a[data-files-rules-link]").isVisible(), false);
                await tabA.locator("#workspace-files input[data-files-upload-input]").setInputFiles({
                    name: "notes.md",
                    mimeType: "text/markdown",
                    buffer: Buffer.from("# Moderator Notes\n", "utf8"),
                });
                await tabA.locator('#workspace-files li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });

                // 4d. ?view=read (files:read:<workspace>) — opens /files/<workspace> strictly read-only.
                await tabA.goto(new URL(`/files/${workspace}?view=read`, base).href);
                await tabA.waitForURL((url) => new URL(url).pathname === `/files/${workspace}` && new URL(url).search === "");
                await tabA.locator('#workspace-files li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
                await tabA.waitForFunction(() => document.querySelector("button[data-files-upload-trigger]")?.hasAttribute("hidden") === true);
                assert.equal(await tabA.locator("button[data-files-upload-trigger]").isVisible(), false);
                assert.equal(await tabA.locator("button[data-files-new-trigger]").isVisible(), false);
                await tabA.locator('button[data-file-open="notes.md"]').click();
                await tabA.locator("#workspace-files article[data-file-preview] h1").waitFor({ state: "visible" });
                assert.equal(await tabA.locator("[data-file-readonly-badge]").isVisible(), true);

                // 4e. Exit preview restores full unattenuated operator authority with zero leftover chrome.
                await Promise.all([
                    tabA.waitForEvent("load"),
                    previewBanner.locator("button[data-role-preview-exit]").click(),
                ]);
                await tabA.locator('#workspace-files li[data-file-row][data-file-path="notes.md"]').waitFor({ state: "visible" });
                await tabA.waitForFunction(() => document.querySelector("body > [data-role-preview-banner]") === null);
                assert.equal(await tabA.locator('header a[data-nav="chat"]').isVisible(), true);
                assert.equal(await tabA.locator('header a[data-nav="settings"]').isVisible(), true);
                assert.equal(await tabA.locator("header select[data-role-preview-select]").count(), 0);

                checkBrowser();
            } finally {
                await browser.close();
            }
        } finally {
            setup.close();
            await rm(projectDir, { recursive: true, force: true });
        }
    });
}
