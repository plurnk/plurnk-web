import assert from "node:assert/strict";
import test from "node:test";
import { engines } from "./engines.js";
import browserDiagnostics from "./browser-diagnostics.js";
import conversationFixture from "./conversation-fixture.js";
import verifyDiagnostics from "./diagnostics-browser.js";
import verifyStatus from "./status-browser.js";
import verifyShell from "./shell-browser.js";
import verifyBodies from "./body-browser.js";
import verifyReasoning from "./reasoning-browser.js";
import verifySemanticContent from "./semantic-browser.js";
import verifySurfaces from "./surfaces-browser.js";
import verifyReflow from "./reflow-browser.js";
import verifyDisclosures from "./disclosure-browser.js";

const messages = [
    { id: "question", role: "user", content: "Please inspect **the evidence**." },
    { id: "thought", role: "reasoning", content: "First I will inspect the file." },
    { id: "operations", role: "assistant", content: "", toolCalls: [
        { toolCallId: "call/one#%", name: "read", rawInput: { path: "witness.txt" } },
        { toolCallId: "call-two", name: "read", rawInput: { path: "missing.txt" } },
    ] },
    { id: "evidence", role: "tool", toolCallId: "call/one#%", content: "cobalt heron\n".repeat(40) },
    { id: "failure", role: "tool", toolCallId: "call-two", content: "Partial result", error: "Entry not found" },
    { id: "answer", role: "assistant", content: "The file contains **cobalt heron**." },
];

