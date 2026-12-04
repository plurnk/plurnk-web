import assert from "node:assert/strict";
import SessionAgent from "../web/session-agent.js";
import { httpFailure, networkFailure } from "./browser-diagnostics.js";
import createDaemonTestAgent from "./daemon-action.js";
import { inputPage, onAcpSent, routeAcpWebSocket } from "./session-input.js";
import { answerSchema, exactAnswer } from "./question-fixture.js";
import startMcp from "./mcp-fixture.js";
import { inspectResult, observeMessages } from "./result-body.js";

const interrupted = (page) => page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "interrupted");
const connected = (page) => page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
const review = (page) => page.getByRole("form", { name: "Review requests", exact: true });
const submit = (page) => review(page).getByRole("button", { name: "Submit responses", exact: true }).click();
const cancel = (page) => review(page).getByRole("checkbox", { name: "Cancel this request", exact: true }).check();

function requestsFrom(page) {
    const requests = [];
    onAcpSent(page, (body) => {
        if (
            body !== null
            && body.error === undefined
            && body.method !== "initialize"
            && body.params?._meta?.plurnk?.control !== false
        ) {
            requests.push(body);
        }
    });
    return requests;
}

async function ask(page, name) {
    page.setDefaultTimeout(5000);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(`Lifecycle fixture: ${name}.`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await interrupted(page);
}

async function answer(page, form = review(page)) {
    await form.getByRole("combobox", { name: "Next action", exact: true }).selectOption({ label: exactAnswer.action });
    await form.getByRole("textbox", { name: "Exact answer", exact: true }).fill(exactAnswer.content);
    await form.getByRole("spinbutton", { name: "count", exact: true }).fill(String(exactAnswer.count));
    await form.getByRole("combobox", { name: "confirm", exact: true }).selectOption(String(exactAnswer.confirm));
}

const questionResult = async (page, base, headers) => {
    const sessionId = await page.locator("#session-status").getAttribute("data-session-id");
    const messages = await observeMessages(sessionId, base, headers);
    const ids = new Set(messages.flatMap((message) => message.toolCalls ?? []).filter((call) => call.name === "plurnk").map(({ toolCallId }) => toolCallId));
    const result = messages.find((message) => message.role === "tool" && message._meta?.plurnk && ids.has(message.toolCallId));
    assert.ok(result, "the daemon retains the question's exact correlated response");
    return inspectResult(result.content, headers.Authorization?.slice("Bearer ".length), base);
};

// {§web-session-questions} The real daemon requests input; shipped forms and SessionAgent settle it.
export default async function verifySessionQuestions({ t, withDaemon }) {
    for (const cancelled of [false, true]) {
        await t.test(`{§web-session-questions} ${cancelled ? "cancellation" : "typed native input"} resumes a real question without another prompt`, { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, base, headers, model, checkBrowser }) => {
            await page.setViewportSize({ width: 320, height: 800 });
            const requests = requestsFrom(page);
            const gateAnswers = () => requests.filter((r) => r.method === undefined);
            const name = cancelled ? "question-cancel" : "question-answer";
            await ask(page, name);
            assert.deepEqual(JSON.parse(await review(page).locator('[data-request-schema]').textContent()), answerSchema);
            assert.equal(await review(page).locator('[data-text="request-tool"]').textContent(), "question");
            assert.equal(model.requests.length, 1);
            if (cancelled) await cancel(page);
            else {
                await submit(page);
                assert.equal(gateAnswers().length, 0, "unanswered native required controls prevent a resume");
                await answer(page);
                const composerField = page.getByRole("textbox", { name: "Message", exact: true });
                const statusFooter = page.locator("#session-status");
                const original = await statusFooter.getAttribute("data-approval-mode");
                await composerField.focus();
                await composerField.press("Shift+Tab");
                await page.waitForFunction((prev) => document.querySelector("#session-status")?.dataset.approvalMode !== prev, original);
                await composerField.press("Shift+Tab");
                await page.waitForFunction((prev) => document.querySelector("#session-status")?.dataset.approvalMode === prev, original);
                assert.equal(await review(page).getByRole("textbox", { name: "Exact answer", exact: true }).inputValue(), exactAnswer.content,
                    "approval mode changes do not clear question answers");
                assert.equal(gateAnswers().length, 0, "toggling session approval mode never submits an answered question");
                await review(page).getByRole("spinbutton", { name: "count", exact: true }).fill("1.5");
                await submit(page);
                await review(page).getByRole("alert").filter({ hasText: /does not satisfy/u }).waitFor();
                assert.equal(gateAnswers().length, 0, "JSON Schema validation refuses an integer fraction");
                assert.equal(await review(page).getByRole("textbox", { name: "Exact answer", exact: true }).inputValue(), exactAnswer.content);
                await review(page).getByRole("spinbutton", { name: "count", exact: true }).fill("0");
            }
            await page.getByRole("textbox", { name: "Message", exact: true }).fill("Keep this next message.");
            await submit(page);
            await page.getByText(`Completed ${name}.`, { exact: true }).waitFor();
            await connected(page);
            assert.equal(model.requests.length, 2);
            assert.equal(gateAnswers().length, 1);
            assert.deepEqual(gateAnswers()[0].result, cancelled ? { action: "cancel" } : { action: "accept", content: exactAnswer });
            assert.equal(await page.locator('[data-message-role="user"]').count(), 1);
            assert.equal(await page.getByRole("textbox", { name: "Message", exact: true }).inputValue(), "Keep this next message.");
            const receipt = await questionResult(page, base, headers);
            await page.locator("[data-prompt-work] > summary").first().click();
            const question = page.locator('[data-call-id][data-plurnk-type="plurnk"]');
            assert.equal(await question.locator('summary > [data-plurnk-field="heading"]').innerText(), "plurnk");
            assert.equal(await question.locator("article > details").evaluate((node) => node.open), false);
            assert.equal(await question.locator("pre").isVisible(), false);
            assert.deepEqual(JSON.parse(receipt.content), cancelled ? { action: "cancel" } : { action: "accept", content: exactAnswer });
            assert.ok(JSON.stringify(model.requests[1].messages).includes(cancelled ? "cancel" : "cobalt heron"), "the operation result also reaches the resumed model");
            assert.equal(await review(page).isVisible(), false);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            checkBrowser();
        }, { authenticated: true, hostname: "plurnk-browser.test" }));
    }

    await t.test("{§web-session-questions} complete presentations remain answerable as another question becomes pending", { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, model, checkBrowser }) => {
        const requests = requestsFrom(page);
        await ask(page, "question-batch");
        const seen = [];
        while (seen.length < 2) {
            const groups = page.locator("[data-question]");
            const ids = await groups.evaluateAll((rows) => rows.map((row) => row.dataset.interruptId));
            assert.ok(ids.length > 0 && seen.length + ids.length <= 2, "only the fixture's two questions are presented");
            assert.equal(model.requests.length, 1, "both questions belong to the same model turn");
            for (const [index, id] of ids.entries()) {
                assert.ok(!seen.includes(id), "an answered presentation cannot be repeated");
                const group = groups.nth(index);
                assert.equal(await group.getByRole("textbox", { name: "Exact answer", exact: true }).inputValue(), "");
                assert.equal(await group.getByRole("checkbox", { name: "Cancel this request", exact: true }).isChecked(), false);
                if (seen.length === 0) await answer(page, group);
                else await group.getByRole("checkbox", { name: "Cancel this request", exact: true }).check();
                seen.push(id);
            }
            await submit(page);
            const observed = await page.waitForFunction((ids) => {
                const status = document.querySelector("#session-status");
                const state = status?.dataset.connection;
                const next = [...document.querySelectorAll("[data-question]")].map((row) => row.dataset.interruptId);
                const settled = ["disconnected", "signed-out"].includes(state)
                    || (state === "connected" && status.dataset.lifecycle === "completed")
                    || (state === "interrupted" && next.length > 0 && JSON.stringify(next) !== JSON.stringify(ids));
                return settled ? state : null;
            }, ids);
            assert.ok(["interrupted", "connected"].includes(await observed.jsonValue()),
                `every issued complete presentation must be answerable: ${await page.locator('[data-text="command-error"]').textContent()}`);
        }
        await page.getByText("Completed question-batch.", { exact: true }).waitFor();
        await connected(page);
        assert.equal(model.requests.length, 2);
        assert.deepEqual(requests.slice(1).map((r) => r.result), [
            { action: "accept", content: exactAnswer },
            { action: "cancel" },
        ]);
        checkBrowser();
    }));

    await t.test("{§web-session-questions} shared views withdraw answered questions and follow work without manual reconnection", { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, context, path, model, checkBrowser }) => {
        await ask(page, "question-tabs");
        await answer(page);
        const first = await page.locator("[data-question]").getAttribute("data-interrupt-id");
        await page.reload();
        await interrupted(page);
        assert.notEqual(await page.locator("[data-question]").getAttribute("data-interrupt-id"), first);
        assert.equal(await review(page).getByRole("textbox", { name: "Exact answer", exact: true }).inputValue(), "");
        const other = await context.newPage();
        other.setDefaultTimeout(5000);
        const otherRequests = requestsFrom(other);
        await other.goto(path);
        await interrupted(other);
        assert.equal(model.requests.length, 1);
        await answer(page);
        await submit(page);
        await page.getByText("Completed question-tabs.", { exact: true }).waitFor();
        await other.getByText("Completed question-tabs.", { exact: true }).waitFor();
        await connected(other);
        assert.equal(await review(other).isVisible(), false);
        assert.equal(await other.locator('[aria-label="Message feedback"] [role="alert"]').isVisible(), false);
        assert.equal(model.requests.length, 2, "the answered question creates no duplicate inference");
        assert.equal(otherRequests.some((req) => req?.result?.action !== undefined), false, "the second view never answers an already settled question");
        checkBrowser();
    }, { authenticated: true }));

    await t.test("{§web-session-questions} daemon rejection remains pending until rediscovery and explicit correction", { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, model, checkBrowser }) => {
        let corruptOnce = true;
        await routeAcpWebSocket(page, (ws) => {
            const server = ws.connectToServer();
            ws.onMessage((message) => {
                if (corruptOnce && typeof message === "string") {
                    try {
                        const input = JSON.parse(message);
                        if (input?.result?.content) {
                            corruptOnce = false;
                            input.result.content.count = "invalid on wire";
                            server.send(JSON.stringify(input));
                            return;
                        }
                    } catch { /* ignore */ }
                }
                server.send(message);
            });
        });
        await page.reload();
        await connected(page);
        await ask(page, "question-invalid");
        const first = await page.locator("[data-question]").getAttribute("data-interrupt-id");
        await answer(page);
        await submit(page);
        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "disconnected");
        assert.match(await page.locator('[data-text="command-error"]').textContent(), /Response could not be confirmed:.*schema/iu);
        assert.equal(model.requests.length, 1);
        await page.getByRole("button", { name: "Reconnect", exact: true }).click();
        await interrupted(page);
        assert.notEqual(await page.locator("[data-question]").getAttribute("data-interrupt-id"), first);
        await answer(page);
        await submit(page);
        await page.getByText("Completed question-invalid.", { exact: true }).waitFor();
        assert.equal(model.requests.length, 2);
        checkBrowser();
    }));

    await t.test("{§web-session-questions} leaving a pending or resumed question never cancels the session", { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, context, path, model, checkBrowser }) => {
        await ask(page, "question-resumed-departure");
        await page.getByRole("banner").getByRole("link", { name: "Search", exact: true }).click();
        await page.waitForLoadState("load");
        await page.goto(path);
        await interrupted(page);
        assert.equal(model.requests.length, 1, "navigation neither answers nor cancels a question");
        await answer(page);
        await submit(page);
        await page.waitForFunction(() => document.querySelector('[data-prompt-work][data-work-running="true"] [data-operation-tally="reasoning"]')?.textContent === "2");
        await page.close();
        model.release("question-resumed-departure");
        const observer = await context.newPage();
        await observer.goto(path);
        await observer.getByText("Completed question-resumed-departure.", { exact: true }).waitFor();
        await connected(observer);
        assert.equal(model.requests.length, 2);
        assert.equal(await observer.locator('#session-status [data-status-field="lifecycle"]').getAttribute("aria-label"), "completed");
        checkBrowser();
    }, { authenticated: true }));

    await t.test("{§web-session-questions} {§web-oidc} cleared sign-in cannot answer and fresh sign-in retains the question", { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, context, base, path, model, checkBrowser }) => {
        const requests = requestsFrom(page);
        await ask(page, "question-revoked");
        await answer(page);
        const otherTab = await context.newPage();
        await otherTab.goto(new URL("/settings/search", base).href);
        await otherTab.getByRole("button", { name: "Sign out", exact: true }).click();
        await otherTab.close();
        await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "signed-out");
        assert.match(await page.locator('[data-text="connection-detail"]').textContent(), /Sign-in was cleared/iu);
        assert.equal(await review(page).getByRole("button", { name: "Submit responses", exact: true }).isDisabled(), true);
        assert.equal(requests.length, 1, "no unauthenticated resume is sent");
        assert.equal(model.requests.length, 1);
        checkBrowser([
            Object.assign(httpFailure("/acp", 401), { optional: true }),
            Object.assign(httpFailure("/notifications", 401), { optional: true }),
        ]);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.waitForURL((url) => new URL(url).pathname === new URL(path).pathname);
        await interrupted(page);
        checkBrowser([
            Object.assign(httpFailure("/acp", 401), { optional: true }),
            Object.assign(httpFailure("/notifications", 401), { optional: true }),
            Object.assign(networkFailure("/acp"), { optional: true }),
        ]);
        await cancel(page);
        await submit(page);
        await page.getByText("Completed question-revoked.", { exact: true }).waitFor();
        assert.equal(model.requests.length, 2);
        checkBrowser();
    }, { authenticated: true }));

    await t.test("{§web-session-questions} an idle owner answers a delegated question on the requesting child's continuation", { timeout: 60_000 }, () => inputPage(withDaemon, async ({ page, context, base, path, headers, model, checkBrowser }) => {
        await page.getByRole("textbox", { name: "Message", exact: true }).fill("Lifecycle fixture: owner-ready.");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await page.getByText("Completed owner-ready.", { exact: true }).waitFor();
        await connected(page);
        const sessionId = await page.locator("#session-status").getAttribute("data-session-id");
        const fork = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId, headers });
        const { result, meta } = await fork.send({ action: { kind: "session/fork", name: "child" } });
        fork.close();
        assert.equal(result.ok, true, JSON.stringify(result));
        const childSessionId = String(meta?.sessionId ?? result.result?._meta?.plurnk?.sessionId ?? "");
        const child = new SessionAgent({ url: new URL("/acp", base).href, sessionId: `${sessionId.split("#")[0]}#child`, headers, transport: "ws" });
        const reasoning = Promise.withResolvers();
        const controller = new AbortController();
        const running = child.send({
            abortController: controller,
            message: { id: crypto.randomUUID(), role: "user", content: "Lifecycle fixture: held-question-child." },
        }, { onThoughtChunk: () => reasoning.resolve() });
        await reasoning.promise;
        controller.abort();
        child.close();
        await running.catch(() => {});
        model.release("held-question-child");
        await interrupted(page);
        assert.equal(await review(page).isVisible(), true);
        assert.equal(await review(page).locator('[data-text="request-session"]').textContent(), childSessionId);
        await page.reload();
        await interrupted(page);
        assert.equal(await review(page).locator('[data-text="request-session"]').textContent(), childSessionId, "rediscovery retains the requesting child's identity");
        assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).count(), 0, "a child's question does not expose Stop on its idle parent");
        assert.equal(await page.getByRole("button", { name: "Stop", exact: true, includeHidden: true }).isDisabled(), true);
        await answer(page);
        await submit(page);
        const childPage = await context.newPage();
        await childPage.goto(path.replace("#session1", "#child"));
        await childPage.getByText("Completed held-question-child.", { exact: true }).waitFor();
        assert.deepEqual(JSON.parse((await questionResult(childPage, base, headers)).content), { action: "accept", content: exactAnswer });
        assert.equal(model.requests.length, 3, JSON.stringify(model.requests.map(({ messages }) => messages.map(({ role, content }) => ({ role, content: String(content).slice(-1200) })))));
        assert.equal(await page.locator('[data-message-role="user"]').count(), 1, "the child request does not admit a new owner prompt");
        checkBrowser();
    }));

    const mcp = await startMcp();
    try {
        for (const cancelled of [false, true]) {
            await t.test(`{§web-session-questions} real MCP input ${cancelled ? "cancels" : "accepts/declines"} its complete batch across reconnect`, { timeout: 60_000 }, async () => {
                await inputPage(withDaemon, async ({ page, model, checkBrowser }) => {
                    mcp.answers.length = 0;
                    const name = cancelled ? "mcp-question-cancel" : "mcp-question-answer";
                    try {
                        await ask(page, name);
                        await review(page).locator("[data-question]").nth(2).waitFor();
                    } catch (cause) {
                        throw new Error(`MCP question did not arrive: ${JSON.stringify({ peerErrors: mcp.errors.map(String), page: await page.locator("main").textContent() })}`, { cause });
                    }
                    assert.deepEqual(await review(page).locator('[data-text="request-tool"]').allTextContents(), [
                        "mcp_input_required", "mcp_input_required", "mcp_input_required",
                    ]);
                    const args = (await review(page).locator("[data-request-arguments]").allTextContents()).map((text) => JSON.parse(text));
                    assert.equal(args.find(({ mode }) => mode === "url")?.url, "https://authorization.invalid/authorize");
                    assert.doesNotMatch(JSON.stringify(args), /private-continuation/u);
                    await page.reload();
                    await interrupted(page);
                    const expected = cancelled ? {
                        profile: { action: "cancel" }, approval: { action: "cancel" }, authorize: { action: "cancel" },
                    } : {
                        profile: { action: "accept", content: { name: "Ada" } }, approval: { action: "decline" }, authorize: { action: "cancel" },
                    };
                    if (cancelled) {
                        for (const box of await review(page).getByRole("checkbox", { name: "Cancel this request", exact: true }).all()) {
                            await box.check();
                        }
                    } else {
                        const byMessage = {
                            "Name the operator.": expected.profile,
                            "Continue?": expected.approval,
                            "Open the authorization page only if you choose to.": expected.authorize,
                        };
                        for (const [message, response] of Object.entries(byMessage)) {
                            const row = review(page).locator("[data-question]").filter({ hasText: message });
                            await row.getByRole("textbox", { name: "Answer (JSON)", exact: true }).fill(JSON.stringify(response));
                        }
                    }
                    await submit(page);
                    await page.getByText(`Completed ${name}.`, { exact: true }).waitFor();
                    await connected(page);
                    assert.deepEqual(mcp.answers, [expected]);
                    assert.deepEqual(mcp.errors, []);
                    assert.equal(model.requests.length, 2);
                    assert.ok(JSON.stringify(model.requests[1].messages).includes("MCP answer received"));
                    checkBrowser();
                }, { env: mcp.env });
            });
        }
    } finally { await mcp.close(); }
}
