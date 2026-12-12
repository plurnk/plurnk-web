import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright";
import { directoryPath } from "../src/directory-addresses.js";
import browserDiagnostics from "./browser-diagnostics.js";
import createDaemonTestAgent from "./daemon-action.js";
import { launchBrowser } from "./engines.js";
import { acquireSharedDaemon, onAcpSent } from "./session-input.js";

/**
 * @param {string} base
 * @param {string} sessionId
 */
function createAgent(base, sessionId) {
    return createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId, headers: {} });
}

/**
 * @param {import("playwright").Page} page
 * @param {string} sessionName
 */
async function waitConnectedSession(page, sessionName) {
    await page.waitForFunction(
        (expected) => {
            const status = document.querySelector("#session-status");
            return status?.dataset.sessionName === expected && status.dataset.connection === "connected";
        },
        sessionName,
    );
}

// {§web-workspace-tabs} {§web-session-archive} {§web-search} Browser-style session tabs across desktop and 320px mobile, active-tab /settings/sessions jump, inline + New session disclosure, simultaneous WebSocket /acp panes, live worker folding, and keyboard chords.
export default async function verifyWorkspaceTabs({ t, withDaemon }) {
    await t.test("{§web-workspace-tabs} intra-workspace #session tabs keep all visited WebSocket /acp panes live without LRU eviction and preserve drafts and streams", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        model.reset();
        const workspace = `tabs-ws-${crypto.randomUUID()}`;
        let workspaceId = 0;
        for (const name of ["user", "peer", "third", "fourth"]) {
            const setup = createAgent(base, name);
            const { result } = await setup.send({
                workspace,
                action: { kind: "session/set_config_option", configId: "model", value: "browser" },
            });
            assert.equal(result.ok, true, JSON.stringify(result));
            workspaceId = /** @type {any} */ (setup.state.plurnk).workspace.id;
            setup.close();
            const titler = createAgent(base, `${workspaceId}#${name}`);
            const titled = await titler.send({ action: { kind: "session/set_title", title: `Session ${name}` } });
            assert.equal(titled.result.ok, true, JSON.stringify(titled.result));
            titler.close();
        }

        const browser = await launchBrowser(chromium);
        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const checkBrowser = browserDiagnostics(context);
            const page = await context.newPage();
            page.setDefaultTimeout(10_000);

            /** @type {Map<string, number>} */
            const resumes = new Map();
            onAcpSent(page, (body) => {
                if (body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false) {
                    const id = String(body.params.sessionId ?? "");
                    resumes.set(id, (resumes.get(id) ?? 0) + 1);
                }
            });

            const wsPath = directoryPath({ kind: "workspace", workspace });
            assert.ok(wsPath);
            await page.goto(new URL(wsPath, base).href);

            const tabs = page.locator("#workspace-tabs");
            await tabs.waitFor({ state: "visible" });
            assert.deepEqual(
                (await tabs.locator("a[data-tab-session]").evaluateAll((els) => els.map((el) => el.getAttribute("data-tab-session")))).toSorted(),
                ["fourth", "peer", "third", "user"],
            );

            await waitConnectedSession(page, "user");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, directoryPath({ kind: "session", workspace, session: "user" }));
            assert.equal(await page.title(), `${workspace}#user — Plurnk`);
            assert.equal(await tabs.locator('a[aria-current="true"]').getAttribute("data-tab-session"), "user");
            assert.equal(resumes.get(`${workspaceId}#user`), 1);

            const messageBox = page.getByRole("textbox", { name: "Message", exact: true });
            await messageBox.fill("Unsent draft in user");

            await tabs.locator('a[data-tab-session="peer"]').click();
            await waitConnectedSession(page, "peer");
            assert.equal(resumes.get(`${workspaceId}#peer`), 1);
            await messageBox.fill("Lifecycle fixture: held-workbench.");
            await page.getByRole("button", { name: "Send", exact: true }).click();
            await page.locator('[data-prompt-work][data-work-running="true"] [data-operation-tally="reasoning"]').waitFor({ state: "attached" });
            await messageBox.fill("Unsent draft in peer");

            await tabs.locator('a[data-tab-session="user"]').click();
            await waitConnectedSession(page, "user");
            assert.equal(await messageBox.inputValue(), "Unsent draft in user");
            assert.equal(resumes.get(`${workspaceId}#user`), 1, "resident #user swaps back with zero extra session/resume");

            await tabs.locator('a[data-tab-session="peer"]').click();
            await waitConnectedSession(page, "peer");
            assert.equal(await messageBox.inputValue(), "Unsent draft in peer");
            assert.equal(await page.locator('[data-prompt-work][data-work-running="true"] [data-operation-tally="reasoning"]').count(), 1);
            assert.equal(resumes.get(`${workspaceId}#peer`), 1, "resident active #peer stream stays attached across tab switches");

            await tabs.locator('a[data-tab-session="third"]').click();
            await waitConnectedSession(page, "third");
            assert.equal(resumes.get(`${workspaceId}#third`), 1);

            await tabs.locator('a[data-tab-session="fourth"]').click();
            await waitConnectedSession(page, "fourth");
            assert.equal(resumes.get(`${workspaceId}#fourth`), 1);

            await tabs.locator('a[data-tab-session="peer"]').click();
            await waitConnectedSession(page, "peer");
            assert.equal(resumes.get(`${workspaceId}#peer`), 1, "running #peer stays live when 4th session opens");
            model.release("held-workbench");
            await page.getByText("Completed held-workbench.", { exact: true }).waitFor();

            await tabs.locator('a[data-tab-session="user"]').click();
            await waitConnectedSession(page, "user");
            assert.equal(resumes.get(`${workspaceId}#user`), 1, "all 4 sessions stay simultaneously live over WebSocket /acp without LRU eviction");
            assert.equal(await messageBox.inputValue(), "Unsent draft in user");

            checkBrowser();
            await context.close();
        } finally {
            await browser.close();
        }
    });

    await t.test("{§web-workspace-tabs} {§web-session-archive} {§web-search} browser-style tab strip, /settings/sessions create & archive, Ctrl+K search, live child workers, chords, and 320px parity", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        model.reset();
        const workspace = `tabs-live-${crypto.randomUUID()}`;
        const setup = createAgent(base, "user");
        const init = await setup.send({
            workspace,
            action: { kind: "session/set_config_option", configId: "model", value: "browser" },
        });
        assert.equal(init.result.ok, true, JSON.stringify(init.result));
        const workspaceId = /** @type {any} */ (setup.state.plurnk).workspace.id;
        setup.close();

        const browser = await launchBrowser(chromium);
        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const checkBrowser = browserDiagnostics(context);
            const page = await context.newPage();
            page.setDefaultTimeout(10_000);

            const userPath = directoryPath({ kind: "session", workspace, session: "user" });
            const branchPath = directoryPath({ kind: "session", workspace, session: "branch" });
            assert.ok(userPath && branchPath);

            // Single-session draft workspace renders visible bottom tab bar with leading + link preceding <ul>
            await page.goto(new URL(userPath, base).href);
            await waitConnectedSession(page, "user");
            const tabs = page.locator("#workspace-tabs");
            assert.equal(await tabs.getAttribute("data-tab-count"), "1");
            assert.equal(await tabs.isVisible(), true, "tab strip defends its bottom row even with 1 tab");
            const plusLink = tabs.locator("a[data-tab-new]");
            assert.equal(await plusLink.isVisible(), true);
            const barGeometry = await page.evaluate(() => {
                const statusBox = document.querySelector("#session-status")?.getBoundingClientRect();
                const barBox = document.querySelector("#workspace-tabs")?.getBoundingClientRect();
                const plusBox = document.querySelector("#workspace-tabs > a[data-tab-new]")?.getBoundingClientRect();
                const tabBox = document.querySelector("#workspace-tabs > ul > li")?.getBoundingClientRect();
                return statusBox && barBox && plusBox && tabBox
                    ? {
                        belowStatus: barBox.top >= statusBox.bottom - 1,
                        bottomGap: Math.abs(innerHeight - barBox.bottom),
                        leadingOrder: plusBox.right <= tabBox.left + 1,
                    }
                    : null;
            });
            assert.deepEqual(barGeometry && {
                belowStatus: barGeometry.belowStatus,
                atBottom: barGeometry.bottomGap <= 1,
                leadingOrder: barGeometry.leadingOrder,
            }, { belowStatus: true, atBottom: true, leadingOrder: true }, `Bottom tab bar geometry: ${JSON.stringify(barGeometry)}`);

            // Clicking the already-active tab opens full-page /settings/sessions; saving a title updates the tab label when returning via [ ✕ ]
            await tabs.locator('a[data-tab-session="user"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions");
            const sessionPanel = page.locator('#workspace-settings [data-settings-panel="sessions"]');
            await sessionPanel.waitFor({ state: "visible" });
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await sessionPanel.locator('#session-title input[name="title"]').fill("Main chat");
            await sessionPanel.getByRole("button", { name: "Save title", exact: true }).click();
            await page.waitForFunction(() => document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent === "Title: Main chat.");
            await page.locator("header a[data-settings-close]").click();
            await waitConnectedSession(page, "user");
            await page.waitForFunction(() => document.querySelector('#workspace-tabs a[data-tab-session="user"] [data-tab-label]')?.textContent === "Main chat");

            // Clicking + navigates to /settings/sessions?…&new=1 standalone creation view; confirming empty creates a sequential unarchived tab that stays visible per archived_at IS NULL until archived via its inline × button!
            await plusLink.click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions" && new URL(url).searchParams.get("new") === "1");
            const createSection = page.locator('#workspace-settings [data-standalone-create="session"]');
            await createSection.waitFor({ state: "visible" });
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            assert.equal(await page.locator("#workspace-settings [data-service-subnav-wrap]").isVisible(), false);
            assert.equal(await createSection.getByRole("textbox", { name: "Session name", exact: true }).inputValue(), "");
            assert.equal(await createSection.getByRole("textbox", { name: "Session title", exact: true }).inputValue(), "");
            await createSection.getByRole("button", { name: "Create session", exact: true }).click();
            await page.waitForURL((url) => new URL(url).pathname.startsWith("/~/"));
            await page.waitForFunction(() => {
                const active = document.querySelector('#workspace-tabs a[aria-current="true"]')?.getAttribute("data-tab-session");
                return typeof active === "string" && active !== "" && active !== "user";
            });
            const createdSeqName = await tabs.locator('a[aria-current="true"]').getAttribute("data-tab-session");
            assert.ok(createdSeqName);
            assert.equal(await tabs.locator("a[data-tab-session]").count(), 2, "unarchived sequential tab is visible");
            await tabs.locator('a[data-tab-session="user"]').click();
            await waitConnectedSession(page, "user");
            assert.equal(await tabs.locator("a[data-tab-session]").count(), 2, "unarchived tab stays visible after switching away (no draft hiding)");
            await tabs.locator(`button[data-tab-archive="${createdSeqName}"]`).click();
            await page.waitForFunction((archivedName) => document.querySelector(`#workspace-tabs a[data-tab-session="${archivedName}"]`) === null, createdSeqName);
            assert.equal(await tabs.locator("a[data-tab-session]").count(), 1, "inline × archives inactive tab cleanly without disturbing active session");

            // Forking a 2nd session reveals it in #workspace-tabs live via notifications!
            const forker = createAgent(base, `${workspaceId}#user`);
            const forked = await forker.send({ action: { kind: "session/fork", name: "branch" } });
            assert.equal(forked.result.ok, true, JSON.stringify(forked.result));
            forker.close();

            await tabs.locator('li[data-session-kind="fork"] a[data-tab-session="branch"]').waitFor({ state: "visible" });
            assert.equal(await tabs.locator('li[data-session-kind="root"] a[data-tab-session="user"]').getAttribute("aria-current"), "true");
            assert.equal(await tabs.locator('a[data-tab-session="worker"]').count(), 0);

            const composer = page.getByRole("textbox", { name: "Message", exact: true });
            await composer.fill("Lifecycle fixture: spawn-worker.");
            await page.getByRole("button", { name: "Send", exact: true }).click();

            const workerTab = tabs.locator('li[data-session-kind="work"] a[data-tab-session="worker"]');
            await workerTab.waitFor({ state: "visible" });
            await workerTab.click();
            await waitConnectedSession(page, "worker");
            await page.getByText("Worker fixture: held-worker.", { exact: true }).waitFor();
            await page.waitForFunction(() => document.querySelector("#session-status")?.getAttribute("data-lifecycle") === "running");
            while (model.requests.length < 2) await setTimeout(10);
            assert.equal(await workerTab.getAttribute("aria-current"), "true");

            model.release("held-worker");
            await page.getByText("Completed held-worker.", { exact: true }).waitFor();
            await page.waitForFunction(() =>
                document.querySelector('#workspace-tabs a[data-tab-session="worker"] [data-lifecycle]')?.getAttribute("data-lifecycle") === "completed");
            assert.equal(await workerTab.count(), 1, "settled child worker stays visible while unarchived");

            await tabs.locator('a[data-tab-session="user"]').click();
            await waitConnectedSession(page, "user");
            await page.getByText("Completed spawn-worker.", { exact: true }).waitFor();
            assert.equal(await workerTab.count(), 1, "unarchived worker remains in #workspace-tabs after switching away");
            assert.equal(await tabs.locator('li[data-session-kind="fork"] a[data-tab-session="branch"]').count(), 1, "unarchived fork remains in tabs");

            // Ctrl+K / Meta+K navigate to /search preserving active workspace & session; Ctrl+K on /search focuses the search field
            await page.keyboard.press("Control+KeyK");
            await page.waitForURL((url) => new URL(url).pathname === "/search");
            await page.locator('main[data-connection="connected"]').waitFor();
            const searchInput = page.locator("#search-controls input[data-overview-search]");
            await searchInput.fill("worker");
            await page.locator('#search-workspaces a[data-session-link][aria-label="worker"]').waitFor({ state: "visible" });
            await searchInput.fill("");
            await page.locator('header a[data-nav="settings"]').focus();
            await page.keyboard.press("Control+KeyK");
            assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-overview-search")), true, "Ctrl+K focuses search input when already on /search");
            await page.goBack();
            await waitConnectedSession(page, "user");

            await page.keyboard.press("Meta+KeyK");
            await page.waitForURL((url) => new URL(url).pathname === "/search");
            await page.locator("header select[data-header-workspace-select]").selectOption(workspace);
            await waitConnectedSession(page, "user");

            await tabs.locator('button[data-tab-archive="worker"]').click();
            await page.waitForFunction(() => document.querySelector('#workspace-tabs a[data-tab-session="worker"]') === null);

            await page.keyboard.press("Alt+Digit2");
            await waitConnectedSession(page, "branch");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, branchPath);

            await page.keyboard.press("Alt+Digit1");
            await waitConnectedSession(page, "user");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, userPath);

            await page.keyboard.press("Alt+BracketRight");
            await waitConnectedSession(page, "branch");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, branchPath);

            await page.keyboard.press("Alt+BracketLeft");
            await waitConnectedSession(page, "user");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, userPath);

            await page.goBack();
            await waitConnectedSession(page, "branch");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, branchPath);
            await page.goForward();
            await waitConnectedSession(page, "user");
            assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, userPath);

            await page.keyboard.press("Alt+KeyN");
            await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions" && new URL(url).searchParams.get("new") === "1");
            await createSection.waitFor({ state: "visible" });
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            assert.equal(await page.locator("#workspace-settings [data-service-subnav-wrap]").isVisible(), false);
            await createSection.getByRole("textbox", { name: "Session name", exact: true }).fill("chord-session");
            await createSection.getByRole("textbox", { name: "Session title", exact: true }).fill("Chord title");
            await createSection.getByRole("button", { name: "Create session", exact: true }).click();
            const chordPath = directoryPath({ kind: "session", workspace, session: "chord-session" });
            assert.ok(chordPath);
            await page.waitForURL(new URL(chordPath, base).href);
            await waitConnectedSession(page, "chord-session");
            assert.equal(await tabs.locator('a[data-tab-session="chord-session"]').getAttribute("aria-current"), "true");
            assert.equal(await tabs.locator('a[data-tab-session="chord-session"] [data-tab-label]').textContent(), "Chord title");

            // Clicking inline × on the active chord-session tab archives it cleanly, switches back to the neighboring tab, and surfaces #chord-session in Workspace Sessions directory under Archived state filter!
            await tabs.locator('button[data-tab-archive="chord-session"]').click();
            await page.waitForFunction(() => document.querySelector('#workspace-tabs a[data-tab-session="chord-session"]') === null);
            await waitConnectedSession(page, "branch");
            await tabs.locator('a[data-tab-session="user"]').click();
            await waitConnectedSession(page, "user");
            await page.locator('header a[data-nav="settings"]').click();
            await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
            await page.locator('#workspace-settings [data-sessions-rows] > li').first().waitFor({ state: "visible" });
            await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            await page.locator('#workspace-settings [data-settings-panel="workspaces"] [data-collection-filter-form] select[name="state"]').selectOption("archived");
            const archivedRow = page.locator('#workspace-settings [data-sessions-rows] > li', { hasText: "#chord-session" });
            await archivedRow.waitFor({ state: "visible" });
            assert.equal(await archivedRow.getByRole("button", { name: "Unarchive", exact: true }).isVisible(), true);
            checkBrowser();
            await context.close();

            // Below 768px (320px mobile), #workspace-tabs swaps the <ul> tab strip for a compact session <select>, top row keeps [🔍] [Workspace ▾] [⚙], and #session-model stays in status strip without horizontal overflow!
            const mobileContext = await browser.newContext({ viewport: { width: 320, height: 640 } });
            const checkMobile = browserDiagnostics(mobileContext);
            const mobilePage = await mobileContext.newPage();
            mobilePage.setDefaultTimeout(10_000);
            await mobilePage.goto(new URL(userPath, base).href);
            await waitConnectedSession(mobilePage, "user");
            const mobileTabs = mobilePage.locator("#workspace-tabs");
            const mobileSessionSelect = mobileTabs.locator("select[data-mobile-session-select]");
            assert.equal(await mobileTabs.isVisible(), true, "below 768px keeps bottom bar visible for compact session <select>");
            assert.equal(await mobileTabs.locator("> ul").isVisible(), false, "below 768px hides the desktop <ul> tab strip");
            assert.equal(await mobileSessionSelect.isVisible(), true, "below 768px shows compact session <select>");
            assert.equal(await mobilePage.locator("header select[data-header-workspace-select]").isVisible(), true, "320px keeps [ Workspace ▾ ] in top row");
            assert.equal(await mobilePage.locator('header a[data-nav="settings"]').isVisible(), true, "320px keeps [ ⚙ ] in top row");
            assert.equal(await mobilePage.locator("#session-model").isVisible(), true, "below 768px keeps #session-model in status strip");
            assert.ok((await mobilePage.evaluate(() => document.documentElement.scrollWidth)) <= 320, "320px session view has no horizontal overflow");
            await mobileSessionSelect.selectOption("branch");
            await waitConnectedSession(mobilePage, "branch");
            await mobilePage.locator('header a[data-nav="settings"]').click();
            await mobilePage.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
            await mobilePage.locator("#workspace-settings [data-sessions-rows] > li").first().waitFor({ state: "visible" });
            assert.ok((await mobilePage.evaluate(() => document.documentElement.scrollWidth)) <= 320, "320px /settings/workspaces has no horizontal overflow");
            await mobilePage.locator("header select[data-scope-session-select]").selectOption("branch");
            await mobilePage.waitForURL((url) => new URL(url).pathname === "/settings/sessions");
            await mobilePage.locator('#workspace-settings [data-settings-panel="sessions"]').waitFor({ state: "visible" });
            await mobilePage.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
            assert.ok((await mobilePage.evaluate(() => document.documentElement.scrollWidth)) <= 320, "320px /settings/sessions has no horizontal overflow");
            await mobilePage.locator('header [data-scope-link="workspace"]').click();
            await mobilePage.waitForURL((url) => new URL(url).pathname === "/settings/workspaces");
            await mobilePage.locator("#workspace-settings [data-sessions-rows] > li").first().waitFor({ state: "visible" });
            await mobilePage.locator('#workspace-settings [data-sessions-rows] a[data-session-link]', { hasText: "#user" }).click();
            await waitConnectedSession(mobilePage, "user");
            assert.equal(await mobileSessionSelect.inputValue(), "user");
            checkMobile();
            await mobileContext.close();
        } finally {
            await browser.close();
        }
    });
}