test("{§web-session-conversation} {§web-conversation-content} native conversation projection", { timeout: 60_000 }, async (t) => {
    const { server, url } = await conversationFixture();
    try {
        for (const engine of engines) {
            await t.test(engine.name(), async (t) => {
                const browser = await engine.launch();
                try {
                    const context = await browser.newContext({ viewport: { width: 420, height: 700 } });
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    await page.goto(url);
                    await page.waitForFunction(() => typeof window.present === "function");
                    const present = (messages) => page.evaluate((messages) => window.present(messages), messages);
                    const ids = () => page.locator("[data-messages] [data-message-id]").evaluateAll((rows) => rows.map((row) => row.dataset.messageId));
                    const row = (id) => page.locator(`[data-message-id="${id}"]`);

                    await t.test("{§web-working-notes} semantic entries expose content and accessible identity, not protocol envelopes", async () => {
                        const source = [{ id: "notebook", role: "assistant", subagentRunId: "child-run", toolCalls:
                            ["fact", "", "custom"].map((aside, index) => ({
                                toolCallId: `note-${index}`, name: "note", rawInput: { ...(aside ? { aside } : {}), body: `A **${aside || "note"}**.` },
                                _meta: { plurnk: { op: "note", coordinate: `1/2/${index}`, sessionId: 9, state: "resolved", status: 200,
                                    attrs: { privateFixtureMarker: "not-a-presentation-field" } } },
                            })),
                        }];
                        await present(source);
                        const opsGroup = page.locator("[data-operations]");
                        assert.equal(await opsGroup.count(), 1);
                        assert.equal(await opsGroup.locator(":scope > details").evaluate((node) => node.open), false);
                        assert.equal(await opsGroup.locator(":scope > details > summary").getAttribute("aria-label"), "note 3");
                        await opsGroup.locator(":scope > details > summary").click();
                        const entries = opsGroup.locator(":scope > details > ul > li");
                        assert.equal(await entries.count(), 3, "each call is one entry; its message is not an extra envelope");
                        for (const [index, aside] of ["fact", "", "custom"].entries()) {
                            const entry = entries.nth(index);
                            assert.equal(await entry.getAttribute("data-message-id"), "notebook");
                            assert.equal(await entry.getAttribute("data-message-role"), "assistant");
                            assert.equal(await entry.getAttribute("data-call-id"), `note-${index}`);
                            assert.equal(await entry.getAttribute("data-plurnk-type"), "note");
                            assert.equal(await entry.getAttribute("data-plurnk-session"), "9");
                            assert.equal(await entry.getAttribute("data-plurnk-status"), "200");
                            assert.equal(await entry.getAttribute("data-plurnk-state"), "resolved");
                            assert.deepEqual(await entry.locator(":scope > *").evaluateAll((elements) => elements.map(({ tagName }) => tagName)), ["ARTICLE"]);
                            assert.equal(await entry.getByRole("article", { name: "note · Subagent child-run", exact: true }).count(), 1);
                            assert.equal(await entry.locator(":scope > article > details > pre").textContent(), `A **${aside || "note"}**.`);
                            assert.equal(await entry.locator('[data-plurnk-field="heading"]').textContent(), aside);
                            assert.equal(await entry.locator("section, div, ul, li, [data-plurnk-operands]").count(), 0);
                            assert.equal(await entry.locator("details").evaluate((node) => node.open), false);
                            assert.equal(await entry.getAttribute("data-call-arguments"), null);
                        }
                        await entries.first().locator("summary").click();
                        const snapshot = await entries.first().ariaSnapshot();
                        assert.match(snapshot, /article "note · Subagent child-run"/u);
                        assert.match(snapshot, /A \*\*fact\*\*\./u, "accessible naming preserves the literal body in the accessibility tree");
                        assert.doesNotMatch(await page.locator("[data-messages]").innerHTML(), /not-a-presentation-field/u);
                        await present([]);
                    });

                    await t.test("{§web-session-conversation} empty history requires a supplied empty collection, not an empty rendered list", async () => {
                        await page.reload();
                        await page.waitForFunction(() => typeof window.present === "function");
                        const empty = page.getByText("No messages.", { exact: true });
                        assert.equal(await empty.isVisible(), false, "history is unknown before its first SDK projection");
                        await present([]);
                        assert.equal(await empty.isVisible(), true, "a supplied empty collection confirms empty history");
                        await present([{ id: "pending-reasoning", role: "reasoning", content: "" }]);
                        assert.deepEqual(await ids(), [], "a live reasoning placeholder has no transcript body");
                        assert.equal(await empty.isVisible(), false, "unrendered working material is not an empty history");
                        await present([{ id: "answer", role: "assistant", content: "Confirmed answer." }]);
                        assert.equal(await row("answer").locator("article p").textContent(), "Confirmed answer.");
                        assert.equal(await empty.isVisible(), false);
                        await present([]);
                        assert.equal(await empty.isVisible(), true, "a later empty snapshot clears the conversation");
                    });

                    await t.test("{§web-session-conversation} roles, exact calls and results retain SDK order in direct semantic entries", async () => {
                        await present(messages);
                        assert.deepEqual(await ids(), ["question", "thought", "operations", "operations", "evidence", "failure", "answer"]);
                        assert.equal(await row("question").locator("article strong").innerText(), "the evidence");
                        assert.equal(await row("thought").locator(":scope > article > details").getAttribute("open"), null);
                        assert.equal(await row("operations").count(), 2);
                        assert.deepEqual(await row("operations").evaluateAll((rows) => rows.map((row) => row.dataset.callId)), ["call/one#%", "call-two"]);
                        assert.deepEqual(await row("operations").locator("article").allTextContents(), ["", ""], "opaque calls do not become argument dumps");
                        assert.equal(await row("failure").locator('summary > [data-plurnk-field="outcome"]').textContent(), "Entry not found");
                        assert.equal(await row("failure").locator("article > details > pre").textContent(), "Partial result");
                        assert.equal(await row("evidence").getAttribute("data-tool-call-id"), "call/one#%");
                        assert.equal(await row("evidence").locator("a").count(), 0);
                        assert.equal(await page.locator("#session-conversation form, #session-conversation textarea, #session-conversation [contenteditable]").count(), 0);
                        assert.equal(await page.locator("[data-empty-conversation]").isVisible(), false);
                    });

                    await t.test("{§web-session-conversation} {§web-session-input} user prompts head their turn while accepted follow-ups stay at the tail of their loop", async () => {
                        let current = [];
                        const apply = async (updates) => {
                            current = await page.evaluate(
                                ({ updates, current }) => {
                                    const next = window.projectUpdates(updates, current);
                                    window.present(next);
                                    return next;
                                },
                                { updates, current },
                            );
                        };
                        await apply([
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "prompt-1",
                                content: { type: "text", text: "Inspect the turn order." },
                                _meta: { plurnk: { loopId: 1, lifecycle: "running", published: false } },
                            },
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "prompt-1",
                                content: { type: "text", text: "Inspect the turn order." },
                                _meta: { plurnk: { id: 1, coordinate: "1/1/1", loopId: 1, origin: "operator" } },
                            },
                            {
                                sessionUpdate: "agent_thought_chunk",
                                messageId: "reasoning-1",
                                content: { type: "resource_link", uri: "/reasoning/1", name: "reasoning", mimeType: "text/plain" },
                                _meta: { plurnk: { id: 2, sessionName: "session1", loopSeq: 1, turnSeq: 1, coordinate: "1/1" } },
                            },
                            {
                                sessionUpdate: "tool_call",
                                toolCallId: "call-1",
                                title: "note",
                                status: "in_progress",
                                rawInput: { aside: "fact", body: "In-flight turn 1 note." },
                                _meta: { plurnk: { id: 3, op: "note", coordinate: "1/1/3", origin: "model", state: "pending" } },
                            },
                        ]);
                        assert.deepEqual(await ids(), ["prompt-1", "reasoning-1", "1/1/3"]);

                        // A follow-up accepted while Turn 1 is still running sits at the tail of Loop 1
                        // until Turn 1 finishes, while Turn 1's remaining output precedes it.
                        await apply([
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "follow-up-1",
                                content: { type: "text", text: "Proceed to turn 2." },
                                _meta: { plurnk: { loopId: 1, lifecycle: "running", published: false } },
                            },
                        ]);
                        assert.deepEqual(await ids(), ["prompt-1", "reasoning-1", "1/1/3", "follow-up-1"]);

                        await apply([
                            {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "call-1",
                                status: "completed",
                                _meta: { plurnk: { id: 3, op: "note", coordinate: "1/1/3", origin: "model", state: "resolved", status: 200 } },
                            },
                            {
                                sessionUpdate: "agent_message_chunk",
                                messageId: "msg-4",
                                content: { type: "text", text: "Completed turn 1." },
                                _meta: { plurnk: { id: 4, coordinate: "1/1/4" } },
                            },
                        ]);
                        assert.deepEqual(
                            await ids(),
                            ["prompt-1", "reasoning-1", "1/1/3", "msg-4", "follow-up-1"],
                            "active turn output precedes an unobserved follow-up rather than floating the prompt below its turn",
                        );

                        // Turn 2 publishes follow-up-1 and streams Turn 2 output after it.
                        await apply([
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "follow-up-1",
                                content: { type: "text", text: "Proceed to turn 2." },
                                _meta: { plurnk: { id: 5, coordinate: "1/2/1", loopId: 1, origin: "operator" } },
                            },
                            {
                                sessionUpdate: "agent_message_chunk",
                                messageId: "msg-6",
                                content: { type: "text", text: "Completed turn 2." },
                                _meta: { plurnk: { id: 6, coordinate: "1/2/2" } },
                            },
                        ]);
                        assert.deepEqual(
                            await ids(),
                            ["prompt-1", "reasoning-1", "1/1/3", "msg-4", "follow-up-1", "msg-6"],
                            "published follow-up heads Turn 2 ahead of Turn 2's response",
                        );
                        assert.equal(await page.locator('[data-messages] > [data-loop-seq="1"]').count(), 4, "flat turn items carry data-loop-seq without a Loop wrapper");
                        assert.equal(await row("prompt-1").locator("[data-prompt-work]").evaluate((node) => node.open), false, "prompt-top work strip begins collapsed");
                        assert.equal(await page.locator("[data-messages] hr").count(), 0);

                        // An unobserved follow-up from a cancelled loop stays at the end of its loop on replay,
                        // even when replay delivers inbox chunks after later loops' updates.
                        current = [];
                        await apply([
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "prompt-1",
                                content: { type: "text", text: "Inspect the turn order." },
                                _meta: { plurnk: { id: 1, coordinate: "1/1/1", loopId: 1, origin: "operator" } },
                            },
                            {
                                sessionUpdate: "agent_message_chunk",
                                messageId: "msg-4",
                                content: { type: "text", text: "Completed turn 1." },
                                _meta: { plurnk: { id: 4, coordinate: "1/1/4" } },
                            },
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "prompt-2",
                                content: { type: "text", text: "Start loop 2." },
                                _meta: { plurnk: { id: 10, coordinate: "2/1/1", loopId: 2, origin: "operator" } },
                            },
                            {
                                sessionUpdate: "agent_message_chunk",
                                messageId: "msg-11",
                                content: { type: "text", text: "Completed loop 2." },
                                _meta: { plurnk: { id: 11, coordinate: "2/1/2" } },
                            },
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "cancelled-follow-up",
                                content: { type: "text", text: "Cancelled before turn 2." },
                                _meta: { plurnk: { loopId: 1, lifecycle: "cancelled", published: false } },
                            },
                        ]);
                        assert.deepEqual(
                            await ids(),
                            ["prompt-1", "msg-4", "cancelled-follow-up", "prompt-2", "msg-11"],
                            "an unobserved follow-up from a cancelled loop stays with its loop instead of floating below later loops",
                        );
                        assert.deepEqual(
                            await page.locator("[data-messages] > [data-loop-seq]").evaluateAll((items) =>
                                items.map((item) => [item.dataset.loopSeq, item.dataset.messageId])),
                            [
                                ["1", "prompt-1"],
                                ["1", "msg-4"],
                                ["1", "cancelled-follow-up"],
                                ["2", "prompt-2"],
                                ["2", "msg-11"],
                            ],
                        );

                        // Multi-prompt loop tree with prompt-top glyph pills, nested mid-loop prompt completions,
                        // mid-loop send, empty done, and loop-level done resolving the opening prompt.
                        await present([
                            {
                                id: "prompt-1",
                                role: "user",
                                content: "Opening prompt.",
                                _meta: { plurnk: { op: "send", coordinate: "1/1/1", receipt: { status: 200, resource: "message://user/1" } } },
                            },
                            {
                                id: "thought-1",
                                role: "reasoning",
                                content: "First thought.",
                                _meta: { plurnk: { loopSeq: 1, turnSeq: 1, coordinate: "1/1" } },
                            },
                            {
                                id: "work-1",
                                role: "assistant",
                                content: "",
                                toolCalls: [
                                    { toolCallId: "read-1", name: "read", rawInput: { target: { raw: "a.txt" } }, _meta: { plurnk: { op: "read", coordinate: "1/1/2" } } },
                                    { toolCallId: "read-2", name: "read", rawInput: { target: { raw: "b.txt" } }, _meta: { plurnk: { op: "read", coordinate: "1/1/3" } } },
                                    { toolCallId: "sh-1", name: "sh", rawInput: { body: "npm test" }, _meta: { plurnk: { op: "sh", coordinate: "1/1/4" } } },
                                ],
                            },
                            {
                                id: "prompt-2",
                                role: "user",
                                content: "Also check the build.",
                                _meta: { plurnk: { op: "send", coordinate: "1/2/1", receipt: { status: 200, resource: "message://user/2" } } },
                            },
                            {
                                id: "done-2",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "done-2-call",
                                    name: "done",
                                    rawInput: { body: { raw: "Build verified." }, target: { raw: "message://user/2" } },
                                    _meta: { plurnk: { op: "done", coordinate: "1/2/2", receipt: { status: 200, completion: 200, repliedTo: ["message://user/2"] } } },
                                }],
                            },
                            {
                                id: "send-1",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "send-1-call",
                                    name: "send",
                                    rawInput: { body: "Intermediate status update." },
                                    _meta: { plurnk: { op: "send", coordinate: "1/2/3", receipt: { status: 200 } } },
                                }],
                            },
                            {
                                id: "prompt-3",
                                role: "user",
                                content: "Acknowledge quietly.",
                                _meta: { plurnk: { op: "send", coordinate: "1/3/1", receipt: { status: 200, resource: "message://user/3" } } },
                            },
                            {
                                id: "done-3",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "done-3-call",
                                    name: "done",
                                    rawInput: { body: { raw: "" } },
                                    _meta: { plurnk: { op: "done", coordinate: "1/3/2", receipt: { status: 200, completion: 200, repliedTo: ["message://user/3"] } } },
                                }],
                            },
                            {
                                id: "done-1",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "done-1-call",
                                    name: "done",
                                    rawInput: { body: { raw: "All complete." } },
                                    _meta: { plurnk: { op: "done", coordinate: "1/3/3", receipt: { status: 200, completion: 200, repliedTo: ["message://user/1"] } } },
                                }],
                            },
                        ]);
                        const topRows = page.locator("[data-messages] > li");
                        assert.deepEqual(
                            await topRows.evaluateAll((items) => items.map((item) => item.dataset.messageId)),
                            ["prompt-1", "prompt-2", "send-1", "prompt-3", "done-1"],
                        );
                        assert.equal(await row("prompt-1").locator("[data-prompt-work] > summary").getAttribute("aria-label"), "Thinking 1 · read 2 · sh 1");
                        assert.deepEqual(
                            await row("prompt-1").locator("[data-prompt-work] [data-operation-tally]").evaluateAll((pills) =>
                                pills.map((p) => [p.getAttribute("data-operation-tally"), p.textContent])),
                            [["reasoning", "1"], ["read", "2"], ["sh", "sh 1"]],
                        );
                        assert.deepEqual(
                            await row("prompt-2").locator(":scope > article > [data-prompt-replies] > li").evaluateAll((items) => items.map((item) => item.dataset.messageId)),
                            ["done-2"],
                        );
                        assert.equal(await row("done-2").locator("article > p").textContent(), "Build verified.");
                        assert.deepEqual(
                            await row("prompt-3").locator(":scope > article > [data-prompt-replies] > li").evaluateAll((items) => items.map((item) => item.dataset.messageId)),
                            ["done-3"],
                        );
                        assert.deepEqual(
                            await row("done-3").locator(":scope > article > *").evaluateAll((nodes) => nodes.map((node) => node.tagName)),
                            ["HEADER"],
                            "an empty done renders its article header with no body nodes",
                        );

                        // Transient ACP plan_update notifications synthesize no conversation rows.
                        current = [];
                        await apply([
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "prune-prompt-1",
                                content: { type: "text", text: "Prune superseded readback." },
                                _meta: { plurnk: { id: 20, coordinate: "1/1/1", loopId: 1, origin: "operator", receipt: { status: 200, resource: "message://user/20" } } },
                            },
                            {
                                sessionUpdate: "plan_update",
                                plan: {
                                    type: "items",
                                    planId: "plan",
                                    entries: [{ content: "inspect schema", status: "in_progress", priority: "medium" }],
                                },
                            },
                            {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "1/1/2",
                                name: "read",
                                title: "read",
                                status: "completed",
                                rawInput: { target: { raw: "SPEC.md" }, aside: "inspect schema" },
                                _meta: { plurnk: { id: 21, op: "read", coordinate: "1/1/2", origin: "model", state: "resolved", status: 200 } },
                            },
                            {
                                sessionUpdate: "plan_update",
                                plan: {
                                    type: "items",
                                    planId: "plan",
                                    entries: [],
                                },
                            },
                            {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "1/2/3",
                                name: "kill",
                                title: "kill",
                                status: "completed",
                                rawInput: { target: { raw: "log:///1/1/2" } },
                                _meta: { plurnk: { id: 24, op: "kill", coordinate: "1/2/3", origin: "model", state: "resolved", status: 200 } },
                            },
                        ]);
                        assert.deepEqual(
                            await page.locator("[data-messages] > li").evaluateAll((items) => items.map((item) => item.dataset.messageId)),
                            ["prune-prompt-1"],
                            "transient plan_update notifications add no phantom conversation entries",
                        );
                        assert.equal(await row("prune-prompt-1").locator("[data-prompt-work] > [data-work-items] > li").count(), 2, "only the real read and kill operations render");
                    });

                    await t.test("{§web-session-conversation} streaming and reconnect snapshots preserve open details, focus, unchanged body selection and scroll", async () => {
                        await present(messages);
                        await row("question").locator("[data-prompt-work] > summary").click();
                        await row("thought").locator("summary").click();
                        await page.evaluate(() => {
                            window.savedRow = document.querySelector('[data-message-id="thought"]');
                            window.savedHeader = document.querySelector('[data-message-id="thought"] summary > [data-plurnk-field="heading"]');
                            window.savedBody = document.querySelector('[data-message-id="question"] > article');
                            const node = window.savedBody.querySelector("strong").firstChild;
                            const range = document.createRange();
                            range.selectNodeContents(node);
                            getSelection().removeAllRanges();
                            getSelection().addRange(range);
                        });
                        assert.equal(await page.evaluate(() => getSelection().toString()), "the evidence");
                        const focused = await page.evaluate(() => document.activeElement?.outerHTML);
                        const beforeScroll = await page.evaluate(() => scrollY);
                        const updated = messages.map((message) => message.id === "thought" ? { ...message, content: `${message.content} Now I have evidence.` } : message);
                        await present(updated);
                        await present(structuredClone(updated));
                        assert.equal(await page.evaluate(() => window.savedRow === document.querySelector('[data-message-id="thought"]')), true);
                        assert.equal(await page.evaluate(() => window.savedHeader === document.querySelector('[data-message-id="thought"] summary > [data-plurnk-field="heading"]')), true);
                        assert.equal(await page.evaluate(() => window.savedBody === document.querySelector('[data-message-id="question"] > article')), true);
                        assert.equal(await row("thought").locator("details").evaluate((details) => details.open), true);
                        assert.equal(await page.evaluate(() => document.activeElement?.outerHTML), focused);
                        assert.equal(await page.evaluate(() => getSelection().toString()), "the evidence");
                        assert.equal(await page.evaluate(() => scrollY), beforeScroll);
                        assert.match(await row("thought").locator("article").textContent(), /Now I have evidence\./u);
                        assert.equal(
                            await page.evaluate(() => {
                                const initial = [
                                    { id: "first", role: "user", content: "First message" },
                                    { id: "second", role: "assistant", content: "Streaming" },
                                ];
                                const next = window.projectUpdates(
                                    [{ sessionUpdate: "agent_message_chunk", messageId: "second", content: { type: "text", text: " delta" } }],
                                    initial,
                                );
                                return next[0] === initial[0] && next[1] !== initial[1] && next[1].content === "Streaming delta";
                            }),
                            true,
                            "streaming updates clone only the modified message rather than the entire window",
                        );
                    });

                    await t.test("{§web-session-conversation} call identities stay exact without inventing fragment navigation", async () => {
                        const calls = ["call/a", "call%2Fa"].map((toolCallId) => ({
                            toolCallId, name: "read", rawInput: { path: "evidence.txt" },
                        }));
                        await present([{ id: "operations", role: "assistant", content: "", toolCalls: calls },
                            ...calls.map(({ toolCallId }, index) => ({ id: `result-${index}`, role: "tool", toolCallId, content: "Evidence" }))]);
                        for (const [index, call] of calls.entries()) {
                            const result = row(`result-${index}`);
                            assert.equal(await result.getAttribute("data-tool-call-id"), call.toolCallId);
                            assert.equal(await result.locator("a").count(), 0);
                        }
                    });

                    await t.test("{§web-session-conversation} mixed content and calls preserve their order, identity and supplied metadata across snapshots", async () => {
                        const call = (toolCallId) => ({ toolCallId, name: "lookup", rawInput: {} });
                        const message = { id: "mixed", role: "assistant", content: "First the explanation.", toolCalls: [call("one"), call("two")],
                            _meta: { plurnk: { op: "send", status: 200, address: "message://user/example" } } };
                        await present([message]);
                        const entries = page.locator("[data-messages] [data-message-id]");
                        assert.deepEqual(await entries.evaluateAll((rows) => rows.map((row) => [row.dataset.messageId, row.dataset.callId ?? null])),
                            [["mixed", null], ["mixed", "one"], ["mixed", "two"]]);
                        assert.equal(await entries.first().getAttribute("data-plurnk-type"), "send");
                        assert.equal(await entries.nth(1).getAttribute("data-plurnk-type"), null, "a call does not inherit unrelated message metadata");
                        await entries.nth(2).evaluate((element) => { window.retainedCall = element; });
                        await present([{ ...message, content: "", _meta: {}, toolCalls: [call("two")] }]);
                        assert.equal(await entries.count(), 1);
                        assert.equal(await entries.first().evaluate((element) => element === window.retainedCall), true);
                        assert.equal(await entries.first().getAttribute("data-plurnk-type"), null);
                        await assert.rejects(present([{ ...message, toolCalls: [call("two"), call("two")] }]), /Conversation has duplicate call identities\./u);
                        assert.equal(await entries.count(), 1, "invalid identity cannot partially replace valid content");
                    });

                    await t.test("{§web-session-conversation} snapshots replace membership and order instead of maintaining another history", async () => {
                        const revised = [messages[5], messages[0], { id: "new", role: "assistant", content: "New answer" }];
                        await present(revised);
                        assert.deepEqual(await ids(), ["answer", "question", "new"]);
                        assert.equal(await page.locator("[data-call-id]").count(), 0);
                        await assert.rejects(present([messages[0], messages[0]]), /Conversation has duplicate message identities\./u);
                        assert.deepEqual(await ids(), ["answer", "question", "new"], "a rejected snapshot leaves the existing conversation intact");
                        await present([]);
                        assert.deepEqual(await ids(), []);
                        assert.equal(await page.locator("[data-empty-conversation]").isVisible(), true);
                    });

                    await t.test("{§web-session-conversation} standard text is readable; unmapped structured payloads remain in JavaScript", async () => {
                        const other = [
                            { id: "system", role: "system", content: "System evidence" },
                            { id: "developer", role: "developer", content: "Developer evidence" },
                            { id: "activity", role: "activity", activityType: "progress", content: { percent: 25 } },
                            { id: "parts", role: "user", content: [{ type: "text", text: "First" }, { type: "binary", mimeType: "image/png", url: "https://example.invalid/untrusted.png" }] },
                            { id: "child", role: "assistant", subagentRunId: "child-run", content: "Child answer" },
                            { id: "orphan", role: "tool", toolCallId: "not-in-snapshot", content: "Still inspectable", error: "" },
                        ];
                        await present(other);
                        assert.deepEqual(
                            (await ids()).slice().sort(),
                            other.map(({ id }) => id).slice().sort(),
                        );
                        await page.locator("[data-operations] > details > summary").first().click();
                        await row("parts").locator("[data-prompt-work] > summary").click();
                        assert.equal(await row("activity").getByRole("article", { name: "progress", exact: true }).count(), 1);
                        assert.equal(await row("activity").locator("article").textContent(), "");
                        assert.equal(await row("parts").locator(":scope > article > p").textContent(), "First");
                        assert.deepEqual(await row("parts").locator(":scope > article > *").evaluateAll((elements) => elements.map(({ tagName }) => tagName)), ["P"]);
                        assert.equal(await row("child").getAttribute("data-subagent-run-id"), "child-run");
                        assert.equal(await row("child").getByRole("article", { name: "Assistant · Subagent child-run", exact: true }).count(), 1);
                        assert.equal(await row("orphan").locator("a").count(), 0);
                        assert.equal(await row("orphan").getAttribute("data-message-error"), null, "an empty error field is not an error state");
                    });

                    await t.test("{§web-conversation-content} Markdown cannot create controls, bindings, executable links or automatic media requests", async () => {
                        const requests = [];
                        page.on("request", (request) => requests.push(request.url()));
                        const hostile = [
                            "# Heading", "**Strong** and *emphasis*", "- [x] completed", "- [ ] incomplete",
                            "| Name | Value |\n| --- | --- |\n| File | cobalt |",
                            "```text\nflowchart LR\n A --> B\n```",
                            '<script>window.pwned = true</script>', '<div data-text="connection-label" id="session-status" onclick="alert(1)">HTML remains text</div>',
                            '<form action="/render/mermaid"><button>Injected control</button></form>',
                            '[unsafe](javascript:alert%281%29)', '![image](https://example.invalid/image.png "Image")',
                            '[evidence](https://example.com/evidence)',
                        ].join("\n\n");
                        await present([{ id: "hostile", role: "assistant", content: hostile }, { id: "literal", role: "tool", toolCallId: "unknown", content: hostile }]);
                        const rich = row("hostile").locator("article");
                        assert.equal(await rich.locator("h1").innerText(), "Heading");
                        assert.equal(await rich.locator("strong").innerText(), "Strong");
                        assert.equal(await rich.locator("table").count(), 1);
                        assert.match(await rich.locator("pre code").textContent(), /flowchart LR/u);
                        assert.match(await rich.textContent(), /<script>window\.pwned = true<\/script>/u);
                        assert.equal(await rich.locator('script, style, img, iframe, form, button, [id], [class], [style], [data-text], [data-bind], [onclick]').count(), 0);
                        assert.equal(await rich.locator("input").count(), 2);
                        assert.equal(await rich.locator("input:disabled").count(), 2);
                        assert.equal(await rich.getByRole("link", { name: "image" }).getAttribute("href"), "https://example.invalid/image.png");
                        assert.equal(await rich.getByRole("link", { name: "evidence" }).getAttribute("href"), "https://example.com/evidence");
                        assert.equal(await rich.locator('a[href^="javascript:"]').count(), 0);
                        assert.equal(await row("literal").locator("article > details > pre").textContent(), hostile);
                        assert.equal(await page.evaluate(() => window.pwned), undefined);
                        assert.deepEqual(requests, [], "rendering content does not fetch its links or images");
                    });

                    await t.test("{§web-session-conversation} unchanged operation bodies preserve native text selection", async () => {
                        const source = [{ id: "edit", role: "assistant", toolCalls: [{ toolCallId: "edit-call",
                            name: "edit", rawInput: { body: "Replacement text" }, _meta: { plurnk: { op: "edit" } } }] }];
                        await present(source);
                        await page.locator("[data-operations] > details > summary").click();
                        await row("edit").locator("summary").click();
                        const before = await page.evaluate(() => {
                            const text = document.querySelector("[data-call-id] article > details > pre").firstChild;
                            const range = document.createRange();
                            range.selectNodeContents(text);
                            getSelection().removeAllRanges();
                            getSelection().addRange(range);
                            window.selectedArgument = text;
                            window.selectedCall = text.parentElement.closest("li");
                            return getSelection().toString();
                        });
                        assert.equal(before, "Replacement text");
                        await present([...source, { id: "later", role: "reasoning", content: "Another message" }]);
                        assert.deepEqual(await page.evaluate(() => ({
                            sameText: window.selectedArgument === document.querySelector("[data-call-id] article > details > pre").firstChild,
                            sameCall: window.selectedCall === document.querySelector("[data-call-id] article > details > pre").closest("li"),
                            text: document.querySelector("[data-call-id] article > details > pre").textContent,
                        })), { sameText: true, sameCall: true, text: before },
                            "unchanged argument text retains its DOM node");
                        assert.equal(await page.evaluate(() => getSelection().toString()), before,
                            "Unchanged OTM projections must preserve selection; upstream https://repo.possumtech.com/possumtech/on_the_money.js/issues/11");
                    });

                    await t.test("{§web-conversation-content} standard fences preserve nested examples without repairing malformed prose", async () => {
                        const valid = [
                            "````markdown", "# Literal heading", "```mermaid", "flowchart LR", " A --> B", "```", "Literal tail.", "````",
                            "", "## Visible heading", "", "| Unicode | Value |", "| --- | --- |", "| e\u0301 | 日本語 🐹 |", "",
                            "> Quoted **evidence**.", "", "- [x] complete", "- [ ] pending", "", "<kbd>Ctrl</kbd>",
                            "", "1. First step", "2. Second step",
                        ].join("\n");
                        await present([{ id: "markup", role: "assistant", content: valid }]);
                        const content = row("markup").locator("article");
                        assert.equal(await content.locator("h1").count(), 0);
                        assert.equal(await content.locator("h2").innerText(), "Visible heading");
                        assert.equal(await content.locator("pre code").textContent(), "# Literal heading\n```mermaid\nflowchart LR\n A --> B\n```\nLiteral tail.\n");
                        assert.equal(await content.locator("figure table").count(), 1);
                        assert.deepEqual(await content.locator("td").allTextContents(), ["e\u0301", "日本語 🐹"]);
                        assert.equal(await content.locator("blockquote strong").innerText(), "evidence");
                        assert.equal(await content.locator("input:disabled").count(), 2);
                        assert.deepEqual(await content.locator("ol > li").allTextContents(), ["First step", "Second step"]);
                        assert.equal(await content.locator("ol > li").first().evaluate((element) => getComputedStyle(element).listStyleType), "decimal",
                            "unnumbered conversation entries do not remove authored ordered-list semantics");
                        assert.match(await content.textContent(), /<kbd>Ctrl<\/kbd>/u);
                        assert.equal(await content.locator("kbd, svg").count(), 0);

                        const malformed = valid.replaceAll("````", "```");
                        await present([{ id: "markup", role: "assistant", content: malformed }]);
                        assert.equal(await content.locator("h2, table").count(), 0, "the model's closing fence opened a new code block; do not guess where it intended to close");
                        assert.equal(await content.locator("pre code").count(), 2);
                        assert.match(await content.locator("pre code").last().textContent(), /## Visible heading/u);
                        assert.match(await content.locator("pre code").last().textContent(), /日本語 🐹/u);
                    });

                    await t.test("{§web-working-notes} note retains call/result identity and selected content without an arguments copy", async () => {
                        const body = "A **provisional idea**, not an answer.\n\n<script>window.pwned = true</script>";
                        const call = { toolCallId: "note-call", name: "note", rawInput: { aside: "idea", body }, _meta: { plurnk: { op: "note" } } };
                        const note = { id: "note", role: "assistant", content: "", subagentRunId: "child-run", toolCalls: [call] };
                        const result = { id: "note-result", role: "tool", toolCallId: call.toolCallId,
                            content: '{"status":500,"problem":{"title":"Note storage failed","detail":"The note could not be persisted."}}', error: "Note storage failed" };
                        await present([note, result]);
                        await page.locator("[data-operations] > details > summary").click();
                        const item = row("note");
                        assert.equal(await item.getAttribute("data-call-id"), "note-call");
                        assert.equal(await item.getByRole("article", { name: "note · Subagent child-run", exact: true }).count(), 1);
                        assert.equal(await item.locator('[data-plurnk-field="aside"]').textContent(), "idea");
                        assert.equal(await item.locator("article").isVisible(), true);
                        assert.equal(await row("note").getAttribute("data-message-role"), "assistant");
                        assert.equal(await row("note").getAttribute("data-subagent-run-id"), "child-run");
                        assert.equal(await item.locator("article > details > pre").textContent(), body);
                        assert.equal(await item.locator("script").count(), 0);
                        assert.equal(await item.locator("[data-text=call-arguments]").count(), 0);
                        assert.equal(await item.locator("details").evaluate((node) => node.open), false);
                        assert.equal(await item.getAttribute("data-call-arguments"), null);
                        assert.equal(await item.locator('[data-plurnk-field="outcome"]').textContent(), "Note storage failed — The note could not be persisted.");
                        assert.equal(await item.getAttribute("data-plurnk-status"), "500");
                        assert.equal(await row("note-result").count(), 0, "the call's receipt is its summary, not another body");
                        await item.locator("summary").click();
                        await item.locator("article > details > pre").evaluate((element) => {
                            window.noteText = element.firstChild;
                            const range = document.createRange();
                            range.selectNodeContents(element);
                            getSelection().removeAllRanges();
                            getSelection().addRange(range);
                        });
                        await present(structuredClone([note, result]));
                        assert.equal(await item.locator("article > details > pre").evaluate((element) => element.firstChild === window.noteText), true);
                        assert.equal(await page.evaluate(() => getSelection().toString()), body);
                        assert.equal(await item.locator(":scope > article").count(), 1);
                        assert.deepEqual(await ids(), [note.id]);
                    });

                    await t.test("{§web-working-notes} incomplete arguments are not content and are never repaired or guessed", async () => {
                        const display = async (rawInput, _meta = { plurnk: { op: "note" } }, name = "note") => {
                            await present([{ id: "streamed-note", role: "assistant", toolCalls: [{ toolCallId: "streamed-call", name, rawInput, _meta }] }]);
                        };
                        const item = row("streamed-note");
                        await display(undefined);
                        await item.evaluate((element) => { window.streamedCall = element; });
                        for (const rawInput of [undefined, null, [], { body: 42 }, { body: { raw: "**not a string**" } }]) {
                            await display(rawInput);
                            assert.equal(await item.locator("article > details > pre, article > details > p").count(), 0);
                            assert.equal(await item.evaluate((element) => element === window.streamedCall), true);
                        }
                        const complete = { body: "**Now complete**", aside: "fact" };
                        await display(complete);
                        assert.equal(await item.locator("article > details > pre").textContent(), "**Now complete**");
                        assert.equal(await item.locator('[data-plurnk-field="aside"]').textContent(), "fact");
                        assert.equal(await item.evaluate((element) => element === window.streamedCall), true);
                        for (const [_meta, name] of /** @type {const} */ ([[{}, "note"], [{ plurnk: { op: "error" } }, "note"], [{ plurnk: { op: "note" } }, "lookup"]])) {
                            await display(complete, /** @type {any} */ (_meta), name);
                            assert.equal(await item.locator("article > details > pre, article > details > p").count(), 0);
                        }
                        await display({ body: "", aside: null });
                        await page.locator("[data-operations] > details > summary").click();
                        assert.equal(await item.locator("article").textContent(), "");
                        assert.equal(await item.getByRole("article", { name: "note", exact: true }).count(), 1);
                    });

                    await t.test("{§web-session-conversation} {§web-conversation-surfaces} non-operator actor messages render directional attribution strips, intra-workspace #session links, and top-level replies without misclassifying operator prompts", async () => {
                        await present([
                            {
                                id: "op-prompt",
                                role: "user",
                                content: "Coordinate with scoutproxy and #worker.",
                                _meta: {
                                    plurnk: {
                                        op: "send",
                                        coordinate: "1/1/1",
                                        origin: "_plurnk",
                                        target: "session://session1",
                                        receipt: { status: 200, resource: "message://session1/operator_00" },
                                    },
                                },
                            },
                            {
                                id: "outbound-peer",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "send-peer-1",
                                    name: "send",
                                    rawInput: { body: "Please check the schema.", target: { raw: "session://worker" } },
                                    _meta: { plurnk: { op: "send", coordinate: "1/1/2", receipt: { status: 200 } } },
                                }],
                            },
                            {
                                id: "inbound-peer",
                                role: "user",
                                content: "Schema looks clean.",
                                _meta: {
                                    plurnk: {
                                        op: "send",
                                        coordinate: "1/2/1",
                                        origin: "_plurnk",
                                        source: "session://worker",
                                        target: "session://session1",
                                        receipt: { status: 200, resource: "message://session1/worker_01" },
                                    },
                                },
                            },
                            {
                                id: "inbound-actor",
                                role: "user",
                                content: "Can you confirm the webhook signature?",
                                _meta: {
                                    plurnk: {
                                        op: "send",
                                        coordinate: "1/3/1",
                                        origin: "_plurnk",
                                        actor: "scoutproxy",
                                        source: "acp://scoutproxy/threads/7",
                                        receipt: { status: 200, resource: "message://session1/scoutproxy_02" },
                                    },
                                },
                            },
                            {
                                id: "outbound-actor-done",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "done-actor-1",
                                    name: "done",
                                    rawInput: { body: { raw: "Signature verified with HMAC-SHA256." }, target: { raw: "message://session1/scoutproxy_02" } },
                                    _meta: {
                                        plurnk: {
                                            op: "done",
                                            coordinate: "1/3/2",
                                            receipt: {
                                                status: 200,
                                                completion: 200,
                                                repliedTo: ["message://session1/scoutproxy_02"],
                                                repliedToSources: ["acp://scoutproxy/threads/7"],
                                            },
                                        },
                                    },
                                }],
                            },
                            {
                                id: "inbound-oidc-actor",
                                role: "user",
                                content: "Following up from OIDC with a readable handle.",
                                _meta: {
                                    plurnk: {
                                        op: "send",
                                        coordinate: "2/2/1",
                                        origin: "_plurnk",
                                        actor: "alice",
                                        actorProfile: { id: "auth0|507f1f77", handle: "alice", name: "Alice Smith" },
                                        source: "acp://auth0%7C507f1f77/sessions/1%23session1/messages/m1",
                                        receipt: { status: 200, resource: "message://session1/alice_00" },
                                    },
                                },
                            },
                            {
                                id: "outbound-oidc-done",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "done-oidc-1",
                                    name: "done",
                                    rawInput: { body: { raw: "Addressed by handle." }, target: { raw: "message://session1/alice_00" } },
                                    _meta: {
                                        plurnk: {
                                            op: "done",
                                            coordinate: "2/2/2",
                                            receipt: {
                                                status: 200,
                                                completion: 200,
                                                repliedTo: ["message://session1/alice_00"],
                                                repliedToSources: ["acp://auth0%7C507f1f77/sessions/1%23session1/messages/m1"],
                                            },
                                        },
                                    },
                                }],
                            },
                            {
                                id: "inbound-schedule",
                                role: "user",
                                content: "Nightly audit tick.",
                                _meta: {
                                    plurnk: {
                                        op: "send",
                                        coordinate: "2/1/1",
                                        origin: "_plurnk",
                                        source: "schedule:///nightly-audit",
                                        receipt: { status: 200, resource: "message://session1/_plurnk_03" },
                                    },
                                },
                            },
                        ]);

                        // Operator prompt targeting session://session1 stays a plain green operator prompt with no actor strip.
                        assert.equal(await row("op-prompt").getAttribute("data-actor"), null);
                        assert.equal(await row("op-prompt").locator("[data-message-actor]").count(), 0);

                        // Outbound send to intra-workspace session://worker renders top attribution link "✉️ → #worker".
                        assert.equal(await row("outbound-peer").getAttribute("data-actor"), "#worker");
                        assert.equal(await row("outbound-peer").getAttribute("data-actor-direction"), "outbound");
                        assert.equal(await row("outbound-peer").locator("[data-message-actor]").textContent(), "#worker");
                        assert.match(await row("outbound-peer").locator("[data-message-actor]").evaluate((el) => getComputedStyle(el, "::before").content), /✉️ →/u);
                        assert.equal(await row("outbound-peer").locator('[data-message-actor] a[data-workspace-route="session"]').getAttribute("href"), "#worker");
                        assert.equal(await row("outbound-peer").locator('[data-message-actor] a[data-workspace-route="session"]').getAttribute("data-tab-session"), "worker");

                        // Inbound message from session://worker renders top attribution link "✉️ #worker →".
                        assert.equal(await row("inbound-peer").getAttribute("data-actor"), "#worker");
                        assert.equal(await row("inbound-peer").getAttribute("data-actor-direction"), "inbound");
                        assert.equal(await row("inbound-peer").locator("[data-message-actor]").textContent(), "#worker");
                        assert.match(await row("inbound-peer").locator("[data-message-actor]").evaluate((el) => getComputedStyle(el, "::before").content), /✉️/u);
                        assert.match(await row("inbound-peer").locator("[data-message-actor]").evaluate((el) => getComputedStyle(el, "::after").content), /→/u);
                        assert.equal(await row("inbound-peer").locator('[data-message-actor] a[data-workspace-route="session"]').getAttribute("href"), "#worker");

                        // Inbound message from external ACP actor scoutproxy renders plain text attribution "✉️ scoutproxy →".
                        assert.equal(await row("inbound-actor").getAttribute("data-actor"), "scoutproxy");
                        assert.equal(await row("inbound-actor").getAttribute("data-actor-direction"), "inbound");
                        assert.equal(await row("inbound-actor").locator("[data-message-actor]").textContent(), "scoutproxy");
                        assert.equal(await row("inbound-actor").locator("[data-message-actor] a").count(), 0);
                        assert.equal(await row("inbound-actor").getByRole("article", { name: "User · From scoutproxy", exact: true }).count(), 1);

                        // Outbound done replying to scoutproxy stays top-level (not nested in [data-prompt-replies]) with "✉️ → scoutproxy".
                        assert.equal(await page.locator('[data-messages] > li[data-message-id="outbound-actor-done"]').count(), 1);
                        assert.equal(await row("outbound-actor-done").getAttribute("data-actor"), "scoutproxy");
                        assert.equal(await row("outbound-actor-done").getAttribute("data-actor-direction"), "outbound");
                        assert.equal(await row("outbound-actor-done").locator("[data-message-actor]").textContent(), "scoutproxy");
                        assert.equal(await row("outbound-actor-done").getByRole("article", { name: "done · To scoutproxy", exact: true }).count(), 1);

                        // OIDC / structured exterior actors display readable handle instead of raw sub authority on both inbound and outbound replies.
                        assert.equal(await row("inbound-oidc-actor").getAttribute("data-actor"), "alice");
                        assert.equal(await row("inbound-oidc-actor").locator("[data-message-actor]").textContent(), "alice");
                        assert.equal(await row("outbound-oidc-done").getAttribute("data-actor"), "alice");
                        assert.equal(await row("outbound-oidc-done").locator("[data-message-actor]").textContent(), "alice");

                        // Schedule trigger renders "✉️ schedule:nightly-audit →".
                        assert.equal(await row("inbound-schedule").getAttribute("data-actor"), "schedule:nightly-audit");
                        assert.equal(await row("inbound-schedule").locator("[data-message-actor]").textContent(), "schedule:nightly-audit");
                    });

                    await t.test("{§web-session-conversation} {§web-conversation-content} structured JSON replies render syntax-highlighted json code blocks without feeding raw JSON through Markdown", async () => {
                        const payload = {
                            status: "ok",
                            markdownLike: "# Not a heading\n\n**not bold** <script>window.jsonPwned = true</script>",
                            items: [1, true, null],
                        };
                        const formatted = JSON.stringify(payload, null, 2);
                        const updates = [
                            {
                                sessionUpdate: "user_message_chunk",
                                messageId: "json-prompt",
                                content: { type: "text", text: "Return structured JSON." },
                                _meta: { plurnk: { id: 1, coordinate: "1/1/1", loopId: 1, origin: "operator", receipt: { status: 200, resource: "message://user/1" } } },
                            },
                            {
                                sessionUpdate: "agent_message_chunk",
                                messageId: "json-reply",
                                content: { type: "text", text: JSON.stringify(payload) },
                                _meta: {
                                    plurnk: {
                                        id: 2,
                                        op: "done",
                                        coordinate: "1/1/2",
                                        loopId: 1,
                                        data: payload,
                                        receipt: { status: 200, completion: 200, repliedTo: ["message://user/1"] },
                                    },
                                },
                            },
                        ];
                        const projected = await page.evaluate((u) => {
                            const next = window.projectUpdates(u, []);
                            window.present(next);
                            return next;
                        }, updates);
                        const replyArticle = row("json-reply").locator("article");
                        assert.equal(await replyArticle.locator("pre > code[data-code-lang='json']").count(), 1);
                        assert.equal(await replyArticle.locator("pre > code[data-code-lang='json']").textContent(), formatted);
                        await replyArticle.locator("pre > code[data-code-lang='json'][data-code-highlighted]").waitFor();
                        assert.equal(await page.evaluate(() => CSS.highlights.size > 0), true, "JSON tokens register CSS Custom Highlight ranges");
                        assert.equal(await replyArticle.locator("h1, strong, p, script").count(), 0, "structured JSON never passes through Markdown");
                        assert.equal(await page.evaluate(() => window.jsonPwned), undefined);

                        // Re-presenting identical structured JSON preserves the mounted <pre> node.
                        await page.evaluate((snapshot) => {
                            window.savedJsonPre = document.querySelector("[data-message-id='json-reply'] pre");
                            window.present(structuredClone(snapshot));
                        }, projected);
                        assert.equal(
                            await page.evaluate(() => window.savedJsonPre === document.querySelector("[data-message-id='json-reply'] pre")),
                            true,
                            "unchanged structured JSON preserves its mounted DOM node",
                        );

                        // Tool-call done entries and primitive/null _meta.plurnk.data payloads also render structured JSON blocks cleanly.
                        await present([
                            {
                                id: "done-json-call",
                                role: "assistant",
                                content: "",
                                toolCalls: [{
                                    toolCallId: "done-json-1",
                                    name: "done",
                                    rawInput: { body: { raw: '{"count":2}' } },
                                    _meta: {
                                        plurnk: {
                                            op: "done",
                                            coordinate: "2/1/2",
                                            data: { count: 2 },
                                            receipt: { status: 200, completion: 200 },
                                        },
                                    },
                                }],
                            },
                            {
                                id: "null-json-msg",
                                role: "assistant",
                                content: "null",
                                _meta: { plurnk: { data: null } },
                            },
                        ]);
                        assert.equal(await row("done-json-call").locator("pre > code[data-code-lang='json']").textContent(), JSON.stringify({ count: 2 }, null, 2));
                        assert.equal(await row("null-json-msg").locator("pre > code[data-code-lang='json']").textContent(), "null");
                    });
                    checkBrowser();
                } finally { await browser.close(); }
            });
        }
    } finally { await server.close(); }
});

// One browser-test entry point owns browser lifetimes; checks retain cold documents.
test("{§web-card-disclosure} native bodies preserve defaults, reader choices and visible diagnostics", { timeout: 60_000 }, verifyDisclosures);
test("{§web-operation-summary} every operation shares its authored summary with its own receipt", { timeout: 60_000 }, verifySemanticContent);
test("{§web-session-diagnostics} public notices and Problems remain visible outside conversation", { timeout: 60_000 }, verifyDiagnostics);

test("{§web-session-status} {§web-session-identity} {§web-workspace-folder} public state projects through native status and navigation", { timeout: 60_000 }, verifyStatus);
test("{§web-page-shell} pinned shell and native multiline composer reflow", { timeout: 60_000 }, verifyShell);
test("{§web-conversation-surfaces} semantic backgrounds retain contrast in light and dark themes", { timeout: 60_000 }, verifySurfaces);
test("{§web-content-reflow} literal content wraps without changing text or explicit code", { timeout: 60_000 }, verifyReflow);
test("{§web-result-bodies} visible content loads securely without an inspection UI", { timeout: 60_000 }, verifyBodies);
test("{§web-session-reasoning} reasoning stays outside history until explicitly read", { timeout: 60_000 }, verifyReasoning);
