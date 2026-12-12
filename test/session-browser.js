import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright";
import { directoryPath } from "../src/directory-addresses.js";
import createDaemonTestAgent from "./daemon-action.js";
import startModel, { contentAttack, diagramContent, footnoteAnswer } from "./model-fixture.js";
import disconnectProxy from "./disconnect-proxy.js";
import { engines, launchBrowser } from "./engines.js";
import browserDiagnostics, { httpFailure, networkFailure } from "./browser-diagnostics.js";
import { inspectResult } from "./result-body.js";
import { acquireSharedDaemon, onAcpSent } from "./session-input.js";
import startMockOidcIdp from "./mock-oidc-idp.js";

function controller(base, bearerToken) {
    const headers = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};
    return createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: "user", headers });
}

async function connection(page, state) {
    try {
        await page.waitForFunction((state) => document.querySelector("#session-status")?.dataset.connection === state, state);
    } catch (cause) {
        throw new Error(`Expected ${state}: ${await page.locator("#session-status").innerText()}`, { cause });
    }
}
const connected = (page) => connection(page, "connected");
const value = (page, key) => key === "lifecycle"
    ? page.locator('#session-status [data-status-field="lifecycle"]').getAttribute("aria-label")
    : page.locator(`#session-status [data-text="${key}"]`).textContent();
const family = (page) => page.locator("#session-descendants > summary").getAttribute("aria-label");
const deadline = (page) => page.locator('#session-status [data-text="wait"]').getAttribute("datetime");
const prompt = (name) => ({ id: crypto.randomUUID(), role: /** @type {const} */ ("user"), content: `Lifecycle fixture: ${name}.` });
const entryRequest = (request, scheme) => {
    const url = new URL(request.url());
    return /\/acp\/\d+\/\d+\/entry$/u.test(url.pathname) && url.searchParams.get("target")?.startsWith(`${scheme}:`);
};

