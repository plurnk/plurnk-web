import assert from "node:assert/strict";
import { firefox } from "playwright";
import { engines } from "./engines.js";
import conversationFixture from "./conversation-fixture.js";
import browserDiagnostics, { httpFailure } from "./browser-diagnostics.js";

const message = (id, content = id) => ({ id, role: "user", content });
const userChunk = (id, text = id) => ({ sessionUpdate: "user_message_chunk", messageId: id, content: { type: "text", text } });
const toUpdate = (m) => {
    if (m.role === "assistant" && m.toolCalls?.[0]) {
        const tc = m.toolCalls[0];
        return {
            sessionUpdate: "tool_call",
            messageId: m.id,
            toolCallId: tc.toolCallId,
            name: tc.name,
            title: tc.name,
            rawInput: tc.rawInput,
            status: "pending",
            _meta: tc._meta,
        };
    }
    if (m.role === "tool") {
        return {
            sessionUpdate: "tool_call_update",
            toolCallId: m.toolCallId,
            status: "completed",
            rawOutput: m.content,
            _meta: { plurnk: { messageId: m.id } },
        };
    }
    return userChunk(m.id, m.content);
};
const pageEnvelope = (messages, older = null) => ({
    session: "7#session1",
    history: { older },
    updates: messages.map(toUpdate),
});
const snapshot = (messages, older) => ({
    updates: messages.map((m) => userChunk(m.id, m.content)),
    result: { _meta: { plurnk: { history: { older } } } },
});

