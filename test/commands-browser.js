import assert from "node:assert/strict";
import { firefox } from "playwright";
import { engines } from "./engines.js";
import conversationFixture from "./conversation-fixture.js";
import browserDiagnostics, { httpFailure } from "./browser-diagnostics.js";

// {§web-session-commands} Controlled protocol failures through the real SDK and native templates.
export default async function verifyCommands(t) {
    const fixture = await conversationFixture(new URL("./commands-entry.js", import.meta.url));
    try {
        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                const browser = await engine.launch();
                try {
                    const context = await browser.newContext({ viewport: { width: 320, height: 700 } });
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();
                    const requests = [];
                    let acpStatus = 200;
                    let expectedAuthHeader = "Bearer command-fixture-token";
                    const modelResponse = (model) => ({ configOptions: [], availableCommands: [], _meta: { plurnk: { status: { model, childModel: null } } } });
                    /** @type {any} */
                    let result = modelResponse(null);
                    let held = undefined;
                    await page.route("**/acp", (route) => {
                        if (acpStatus !== 200 && route.request().method() !== "DELETE") {
                            return route.fulfill({
                                status: acpStatus,
                                contentType: "application/problem+json",
                                body: JSON.stringify({
                                    type: "https://problems.plurnk.xyz/http/unauthorized",
                                    title: "Unauthorized",
                                    status: acpStatus,
                                    detail: "Sign in to continue.",
                                }),
                            });
                        }
                        return route.continue();
                    });
                    fixture.onAcp(async (input, headers) => {
                        assert.equal(headers.authorization, expectedAuthHeader);
                        requests.push(input);
                        if (held) await held.promise;
                        const errorProblem = result?.problem;
                        return errorProblem
                            ? { error: { code: -32000, message: errorProblem.detail, data: errorProblem } }
                            : { result };
                    });
                    await page.goto(fixture.url);
                    await page.evaluate((acpOrigin) => {
                        localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                            acpOrigin,
                            issuer: "http://idp.test",
                            clientId: "plurnk-web",
                            tokenEndpoint: "http://idp.test/token",
                            accessToken: "command-fixture-token",
                        }));
                    }, new URL(fixture.url).origin);
                    await page.waitForFunction(() => typeof window.command === "function");
                    assert.equal(await page.getByRole("textbox", { name: "Message", exact: true }).count(), 1);
                    assert.equal(await page.locator('label[for="session-message"]').count(), 0, "the textarea keeps its name without a visible title");
                    for (const [name, glyph, expectedTitle] of [
                        ["Send", "🐹", "Send (Enter · Ctrl+Enter)"],
                        ["Stop", "⏹️", "Stop"],
                        ["Attach image", "📎", "Attach image"],
                        ["Commands and skills", "/", "Commands and skills (/)"],
                    ]) {
                        const button = page.getByRole("button", { name, exact: true, includeHidden: true });
                        assert.equal(await button.getAttribute("title"), expectedTitle);
                        assert.equal(await button.innerText(), "");
                        assert.ok((await button.evaluate((element) => getComputedStyle(element, "::before").content)).includes(glyph));
                    }
                    const send = page.getByRole("button", { name: "Send", exact: true });
                    const stop = page.getByRole("button", { name: "Stop", exact: true, includeHidden: true });
                    const attach = page.getByRole("button", { name: "Attach image", exact: true, includeHidden: true });
                    const insertCmd = page.getByRole("button", { name: "Commands and skills", exact: true });
                    assert.equal(await stop.isVisible(), false, "no Stop is presented without known live work");
                    assert.equal(await attach.isVisible(), false, "no Attach image is presented without prompt.image capability");
                    assert.equal(await insertCmd.isVisible(), true);
                    const actions = page.getByRole("group", { name: "Session actions", exact: true });
                    assert.equal(await actions.locator("button").count(), 4);
                    assert.equal(await send.evaluate((button) => button.form.id), "session-compose");
                    assert.equal(await stop.evaluate((button) => button.form.id), "session-stop", "Stop has independent native submission, not reset semantics");
                    assert.equal(await stop.getAttribute("type"), "submit");
                    await page.locator('[aria-label="Session controls"]').evaluate((element) => {
                        element.setAttribute("data-live-work", "");
                        element.setAttribute("data-prompt-image", "true");
                    });
                    assert.equal(await stop.isVisible(), true, "known live work remains visible even while Stop is unavailable");
                    assert.equal(await attach.isVisible(), true, "advertised prompt.image capability presents Attach image");
                    assert.equal(await stop.isDisabled(), true);
                    for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
                        await page.emulateMedia({ colorScheme });
                        assert.equal(await stop.evaluate((button) => {
                            const style = getComputedStyle(button);
                            return [
                                ["--otm-primary-background", "--otm-secondary-background"],
                                ["--otm-primary-hover-background", "--otm-secondary-hover-background"],
                                ["--otm-primary-inverse", "--otm-secondary"],
                            ].every(([primary, secondary]) => style.getPropertyValue(primary).trim() === style.getPropertyValue(secondary).trim());
                        }), true, "Stop inherits the secondary control palette, including hover");
                    }
                    for (const width of [320, 1280]) {
                        await page.setViewportSize({ width, height: 700 });
                        const sendBox = await send.boundingBox();
                        const stopBox = await stop.boundingBox();
                        assert.equal(sendBox.y, stopBox.y, "role=group aligns actions on the same row");
                        const attachBox = await attach.boundingBox();
                        const insertBox = await insertCmd.boundingBox();
                        const draftBox = page.getByRole("textbox", { name: "Message", exact: true });
                        const draftRect = await draftBox.boundingBox();
                        const margin = await send.evaluate((button) => parseFloat(getComputedStyle(button).marginInlineStart));
                        assert.ok(stopBox.x < attachBox.x && attachBox.x < insertBox.x && insertBox.x < draftRect.x && draftRect.x < sendBox.x);
                        assert.equal(Math.round(draftRect.x + draftRect.width + margin), Math.round(sendBox.x),
                            "Send joins the textarea with the native group margin");
                        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                    }
                    for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
                        await page.emulateMedia({ colorScheme });
                        const field = page.getByRole("textbox", { name: "Message", exact: true });
                        for (const draft of ["One line", "First line\nSecond line\nThird line"]) {
                            await field.fill(draft);
                            await field.focus();
                            const focusRing = await field.evaluate(async (element) => {
                                await Promise.all(element.getAnimations().map((animation) => animation.finished));
                                const style = getComputedStyle(element);
                                return { style: style.outlineStyle, offset: parseFloat(style.outlineOffset), width: parseFloat(style.outlineWidth) };
                            });
                            assert.ok(focusRing.style === "solid" && focusRing.width > 0 && focusRing.offset < 0,
                                `${colorScheme}: textarea focus is one opaque outline inside its control (${JSON.stringify(focusRing)})`);
                            const geometry = await actions.evaluate((group) => [...group.children]
                                .filter((element) => getComputedStyle(element).display !== "none")
                                .map((element) => {
                                    const rect = element.getBoundingClientRect();
                                    const style = getComputedStyle(element);
                                    return { top: rect.top, bottom: rect.bottom, lineHeight: parseFloat(style.lineHeight), fontSize: parseFloat(style.fontSize) };
                                }));
                            assert.ok(geometry.every(({ top, bottom }) => top === geometry[0].top && bottom === geometry[0].bottom),
                                "focus and multiline growth keep every composer control aligned");
                            assert.ok(geometry.every(({ lineHeight, fontSize }) => lineHeight / fontSize === 1.5),
                                "the single substrate line-height token consistently sizes the composer");
                            assert.equal(await field.evaluate((element) => parseFloat(getComputedStyle(element).outlineOffset) < 0), true,
                                `${colorScheme}: textarea focus remains visible without projecting beyond the control`);
                        }
                        await field.fill("");
                    }
                    await page.setViewportSize({ width: 320, height: 700 });
                    const command = (text) => page.evaluate((text) => window.command(text), text);
                    const isCommand = (text, available = []) => page.evaluate(({ text, available }) => window.isCommand(text, available), { text, available });
                    assert.equal(await isCommand("/skill run", [{ name: "skill" }]), false, "advertised non-skill availableCommands pass through to session/prompt");
                    assert.equal(await isCommand("/github:review pr", [{ type: "command", name: "github:review" }]), false, "advertised MCP prompt command entries pass through to session/prompt");
                    assert.equal(await isCommand("/personas list", [{ type: "command", name: "personas" }]), true, "built-in client commands remain intercepted even when advertised in availableCommands");
                    assert.equal(await isCommand("/triage", [{ type: "skill", name: "triage" }]), true, "advertised skill entries do not match as slash commands");
                    assert.equal(await isCommand("/learn distill this", []), false, "/learn expands into a session prompt instead of running locally");
                    const expandedLearn = await page.evaluate(() => window.expandPromptCommand("/learn focus on tests"));
                    assert.match(expandedLearn, /SKILL\.md[\s\S]*mcp:\/\/\/plurnk\/skills\.json[\s\S]*Focus: focus on tests/u);
                    assert.doesNotMatch(expandedLearn, /recipes\.md/u);
                    assert.equal(await isCommand("/model", [{ name: "skill" }]), true, "local slash commands remain intercepted");
                    assert.equal(await isCommand("/quit", [{ name: "skill" }]), true, "unadvertised unknown slash commands remain intercepted locally");
                    assert.equal(await isCommand(": /model", []), false, "leading ': ' escapes slash commands");
                    assert.equal(await page.evaluate(() => window.isLocalExec("! git status")), true);
                    assert.equal(await page.evaluate(() => window.isLocalExec("await plurnk.note({ body: 'ok' })")), true);
                    assert.equal(await page.evaluate(() => window.isLocalExec(": ! git status")), false, "leading ': ' escapes local exec");
                    assert.deepEqual(
                        await page.evaluate(() => window.extractOpenPaths("Inspect @src/index.ts, @Makefile, and @README.md, ignore user@example.com, @alice, and @../secret.env.", "/workspace")),
                        ["src/index.ts", "Makefile", "README.md"],
                    );
                    assert.deepEqual(
                        await page.evaluate(() => window.extractOpenPaths("Inspect @src/index.ts", null)),
                        [],
                        "folderless workspaces emit no openPaths",
                    );
                    assert.deepEqual(
                        await page.evaluate(() => window.prepareComposerPrompt("? Check @src/app.js", { projectRoot: "/workspace" })),
                        { ok: true, prompt: "Check @src/app.js", forceReview: true, openPaths: ["src/app.js"] },
                    );
                    assert.deepEqual(
                        await page.evaluate(() => window.prepareComposerPrompt(": /model literal", { projectRoot: "/workspace" })),
                        { ok: true, prompt: "/model literal", forceReview: false, openPaths: [] },
                    );
                    assert.deepEqual(
                        await page.evaluate(() => window.prepareComposerPrompt("... follow up", { projectRoot: null })),
                        { ok: true, prompt: "... follow up", forceReview: false, openPaths: [] },
                    );
                    // {§web-session-commands} Progressive multi-token autocomplete across command names and subsequent argument tokens.
                    const autocompleteSources = {
                        models: ["local", "fast"],
                        efforts: ["low", "high"],
                        effortsByModel: { local: ["low", "high"], fast: [] },
                        personas: ["none", "reviewer"],
                        modes: ["review", "accept", "reject"],
                        workspaces: ["conversation", "ops"],
                        sessions: ["session1", "user"],
                        gateIds: ["@gate-42"],
                        familyAliases: {
                            mcp: ["svc-git", "remote-docs"],
                            skills: ["triage"],
                            schedule: ["nightly"],
                            personas: ["reviewer"],
                            members: ["src/**"],
                            env: ["API_TOKEN"],
                        },
                        mcpServers: ["gitea"],
                        mcpToolsByServer: {
                            gitea: ["list_issues", "create_issue"],
                        },
                        actorIds: ["maya"],
                    };
                    const suggest = (draft, availableCommands = [], extra = {}) =>
                        page.evaluate(({ draft, sources }) => window.computeCommandSuggestions(draft, sources), {
                            draft,
                            sources: { ...autocompleteSources, ...extra, availableCommands },
                        });
                    const accept = (draft, suggestion) =>
                        page.evaluate(({ draft, suggestion, sources }) => window.acceptCommandSuggestion(draft, suggestion, sources), {
                            draft,
                            suggestion,
                            sources: autocompleteSources,
                        });

                    const allSlash = await suggest("/");
                    assert.ok(allSlash.items.length > 25, "bare '/' surfaces all command candidates without an 8-item cap");
                    assert.deepEqual((await suggest("/mo")).items, ["/models", "/model", "/mode"]);
                    const modelArgs = await suggest("/model ");
                    assert.deepEqual(modelArgs.items, ["local", "fast"]);
                    assert.equal(await accept("/model ", modelArgs.items[0]), "/model local ");
                    assert.equal(await accept("/model ", "fast"), "/model fast", "non-reasoning model skips trailing effort space");
                    assert.deepEqual((await suggest("/model fast ")).items, [], "non-reasoning model offers zero effort candidates");
                    const modelEfforts = await suggest("/model local ");
                    assert.deepEqual(modelEfforts.items, ["low", "high"]);
                    assert.equal(await accept("/model local ", modelEfforts.items[1]), "/model local high");
                    assert.deepEqual((await suggest("/effort ")).items, ["low", "high"]);
                    assert.deepEqual((await suggest("/persona r")).items, ["reviewer"]);
                    assert.equal((await suggest("/mcp e")).items[0], "enable", "prefix match orders ahead of substring matches");
                    assert.deepEqual((await suggest("/mcp en")).items, ["enable"]);
                    assert.equal(await accept("/mcp en", "enable"), "/mcp enable ");
                    assert.deepEqual((await suggest("/mcp enable ")).items, ["svc-git", "remote-docs"]);
                    assert.deepEqual((await suggest("/schedule show ")).items, ["nightly"]);
                    assert.deepEqual((await suggest("/schedule inspect ")).items, ["nightly"]);
                    assert.deepEqual((await suggest("/schedule replace ")).items, ["nightly"]);
                    assert.deepEqual((await suggest("/schedule run ")).items, ["nightly"]);
                    assert.deepEqual((await suggest("/schedule add deploy --m")).items, ["--manual"]);
                    assert.deepEqual((await suggest("/schedule replace nightly --ste")).items, ["--step"]);
                    assert.deepEqual((await suggest("/env --scope ")).items, ["service", "session", "workspace"]);
                    assert.equal(await accept("/env --scope ", "session"), "/env --scope session ");
                    assert.deepEqual((await suggest("/env unset ")).items, ["API_TOKEN"]);
                    assert.deepEqual((await suggest("/accept ")).items, ["@gate-42"]);
                    assert.deepEqual((await suggest("/learn ")).items, ["--scope"]);
                    assert.deepEqual((await suggest("/learn --scope ")).items, ["project", "plurnk"]);
                    assert.deepEqual((await suggest("/learn --scope ", [], { projectRoot: null })).items, ["plurnk"], "folderless workspace omits project scope");
                    assert.ok((await suggest("plurnk.")).items.includes("plurnk.schedule"), "plurnk. surfaces all built-in VM and subsystem tools");
                    assert.ok((await suggest("plurnk.")).items.includes("plurnk.mcp"));
                    assert.deepEqual((await suggest("gitea.li")).items, ["gitea.list_issues"]);
                    assert.equal(await accept("gitea.li", "gitea.list_issues"), "gitea.list_issues");
                    assert.ok((await suggest("await ")).items.includes("await gitea."));
                    assert.deepEqual((await suggest("/actors ")).items, ["list", "set", "remove", "policy"]);
                    assert.deepEqual((await suggest("/actors policy ")).items, ["open", "closed", "default"]);
                    assert.deepEqual((await suggest("/actors remove ")).items, ["maya"]);
                    assert.deepEqual((await suggest("/config --scope ")).items, ["session", "workspace", "service"]);
                    assert.ok((await suggest("/read ")).items.includes("ops://"));
                    assert.ok((await suggest("/find ")).items.includes("mcp:///"));
                    assert.deepEqual((await suggest("/mcp add remote --auth ")).items, ["none", "bearer", "api-key", "oauth", "wag", "client-credentials"]);
                    assert.deepEqual((await suggest("/personas add bot --visibility ")).items, ["workspace", "actor"]);

                    // {§web-session-commands} {§web-workspace-settings} Inspection and list commands route directly to unified /settings/ tabs.
                    const feedback = page.locator('[aria-label="Message feedback"]');
                    const statusText = feedback.locator('[data-text="message-status"]');
                    const errorText = feedback.locator('[data-text="command-error"]');
                    const outputDialog = page.locator("#dialog-command-output");

                    for (const [cmd, expectedTarget] of [
                        ["/", "/settings/help?workspace=conversation&session=session1"],
                        ["  /help /model \n", "/settings/help?workspace=conversation&session=session1&cmd=model"],
                        ["/help learn", "/settings/help?workspace=conversation&session=session1&cmd=learn"],
                        ["/help logout", "/settings/help?workspace=conversation&session=session1&cmd=logout"],
                        ["/workspaces", "/settings/service"],
                        ["/workspace", "/settings/workspaces?workspace=conversation"],
                        ["/sessions", "/settings/workspaces?workspace=conversation"],
                        ["/session", "/settings/sessions?workspace=conversation&session=session1"],
                        ["/models", "/settings/models?workspace=conversation&session=session1"],
                        ["/models fixture", "/settings/models?workspace=conversation&session=session1&q=fixture"],
                        ["/model", "/settings/models?workspace=conversation&session=session1"],
                        ["/effort", "/settings/models?workspace=conversation&session=session1"],
                        ["/child", "/settings/models?workspace=conversation&session=session1"],
                        ["/persona", "/settings/personas?workspace=conversation&session=session1"],
                        ["/mode", "/settings/sessions?workspace=conversation&session=session1"],
                        ["/mcp", "/settings/mcp?workspace=conversation"],
                        ["/mcp list", "/settings/mcp?workspace=conversation"],
                        ["/skills list", "/settings/skills?workspace=conversation"],
                        ["/schedule list", "/settings/schedule?workspace=conversation"],
                        ["/personas list", "/settings/personas?workspace=conversation"],
                        ["/members list", "/settings/members?workspace=conversation"],
                        ["/env list", "/settings/env?workspace=conversation&session=session1"],
                        ["/env --scope workspace list", "/settings/env?workspace=conversation"],
                        ["/env --scope service list", "/settings/env"],
                        ["/actors", "/settings/actors?workspace=conversation"],
                        ["/actors list", "/settings/actors?workspace=conversation"],
                        ["/config", "/settings/env?workspace=conversation"],
                        ["/config --scope service list", "/settings/env"],
                        ["/config --scope session list", "/settings/env?workspace=conversation&session=session1"],
                    ]) {
                        await page.evaluate(() => { window.lastNavigated = null; });
                        assert.equal(await command(cmd), true, cmd);
                        assert.equal(await page.evaluate(() => window.lastNavigated), expectedTarget, cmd);
                    }

                    assert.equal(await command("/yolo"), true);
                    assert.equal(await statusText.textContent(), "Approval policy: accept.");

                    for (const text of ["/quit", "/help unknown", "/stop now", "/model a b c", "/effort a b"]) {
                        assert.equal(await command(text), false, text);
                        assert.equal(await feedback.locator('[role="alert"]').isVisible(), true, text);
                    }
                    assert.equal(requests.length, 0);

                    // Multi-line CLI output opens in #dialog-command-output without injecting DOM scripts or waterfall cards.
                    const source = '<script>window.commandExecuted=true</script>';
                    result = { results: [{ status: 200, content: `shell-ok ${source}` }] };
                    assert.equal(await command("! echo shell-ok"), true);
                    assert.equal(requests.at(-1).params.kind, "op.exec");
                    assert.match(requests.at(-1).params.params.text, /plurnk\.sh\(/u);
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-title"]').textContent(), "! echo shell-ok");
                    assert.equal(await outputDialog.locator('[data-text="command-literal"]').textContent(), `shell-ok ${source}`);
                    assert.equal(await outputDialog.locator("script").count(), 0, "daemon strings remain literal text");
                    await outputDialog.locator("button[data-dialog-close]").click();
                    await outputDialog.waitFor({ state: "hidden" });

                    result = { results: [{ status: 200, content: "note-ok" }] };
                    assert.equal(await command('plurnk.note({ body: "note-ok" })'), true);
                    assert.equal(requests.at(-1).params.kind, "op.exec");
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-literal"]').textContent(), "note-ok");
                    await outputDialog.press("Escape");
                    await outputDialog.waitFor({ state: "hidden" });

                    await page.evaluate(() => { window.mcpServers = ["gitea"]; });
                    result = { results: [{ status: 200, content: "issues-ok" }] };
                    assert.equal(await command('gitea.list_issues({ state: "open" })'), true);
                    assert.equal(requests.at(-1).params.kind, "op.exec");
                    assert.equal(requests.at(-1).params.params.text, 'gitea.list_issues({ state: "open" })');
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-literal"]').textContent(), "issues-ok");
                    await outputDialog.press("Escape");
                    await outputDialog.waitFor({ state: "hidden" });

                    result = { results: [{ status: 200, content: "fence-ok" }] };
                    assert.equal(await command("```mcp\nplurnk.read({ path: \"ops://\" })\n```"), true);
                    assert.equal(requests.at(-1).params.kind, "op.exec");
                    assert.equal(requests.at(-1).params.params.text, 'plurnk.read({ path: "ops://" })');
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-title"]').textContent(), "```mcp");
                    assert.equal(await outputDialog.locator('[data-text="command-literal"]').textContent(), "fence-ok");
                    await outputDialog.press("Escape");
                    await outputDialog.waitFor({ state: "hidden" });

                    assert.equal(await command("```mcp\n   \n```"), false);
                    assert.match(await errorText.textContent() ?? "", /Usage: ```mcp/u);

                    result = { actor: { id: "maya", userName: "maya", displayName: "Maya Lin", active: true, roles: [{ value: "parent" }] } };
                    assert.equal(await command('/actors set maya --handle maya --name "Maya Lin" --role parent'), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.actors.set");
                    assert.deepEqual(requests.at(-1).params.params, {
                        actor: {
                            id: "maya",
                            userName: "maya",
                            displayName: "Maya Lin",
                            roles: [{ value: "parent" }],
                        },
                        merge: true,
                    });
                    assert.match(await statusText.textContent() ?? "", /maya[\s\S]*@maya[\s\S]*Maya Lin/u);

                    result = { entry: { key: "PLURNK_ACTORS_POLICY", value: "closed", secret: false } };
                    assert.equal(await command("/actors policy closed"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.config.set");
                    assert.deepEqual(requests.at(-1).params.params, { key: "PLURNK_ACTORS_POLICY", value: "closed" });
                    assert.equal(await statusText.textContent(), "policy: closed");

                    result = { entry: { key: "PLURNK_MODEL", value: "fast", secret: false } };
                    assert.equal(await command("/config --scope service set PLURNK_MODEL fast"), true);
                    assert.equal(requests.at(-1).params.kind, "service.config.set");
                    assert.deepEqual(requests.at(-1).params.params, { key: "PLURNK_MODEL", value: "fast" });
                    assert.equal(await statusText.textContent(), "PLURNK_MODEL = fast  (service)");

                    result = { entry: { channels: { body: { content: "ops-body-ok" } } } };
                    assert.equal(await command("/read ops://"), true);
                    assert.equal(requests.at(-1).params.kind, "entry.read");
                    assert.deepEqual(requests.at(-1).params.params, { target: "ops://" });
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-literal"]').textContent(), "ops-body-ok");
                    await outputDialog.press("Escape");
                    await outputDialog.waitFor({ state: "hidden" });

                    result = { items: [{ uri: "mcp:///plurnk/read.json", channels: ["body"] }] };
                    assert.equal(await command("/find mcp:/// read"), true);
                    assert.equal(requests.at(-1).params.kind, "entry.find");
                    assert.deepEqual(requests.at(-1).params.params, { path: "mcp:///", pattern: "read" });
                    await outputDialog.waitFor({ state: "visible" });
                    assert.match(await outputDialog.locator('[data-text="command-literal"]').textContent() ?? "", /mcp:\/\/\/plurnk\/read\.json/u);
                    await outputDialog.press("Escape");
                    await outputDialog.waitFor({ state: "hidden" });

                    result = { family: "mcp", candidates: [{ alias: "sqlite-mcp", summary: "SQLite inspector" }] };
                    assert.equal(await command("/mcp discover sqlite"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.mcp.discover");
                    await outputDialog.waitFor({ state: "visible" });
                    assert.match(await outputDialog.locator('[data-text="command-literal"]').textContent(), /sqlite-mcp {2}SQLite inspector/u);
                    await outputDialog.locator("button[data-dialog-close]").click();
                    await outputDialog.waitFor({ state: "hidden" });

                    // /schedule run <alias> formats per-step macro receipts cleanly in #dialog-command-output; /schedule inspect <alias> shows definition JSON
                    result = {
                        alias: "repo-macro",
                        status: "open",
                        loopId: 7,
                        results: [
                            { index: 0, server: "plurnk", tool: "edit", status: 201, uri: "log:///7/1/1/edit" },
                            { index: 1, server: "plurnk", tool: "sh", status: 200, uri: "exec:///sh/abc", preview: "macro-ok" },
                        ],
                    };
                    assert.equal(await command("/schedule run repo-macro"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.schedule.run");
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-message"]').textContent(), "repo-macro  open (2 steps)");
                    assert.match(await outputDialog.locator('[data-text="command-literal"]').textContent(), /\[1\] plurnk\.edit {2}201 {2}log:\/\/\/7\/1\/1\/edit[\s\S]*\[2\] plurnk\.sh {2}200 {2}exec:\/\/\/sh\/abc[\s\S]*macro-ok/u);
                    await outputDialog.locator("button[data-dialog-close]").click();
                    await outputDialog.waitFor({ state: "hidden" });

                    result = {
                        family: "schedule",
                        definitions: [{
                            alias: "repo-macro",
                            state: "active",
                            detail: { kind: "run", status: "open", rule: "manual" },
                            definition: { rule: "manual", run: [{ server: "plurnk", tool: "sh", arguments: { text: "echo hi" } }] },
                        }],
                    };
                    assert.equal(await command("/schedule inspect repo-macro"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.schedule.list");
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-message"]').textContent(), "repo-macro · run · open · manual");
                    assert.match(await outputDialog.locator('[data-text="command-literal"]').textContent(), /"rule": "manual"/u);
                    await outputDialog.locator("button[data-dialog-close]").click();
                    await outputDialog.waitFor({ state: "hidden" });

                    assert.equal(await command("/schedule show repo-macro"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.schedule.list");
                    await outputDialog.waitFor({ state: "visible" });
                    assert.equal(await outputDialog.locator('[data-text="command-message"]').textContent(), "repo-macro · run · open · manual");
                    await outputDialog.locator("button[data-dialog-close]").click();
                    await outputDialog.waitFor({ state: "hidden" });

                    // Quote-preserving tokenization keeps multi-word quoted args intact and rejects unclosed quotes cleanly.
                    assert.equal(await command('/schedule add bad --rule "0 9 *'), false);
                    assert.match(await errorText.textContent(), /Unclosed double quote/u);

                    result = { alias: "nightly", status: "done" };
                    assert.equal(await command("/schedule done nightly"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.schedule.status");
                    assert.equal(await statusText.textContent(), "nightly  done");

                    // Direct mutations confirm in #session-feedback without opening dialogs or leaking secrets.
                    result = { configOptions: [{ configId: "persona", name: "Persona", type: "select", currentValue: "reviewer", options: [{ groupId: "workspace", name: "Workspace", options: [{ value: "none", name: "none" }, { value: "reviewer", name: "reviewer" }] }] }] };
                    assert.equal(await command("/persona reviewer"), true);
                    assert.equal(requests.at(-1).method, "session/set_config_option");
                    assert.equal(requests.at(-1).params.configId, "persona");
                    assert.equal(await statusText.textContent(), "Persona: reviewer. Supported: none, reviewer.");

                    result = { configOptions: [{ configId: "child", name: "Child Session Model", type: "select", currentValue: "inherit", options: [{ value: "inherit", name: "inherit" }] }] };
                    assert.equal(await command("/child inherit"), true);
                    assert.equal(requests.at(-1).params.configId, "child");
                    assert.equal(await statusText.textContent(), "Child model: inherit.");

                    result = {};
                    assert.equal(await command("/rewind 1/1/2"), true);
                    assert.equal(requests.at(-1).method, "session/rewind");
                    assert.equal(requests.at(-1).params.cursorId, "after:1/1/2");
                    assert.equal(await statusText.textContent(), "Rewound to after:1/1/2.");

                    result = { folder: "/tmp/digest-out" };
                    assert.equal(await command("/share /tmp/digest-out"), true);
                    assert.equal(requests.at(-1).params.kind, "workspace.share");
                    assert.equal(await statusText.textContent(), "Shared digest: /tmp/digest-out.");

                    result = {
                        state: "normal",
                        scope: "auto",
                        quotaBytes: 100 * 1024 * 1024,
                        pressureThreshold: 0.8,
                        headroomBytes: 10 * 1024 * 1024,
                        usedBytes: 40 * 1024 * 1024,
                        percent: 40,
                        reclaimableBytes: 2 * 1024 * 1024,
                        breakdown: { databaseBytes: 10 * 1024 * 1024, freelistBytes: 0, walBytes: 1024 * 1024, stateBytes: 1024 * 1024, filesBytes: 28 * 1024 * 1024 },
                        workspaces: [],
                        largest: [],
                        measuredAt: "2026-12-01T00:00:00Z",
                    };
                    assert.equal(await command("/storage"), true);
                    assert.equal(requests.at(-1).params.kind, "service.storage.status");
                    await outputDialog.waitFor({ state: "visible" });
                    assert.match(await outputDialog.locator('[data-text="command-literal"]').textContent(), /Storage: 40\.0 MiB \/ 100\.0 MiB \(40%\) \[normal\]/u);
                    await outputDialog.locator("button[data-dialog-close]").click();
                    await outputDialog.waitFor({ state: "hidden" });

                    result = {
                        bytesBefore: 40 * 1024 * 1024,
                        bytesAfter: 38 * 1024 * 1024,
                        reclaimedBytes: 2 * 1024 * 1024,
                        status: { state: "normal", usedBytes: 38 * 1024 * 1024, quotaBytes: 100 * 1024 * 1024, percent: 38, reclaimableBytes: 0 },
                    };
                    assert.equal(await command("/storage reclaim"), true);
                    assert.equal(requests.at(-1).params.kind, "service.storage.reclaim");
                    assert.equal(await statusText.textContent(), "Reclaimed 2.0 MiB (38.0 MiB used, state: normal).");

                    assert.equal(await command("/storage bogus"), false);
                    assert.match(await errorText.textContent(), /Usage: \/storage \[status\|reclaim\]/u);

                    result = { status: 201 };
                    assert.equal(await command("/env --scope workspace set NEW_FLAG inline-secret-value"), true);
                    assert.deepEqual([requests.at(-1).params.kind, requests.at(-1).params.params], [
                        "workspace.env.replace",
                        { alias: "NEW_FLAG", value: "inline-secret-value" },
                    ]);
                    assert.doesNotMatch(await feedback.textContent(), /inline-secret-value/u);

                    result = modelResponse({ alias: "local", provider: "fixture", model: "small", effort: "high", effortSource: "explicit" });
                    assert.equal(await command("/model local high"), true);
                    assert.equal(await statusText.textContent(), "Model: local — fixture/small (high).");

                    // Daemon Problem refusals, malformed responses, auth failures, and aborted requests report cleanly in #session-feedback.
                    const problem = { type: "https://example.test/problems/busy", title: "Busy", status: 409, detail: "Session still active.", recovery: "Wait for the work to settle." };
                    result = { ok: false, problem };
                    assert.equal(await command("/model fixture"), false);
                    assert.equal(await errorText.textContent(), `${problem.detail} ${problem.recovery}`);

                    for (const invalid of [
                        { configOptions: [], availableCommands: [] },
                        { configOptions: [], availableCommands: [], _meta: { plurnk: { status: {} } } },
                        { configOptions: [], availableCommands: [], _meta: { plurnk: { status: { model: 42 } } } },
                    ]) {
                        result = invalid;
                        assert.equal(await command("/model local"), false, "missing, mismatched and malformed results cannot claim success");
                    }

                    acpStatus = 401;
                    const count = requests.length;
                    assert.equal(await command("/model local"), false);
                    assert.equal(requests.length, count, "401 refusal prevents action delivery");
                    assert.match(await errorText.textContent(), /401|Sign in/u);
                    checkBrowser(engine === firefox ? [] : [httpFailure("/acp", 401)]);

                    // Clear OIDC grant to verify loopback zero-storage fast path recovers cleanly
                    await page.evaluate(() => localStorage.clear());
                    expectedAuthHeader = undefined;
                    acpStatus = 200;
                    result = modelResponse({ alias: "local", provider: "fixture", model: "small" });
                    assert.equal(await command("/model local"), true, "a later explicit command can recover");

                    for (const input of requests) {
                        if (input.method !== "providers/list" && !String(input.params?.kind ?? "").startsWith("service.")) {
                            assert.equal(input.params.sessionId, "7#session1");
                        }
                        assert.equal(input.params.messages, undefined);
                        assert.equal(input.params._meta?.plurnk?.interactive, undefined);
                    }
                    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                    held = Promise.withResolvers();
                    const received = page.waitForRequest((req) => req.url().endsWith("/acp") && req.method() === "POST" && req.postDataJSON()?.method !== "initialize");
                    const pending = command("/model local");
                    await received;
                    await page.evaluate(() => window.depart());
                    held.resolve();
                    assert.equal(await pending, false, "departure cancels only delivery, with no successful result invented");
                    assert.equal(await errorText.textContent(), "Response not confirmed.");
                    assert.equal(requests.some((input) => input.method === "session/cancel"), false);
                    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
                    checkBrowser();
                } finally { await browser.close(); }
            });
        }
    } finally { await fixture.server.close(); }
}