// {§web-session-observer} The shipped page, not an injected SDK or substituted ACP response.
export default async function verifySessionPage({ t, withDaemon }) {
    await t.test("{§web-session-status} direct children and cumulative descendant spend come from the daemon", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        for (const engine of [chromium]) {
            model.reset();
            const workspace = `family-status-${engine.name()}`;
            const setup = await controller(base);
            await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
            const workspaceId = /** @type {any} */ (setup.state.plurnk).workspace.id;
            setup.close();
            const fork = async (session, name) => {
                const request = await controller(base);
                request.sessionId = `${workspaceId}#${session}`;
                const { result, meta } = await request.send({ action: { kind: "session/fork", name } });
                assert.equal(result.ok, true, JSON.stringify(result));
                assert.equal(meta?.sessionName ?? result.result?._meta?.plurnk?.sessionName, name);
                request.close();
            };
            await fork("user", "child");
            await fork("child", "grandchild");
            const browser = await launchBrowser(engine);
            try {
                const context = await browser.newContext();
                const checkBrowser = browserDiagnostics(context);
                const page = await context.newPage();
                await page.goto(new URL(`/~/${workspace}#user`, base).href);
                await connected(page);
                await page.getByText("No messages.", { exact: true }).waitFor();
                assert.equal(await family(page), "Descendant sessions: 2; active direct children: 0");
                assert.equal(await page.locator("#session-descendants > ul").isVisible(), false);
                const running = [];
                for (const name of ["child", "grandchild"]) {
                    const request = await controller(base);
                    request.sessionId = `${workspaceId}#${name}`;
                    const starts = [Promise.withResolvers(), Promise.withResolvers()];
                    let call = 0;
                    const completion = request.send({ message: prompt(`status-${name}`) }, {
                        onThoughtChunk: () => { starts[call++]?.resolve(); },
                    });
                    running.push({ name, request, completion, second: starts[1].promise });
                    await Promise.race([starts[0].promise, completion.then(() => assert.fail(`${name} completed before its first call began`))]);
                }
                await page.waitForFunction(() => document.querySelector("#session-descendants > summary")?.getAttribute("aria-label") === "Descendant sessions: 2; active direct children: 1");
                assert.equal(await value(page, "descendants"), "2");
                await page.getByRole("textbox", { name: "Message", exact: true }).focus();
                await page.locator("#session-descendants > summary").click();
                assert.deepEqual(await page.locator("#session-descendants > ul > li > a").allTextContents(), ["child"]);
                assert.equal(await page.locator("#session-descendants ul ul > li > a").textContent(), "grandchild");
                assert.equal(await value(page, "lifecycle"), "idle", "child activity does not invent a parent loop");
                await page.reload();
                await connected(page);
                assert.equal(await family(page), "Descendant sessions: 2; active direct children: 1", "two active descendants are one direct child");
                for (const { name, completion, second } of running) {
                    model.release(`status-${name}`);
                    await Promise.race([second, completion.then(() => assert.fail(`${name} completed before its second call began`))]);
                }
                for (const { name, request, completion } of running.toReversed()) {
                    model.release(`status-${name}`);
                    await completion;
                    request.close();
                }
                await page.waitForFunction(() => document.querySelector("#session-descendants > summary")?.getAttribute("aria-label") === "Descendant sessions: 2; active direct children: 0"
                    && document.querySelector('#session-status [data-text="input"]')?.textContent === "2k");
                assert.equal(await value(page, "input"), "2k", "descendant usage is the daemon's cumulative projection");
                assert.match(await page.locator('[data-status-field="usage"]').getAttribute("aria-label"), /Input: 2000\./u);
                assert.equal(await value(page, "cost"), "$?");
                assert.equal(await value(page, "lifecycle"), "idle");
                assert.equal(await value(page, "descendants"), "2", "completed sessions remain navigable");
                assert.deepEqual(await page.locator("#session-descendants [data-text=descendant-lifecycle]").allTextContents(), ["completed", "completed"]);
                assert.equal(model.requests.length, 5, "two calls per descendant plus the child's observation of its grandchild's result; no root inference");
                assert.deepEqual(model.errors, []);
                checkBrowser();
            } finally { await browser.close(); }
        }
    });

    await t.test("{§web-session-status} an actual wait counts down, freezes on disconnect and resumes from authoritative state", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        for (const engine of [chromium]) {
            model.reset();
            const workspace = `wait-status-${engine.name()}`;
            const setup = await controller(base);
            await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
            const browser = await launchBrowser(engine);
            const proxy = await disconnectProxy(base);
            try {
                const context = await browser.newContext();
                const checkBrowser = browserDiagnostics(context);
                const page = await context.newPage();
                const observations = [];
                onAcpSent(page, (body) => {
                    if (body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false) {
                        observations.push(body);
                    }
                });
                await page.goto(new URL(`/~/${workspace}#user`, proxy.url).href);
                await connected(page);
                await page.getByRole("textbox", { name: "Message", exact: true }).fill("Lifecycle fixture: wait-status.");
                await page.getByRole("button", { name: "Send", exact: true }).click();
                await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "parked");
                await model.streamStarted;
                await connected(page);
                const until = await deadline(page);
                assert.ok(Date.parse(until) > Date.now());
                const countdown = await value(page, "wait");
                await page.waitForFunction((previous) => document.querySelector('#session-status [data-text="wait"]')?.textContent !== previous, countdown);
                assert.equal(await value(page, "lifecycle"), "parked");
                assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).isEnabled(), true, "parked work remains stoppable");
                const liveConnectionCount = observations.length;
                const next = await value(page, "elapsed");
                await page.waitForFunction((previous) => document.querySelector('#session-status [data-text="elapsed"]')?.textContent !== previous, next);
                assert.equal(observations.length, liveConnectionCount, "clock repaint does not poll the daemon");
                assert.equal(await page.locator("[data-open-streams]").count(), 0, "wait needs no separate open-stream inventory");
                proxy.drop();
                await connection(page, "disconnected");
                assert.equal(await value(page, "lifecycle"), "parked", "transport loss never settles the session");
                assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).isVisible(), true, "disconnection does not erase known live work");
                assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).isDisabled(), true);
                const frozen = { elapsed: await value(page, "elapsed"), wait: await value(page, "wait") };
                await setTimeout(1100);
                assert.deepEqual({ elapsed: await value(page, "elapsed"), wait: await value(page, "wait") }, frozen);
                assert.equal(model.requests.length, 1, "delivery loss does not wake or cancel work");
                checkBrowser([networkFailure("/acp"), networkFailure("/notifications")]);
                await page.getByRole("button", { name: "Reconnect", exact: true }).click();
                await connected(page);
                assert.equal(await value(page, "lifecycle"), "parked");
                assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).isEnabled(), true, "reconnection restores explicit cancellation");
                assert.equal(await deadline(page), until, "reattachment keeps the daemon deadline, not a new local timeout");
                assert.notEqual(await value(page, "wait"), frozen.wait);
                model.release("status-stream");
                await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "completed");
                await connected(page);
                assert.equal(await value(page, "wait"), "");
                assert.equal(await deadline(page), null);
                assert.equal(await value(page, "input"), "800");
                assert.equal(model.requests.length, 2);
                assert.deepEqual(model.errors, []);
                checkBrowser();
            } finally { await browser.close(); await proxy.close(); }
        }
    });

    await t.test("{§web-session-diagnostics} packed notices and Problems stay visible without stopping healthy work", { timeout: 60_000 }, async () => {
        const model = await startModel();
        try {
            await withDaemon({
                ...model.env, PLURNK_SERVICE_EXEC_CONCURRENCY: "invalid",
                PLURNK_MODEL_unavailable: "browser-fixture/browser-fixture", PLURNK_PROVIDERS_EFFORT_unavailable: "invalid",
            }, async (base) => {
                for (const engine of [chromium]) {
                    model.reset();
                    const workspace = `diagnostics-${engine.name()}`;
                    const setup = await controller(base);
                    await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext();
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        const observations = [];
                        onAcpSent(page, (body) => {
                            if (body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false) {
                                observations.push(body);
                            }
                        });
                        await page.goto(new URL(`/~/${workspace}#user`, base).href);
                        await connected(page);
                        const rows = page.locator("#session-diagnostics ul > li");
                        const notice = rows.filter({ hasText: "PLURNK_SERVICE_EXEC_CONCURRENCY" });
                        const problem = page.locator('#session-diagnostics li[data-diagnostic-type="problem"][data-diagnostic-level="error"]')
                            .filter({ hasText: /unavailable.*effort|effort.*unavailable/u });
                        await notice.waitFor();
                        await problem.waitFor();
                        assert.equal(await notice.getAttribute("data-diagnostic-type"), "notice");
                        assert.equal(await notice.getAttribute("data-diagnostic-level"), "warn");
                        assert.equal(await problem.getAttribute("data-diagnostic-type"), "problem");
                        assert.equal(await problem.getAttribute("data-diagnostic-level"), "error");
                        assert.match(await problem.locator("article").getAttribute("aria-label"), /^Error · /u);
                        assert.match(await problem.locator('pre').textContent(), /unavailable.*effort|effort.*unavailable/u);
                        assert.equal(await problem.locator("code").count(), 0, "the message is content, not a duplicated diagnostic payload");
                        assert.equal(await problem.locator("article > details").evaluate((node) => node.open), false);
                        assert.equal(await problem.locator("summary").isVisible(), true);
                        assert.equal(await page.locator("#session-status").getAttribute("data-connection"), "connected", "error-level diagnostic does not disconnect the session");
                        assert.equal(await value(page, "lifecycle"), "idle", "diagnostic severity does not drive session lifecycle");
                        assert.equal(await page.locator("[data-messages] > li").count(), 0, "configuration evidence is not a fabricated conversation");
                        await notice.evaluate((element) => { window.retainedNotice = element; });
                        const count = await rows.count();
                        const beforeRun = observations.length;
                        const run = await controller(base);
                        await run.send({ workspace, message: prompt("diagnostics") });
                        run.close();
                        await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "completed");
                        await connected(page);
                        assert.ok(observations.length > beforeRun, "completed turn reattaches passive observation");
                        assert.equal(await notice.count(), 1, "a replayed warning keeps its existing entry");
                        assert.equal(await problem.count(), 1, "a replayed Problem keeps its existing entry");
                        assert.equal(await rows.filter({ hasText: "engine:turn" }).count(), 0, "routine turn progress does not clutter diagnostics");
                        assert.equal(await rows.count(), count, "healthy turn execution adds no diagnostic entries");
                        assert.equal(await notice.evaluate((element) => element === window.retainedNotice), true);
                        assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, "Completed diagnostics.");
                        assert.equal(model.requests.length, 1);
                        await page.reload();
                        await connected(page);
                        await notice.waitFor();
                        await problem.waitFor();
                        assert.equal(await notice.count(), 1, "a fresh page projects the daemon's configuration warning again");
                        assert.equal(await problem.count(), 1, "a fresh page projects the daemon's catalog Problem again");
                        assert.equal(await notice.locator("details").count(), 0, "reload retains the content-first diagnostic projection");
                        assert.equal(model.requests.length, 1, "diagnostics and refresh never execute work");
                        assert.deepEqual(model.errors, []);
                        checkBrowser();
                    } finally { await browser.close(); }
                }
            });
        } finally { await model.close(); }
    });

    await t.test("{§web-conversation-content} hostile model output stays inert through authenticated SDK delivery and replay", { timeout: 60_000 }, async () => {
        const model = await startModel();
        const idp = await startMockOidcIdp({ autoApprove: true });
        try {
            await withDaemon({ ...model.env, ...idp.env }, async (base) => {
                const token = idp.mintToken();
                for (const engine of engines) {
                    model.reset();
                    const workspace = `content-security-${engine.name()}`;
                    const setup = controller(base, token);
                    await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
                    setup.close();
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext();
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        const unexpected = [];
                        await context.route("**/*", (route) => {
                            const url = new URL(route.request().url());
                            if ((url.origin === new URL(base).origin || url.origin === new URL(idp.issuer).origin) && url.pathname !== "/security-probe") {
                                return route.continue();
                            }
                            unexpected.push(url.href);
                            return route.abort();
                        });
                        const path = new URL(`/~/${workspace}#user`, base).href;
                        await page.goto(path);
                        await page.waitForURL((url) => new URL(url).pathname === `/~/${workspace}`);
                        await connected(page);
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                            Object.assign(networkFailure("/acp"), { optional: true }),
                        ]);
                        const readHeader = () => page.locator("body > header").evaluate((element) => element.outerHTML);
                        const header = await readHeader();
                        const run = controller(base, token);
                        await run.send({ workspace, message: prompt("content-security") });
                        run.close();
                        assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, contentAttack, "the protocol preserves the source; the browser owns its interpretation");
                        const verify = async () => {
                            await connected(page);
                            await page.waitForFunction(() => [...document.querySelectorAll('[data-message-role="assistant"] > article strong')].some((element) => element.textContent === "Readable evidence"));
                            const note = page.locator('[data-messages] [data-plurnk-type="note"]');
                            assert.equal(await note.count(), 1);
                            assert.equal(/** @type {any} */ (run.messages.flatMap((message) => ("toolCalls" in message ? message.toolCalls : undefined) ?? []).find((call) => call.name === "note").rawInput).body, contentAttack);
                            assert.equal(await note.locator("article > details > pre").textContent(), contentAttack);
                            assert.equal(await note.locator("pre > *").count(), 0, "note content cannot become HTML elements");
                            assert.equal(await page.locator("[data-messages]").locator("article script, article img, article form, article [id]").count(), 0);
                            assert.deepEqual(await page.locator("[data-messages] article [data-bind]").evaluateAll((elements) => elements.map((element) => ({
                                tag: element.tagName, binding: element.dataset.bind, action: element.dataset.action,
                                role: element.closest("[data-message-role]").dataset.messageRole,
                            }))), [
                                { tag: "PRE", binding: "aria-busy:body-pending", action: undefined, role: "reasoning" },
                            ],
                            "bindings belong to the document-owned reasoning reader, never authored content");
                            assert.equal(await page.locator('[data-message-role="assistant"] article [data-text]').count(), 0, "rich content cannot add bindings; literal result templates retain their owned text slot");
                            assert.equal(await page.locator('[data-messages] article a[href^="javascript:"]').count(), 0);
                            assert.equal(await page.locator("#session-status").count(), 1);
                            assert.equal(await readHeader(), header);
                            assert.equal(await page.getByRole("banner").getByRole("button", { name: "Sign out", exact: true }).count(), 1);
                            assert.equal(await page.evaluate(() => window.contentExecuted), undefined);
                            await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "completed");
                            assert.equal(await value(page, "lifecycle"), "completed");
                        };
                        await verify();
                        await page.reload();
                        await verify();
                        assert.equal(page.url(), path);
                        assert.equal(model.requests.length, 1, "refresh replays evidence without executing work");
                        assert.deepEqual(model.errors, []);
                        assert.deepEqual(unexpected, [], "neither live output nor replay requests authored media");
                        checkBrowser();
                    } finally { await browser.close(); }
                }
            });
        } finally { await Promise.allSettled([model.close(), idp.close()]); }
    });

    await t.test("{§web-working-notes} packed note calls expose semantic bodies and correlated results live and on replay", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        for (const engine of [chromium]) {
            model.reset();
            const workspace = `notes-${engine.name()}`;
            const setup = await controller(base);
            await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
            const browser = await launchBrowser(engine);
            try {
                const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
                const checkBrowser = browserDiagnostics(context);
                const page = await context.newPage();
                await page.goto(new URL(`/~/${workspace}#user`, base).href);
                await connected(page);
                const run = await controller(base);
                await run.send({ workspace, message: prompt("notes") });
                run.close();
                const verify = async () => {
                    const notes = page.locator('[data-messages] [data-plurnk-type="note"]');
                    await page.waitForFunction(() => document.querySelectorAll('[data-messages] [data-plurnk-type="note"]').length === 3);
                    const note = notes.first();
                    assert.equal(await note.locator("section, div, ul").count(), 0);
                    assert.equal(await note.locator("article > details > summary").count(), 1);
                    assert.equal(await note.locator("details").evaluate((node) => node.open), false);
                    await page.locator("[data-prompt-work] > summary").click();
                    assert.deepEqual(await notes.evaluateAll((rows) => rows.map((row) => row.querySelector('[data-plurnk-field="aside"]')?.textContent ?? "")), ["fact", "idea", ""]);
                    assert.equal(await note.getByRole("article", { name: "note", exact: true }).count(), 1);
                    assert.equal(await note.locator("article > details > pre").textContent(), "A **working fact**, not the answer.");
                    const args = /** @type {any} */ (run.messages.flatMap((message) => ("toolCalls" in message ? message.toolCalls : undefined) ?? []).find((call) => call.name === "note").rawInput);
                    assert.equal(args.body, "A **working fact**, not the answer.");
                    assert.equal(args.aside, "fact");
                    const id = await note.getAttribute("data-call-id");
                    const result = page.locator(`[data-message-role="tool"][data-tool-call-id="${id}"]`);
                    assert.equal(await result.count(), 0, "the real immediate receipt completes its call's summary");
                    assert.equal(await note.getAttribute("data-plurnk-status"), "200");
                    assert.ok(run.messages.some((message) => message.role === "tool" && message.toolCallId === id), "folding the presentation does not delete SDK evidence");
                    assert.ok(await page.locator('[data-message-role="assistant"] > article').filter({ hasText: "Completed notes." }).count());
                    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                    return notes.evaluateAll((items) => items.map((item) => item.dataset.callId));
                };
                const ids = await verify();
                await page.reload();
                await connected(page);
                assert.deepEqual(await verify(), ids);
                assert.equal(model.requests.length, 1, "replay starts no inference");
                assert.deepEqual(model.errors, []);
                checkBrowser();
            } finally { await browser.close(); }
        }
    });

    await t.test("{§web-footnote-content} packed SDK delivery and replay retain message-local native footnotes", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        for (const engine of [chromium]) {
            model.reset();
            const workspace = `footnotes-${engine.name()}`;
            const setup = await controller(base);
            await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
            const browser = await launchBrowser(engine);
            try {
                const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
                const checkBrowser = browserDiagnostics(context);
                const page = await context.newPage();
                await page.goto(new URL(`/~/${workspace}#user`, base).href);
                await connected(page);
                const run = await controller(base);
                await run.send({ workspace, message: prompt("footnotes") });
                run.close();
                assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, footnoteAnswer);
                const verify = async () => {
                    await connected(page);
                    await page.waitForFunction(() => document.querySelector('[data-message-role="assistant"]:not([data-call-id]) article section[aria-label="Footnotes"]'));
                    const answer = page.locator('[data-message-role="assistant"]:not([data-call-id]) > article').filter({ has: page.locator("section") });
                    const note = page.locator('[data-messages] [data-plurnk-type="note"]');
                    await page.locator("[data-prompt-work] > summary").click();
                    assert.equal(await note.getByRole("article", { name: "note", exact: true }).count(), 1);
                    assert.equal(/** @type {any} */ (run.messages.flatMap((message) => ("toolCalls" in message ? message.toolCalls : undefined) ?? []).find((call) => call.name === "note").rawInput).body, footnoteAnswer);
                    assert.equal(await note.locator("article > details > pre").textContent(), footnoteAnswer);
                    assert.equal(await note.locator("[id], sup, section").count(), 0, "working notes cannot create footnote navigation");
                    const ids = await answer.locator("[id]").evaluateAll((elements) => elements.map(({ id }) => id));
                    assert.equal(ids.length, 5);
                    assert.equal(new Set(ids).size, ids.length);
                    assert.deepEqual(await answer.locator('section > ol > li > p:first-child').allTextContents(), ["First definition.", "Second definition."]);
                    assert.equal(await answer.locator("sup > a").count(), 3);
                    const reference = answer.locator("sup > a").nth(1);
                    const referenceId = await reference.getAttribute("id");
                    await reference.click();
                    assert.equal(await answer.locator(":target").count(), 1, "navigation stays within its answer");
                    await answer.getByRole("link", { name: "Back to reference 1.2", exact: true }).click();
                    assert.equal(await page.locator(":target").getAttribute("id"), referenceId);
                    assert.equal(await page.locator("#session-status").getAttribute("data-connection"), "connected");
                    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                    return ids;
                };
                const ids = await verify();
                await page.reload();
                assert.deepEqual(await verify(), ids);
                assert.equal(model.requests.length, 1, "navigation and replay do not start inference");
                assert.deepEqual(model.errors, []);
                checkBrowser();
            } finally { await browser.close(); }
        }
    });

    await t.test("{§web-math-content} the packed session receives real messages and loads only local math assets", { timeout: 60_000 }, async () => {
        const { model, base } = await acquireSharedDaemon(withDaemon, false);
        for (const engine of [chromium]) {
            model.reset();
            const workspace = `math-${engine.name()}`;
            const setup = await controller(base);
            await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
            const browser = await launchBrowser(engine);
            try {
                const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
                const checkBrowser = browserDiagnostics(context);
                const page = await context.newPage();
                const requests = [];
                page.on("request", (request) => requests.push(request.url()));
                await page.goto(new URL(`/~/${workspace}#user`, base).href);
                await connected(page);
                assert.ok(!requests.some((path) => /math-renderer-|Temml-/u.test(path)), "no math code, style or font load before a formula exists");
                const run = await controller(base);
                await run.send({ workspace, message: prompt("math") });
                run.close();
                await page.locator("math mfrac").waitFor();
                assert.equal(await page.locator("math annotation").textContent(), String.raw`\mathscr{F}=\frac{a}{b}`);
                await page.evaluate(() => document.fonts.ready);
                assert.ok(requests.some((path) => /\/Temml-[^/]+\.woff2$/u.test(path)));
                assert.ok(requests.every((path) => new URL(path).origin === new URL(base).origin));
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                await page.reload();
                await connected(page);
                await page.locator("math mfrac").waitFor();
                assert.equal(model.requests.length, 1, "refresh renders retained math without inference");
                assert.deepEqual(model.errors, []);
                checkBrowser();
            } finally { await browser.close(); }
        }
    });

    await t.test("{§web-diagram-content} authenticated delivery and replay produce local static images", { timeout: 60_000 }, async () => {
        const model = await startModel();
        const idp = await startMockOidcIdp({ autoApprove: true });
        try {
            await withDaemon({ ...model.env, ...idp.env }, async (base) => {
                const token = idp.mintToken();
                const denied = await fetch(new URL("/render/mermaid", base), {
                    method: "POST",
                    headers: { "content-type": "application/json", origin: new URL(base).origin },
                    body: JSON.stringify({ source: "flowchart LR\n A-->B" }),
                });
                assert.equal(denied.status, 401, "the packed compiler enforces Bearer credential admission");
                assert.equal((await denied.json()).status, 401);
                for (const engine of [chromium]) {
                    model.reset();
                    const workspace = `diagrams-${engine.name()}`;
                    const setup = controller(base, token);
                    await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
                    setup.close();
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        const requests = [];
                        const unexpected = [];
                        page.on("request", (request) => requests.push(request.url()));
                        await context.route("**/*", (route) => {
                            const url = new URL(route.request().url());
                            if (url.origin === new URL(base).origin || url.origin === new URL(idp.issuer).origin) return route.continue();
                            unexpected.push(url.href);
                            return route.abort();
                        });
                        const path = new URL(`/~/${workspace}#user`, base).href;
                        await page.goto(path);
                        await page.waitForURL((url) => new URL(url).pathname === `/~/${workspace}`);
                        await connected(page);
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                            Object.assign(networkFailure("/acp"), { optional: true }),
                        ]);
                        assert.ok(!requests.some((reqUrl) => reqUrl.endsWith("/render/mermaid")), "an idle session requests no compilation");
                        const run = controller(base, token);
                        await run.send({ workspace, message: prompt("diagrams") });
                        run.close();
                        assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, diagramContent);
                        const verify = async () => {
                            const figure = page.locator('[data-message-role="assistant"] [data-diagram]:not([hidden])');
                            await figure.waitFor();
                            assert.equal(await figure.locator("img").evaluate((image) => image.complete && image.naturalWidth > 0 && image.src.startsWith("data:image/svg+xml;")), true);
                            assert.equal(await figure.getAttribute("data-diagram-url"), null, "the SVG is held once, by the image");
                            assert.equal(await figure.locator("details").evaluate((element) => element.open), false);
                            await figure.getByText("Diagram source", { exact: true }).click();
                            assert.equal(await figure.locator("pre code").innerText(), "flowchart LR\n Client --> Daemon\n");
                            assert.equal(await page.locator("[data-messages]").locator("article svg, article iframe, article style").count(), 0);
                            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                        };
                        await verify();
                        await page.reload();
                        await connected(page);
                        await verify();
                        assert.ok(requests.some((reqUrl) => reqUrl.endsWith("/render/mermaid")));
                        assert.ok(!requests.some((reqUrl) => /mermaid-renderer|\.wasm$/u.test(reqUrl)), "compiler stays on the daemon");
                        assert.deepEqual(unexpected, [], "no remote renderer or font requests");
                        assert.equal(model.requests.length, 1, "refresh renders retained diagrams without inference");
                        assert.deepEqual(model.errors, []);
                        checkBrowser();
                    } finally { await browser.close(); }
                }
            });
        } finally { await Promise.allSettled([model.close(), idp.close()]); }
    });

    await t.test("{§web-diagram-content} a page with more diagrams than the service admits at once renders them all", { timeout: 60_000 }, async () => {
        const model = await startModel();
        try {
            await withDaemon({ ...model.env, PLURNK_WEB_DIAGRAM_PENDING: "1", PLURNK_WEB_DIAGRAM_THREADS: "1" }, async (base) => {
                for (const engine of [chromium]) {
                    model.reset();
                    const workspace = `burst-${engine.name()}`;
                    const setup = await controller(base);
                    await setup.send({ workspace, action: { kind: "session/set_config_option", configId: "model", value: "browser" } });
                    // One loop with two diagram bodies, the message's and the reply's, which replay renders together.
                    const run = await controller(base);
                    await run.send({
                        workspace,
                        message: { id: crypto.randomUUID(), role: "user", content: "Lifecycle fixture: diagrams.\n\n```mermaid\nflowchart LR\n Browser --> Web\n```" },
                    });
                    run.close();
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext();
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        // Replay renders both bodies at once: two compilations against an admission of one.
                        await page.goto(new URL(`/~/${workspace}#user`, base).href);
                        await connected(page);
                        const held = () => page.evaluate(() => ({
                            rendered: document.querySelectorAll("[data-messages] [data-diagram]:not([hidden])").length,
                            refused: document.querySelectorAll("[data-messages] [data-diagram-error]").length,
                            sources: document.querySelectorAll("[data-messages] [data-mermaid]").length,
                        }));
                        try {
                            await page.waitForFunction(() => document.querySelectorAll(
                                "[data-messages] [data-diagram]:not([hidden]), [data-messages] [data-diagram-error]").length === 2, null, { timeout: 15_000 });
                        } catch (cause) { throw new Error(`Two diagrams did not settle: ${JSON.stringify(await held())}`, { cause }); }
                        assert.deepEqual(await held(), { rendered: 2, refused: 0, sources: 0 }, "both diagrams render; none is refused");
                        assert.equal(model.requests.length, 1);
                        checkBrowser();
                    } finally { await browser.close(); }
                }
            });
        } finally { await model.close(); }
    });

    await t.test("{§web-session-conversation} the packed page projects live SDK messages and passive replay without owning work", { timeout: 60_000 }, async () => {
        const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-web-conversation-"));
        const model = await startModel();
        await writeFile(join(projectRoot, "witness.txt"), "cobalt heron\n");
        try {
            await withDaemon({ ...model.env, PLURNK_MEMBERS_witness: "witness.txt" }, async (base) => {
                for (const engine of engines) {
                    model.reset();
                    const workspace = `conversation-${engine.name()}`;
                    const setup = await controller(base);
                    let created;
                    await setup.send({
                        workspace,
                        projectRoot,
                        action: { kind: "session/set_config_option", configId: "model", value: "browser" },
                    }, { onSettled: ({ result }) => { created = result; } });
                    assert.equal(created?.ok, true, JSON.stringify(created));
                    const run = await controller(base);
                    let completion;
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext({ viewport: { width: 420, height: 700 } });
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        const requests = [];
                        const acpSent = [];
                        page.on("request", (request) => requests.push(request));
                        onAcpSent(page, (body) => acpSent.push(body));
                        await page.goto(new URL(`/~/${workspace}#user`, base).href);
                        await connected(page);
                        assert.equal(model.requests.length, 0, "viewing an idle session starts no inference");
                        completion = run.send({ workspace, message: prompt("conversation") });
                        const workStrip = page.locator("[data-prompt-work]").first();
                        await workStrip.locator('[data-operation-tally="reasoning"]').waitFor({ state: "attached" });
                        assert.equal(await workStrip.getAttribute("data-work-running"), "true",
                            "{§web-session-reasoning} live reasoning surfaces as a running glyph pill, never a separate panel");
                        assert.equal(model.requests.length, 1, "only the controlling request starts inference");
                        model.release("conversation");
                        await completion;
                        await page.getByText("Completed conversation.", { exact: true }).waitFor();
                        await connected(page);
                        assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, "Completed conversation.");
                        assert.equal(await workStrip.getAttribute("data-work-running"), null);
                        const reasoning = page.locator('[data-message-role="reasoning"]').first();
                        await reasoning.waitFor({ state: "attached" });
                        assert.equal(await reasoning.locator("details").getAttribute("open"), null);
                        assert.equal(requests.some((request) => entryRequest(request, "reasoning")), false,
                            "completed reasoning is a reference, not an automatic fetch");
                        await page.locator("[data-prompt-work] > summary").first().click();
                        await reasoning.locator("summary").click();
                        await reasoning.locator("[data-body-reference]").scrollIntoViewIfNeeded();
                        await reasoning.locator('[data-body-state="loaded"]').waitFor();
                        assert.equal(await reasoning.locator('[data-body-reference]').textContent(), "Considering conversation.");
                        await reasoning.evaluate((element) => { window.observedReasoning = element; window.observedBody = element.querySelector("[data-body-reference]"); });
                        const ids = () => page.locator("[data-messages] [data-message-id]").evaluateAll((rows) => rows.map((row) => row.dataset.messageId));
                        const calls = await page.locator("[data-call-id]").evaluateAll((rows) => rows.map((row) => ({
                            id: row.dataset.callId, name: row.dataset.plurnkType, body: row.querySelector("article > details > pre")?.textContent ?? "",
                        })));
                        const reads = calls.filter(({ name }) => name === "read");
                        assert.equal(reads.length, 2);
                        const readRows = page.locator('[data-call-id][data-plurnk-type="read"]');
                        const successful = readRows.filter({ has: page.locator('[data-plurnk-field="count"]') });
                        assert.equal(await successful.locator("details").count(), 0, "successful read calls are semantic entries, not argument envelopes");
                        assert.equal(await successful.locator('[data-plurnk-field="path"]').textContent(), "witness.txt");
                        assert.equal(await successful.locator('[data-plurnk-field="scope"]').textContent(), "L1");
                        assert.equal(await successful.locator('[data-plurnk-field="pattern"]').textContent(), "/cobalt/");
                        assert.equal(await successful.locator('[data-plurnk-field="count"]').textContent(), "1 line");
                        assert.equal(await successful.locator('[data-plurnk-field="heading"]').innerText(), "selected evidence");
                        const successfulId = await successful.getAttribute("data-call-id");
                        const evidence = run.messages.find((message) => message.role === "tool" && message.toolCallId === successfulId);
                        assert.equal((await inspectResult(evidence.content, undefined, base)).content, "cobalt heron", "actual read bytes remain accessible through the public evidence resource");
                        const missing = run.messages.filter(({ role }) => role === "tool")
                            .flatMap(({ content }) => typeof content === "string" ? [JSON.parse(content)] : []).find(({ problem }) => problem?.title === "Entry not found");
                        assert.ok(missing, "the fixture actually produced a missing-entry Problem");
                        const missingCall = reads.find(({ id }) => id !== successfulId);
                        assert.equal(
                            missingCall?.body,
                            missing.problem.recovery ? `Recovery: ${missing.problem.recovery}` : "",
                            "failed read discloses only supplied wire recovery, never rawInput arguments",
                        );
                        const readOutcomes = await readRows.locator('[data-plurnk-field="outcome"]').allTextContents();
                        assert.ok(readOutcomes.some((text) => text.includes(missing.problem.detail) && !text.includes("Entry not found")), "the real operation diagnostic is visible content without title stuttering");
                        assert.equal(requests.filter((request) => entryRequest(request, "log")).length, 0, "the browser does not fetch read bodies for its summary");
                        assert.equal(await readRows.locator("a, button, [data-body-reference]").count(), 0);
                        for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
                            await page.emulateMedia({ colorScheme });
                            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "long literal receipts do not widen the viewport");
                            const incoming = page.locator('[data-message-role="user"]').first();
                            assert.equal(await incoming.getAttribute("data-plurnk-type"), "send", "the real daemon decorates incoming user messages");
                            const surface = (element) => element.evaluate((node) => {
                                if (node.matches?.('[data-message-role="user"]:has(> [data-prompt-work])')) {
                                    return getComputedStyle(node).backgroundColor;
                                }
                                return getComputedStyle(node.closest("article") ?? node.querySelector(":scope > article")).backgroundColor;
                            });
                            const colors = await Promise.all([incoming, successful, page.getByText("Completed conversation.", { exact: true })].map(surface));
                            assert.equal(new Set(colors).size, 3, `${colorScheme}: real user, work and delivered reply keep three distinct surfaces`);
                        }
                        await page.getByRole("textbox", { name: "Message", exact: true }).fill("Lifecycle fixture: reasoning-followup.");
                        await page.getByRole("button", { name: "Send", exact: true }).click();
                        await page.getByText("Completed reasoning-followup.", { exact: true }).waitFor();
                        await connected(page);
                        const upload = acpSent.find((body) => body?.method === "session/prompt");
                        assert.ok(upload, "the browser sent the follow-up through its real SDK");
                        assert.equal(upload.method, "session/prompt");
                        assert.equal(upload.params._meta.plurnk.reasoning, "link");
                        assert.equal(upload.params._meta.plurnk.bodies, "link");
                        assert.deepEqual(upload.params.prompt, [{ type: "text", text: "Lifecycle fixture: reasoning-followup." }]);
                        assert.equal(JSON.stringify(upload).includes("Considering conversation."), false,
                            "inspected full reasoning never enters a later prompt request");
                        assert.equal(await reasoning.evaluate((element) => element === window.observedReasoning), true, "passive replay retains the existing row");
                        assert.equal(await reasoning.locator("[data-body-reference]").evaluate((element) => element === window.observedBody), true);
                        assert.equal(await reasoning.locator("details").evaluate((element) => element.open), true, "native disclosure choice survives replay");
                        const beforeReload = await ids();
                        assert.equal(beforeReload.length, new Set(beforeReload).size, "reconnect does not duplicate messages");
                        await page.reload();
                        await connected(page);
                        await page.waitForFunction((count) => document.querySelectorAll("[data-messages] [data-message-id]").length === count, beforeReload.length);
                        assert.deepEqual(await ids(), beforeReload, "a fresh page reads the same SDK snapshot, without a browser history store");
                        assert.equal(model.requests.length, 3, "two original calls and one explicit follow-up; replay and refresh create none");
                        assert.equal(await page.locator('[data-message-role="reasoning"] [data-body-state="loaded"]').count(), 0);
                        assert.equal(requests.filter((request) => entryRequest(request, "reasoning")).length, 1,
                            "refresh does not re-fetch an inspected reasoning body");
                        assert.equal(requests.filter((request) => entryRequest(request, "log")).length, 0,
                            "reload does not fetch receipt bodies for summaries");
                        assert.deepEqual(model.errors, []);
                        assert.equal(await page.locator("#session-conversation form, #session-conversation textarea, #session-conversation [contenteditable]").count(), 0);
                        for (const input of acpSent.filter((body) => body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false)) {
                            assert.equal(input.method, "session/resume");
                            assert.equal(input.params.prompt, undefined);
                            assert.equal(input.params._meta.plurnk.reasoning, "link");
                            assert.equal(input.params._meta.plurnk.bodies, "link");
                        }
                        checkBrowser();
                    } finally {
                        run.abortRun();
                        run.close();
                        await completion;
                        await browser.close();
                    }
                }
            });
        } finally {
            await model.close();
            await rm(projectRoot, { recursive: true, force: true });
        }
    });

    await t.test("{§web-session-observer} {§web-oidc} the actual page observes consecutive loops, token refresh rotation, cancellation and workspace rename without owning work", { timeout: 60_000 }, async () => {
        const model = await startModel();
        const idp = await startMockOidcIdp({ autoApprove: true, accessTtlSec: 2 });
        try {
            await withDaemon({ ...model.env, ...idp.env }, async (base) => {
                const driverToken = idp.mintToken({ ttlSec: 3600 });
                for (const engine of [chromium]) {
                    model.reset();
                    const workspace = `~/observer-${engine.name()} @%/<draft>&"`;
                    const sessionId = "user";
                    const action = async (kind, parameters = {}, selected = workspace) => {
                        const agent = controller(base, driverToken);
                        let result;
                        await agent.send({ workspace: selected, action: { kind, ...parameters } }, {
                            onSettled: ({ result: outcome }) => { result = outcome; },
                        });
                        agent.close();
                        assert.equal(result?.ok, true, JSON.stringify(result));
                        return result.result;
                    };
                    const selectedResult = await action("session/set_config_option", { configId: "model", value: "browser" });
                    const selected = selectedResult._meta?.plurnk?.status?.model ?? { provider: "browser-fixture", model: "browser-fixture", effort: "" };
                    const { workspaces } = await action("workspace.list");
                    const identity = `${workspaces.find(({ name }) => name === workspace).id}#${sessionId}`;
                    const before = await action("workspace.sessions");
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext();
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        const observations = [];
                        const access = [];
                        onAcpSent(page, (body) => {
                            if (body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false) {
                                observations.push(body);
                            }
                        });
                        page.on("response", async (response) => {
                            try {
                                if (response.url() === `${idp.issuer}/token` && response.ok()) {
                                    access.push((await response.json()).access_token);
                                }
                            } catch {
                                // Response body may be released when navigation closes the context.
                            }
                        });
                        const path = directoryPath({ kind: "session", workspace, session: sessionId });
                        await page.goto(new URL(path, base).href);
                        const connected = () => page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                        const value = (key) => key === "lifecycle"
                            ? page.locator('#session-status [data-status-field="lifecycle"]').getAttribute("aria-label")
                            : page.locator(`#session-status [data-text="${key}"]`).textContent();
                        await connected();
                        assert.equal(await page.locator("#session-status").count(), 1, "the packed session page supplies the status surface");
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                            Object.assign(networkFailure("/acp"), { optional: true }),
                        ]);
                        assert.equal(await value("lifecycle"), "idle");
                        assert.equal(await value("input"), "0");
                        assert.equal(await value("cost"), "$0.0000");
                        assert.equal(await value("elapsed"), "");
                        assert.equal(await value("model"), "browser");
                        assert.ok((await page.locator('[data-status-field="model"]').getAttribute("aria-label")).includes(`${selected.provider}/${selected.model}`));
                        assert.equal(await value("effort"), selected.effort ?? "");
                        assert.equal(await value("wait"), "");
                        assert.equal(await family(page), "Descendant sessions: 0; active direct children: 0");
                        assert.equal(await page.locator("#session-descendants").isVisible(), false);
                        assert.equal(await page.locator('[data-status-field="preparation"]').isVisible(), false);
                        assert.equal(await page.locator("#session-status").evaluate((footer) =>
                            Boolean(document.querySelector("#session-conversation").compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING)
                            && Boolean(footer.compareDocumentPosition(document.querySelector('[aria-label="Session controls"]')) & Node.DOCUMENT_POSITION_FOLLOWING)), true,
                        "status follows conversation and precedes the real composer in document order");
                        assert.deepEqual(await action("workspace.sessions"), before);
                        assert.equal(model.requests.length, 0);

                        for (let turn = 1; turn <= 2; turn++) {
                            if (turn === 2) await setTimeout(2100);
                            const run = controller(base, driverToken);
                            const ready = Promise.withResolvers();
                            const completion = run.send({ workspace, message: prompt("held-session-page") }, {
                                onThoughtChunk: () => { ready.resolve(); },
                            });
                            await ready.promise;
                            await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "running");
                            const elapsed = await value("elapsed");
                            await page.waitForFunction((previous) => {
                                const value = document.querySelector('[data-text="elapsed"]')?.textContent;
                                return value !== "" && value !== previous;
                            }, elapsed);
                            if (turn === 1) {
                                await page.reload();
                                await connected();
                                assert.equal(run.isRunning, true, "refresh does not cancel the controlling request");
                                assert.equal(await value("lifecycle"), "running");
                                await page.getByRole("banner").getByRole("link", { name: "Search", exact: true }).click();
                                await page.waitForLoadState("load");
                                assert.equal(run.isRunning, true, "native navigation leaves the session running");
                                await page.goBack();
                                await connected();
                                assert.equal(await value("lifecycle"), "running");
                            }
                            model.release("held-session-page");
                            await completion;
                            run.close();
                            await page.waitForFunction((count) => document.querySelector('[data-text="input"]')?.textContent === String(400 * count)
                                && document.querySelector('[data-status-field="lifecycle"]')?.getAttribute("aria-label") === "completed", turn);
                            await connected();
                            assert.equal(await value("lifecycle"), "completed");
                            assert.equal(await value("input"), String(400 * turn));
                            assert.equal(await value("cost"), "$?");
                            assert.equal(model.requests.length, turn, "observation never submits a prompt");
                        }

                        const cancelled = controller(base, driverToken);
                        const ready = Promise.withResolvers();
                        let terminal;
                        const cancellation = cancelled.send({ workspace, message: prompt("held-page-cancel") }, {
                            onThoughtChunk: () => { ready.resolve(); },
                            onSettled: (event) => { terminal = event; },
                        });
                        await ready.promise;
                        await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "running");
                        const cancelAgent = controller(base, driverToken);
                        cancelAgent.sessionId = identity;
                        await cancelAgent.send({ action: { kind: "session/cancel", reason: "browser-stop" } });
                        cancelAgent.close();
                        await cancellation;
                        cancelled.close();
                        assert.equal(terminal?.stopReason, "cancelled");
                        assert.equal(terminal.meta.terminal.result.problem.reason, "browser-stop");
                        await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "cancelled");
                        await connected();
                        assert.equal(await page.getByRole("alert").isVisible(), false, "a cancelled session is not a disconnected observer");
                        assert.equal(model.requests.length, 3);

                        assert.ok(observations.length >= 5, "loop terminals, refresh and navigation reopen passive observations");
                        for (const input of observations) {
                            assert.equal(input.params.sessionId, identity);
                            assert.equal(input.method, "session/resume");
                            assert.equal(input.params.prompt, undefined);
                            assert.equal(input.params._meta?.plurnk?.workspace, undefined);
                        }
                        assert.deepEqual(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)]), [["plurnk_oidc_grant"], []]);
                        assert.ok(new Set(access).size > 1, "a later connection rotates to a fresh OIDC access_token after expiry");
                        for (const token of access) assert.equal((await page.content()).includes(token), false, "credentials never enter document state");
                        checkBrowser();
                        const after = await action("workspace.sessions");
                        assert.deepEqual(after.sessions.filter(({ origin }) => origin === "model").map(({ id, name }) => ({ id, name })),
                            before.sessions.map(({ id, name }) => ({ id, name })));

                        const renamed = `renamed observer ${engine.name()}`;
                        await action("workspace.rename", { name: renamed });
                        const afterRename = controller(base, driverToken);
                        afterRename.sessionId = identity;
                        const readyAfterRename = Promise.withResolvers();
                        const completionAfterRename = afterRename.send({ message: prompt("held-page-rename") }, {
                            onThoughtChunk: () => { readyAfterRename.resolve(); },
                        });
                        await readyAfterRename.promise;
                        await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "running");
                        model.release("held-page-rename");
                        await completionAfterRename;
                        afterRename.close();
                        await page.waitForFunction(() => document.querySelector('[data-status-field="lifecycle"]')?.getAttribute("aria-label") === "completed");
                        await connected();
                        assert.equal(observations.at(-1).params.sessionId, identity, "the open page reattaches by ID after another client renames its workspace");
                        assert.equal(await page.locator("header select[data-header-workspace-select]").inputValue(), renamed);
                        assert.equal(await page.locator("#session-reconnect").getAttribute("action"), directoryPath({ kind: "session", workspace: renamed, session: sessionId }));
                        assert.equal(await page.title(), `${renamed}#user — Plurnk`);
                        const renamedPath = directoryPath({ kind: "session", workspace: renamed, session: sessionId });
                        assert.equal(page.url(), new URL(renamedPath, base).href, "the workbench updates the live URL via history.replaceState on workspace/renamed");
                        const attempts = observations.length;
                        assert.equal((await page.goto(new URL(path, base).href)).status(), 200, "static shell serves 200 and resolves missing workspace over /acp");
                        await page.locator("#error-title").waitFor();
                        assert.equal(await page.title(), "404 Not Found — Plurnk");
                        assert.equal(observations.length, attempts, "a missing directory starts no observation");
                        await page.goto(new URL(renamedPath, base).href);
                        await connected();
                        assert.equal(observations.at(-1).params.sessionId, identity);
                        assert.equal(await value("lifecycle"), "completed");
                        const stableSessions = (sessions) => sessions.map(({ lifecycle, ...identity }) => identity);
                        assert.deepEqual(stableSessions((await action("workspace.sessions", {}, renamed)).sessions), stableSessions(after.sessions),
                            "qualified control and named navigation preserve session identities, lineage and ownership; only the loop lifecycle changes");
                        assert.equal(model.requests.length, 4);
                        assert.deepEqual(model.errors, []);
                        checkBrowser();
                    } finally { await browser.close(); }
                }
            });
        } finally { await Promise.allSettled([model.close(), idp.close()]); }
    });

    await t.test("{§web-session-observer} {§web-oidc} sign-out ends page observation, not independently controlled work", { timeout: 60_000 }, async () => {
        const model = await startModel();
        const idp = await startMockOidcIdp({ autoApprove: false });
        try {
            await withDaemon({ ...model.env, ...idp.env }, async (base) => {
                const driverToken = idp.mintToken();
                for (const engine of [chromium]) {
                    model.reset();
                    const workspace = `observer-revocation-${engine.name()}`;
                    const run = controller(base, driverToken);
                    const ready = Promise.withResolvers();
                    const completion = run.send({ workspace, message: prompt("held-page-revocation") }, {
                        onThoughtChunk: () => { ready.resolve(); },
                    });
                    await ready.promise;
                    const browser = await launchBrowser(engine);
                    try {
                        const context = await browser.newContext();
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        let attempts = 0;
                        onAcpSent(page, (body) => {
                            if (body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false) attempts++;
                        });
                        await page.goto(new URL(`/~/${workspace}#user`, base).href);
                        await page.waitForURL((url) => new URL(url).origin === idp.issuer && new URL(url).pathname === "/authorize");
                        await page.getByRole("button", { name: "Continue", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === `/~/${workspace}`);
                        await connected(page);
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                            Object.assign(networkFailure("/acp"), { optional: true }),
                        ]);
                        assert.equal(await value(page, "lifecycle"), "running");
                        const second = await context.newPage();
                        await second.goto(new URL("/search", base).href);
                        await second.getByRole("button", { name: "Sign out", exact: true }).click();
                        await second.waitForURL((url) => new URL(url).origin === idp.issuer && new URL(url).pathname === "/authorize");
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "signed-out");
                        assert.equal(await page.getByRole("img", { name: "Disconnected", exact: true }).isVisible(), true);
                        const frozen = await value(page, "elapsed");
                        assert.equal(run.isRunning, true);
                        assert.equal(await page.getByRole("alert").isVisible(), true);
                        assert.equal(await page.getByRole("button", { name: "Sign in", exact: true }).isVisible(), true);
                        assert.equal(await page.getByRole("button", { name: "Reconnect", exact: true }).isVisible(), false);
                        await setTimeout(1100);
                        assert.equal(await value(page, "elapsed"), frozen, "a disconnected clock cannot pretend to be live");
                        assert.equal(attempts, 1, "sign-out does not start a reconnection loop");
                        model.release("held-page-revocation");
                        await completion;
                        assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, "Completed held-page-revocation.");
                        assert.equal(model.requests.length, 1);
                        checkBrowser([
                            Object.assign(httpFailure("/acp", 401), { optional: true }),
                            Object.assign(httpFailure("/notifications", 401), { optional: true }),
                        ]);
                        await page.getByRole("button", { name: "Sign in", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).origin === idp.issuer && new URL(url).pathname === "/authorize");
                        assert.equal(await page.getByRole("button", { name: "Continue", exact: true }).isVisible(), true);
                        checkBrowser();
                    } finally { run.abortRun(); run.close(); await completion.catch(() => {}); await browser.close(); }
                }
            });
        } finally { await Promise.allSettled([model.close(), idp.close()]); }
    });

    await t.test("{§web-session-observer} manual-mode pages leave approvals undecided and expose network loss and shutdown", { timeout: 90_000 }, async () => {
        const model = await startModel();
        try {
            for (const engine of [chromium]) {
                model.reset();
                await withDaemon({ ...model.env, PLURNK_SERVICE_PROPOSALS: "review" }, async (base, daemon) => {
                    const run = controller(base);
                    const parameters = { workspace: "observer-approval" };
                    await run.send({ ...parameters, message: prompt("approval") });
                    assert.equal(run.pendingGates.length, 1);
                    const browser = await launchBrowser(engine);
                    const proxy = await disconnectProxy(base);
                    try {
                        const context = await browser.newContext();
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        const requests = [];
                        const observations = [];
                        page.on("request", (request) => requests.push(request));
                        onAcpSent(page, (body) => {
                            if (body?.method === "session/resume" && body?.params?._meta?.plurnk?.control === false) {
                                observations.push(body);
                            }
                        });
                        await page.goto(new URL("/search", proxy.url).href);
                        assert.equal(
                            requests.some((request) => /\/(?:session-[A-Za-z0-9_-]{8}|session-commands-[^/]+|workspace-workbench-[^/]+)\.js$/u.test(new URL(request.url()).pathname)),
                            false,
                            "directory navigation needs no session runtime",
                        );
                        await page.goto(new URL("/~/observer-approval#user", proxy.url).href);
                        await connection(page, "interrupted");
                        assert.equal(await page.getByRole("img", { name: "Disconnected", exact: true }).isVisible(), false,
                            "an ordinary held approval remains connected");
                        assert.equal(await page.getByRole("form", { name: "Review requests", exact: true }).isVisible(), true);
                        assert.equal(await page.locator('[data-requests] input:checked').count(), 0, "passive discovery chooses nothing");
                        assert.equal(model.requests.length, 1, "the approval remains pending");
                        assert.equal(observations.length, 1, "one held passive observation");
                        for (const request of requests) assert.equal(request.headers().authorization, undefined);
                        await run.send({
                            ...parameters,
                            resolutions: [{
                                id: run.pendingGates[0].id,
                                method: "session/request_permission",
                                response: { outcome: { outcome: "selected", optionId: "allow_once" } },
                            }],
                        });
                        assert.equal(run.pendingGates.length, 0);
                        assert.equal(run.messages.findLast(({ role }) => role === "assistant").content, "Completed approval.");
                        run.close();
                        await page.waitForFunction(() => document.querySelector('#session-status [data-status-field="lifecycle"]')?.getAttribute("aria-label") === "completed");
                        await connected(page);
                        assert.equal(model.requests.length, 2);
                        checkBrowser();

                        proxy.drop();
                        await connection(page, "disconnected");
                        assert.equal(await page.getByRole("img", { name: "Disconnected", exact: true }).isVisible(), true);
                        const observationsAfterLoss = observations.length;
                        const card = page.locator('#session-connection');
                        assert.equal(await card.isVisible(), true);
                        for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
                            await page.emulateMedia({ colorScheme });
                            const style = await card.evaluate((element) => ({ padding: getComputedStyle(element).paddingInlineStart, shadow: getComputedStyle(element).boxShadow }));
                            assert.ok(parseFloat(style.padding) > 0);
                            assert.notEqual(style.shadow, "none");
                        }
                        checkBrowser([networkFailure("/acp"), networkFailure("/notifications")]);
                        await connected(page);
                        await page.waitForFunction(() => document.querySelector("#workspace-tabs")?.dataset.notifications === "connected");
                        assert.ok(observations.length > observationsAfterLoss, "passive observation automatically recovers after transient network loss");
                        assert.equal(await page.getByRole("img", { name: "Disconnected", exact: true }).isVisible(), false);
                        assert.equal(await value(page, "input"), "800");
                        await daemon.stop();
                        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "disconnected");
                        assert.equal(await card.isVisible(), true);
                        assert.match(await card.innerText(), /The PLURNK service is shutting down\./u, "the protocol failure is retained, not replaced with generic transport closure");
                        assert.equal(model.requests.length, 2);
                        assert.deepEqual(model.errors, []);
                        checkBrowser();
                    } finally { await browser.close(); await proxy.close(); }
                });
            }
        } finally { await model.close(); }
    });
}