export default async function verifyHistory(t) {
    const fixture = await conversationFixture(new URL("./history-entry.js", import.meta.url));
    try {
        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                const browser = await engine.launch();
                try {
                    const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
                    const check = browserDiagnostics(context);
                    const origin = new URL(fixture.url).origin;
                    await context.addInitScript((acpOrigin) => {
                        if (location.protocol === "about:") return;
                        localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                            acpOrigin,
                            issuer: "http://idp.test",
                            clientId: "plurnk-web",
                            tokenEndpoint: "http://idp.test/token",
                            accessToken: "history-test",
                        }));
                    }, origin);
                    const page = await context.newPage();
                    const requests = [];
                    const reads = [];
                    const pages = new Map();
                    /** @type {any} */
                    let events = [];
                    await page.route("**/history/**", async (route) => {
                        const address = new URL(route.request().url());
                        reads.push(address.pathname + address.search);
                        assert.equal(route.request().headers().authorization, "Bearer history-test");
                        const value = pages.get(address.pathname);
                        if (typeof value === "function") await value(route);
                        else await route.fulfill({ json: value });
                    });
                    fixture.onAcp((input) => {
                        requests.push(input);
                        const { updates = events, result = {} } = Array.isArray(events) ? { updates: events } : events;
                        return { updates, result, closeStream: true };
                    });
                    await page.goto(fixture.url);
                    await page.waitForFunction(() => typeof window.run === "function");
                    const run = () => page.evaluate(() => window.run());
                    const ids = () => page.locator("[data-messages] [data-message-id]").evaluateAll((rows) => rows.map((row) => row.dataset.messageId));
                    const settled = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                    const older = "/history/old?opaque=%2F%23%25";
                    const live = [message("current", "Current text.\n\n".repeat(35)), message("tail", "Newest text.")];
                    const old = [message("old", "Old text.\n\n".repeat(35)), message("current", "Stale current text.")];
                    pages.set("/history/old", pageEnvelope(old, null));
                    events = snapshot(live, older);
                    await run();
                    await settled();
                    assert.deepEqual(reads, [], "history is not prefetched");
                    await page.evaluate(() => {
                        window.saved = document.querySelector('[data-message-id="current"] article p');
                        const range = document.createRange(); range.selectNodeContents(window.saved);
                        getSelection().removeAllRanges(); getSelection().addRange(range);
                        document.querySelector('[data-history-boundary] form').requestSubmit();
                    });
                    await page.locator('[data-message-id="old"]').waitFor({ state: "attached" });
                    await settled();
                    assert.deepEqual(await ids(), ["old", "current", "tail"]);
                    assert.deepEqual(reads, [older], "opaque URL including escaped query is followed unchanged");
                    assert.equal(await page.evaluate(() => window.saved === document.querySelector('[data-message-id="current"] article p')), true);
                    assert.equal(await page.evaluate(() => getSelection().toString()), "Current text.");
                    await run();
                    assert.equal(requests.at(-1).params.messages, undefined, "actual SDK request excludes fetched history");
                    assert.deepEqual(reads, [older], "final pages never refetch on replay");

                    // Replacement snapshot retains explicitly loaded pages and marks the gap between them and the new window.
                    events = snapshot([message("next", "Next text.\n\n".repeat(20))], "/history/current");
                    await run();
                    await settled();
                    assert.deepEqual(await ids(), ["old", "current", "next"], "replacement snapshot retains explicitly loaded pages alongside the new window");
                    assert.equal(await page.getByRole("button", { name: "Load earlier messages" }).count(), 1, "the reconnect gap is marked between retained and live content");

                    // Fresh component state, non-final page and late result through the real SDK.
                    await page.reload();
                    await page.waitForFunction(() => typeof window.run === "function");
                    const call = { id: "call-message", role: "assistant", toolCalls: [{ toolCallId: "call",
                        name: "read", rawInput: { target: { raw: "evidence.txt" } }, _meta: { plurnk: { op: "read" } } }] };
                    pages.set("/history/call", pageEnvelope([call], null));
                    events = snapshot([message("now")], "/history/call");
                    await run();
                    await page.getByRole("button", { name: "Load earlier messages" }).click();
                    await page.locator('[data-call-id="call"]').waitFor({ state: "attached" });
                    const result = { id: "receipt", role: "tool", toolCallId: "call", content: '{"status":200,"path":"evidence.txt","range":{"returned":[1,2]}}' };
                    events = [{ sessionUpdate: "tool_call_update", toolCallId: result.toolCallId, status: "completed", rawOutput: result.content, _meta: { plurnk: { messageId: result.id } } }];
                    await run();
                    assert.deepEqual(await ids(), ["call-message", "now"], "immediate late result completes its original operation row exactly once");
                    assert.equal(await page.locator('[data-call-id="call"] [data-plurnk-field="count"]').textContent(), "2 lines");
                    const readCount = reads.length;
                    pages.set("/history/call", (route) => route.fulfill({ status: 503, json: { title: "Unavailable" } }));
                    events = snapshot([message("now")], "/history/call");
                    await run();
                    await page.getByRole("alert").filter({ hasText: "Read request failed (503)." }).waitFor();
                    assert.equal(await page.locator('[data-call-id="call"] [data-plurnk-field="count"]').textContent(), "2 lines", "failed revalidation cannot hide a confirmed result");
                    check(engine !== firefox ? [httpFailure("/history/call", 503)] : []);
                    pages.set("/history/call", pageEnvelope([call, result], null));
                    await page.getByRole("button", { name: "Load earlier messages" }).click();
                    await page.waitForFunction(() => !document.querySelector('[data-history-boundary] [aria-busy="true"]'));
                    await settled();
                    assert.equal(reads.length, readCount + 2, "non-final page revalidates on snapshot, then only on explicit retry after failure");
                    await run();
                    assert.equal(reads.length, readCount + 2, "newly final page stops revalidation");
                    assert.deepEqual(await ids(), ["call-message", "now"]);
                    assert.ok(!JSON.stringify(requests.at(-1)).includes("call-message"));

                    await page.reload();
                    await page.waitForFunction(() => typeof window.run === "function");
                    pages.set("/history/failure", (route) => route.fulfill({ status: 503, json: { title: "Unavailable" } }));
                    events = snapshot([message("retained")], "/history/failure");
                    await run();
                    await page.getByRole("button", { name: "Load earlier messages" }).click();
                    await page.getByRole("alert").filter({ hasText: "Read request failed (503)." }).waitFor();
                    assert.deepEqual(await ids(), ["retained"]);
                    check(engine !== firefox ? [httpFailure("/history/failure", 503)] : []);
                    pages.set("/history/failure", pageEnvelope([message("retried")], null));
                    await page.getByRole("button", { name: "Load earlier messages" }).click();
                    await page.locator('[data-message-id="retried"]').waitFor();
                    assert.deepEqual(await ids(), ["retried", "retained"]);

                    // A stale read cannot reinsert an abandoned page after an advancing snapshot.
                    const held = Promise.withResolvers();
                    const started = Promise.withResolvers();
                    pages.set("/history/held", async (route) => {
                        started.resolve(); await held.promise;
                        await route.fulfill({ json: pageEnvelope([message("abandoned")], null) });
                    });
                    events = snapshot([message("new-window")], "/history/held");
                    await run();
                    await page.getByRole("button", { name: "Load earlier messages" }).click();
                    await started.promise;
                    events = snapshot([message("last-window")], null);
                    await run();
                    held.resolve();
                    await settled();
                    assert.ok(!(await ids()).includes("abandoned"));

                    // Scroll-up auto-loading: no prefetch at bottom, auto-loads topmost boundary when scrolling up within 160px, preserves scrollTop, pauses auto-retry on error, and leaves mid-stream reconnect gaps explicit.
                    await page.reload();
                    await page.waitForFunction(() => typeof window.run === "function");
                    reads.length = 0;
                    pages.set("/history/auto-1", pageEnvelope([
                        message("auto-mid-1", "Middle paragraph one.\n\n".repeat(16)),
                        message("auto-mid-2", "Middle paragraph two.\n\n".repeat(16)),
                    ], "/history/auto-0"));
                    pages.set("/history/auto-0", (route) => route.fulfill({ status: 503, json: { title: "Unavailable" } }));
                    events = snapshot([
                        message("auto-live-1", "Live paragraph one.\n\n".repeat(18)),
                        message("auto-live-2", "Live paragraph two.\n\n".repeat(18)),
                    ], "/history/auto-1");
                    await run();
                    await settled();
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        if (main) main.scrollTop = main.scrollHeight;
                    });
                    await settled();
                    assert.deepEqual(reads, [], "resting at the bottom never auto-fetches older history");

                    // Active upward scroll into the top margin triggers auto-load and preserves visual anchor.
                    const beforeAuto = await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        return { height: main.scrollHeight, top: main.scrollTop };
                    });
                    assert.ok(beforeAuto.top > 200, "fixture has real vertical overflow before scroll-up");
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        main.scrollTop = 100;
                    });
                    await page.locator('[data-message-id="auto-mid-1"]').waitFor({ state: "attached" });
                    await settled();
                    assert.deepEqual(reads, ["/history/auto-1"], "upward scroll within 160px auto-loads topmost boundary");
                    const afterAuto = await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        return { height: main.scrollHeight, top: main.scrollTop };
                    });
                    assert.ok(afterAuto.height > beforeAuto.height, "older messages increase scrollHeight");
                    assert.ok(afterAuto.top >= 100 + (afterAuto.height - beforeAuto.height) - 8, "scrollTop advances by prepended height to keep anchor steady");

                    // Scrolling up again triggers the next older boundary (/history/auto-0) which fails with 503; error pauses auto-retry on further upward scroll until explicit manual click.
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        main.scrollTop = 40;
                    });
                    await page.getByRole("alert").filter({ hasText: "Read request failed (503)." }).waitFor();
                    check(engine !== firefox ? [httpFailure("/history/auto-0", 503)] : []);
                    assert.deepEqual(reads, ["/history/auto-1", "/history/auto-0"]);
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        main.scrollTop = 220;
                    });
                    await settled();
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        main.scrollTop = 20;
                    });
                    await settled();
                    assert.deepEqual(reads, ["/history/auto-1", "/history/auto-0"], "failed boundary pauses scroll auto-load until explicit retry");

                    pages.set("/history/auto-0", pageEnvelope([message("auto-oldest", "Oldest text.\n\n".repeat(12))], null));
                    await page.getByRole("button", { name: "Load earlier messages" }).click();
                    await page.locator('[data-message-id="auto-oldest"]').waitFor({ state: "attached" });
                    await settled();
                    assert.deepEqual(await ids(), ["auto-oldest", "auto-mid-1", "auto-mid-2", "auto-live-1", "auto-live-2"]);

                    // Mid-stream reconnect gap is NOT auto-loaded when scrolling up.
                    events = snapshot([message("auto-after-gap", "Fresh live window.\n\n".repeat(18))], "/history/gap");
                    await run();
                    await settled();
                    const readsBeforeGapScroll = reads.length;
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        main.scrollTop = main.scrollHeight;
                    });
                    await settled();
                    await page.evaluate(() => {
                        const main = document.querySelector("#main");
                        main.scrollTop = 10;
                    });
                    await settled();
                    assert.equal(reads.length, readsBeforeGapScroll, "mid-stream reconnect gap stays explicit and never auto-loads on scroll");
                    assert.equal(await page.getByRole("button", { name: "Load earlier messages" }).count(), 1);
                    check();
                } finally { await browser.close(); }
            });
        }
    } finally { await fixture.server.close(); }
}
