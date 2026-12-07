import assert from "node:assert/strict";
import { engines } from "./engines.js";
import conversationFixture from "./conversation-fixture.js";
import browserDiagnostics from "./browser-diagnostics.js";

const selection = (path, marks, pattern) => ({
    target: path ? { raw: path } : null,
    lineMarker: marks ? { marks } : null,
    matcher: pattern ? { raw: pattern } : null,
});
const call = (id, name, args) => ({ id, role: "assistant", toolCalls: [{
    toolCallId: `${id}-call`, name, rawInput: args,
    _meta: { plurnk: { op: name, attrs: { sentinel: "private envelope" } } },
}] });
const result = (id, receipt) => ({ id: `${id}-result`, role: "tool", toolCallId: `${id}-call`, content: JSON.stringify(receipt) });

/** {§web-operation-summary} Shared structure, authored selection and own receipt; no inferred readback. */
export default async function verifySemanticContent(t) {
    const { server, url } = await conversationFixture();
    try {
        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                const browser = await engine.launch();
                try {
                    const context = await browser.newContext();
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    const requests = [];
                    page.on("request", (request) => { if (request.url().includes("/acp/")) requests.push(request.url()); });
                    await page.goto(url);
                    await page.waitForFunction(() => typeof window.present === "function");
                    const present = (messages) => page.evaluate((messages) => { window.source = messages; window.present(messages); }, messages);
                    const list = page.locator("[data-messages]");
                    assert.equal(await list.evaluate((element) => element.tagName), "UL");
                    const row = (id) => list.locator(`[data-message-id="${id}"]`);
                    const field = (item, name) => item.locator(`[data-plurnk-field="${name}"]`);
                    const glyph = (item) => field(item, "heading").evaluate((element) => getComputedStyle(element, "::before").content);
                    const glyphs = { find: "🔍", read: "📖", edit: "📝", copy: "🖨️", move: "📦", kill: "🗑️", wait: "⏳", work: "🐜", fork: "🔱", bare: "☁️", warn: "⚠️", fail: "⛔", info: "📌", sh: "⚙️", mcp: "⚙️", schedule: "⚙️", members: "⚙️" };
                    const names = Object.keys(glyphs);
                    const messages = names.flatMap((name) => [
                        call(`glyph-${name}`, name, { ...selection("README.md", [1, -1], "/mudkips/"), aside: `Actual ${name} aside` }),
                        result(`glyph-${name}`, { status: 200, path: "README.md", content: "Receipt body is not a summary", range: { unit: "line", total: 40, requested: [1, -1], returned: [1, 3] } }),
                    ]);
                    await present(messages);
                    assert.equal(await list.locator("[data-message-id]").count(), names.length, "own receipts complete their call, not a second article");
                    for (const summary of await list.locator("[data-operations] > details > summary").all()) await summary.click();
                    for (const name of names) {
                        const item = row(`glyph-${name}`);
                        assert.equal(await item.locator(":scope > article").count(), 1);
                        assert.deepEqual(await item.locator("article > *").evaluateAll((elements) => elements.map(({ tagName }) => tagName)), ["HEADER"]);
                        assert.deepEqual(await item.locator("article > header > *").evaluateAll((elements) => elements.map(({ tagName }) => tagName)), ["SPAN", "SPAN"]);
                        assert.equal(await field(item, "aside").textContent(), `Actual ${name} aside`);
                        assert.equal(await field(item, "path").textContent(), "README.md");
                        assert.equal(await field(item, "scope").textContent(), "L1–end");
                        assert.equal(await field(item, "pattern").textContent(), "/mudkips/");
                        assert.equal(await item.getByRole("article", { name, exact: true }).count(), 1);
                        assert.equal(await item.locator("section, div, details, button, a, dl, pre").count(), 0);
                        assert.equal(await item.getAttribute("data-plurnk-status"), "200");
                        assert.ok((await glyph(item)).includes(glyphs[name]), `${name}'s stylesheet glyph survives production pruning`);
                        assert.doesNotMatch(await item.innerText(), /200|Receipt body|private envelope/u);
                    }
                    assert.equal(await field(row("glyph-read"), "count").textContent(), "3 lines");
                    assert.equal(await field(row("glyph-edit"), "count").count(), 0, "no generic range-as-line-count guess");
                    assert.equal(await field(row("glyph-mcp"), "runtime").textContent(), "mcp");
                    assert.match(await glyph(row("glyph-read")), /📖/u);
                    assert.match(await glyph(row("glyph-mcp")), /⚙/u);
                    assert.deepEqual(await page.evaluate(() => window.source), messages, "projection never rewrites SDK authority");

                    const gitea = call("gitea-read", "gitea", {
                        target: { raw: "issue_read" },
                        body: '{"repo":"plurnk-web","username":"plurnk","issue_number":118}',
                        aside: "aside",
                    });
                    await present([gitea, result("gitea-read", { status: 200 })]);
                    await list.locator("[data-operations] > details > summary").click();
                    assert.equal(await field(row("gitea-read"), "runtime").textContent(), "gitea");
                    assert.equal(await field(row("gitea-read"), "aside").textContent(), "aside");
                    assert.equal(await field(row("gitea-read"), "path").textContent(), "issue_read");
                    assert.equal(await field(row("gitea-read"), "fields").textContent(), "repo, username, issue_number");
                    assert.equal(await row("gitea-read").locator("[data-plurnk-operands]").innerText(), "issue_read · repo, username, issue_number");

                    const read = call("read", "read", { ...selection("README.md", [1, -1], "/mudkips/"), aside: "Looking for mudkips" });
                    /** @type {any} */
                    const readResult = result("read", { status: 200, lineOrdinals: [1, 8], range: { unit: "line", total: 50, requested: [1, -1], returned: [1, 8] } });
                    readResult.content = [{ type: "text", text: readResult.content }, { type: "resource_link", uri: new URL("/acp/body", url).href, name: "body", mimeType: "text/plain" }];
                    await present([read, readResult]);
                    await list.locator("[data-operations] > details > summary").click();
                    assert.equal(await field(row("read"), "heading").innerText(), "Looking for mudkips");
                    assert.equal(await row("read").locator("[data-plurnk-operands]").innerText(), "README.md · L1–end · /mudkips/ · 2 lines");
                    await row("read").scrollIntoViewIfNeeded();
                    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                    assert.equal(await row("read").locator("[data-body-reference], details").count(), 0);
                    assert.deepEqual(requests, [], "a read summary never fetches its readback body");
                    await present([read, result("read", { status: 404, problem: { title: "Entry not found", detail: "No file exists at 'AGENTS.local.md'." } })]);
                    assert.equal(await field(row("read"), "outcome").textContent(), "No file exists at 'AGENTS.local.md'.");
                    assert.equal(await row("read").locator("details").count(), 0, "a 404 without recovery has no disclosure body or chevron");
                    for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
                        await page.emulateMedia({ colorScheme });
                        const appearance = await field(row("read"), "outcome").evaluate((element) => ({
                            outcome: getComputedStyle(element).color,
                            article: getComputedStyle(element.parentElement).color,
                        }));
                        assert.equal(appearance.outcome, appearance.article, `${colorScheme}: an outcome inherits its article color`);
                    }
                    assert.equal(await row("read").locator("header > [data-plurnk-field=heading] + [data-plurnk-field=outcome] + [data-plurnk-operands]").count(), 1,
                        "a diagnostic separates authored intent from operation operands");
                    const operandsBox = await row("read").locator("[data-plurnk-operands]").boundingBox();
                    const outcomeBox = await field(row("read"), "outcome").boundingBox();
                    assert.ok(operandsBox.y >= outcomeBox.y + outcomeBox.height, "the rendered operands start below the diagnostic row");
                    assert.equal(await row("read").getAttribute("data-plurnk-status"), "404");
                    assert.equal(await field(row("read"), "count").count(), 0, "replacement snapshot removes a stale count");

                    await present([read, result("read", {
                        status: 404,
                        problem: { title: "Entry not found", detail: "No file exists at 'AGENTS.local.md'.", diagnostic: "Closest member: 'AGENTS.md'." },
                    })]);
                    assert.equal(await field(row("read"), "outcome").textContent(), "No file exists at 'AGENTS.local.md'. — Closest member: 'AGENTS.md'.");
                    assert.equal(await row("read").locator("details").count(), 0, "a single-line diagnostic already in the summary creates no duplicate disclosure");

                    const invalidEdit = call("edit-invalid", "edit", selection("src/app.js", null, null));
                    await present([invalidEdit, result("edit-invalid", {
                        status: 400,
                        problem: { title: "Invalid argument", detail: "edit requires range or pattern.", recovery: "mcp({ ... })" },
                    })]);
                    await list.locator("[data-operations] > details > summary").click();
                    assert.equal(await field(row("edit-invalid"), "outcome").textContent(), "edit requires range or pattern.");
                    assert.equal(await row("edit-invalid").locator("article > details").evaluate((node) => node.open), false, "recovery disclosure starts closed");
                    assert.equal(await row("edit-invalid").locator("article > details > pre").isVisible(), false);
                    await row("edit-invalid").locator("article > details > summary").click();
                    assert.equal(await row("edit-invalid").locator("article > details > pre").isVisible(), true);
                    assert.equal(await row("edit-invalid").locator("article > details > pre").textContent(), "Recovery: mcp({ ... })");

                    const bodiedEdit = call("edit-bodied", "edit", { ...selection("src/app.js", null, null), body: "const x = 1;" });
                    await present([bodiedEdit, result("edit-bodied", {
                        status: 400,
                        problem: {
                            title: "Invalid argument",
                            detail: "edit requires range or pattern.",
                            diagnostic: "1 | edit(\"src/app.js\")\n  | ^",
                            recovery: "mcp({ ... })",
                        },
                    })]);
                    await list.locator("[data-operations] > details > summary").click();
                    assert.equal(await field(row("edit-bodied"), "outcome").textContent(), "edit requires range or pattern.");
                    assert.equal(
                        await row("edit-bodied").locator("article > details > pre").textContent(),
                        'const x = 1;\n\n1 | edit("src/app.js")\n  | ^\n\nRecovery: mcp({ ... })',
                        "authored body, multi-line diagnostic, and wire recovery separate cleanly in disclosure",
                    );

                    await present([call("copy", "copy", { source: selection("a.txt", [2, 4], "/source/"), destination: selection("b.txt", [9], null) })]);
                    await list.locator("[data-operations] > details > summary").click();
                    assert.equal(await row("copy").locator("[data-plurnk-operands]").innerText(), "a.txt · L2–4 · /source/ → b.txt · L9");
                    assert.deepEqual(await row("copy").locator('[data-plurnk-operand]').allTextContents(), ["a.txt · L2–4 · /source/", "b.txt · L9"]);
                    await present([call("wait", "wait", { lineMarker: { marks: [600] } }), call("empty", "wait", {})]);
                    await list.locator("[data-operations] > details > summary").click();
                    assert.equal(await row("wait").locator("[data-plurnk-operands]").innerText(), "600s");
                    assert.equal(await row("empty").locator("article > header").count(), 1);
                    assert.equal(await row("empty").locator("[data-plurnk-operands]").count(), 0, "no empty row or filler text");
                    await present([call("find", "find", {}), result("find", { status: 204, range: { unit: "result", total: 0, requested: [1, -1] } })]);
                    assert.equal(await field(row("find"), "count").textContent(), "0 matches");
                    const rejected = call("invalid", "read", { text: "plurnk.read(" });
                    rejected.toolCalls[0]._meta.plurnk.op = "error";
                    await present([rejected, result("invalid", { status: 400, problem: { title: "Invalid operation" } })]);
                    assert.equal(await field(row("invalid"), "path").count(), 0, "rejected syntax is not reparsed into imagined operands");
                    assert.equal(await field(row("invalid"), "outcome").textContent(), "Invalid operation");
                    assert.match(await glyph(row("invalid")), /⛔/u);
                    assert.equal(await row("invalid").locator("header > [data-plurnk-field=heading] + [data-plurnk-field=outcome]").count(), 1,
                        "an outcome without operands follows the operation header directly");
                    await present([rejected, result("invalid", { status: 200 })]);
                    assert.equal(await field(row("invalid"), "outcome").count(), 0, "a cleared outcome leaves no empty paragraph");

                    const literal = '**Not emphasis**\n</pre><script>window.contentExecuted=true</script><pre>\n&copy; 分析 🐹';
                    const note = call("note", "note", { body: literal, aside: "fact" });
                    await present([note]);
                    await list.locator("[data-operations] > details > summary").click();
                    await row("note").locator("summary").click();
                    await row("note").locator("pre").evaluate((element) => {
                        window.bodyNode = element.firstChild;
                        const range = document.createRange();
                        range.selectNodeContents(element);
                        getSelection().removeAllRanges();
                        getSelection().addRange(range);
                    });
                    await present([note, result("note", { status: 200 })]);
                    assert.equal(await row("note").locator("pre").textContent(), literal);
                    assert.equal(await row("note").locator("pre > *, script, strong, code").count(), 0);
                    assert.equal(await row("note").locator("pre").evaluate((element) => element.firstChild === window.bodyNode), true);
                    assert.equal(await page.evaluate(() => getSelection().toString()), literal, "receipt arrival preserves selection");
                    assert.match(await glyph(row("note")), /🗒/u);
                    assert.equal(await field(row("note"), "aside").textContent(), "fact");
                    const attributes = await row("note").evaluate((element) => [element, ...element.querySelectorAll("*")].flatMap((node) => Array.from(node.attributes, ({ value }) => value)));
                    assert.equal(attributes.some((value) => value.includes(literal)), false, "no body mirror in attributes");
                    assert.equal(await page.evaluate(() => window.contentExecuted), undefined);

                    await present([
                        { id: "prompt-mcp", role: "user", content: "Check MCP.", _meta: { plurnk: { op: "send", address: "message://user/prompt" } } },
                        call("mcp-work", "gitea", { target: { raw: "issue_read" }, body: '{"repo":"plurnk-web"}' }),
                        call("done", "done", { body: { raw: "Actual **reply**.", json: null }, target: { raw: "message://gookie/scoutproxy_00" } }), result("done", { status: 200, completion: 200 }),
                        call("work", "work", { target: { raw: "helper" }, aside: "Delegate" }), result("work", { status: 202 }),
                        { id: "child-reply", role: "tool", toolCallId: "work-call", content: '{"answer":"Delivered **reply**"}', _meta: { plurnk: { op: "done", status: 200, signal: 200, address: "message://gookie/scoutproxy_00" } } },
                        { id: "observation", role: "tool", toolCallId: "work-call", content: '{"status":200,"path":"ops://helper/1","range":{"unit":"line","total":2,"requested":[1,-1],"returned":[1,2]}}', _meta: { plurnk: { op: "read", status: 200 } } },
                    ]);
                    assert.equal(await row("prompt-mcp").locator(":scope > article > header").count(), 0, "user prompt never renders a send envelope header");
                    const giteaTally = row("prompt-mcp").locator('[data-operation-tally="gitea"]');
                    assert.match(await giteaTally.locator('[data-plurnk-field="heading"]').evaluate((el) => getComputedStyle(el, "::before").content), /⚙/u, "MCP chiclet renders gear glyph instead of inheriting send envelope");
                    const tallyGap = await giteaTally.evaluate((el) => {
                        const h = el.querySelector('[data-plurnk-field="heading"]').getBoundingClientRect();
                        const c = el.querySelector('[data-plurnk-field="count"]').getBoundingClientRect();
                        return c.left - h.right;
                    });
                    assert.ok(tallyGap >= 3, `chiclet label and count maintain visible separation (${tallyGap}px)`);
                    await row("prompt-mcp").locator("[data-prompt-work] > summary").click();
                    assert.deepEqual(await list.locator("[data-message-id]").evaluateAll((items) => items.map((item) => item.dataset.messageId)), ["prompt-mcp", "mcp-work", "work", "observation", "done", "child-reply"]);
                    assert.equal(await row("done").locator("article > p > strong").textContent(), "reply");
                    assert.equal(await row("done").locator("header, [data-plurnk-operands]").count(), 0, "bodied done reply has no hamster glyph or message:// header");
                    assert.doesNotMatch(await row("done").innerText(), /scoutproxy_00/u);
                    await assert.rejects(present([call("duplicate", "wait", {}), result("duplicate", { status: 200 }), { ...result("duplicate", { status: 200 }), id: "other-result" }]), /Operation has duplicate immediate receipts\./u);
                    assert.equal(await row("done").count(), 1, "a rejected snapshot leaves the last valid projection intact");
                    assert.equal(await row("child-reply").locator("article > p").innerText(), '{"answer":"Delivered reply"}', "JSON-looking delivered speech remains content");
                    assert.equal(await row("child-reply").locator("header, [data-plurnk-operands]").count(), 0);
                    assert.equal(await field(row("observation"), "path").textContent(), "ops://helper/1");
                    assert.equal(await field(row("observation"), "aside").count(), 0, "later observations do not borrow the invocation's aside");
                    assert.equal(await field(row("observation"), "count").textContent(), "2 lines");
                    const hostile = '</header><script>window.summaryExecuted=true</script><img src="/unasked">&copy;';
                    await present([call("hostile", "read", { ...selection(hostile, [1, 2], hostile), aside: hostile })]);
                    assert.equal(await field(row("hostile"), "aside").textContent(), hostile);
                    assert.equal(await field(row("hostile"), "path").textContent(), hostile);
                    assert.equal(await field(row("hostile"), "pattern").textContent(), hostile);
                    assert.equal(await row("hostile").locator("script, img, form, a").count(), 0);
                    assert.equal(await page.evaluate(() => window.summaryExecuted), undefined);
                    assert.deepEqual(requests, []);
                    const speech = { id: "speech", role: "assistant", content: "Unchanged body.", _meta: { plurnk: { op: "send", aside: "Earlier aside" } } };
                    await present([speech]);
                    await row("speech").locator("article > p").evaluate((element) => { window.speechBody = element; });
                    await present([{ ...speech, _meta: {} }]);
                    assert.equal(await row("speech").locator("header, [data-plurnk-operands]").count(), 0, "changed metadata cannot retain a stale summary");
                    assert.equal(await row("speech").locator("article > p").evaluate((element) => element === window.speechBody), true);
                    checkBrowser();
                } finally { await browser.close(); }
            });
        }
    } finally { await server.close(); }
}
