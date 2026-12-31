import assert from "node:assert/strict";
import { test } from "node:test";
import browserDiagnostics from "../browser-diagnostics.js";
import createDaemonTestAgent from "../daemon-action.js";
import { getDaemonHarness } from "../daemon-fixture.js";
import { engines } from "../engines.js";

test("{§web-workspace-settings} {§web-session-commands} Models catalog, aliases, dynamic Reasoning effort, Personas, Sessions, and Providers & API keys on the daemon across engines", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();

    await withDaemon({
        PLURNK_MODEL_local: "fixture-low/small",
        PLURNK_PROVIDERS_PROVIDER_FIXTURE_LOW_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_FIXTURE_LOW_BASE_URL: "http://127.0.0.1:9/v1",
        PLURNK_PROVIDERS_PROVIDER_FIXTURE_LOW_REASONING_EFFORTS: "low,high",
        PLURNK_PROVIDERS_CONTEXT_WINDOW_local: "32768",
        PLURNK_PROVIDERS_OUTPUT_BUDGET_local: "4096",

        PLURNK_MODEL_fast: "anthropic/claude-sonnet-4-6",
        PLURNK_PROVIDERS_CONTEXT_WINDOW_fast: "65536",
        PLURNK_PROVIDERS_OUTPUT_BUDGET_fast: "4096",

        PLURNK_MODEL_uncataloged: "fixture-plain/plain",
        PLURNK_PROVIDERS_PROVIDER_FIXTURE_PLAIN_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_FIXTURE_PLAIN_BASE_URL: "http://127.0.0.1:9/v1",
        PLURNK_PROVIDERS_CONTEXT_WINDOW_uncataloged: "16384",
        PLURNK_PROVIDERS_OUTPUT_BUDGET_uncataloged: "2048",

        DASHSCOPE_API_KEY: "sk-dashscope-host-test",
        ANTHROPIC_API_KEY: "sk-ant-host-test",
        GEMINI_API_KEY: "AIza-host-test",
        OPENAI_API_KEY: "sk-openai-host-test",
        OPENAI_BASE_URL: "https://gateway.openai.example/v1",
    }, async (base) => {
        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                // Clean any leftover OPENROUTER_API_KEY and set service-tier default model "local" (so workspace overrides remain editable!).
                {
                    const cleaner = createDaemonTestAgent({ url: new URL("/acp", base).href });
                    await cleaner.send({ action: { kind: "service.config.unset", params: { key: "OPENROUTER_API_KEY" } } }).catch(() => {});
                    await cleaner.send({ action: { kind: "service.config.set", params: { key: "PLURNK_MODEL", value: "local" } } });
                    cleaner.close();
                }

                const wsName = `models-ws-${engine.name()}`;
                const setup = createDaemonTestAgent({ url: new URL("/acp", base).href });
                let wsId;
                try {
                    const created = await setup.send({ action: { kind: "workspace.create", name: wsName, projectRoot: null } });
                    assert.equal(created.result.ok, true, JSON.stringify(created.result));
                    wsId = created.result.result.workspaceId;

                    await setup.send({
                        workspace: wsName,
                        action: {
                            kind: "workspace.personas.replace",
                            params: {
                                alias: "auditor",
                                description: "Security reviewer",
                                body: "Audit boundaries.",
                                effort: "high",
                            },
                        },
                    });

                    setup.sessionId = "user";
                    await setup.send({ workspace: wsName, action: { kind: "session/new" } });
                    setup.sessionId = `${wsId}#user`;
                    await setup.send({ action: { kind: "session/fork", name: "ops" } });
                } finally {
                    setup.close();
                }

                const browser = await engine.launch();
                try {
                    const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    await context.addInitScript(() => {
                        const orig = window.fetch.bind(window);
                        window.fetch = async (input, init) => {
                            const body = typeof init?.body === "string" ? init.body : "";
                            if (sessionStorage.getItem("__failSessionOptionsOnce") === "1" && body.includes('"session/options"')) {
                                sessionStorage.removeItem("__failSessionOptionsOnce");
                                return new Response(JSON.stringify({
                                    type: "https://problems.plurnk.xyz/session/unavailable",
                                    title: "Service Unavailable",
                                    status: 503,
                                    detail: "Session options temporarily unavailable.",
                                    recovery: "Retry opening the Session tab.",
                                }), {
                                    status: 503,
                                    headers: { "content-type": "application/problem+json" },
                                });
                            }
                            return orig(input, init);
                        };
                    });
                    const page = await context.newPage();

                    try {
                        // 1. Workspace › Models (/settings/models?workspace=...): workspace defaults + 1-click "Use for workspace" + Reset to inherited
                        await page.goto(new URL(`/settings/models?workspace=${encodeURIComponent(wsName)}`, base).href);
                        const settingsArticle = page.locator("#workspace-settings");
                        await settingsArticle.waitFor({ state: "visible" });
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll("#workspace-settings [data-models-alias-rows] > li").length === 3,
                        );
                        assert.equal(await page.locator("header [data-service-scope-bar]").getAttribute("data-active-scope"), "workspace");
                        const wsModelsDefaultsForm = settingsArticle.locator("form[data-models-defaults-form]");
                        await wsModelsDefaultsForm.waitFor({ state: "visible" });
                        assert.equal(await settingsArticle.locator("form[data-models-session-form]").isVisible(), false);
                        assert.equal(await settingsArticle.locator("[data-models-service-note]").isVisible(), false);
                        const wsProvidersDisc = settingsArticle.locator("details[data-providers-disclosure]");
                        assert.equal(await wsProvidersDisc.isVisible(), true);
                        assert.equal(await settingsArticle.locator('details[data-family-disclosure="model-alias"]').isVisible(), true);

                        // Workspace-scoped + Add custom endpoint with arbitrary encrypted secret key variable & workspace alias
                        await wsProvidersDisc.locator("> summary").click();
                        const wsCustomEndpoint = wsProvidersDisc.locator("details[data-custom-provider-disclosure]");
                        await wsCustomEndpoint.locator("> summary").click();
                        await wsCustomEndpoint.locator('input[name="providerId"]').fill("ws-vllm");
                        await wsCustomEndpoint.locator('input[name="baseUrl"]').fill("http://127.0.0.1:9/v1");
                        await wsCustomEndpoint.locator('input[name="apiKey"]').fill("sk-ws-vllm-secret");
                        await wsCustomEndpoint.locator('input[name="apiKeyEnv"]').fill("WS_VLLM_CRED");
                        await wsCustomEndpoint.locator('input[name="modelId"]').fill("custom-small");
                        await wsCustomEndpoint.locator('input[name="alias"]').fill("wsfast");
                        await wsCustomEndpoint.locator('button[type="submit"]').click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("Saved endpoint ws-vllm"));
                        const wsFastRow = settingsArticle.locator('[data-models-alias-rows] > li[data-alias-name="wsfast"]');
                        await wsFastRow.waitFor({ state: "visible" });
                        assert.equal(await wsFastRow.locator("[data-model-remove-alias]").isVisible(), true);
                        const inheritedFastRow = settingsArticle.locator('[data-models-alias-rows] > li[data-alias-name="fast"]');
                        assert.equal(await inheritedFastRow.locator("[data-model-remove-alias]").isVisible(), false);
                        assert.equal(await inheritedFastRow.locator("[data-model-override-alias]").isVisible(), true);
                        assert.equal(await inheritedFastRow.locator("a[data-model-manage-service]").getAttribute("href"), "/settings/models");
                        await inheritedFastRow.locator("[data-model-override-alias]").click();
                        const wsAliasDisclosure = settingsArticle.locator('details[data-family-disclosure="model-alias"]');
                        assert.equal(await wsAliasDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                        assert.equal(await wsAliasDisclosure.locator('input[name="alias"]').inputValue(), "fast");
                        assert.equal(await wsAliasDisclosure.locator('input[name="route"]').inputValue(), "anthropic/claude-sonnet-4-6");
                        await wsAliasDisclosure.locator("> summary").click();
                        await wsFastRow.locator("[data-model-remove-alias]").click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("Removed alias wsfast"));
                        await wsProvidersDisc.locator("> summary").click();

                        await settingsArticle.locator("[data-models-alias-rows] > li", { hasText: "fast" }).getByRole("button", { name: "Use for workspace", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("Workspace model: fast"));
                        await wsModelsDefaultsForm.getByRole("button", { name: "Reset to inherited", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="ws-settings-message"]')?.textContent ?? "").includes("Reset default model"));

                        // 2. Workspace › Personas -> Session › Personas (including 503 Problem recovery) -> Session › Sessions
                        await settingsArticle.getByRole("link", { name: "Personas", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/personas");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const personasPanel = settingsArticle.locator('[data-settings-panel="personas"]');
                        assert.equal(await personasPanel.locator("form[data-session-persona-form]").isVisible(), false);
                        const defaultPersonaForm = personasPanel.locator("form[data-default-persona-form]");
                        await defaultPersonaForm.waitFor({ state: "visible" });
                        const wsAuditorRow = personasPanel.locator("[data-family-rows] > li").first();
                        assert.equal((await wsAuditorRow.locator('[data-text="family-status"]').textContent() ?? "").trim(), "available");
                        await wsAuditorRow.locator("details[data-entity-disclosure] > summary").click();
                        assert.equal(await wsAuditorRow.locator("button[data-family-use-session]").isVisible(), false);
                        assert.equal(await wsAuditorRow.locator("pre[data-family-body-preview]").isVisible(), true);
                        assert.match(await wsAuditorRow.locator("pre[data-family-body-preview]").textContent() ?? "", /audit/iu);
                        await defaultPersonaForm.locator('select[name="persona"]').selectOption("auditor");
                        await defaultPersonaForm.getByRole("button", { name: "Apply", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="personas"] [data-family-rows] > li [data-text="family-status"]')?.textContent?.trim() === "default");
                        await defaultPersonaForm.locator("[data-personas-default-reset]").click();
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="personas"] [data-family-rows] > li [data-text="family-status"]')?.textContent?.trim() === "available");

                        const personasDisclosure = personasPanel.locator('details[data-family-disclosure="personas"]');
                        await wsAuditorRow.locator("button[data-family-edit]").click();
                        assert.equal(await personasDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                        assert.equal(await personasDisclosure.locator('input[name="alias"]').inputValue(), "auditor");
                        assert.match(await personasDisclosure.locator('textarea[name="body"]').inputValue(), /audit/iu);
                        const personaModelCombo = personasDisclosure.getByRole("combobox", { name: "Persona default model", exact: true });
                        const personaEffortSelect = personasDisclosure.getByRole("combobox", { name: "Persona default effort", exact: true });
                        await page.setViewportSize({ width: 1280, height: 740 });
                        const personaLayout = await page.evaluate(() => {
                            const modelInput = document.querySelector('#workspace-settings [data-personas-save-form] input[name="model"]')?.getBoundingClientRect();
                            const effortSel = document.querySelector('#workspace-settings [data-personas-save-form] select[name="effort"]')?.getBoundingClientRect();
                            return {
                                aligned: Boolean(modelInput && effortSel && Math.abs(modelInput.top - effortSel.top) <= 2),
                                modelWider: Boolean(modelInput && effortSel && modelInput.width > effortSel.width * 1.5),
                            };
                        });
                        assert.equal(personaLayout.aligned, true);
                        assert.equal(personaLayout.modelWider, true);
                        await page.setViewportSize({ width: 320, height: 740 });

                        await personaModelCombo.click();
                        await personaModelCombo.fill("claude-sonnet-4-6");
                        const personaClaudeOpt = personasDisclosure.locator('[data-model-combobox="personaModel"] [role="option"][data-combobox-option="anthropic/claude-sonnet-4-6"]').first();
                        await personaClaudeOpt.waitFor({ state: "visible" });
                        await personaClaudeOpt.click();
                        const personaEffortValues = await personaEffortSelect.locator("option").evaluateAll((opts) => opts.map((o) => o.getAttribute("value")));
                        assert.equal(personaEffortValues[0], "", "persona effort retains optional empty default");
                        assert.ok(personaEffortValues.includes("low") && personaEffortValues.includes("high"), `expected reasoning efforts for claude, got ${JSON.stringify(personaEffortValues)}`);
                        await personasDisclosure.locator("> summary").click();

                        // Inject one-shot 503 Problem on session/options across MPA navigation via sessionStorage flag
                        await page.evaluate(() => sessionStorage.setItem("__failSessionOptionsOnce", "1"));
                        await page.locator("header select[data-scope-session-select]").selectOption("user");
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/personas" && new URL(url).searchParams.get("session") === "user");
                        await page.waitForLoadState("load");
                        assert.deepEqual(
                            await settingsArticle.locator("[data-service-subnav] a[data-settings-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-settings-section"))),
                            ["sessions", "models", "personas", "skills", "mcp", "env"],
                        );
                        await page.waitForFunction(() => document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent === "Session options temporarily unavailable.");
                        assert.equal(await settingsArticle.locator("[data-settings-feedback]").getAttribute("data-feedback-level"), "error");
                        assert.equal(await settingsArticle.locator('[data-text="ws-settings-recovery"]').textContent(), "Retry opening the Session tab.");

                        // Travel up to Workspace › Personas then back down to Session › Personas: bind auditor via Use in session
                        await page.locator('header [data-scope-link="workspace"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/personas" && new URL(url).searchParams.get("session") === null);
                        await page.waitForLoadState("load");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await page.locator('header [data-scope-link="session"]').isVisible(), false);
                        await page.locator("header select[data-scope-session-select]").selectOption("user");
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/personas" && new URL(url).searchParams.get("session") === "user");
                        await page.waitForLoadState("load");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await personasDisclosure.isVisible(), false);
                        await personasPanel.locator("form[data-session-persona-form]").waitFor({ state: "visible" });
                        const sessAuditorRow = personasPanel.locator("[data-family-rows] > li").first();
                        if (!(await sessAuditorRow.locator("details[data-entity-disclosure]").evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open))) {
                            await sessAuditorRow.locator("details[data-entity-disclosure] > summary").click();
                        }
                        await sessAuditorRow.getByRole("button", { name: "Use in session", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("Persona: auditor"));
                        assert.equal((await personasPanel.locator('[data-family-rows] > li [data-text="family-status"]').first().textContent() ?? "").trim(), "selected");

                        // Session entity tab (/settings/sessions): Proposal mode, Save title & session dropdown switcher (#user -> #ops -> #user)
                        await settingsArticle.locator('[data-service-subnav] a[data-settings-section="sessions"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions");
                        await page.waitForLoadState("load");
                        const sessionPanel = settingsArticle.locator('[data-settings-panel="sessions"]');
                        await sessionPanel.waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await sessionPanel.locator("form#session-create").count(), 0);
                        const modeSelect = sessionPanel.locator("#session-mode-select");
                        await modeSelect.waitFor({ state: "visible" });
                        assert.deepEqual(
                            await modeSelect.locator("option").evaluateAll((opts) => opts.map((o) => o.getAttribute("value"))),
                            ["review", "accept", "reject"],
                        );
                        assert.equal(await modeSelect.inputValue(), "accept");
                        await modeSelect.selectOption("review");
                        await sessionPanel.locator("form#session-mode button[data-session-mode-apply]").click();
                        await page.waitForFunction(() => document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent === "Approval policy: review.");
                        assert.equal(await modeSelect.inputValue(), "review");
                        await sessionPanel.locator('#session-title input[name="title"]').fill("Security audit");
                        await sessionPanel.getByRole("button", { name: "Save title", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent === "Title: Security audit.");

                        await page.locator("header select[data-scope-session-select]").selectOption("ops");
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions" && new URL(url).searchParams.get("session") === "ops");
                        await page.waitForLoadState("load");
                        assert.equal(await page.locator('header [data-scope-link="session"] [data-text="scope-session-label"]').textContent(), "ops");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await sessionPanel.locator("#session-mode-select").inputValue(), "accept");
                        await page.locator("header select[data-scope-session-select]").selectOption("user");
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/sessions" && new URL(url).searchParams.get("session") === "user");
                        await page.waitForLoadState("load");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(await sessionPanel.locator("#session-mode-select").inputValue(), "review");
                        await sessionPanel.locator("#session-mode-select").selectOption("accept");
                        await sessionPanel.locator("form#session-mode button[data-session-mode-apply]").click();
                        await page.waitForFunction(() => document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent === "Approval policy: accept.");

                        // 3. Session › Models (/settings/models?workspace=...&session=user): layout, combobox keyboard, real catalog search/filter/sort/pagination, mobile touch metrics
                        await settingsArticle.locator('[data-service-subnav] a[data-settings-section="models"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/models");
                        await page.waitForLoadState("load");
                        const modelsPanel = settingsArticle.locator('[data-settings-panel="models"]');
                        await modelsPanel.waitFor({ state: "visible" });
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const modelsSessionForm = modelsPanel.locator("form[data-models-session-form]");
                        await modelsSessionForm.waitFor({ state: "visible" });
                        const sessNote = modelsPanel.locator("[data-models-service-note]");
                        assert.equal(await sessNote.isVisible(), true);
                        assert.equal(await sessNote.locator("a[data-models-workspace-link]").getAttribute("href"), `/settings/models?workspace=${encodeURIComponent(wsName)}`);
                        assert.equal(await modelsPanel.locator("details[data-providers-disclosure]").isVisible(), false);
                        assert.equal(await modelsPanel.locator('details[data-family-disclosure="model-alias"]').isVisible(), false);

                        await page.setViewportSize({ width: 1280, height: 740 });
                        const modelsLayout = await page.evaluate(() => {
                            const modelInput = document.querySelector('#workspace-settings [data-models-session-form] input[name="model"]')?.getBoundingClientRect();
                            const effortSel = document.querySelector('#workspace-settings [data-models-session-form] select[name="effort"]')?.getBoundingClientRect();
                            const childInput = document.querySelector('#workspace-settings [data-models-session-form] input[name="childModel"]')?.getBoundingClientRect();
                            const applyBtn = document.querySelector('#workspace-settings [data-models-session-form] button[data-models-apply]')?.getBoundingClientRect();
                            return {
                                fieldsAligned: Boolean(modelInput && effortSel && Math.abs(modelInput.top - effortSel.top) <= 2),
                                inlineApply: Boolean(childInput && applyBtn && Math.abs(childInput.bottom - applyBtn.bottom) <= 4),
                                modelWiderThanEffort: Boolean(modelInput && effortSel && modelInput.width > effortSel.width * 1.5),
                            };
                        });
                        assert.equal(modelsLayout.fieldsAligned, true);
                        assert.equal(modelsLayout.inlineApply, true);
                        assert.equal(modelsLayout.modelWiderThanEffort, true);
                        await page.setViewportSize({ width: 320, height: 740 });

                        const modelCombo = modelsSessionForm.getByRole("combobox", { name: "Active session model", exact: true });
                        const spawnCombo = modelsSessionForm.getByRole("combobox", { name: "Child session model", exact: true });
                        const effortSelect = modelsSessionForm.getByRole("combobox", { name: "Reasoning effort", exact: true });
                        assert.deepEqual(
                            await effortSelect.locator("option").evaluateAll((opts) => opts.map((o) => o.getAttribute("value"))),
                            ["adaptive", "low", "high"],
                        );

                        // Fresh session Apply with unmodified model/effort reports unchanged
                        await modelsSessionForm.getByRole("button", { name: "Apply", exact: true }).click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("Session model unchanged."),
                        );

                        // Combobox keyboard navigation + searching real catalog past row 100
                        await modelCombo.click();
                        const modelList = modelsSessionForm.locator('[data-model-combobox="modelsSessionModel"] [data-combobox-list]');
                        await modelList.waitFor({ state: "visible" });
                        assert.equal(await modelList.locator('[role="option"]').first().getAttribute("data-combobox-option"), "local");
                        await modelCombo.press("ArrowDown");
                        const activeFirstId = await modelList.locator('[role="option"]').first().getAttribute("id");
                        assert.equal(await modelList.locator('[role="option"]').first().getAttribute("data-active"), "true");
                        assert.equal(await modelCombo.getAttribute("aria-activedescendant"), activeFirstId);
                        await modelCombo.press("Escape");
                        await modelList.waitFor({ state: "hidden" });
                        assert.equal(await modelCombo.getAttribute("aria-expanded"), "false");

                        await modelCombo.fill("uncataloged");
                        await modelList.locator('[role="option"][data-combobox-option="uncataloged"]').click();
                        assert.equal(await effortSelect.isDisabled(), true, "uncataloged route with no advertised efforts disables effort select");

                        await modelCombo.fill("fast");
                        const fastOption = modelList.locator('[role="option"][data-combobox-option="fast"]');
                        await fastOption.waitFor({ state: "visible" });
                        await fastOption.click();
                        await page.waitForFunction(() => {
                            const sel = document.querySelector('#workspace-settings [data-models-session-form] select[name="effort"]');
                            return sel instanceof HTMLSelectElement && !sel.disabled && sel.options.length >= 5 && sel.value === "adaptive";
                        });
                        const fastEfforts = await effortSelect.locator("option").evaluateAll((opts) => opts.map((o) => o.getAttribute("value")));
                        assert.deepEqual(fastEfforts.slice(0, 5), ["off", "adaptive", "low", "medium", "high"]);
                        assert.ok(
                            fastEfforts.length === 5 || (fastEfforts.length === 6 && fastEfforts[5] === "max"),
                            `unexpected fast reasoning efforts: ${JSON.stringify(fastEfforts)}`,
                        );
                        await effortSelect.selectOption("medium");

                        await spawnCombo.click();
                        const spawnList = modelsSessionForm.locator('[data-model-combobox="modelsSessionChild"] [data-combobox-list]');
                        await spawnList.waitFor({ state: "visible" });
                        assert.equal(await spawnList.locator('[role="option"]').first().getAttribute("data-combobox-option"), "inherit");
                        await spawnCombo.fill("gemini-2.5-pro");
                        const geminiOption = spawnList.locator('[role="option"][data-combobox-option="google/gemini-2.5-pro"]');
                        await geminiOption.waitFor({ state: "visible" });
                        await geminiOption.click();

                        await modelsSessionForm.getByRole("button", { name: "Apply", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("Child model: google/gemini-2.5-pro"));

                        // Real catalog pagination, provider filter, sort, price filter, and stationary search input
                        assert.equal(await modelsPanel.locator("[data-models-catalog-rows] tr").count(), 10);
                        const initialRangeText = (await modelsPanel.locator('[data-text="model-range"]').textContent() ?? "").trim();
                        const rangeMatch = /^Showing 1–10 of (\d+)$/u.exec(initialRangeText);
                        assert.ok(rangeMatch !== null, `expected human-readable catalog range, got ${JSON.stringify(initialRangeText)}`);
                        const totalCatalogCount = Number(rangeMatch[1]);
                        assert.ok(totalCatalogCount > 100, `expected > 100 real catalog models, got ${totalCatalogCount}`);
                        assert.equal(
                            await modelsPanel.locator('[data-text="model-more"]').textContent(),
                            "More matches are available; narrow the search.",
                        );
                        assert.equal(await modelsPanel.locator("[data-models-catalog-wrap] thead th").count(), 5);
                        const nextPageBtn = modelsPanel.locator("[data-models-next]");
                        const prevPageBtn = modelsPanel.locator("[data-models-prev]");
                        assert.equal(await prevPageBtn.isDisabled(), true);
                        await nextPageBtn.click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-settings-panel="models"] [data-text="model-range"]')?.textContent ?? "").startsWith("Showing 11–20 of "));
                        assert.equal(await prevPageBtn.isDisabled(), false);
                        await prevPageBtn.click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-settings-panel="models"] [data-text="model-range"]')?.textContent ?? "").startsWith("Showing 1–10 of "));

                        const providerSelect = modelsPanel.getByRole("combobox", { name: "Filter by provider", exact: true });
                        await providerSelect.selectOption("anthropic");
                        await page.waitForFunction(() => {
                            const firstSel = document.querySelector('#workspace-settings [data-models-catalog-rows] [data-text="model-selector"]')?.textContent ?? "";
                            return firstSel.startsWith("anthropic/");
                        });
                        const anthropicRow = modelsPanel.locator("[data-models-catalog-rows] tr").first();
                        const anthropicSelector = (await anthropicRow.locator('[data-text="model-selector"]').textContent() ?? "").trim();
                        await anthropicRow.getByRole("button", { name: "Use in session", exact: true }).click();
                        await page.waitForFunction((sel) => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes(sel), anthropicSelector);
                        await anthropicRow.getByRole("button", { name: "Use as child", exact: true }).click();
                        await page.waitForFunction((sel) => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes(`Child model: ${sel}`), anthropicSelector);
                        await providerSelect.selectOption("");
                        await page.waitForFunction((expectedTotal) => document.querySelector('#workspace-settings [data-settings-panel="models"] [data-text="model-range"]')?.textContent === `Showing 1–10 of ${expectedTotal}`, totalCatalogCount);

                        const sortSelect = modelsPanel.getByRole("combobox", { name: "Sort models", exact: true });
                        await sortSelect.selectOption("cost-desc");
                        await page.waitForFunction(() => {
                            const price = document.querySelector('#workspace-settings [data-models-catalog-rows] [data-text="model-price"]')?.textContent ?? "";
                            return price.startsWith("$");
                        });
                        await sortSelect.selectOption("selector");

                        // Typing into catalog search keeps Aliases stationary above it (zero vertical shake!) and retains focus
                        const catalogSearch = modelsPanel.getByRole("searchbox", { name: "Search model catalog", exact: true });
                        await catalogSearch.click();
                        const geomBefore = await catalogSearch.evaluate((el) => ({
                            top: el.getBoundingClientRect().top,
                            offsetTop: el instanceof HTMLElement ? el.offsetTop : -1,
                        }));
                        await catalogSearch.pressSequentially("sonnet", { delay: 15 });
                        await page.waitForFunction(() => {
                            const sel = document.querySelector('#workspace-settings [data-models-catalog-rows] [data-text="model-selector"]')?.textContent ?? "";
                            return sel.toLowerCase().includes("sonnet");
                        });
                        const geomAfter = await catalogSearch.evaluate((el) => ({
                            top: el.getBoundingClientRect().top,
                            offsetTop: el instanceof HTMLElement ? el.offsetTop : -1,
                        }));
                        assert.equal(geomAfter.offsetTop, geomBefore.offsetTop);
                        assert.ok(Math.abs(geomAfter.top - geomBefore.top) <= 1);
                        assert.equal(await modelsPanel.locator("[data-models-alias-rows] > li").count(), 3);
                        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Search model catalog");

                        await page.setViewportSize({ width: 375, height: 812 });
                        const mobileModelsTab = page.locator("#workspace-settings [data-service-subnav]").getByRole("link", { name: "Models", exact: true });
                        const mobileTabMetrics = await mobileModelsTab.evaluate((el) => {
                            const rect = el.getBoundingClientRect();
                            const label = el.querySelector("[data-tab-label]");
                            const labelRect = label ? label.getBoundingClientRect() : null;
                            const scopeRect = document.querySelector("header [data-service-scope-bar]")?.getBoundingClientRect();
                            const catalogCard = document.querySelector("#workspace-settings [data-models-catalog-rows] tr")?.getBoundingClientRect();
                            return {
                                width: rect.width,
                                height: rect.height,
                                labelWidth: labelRect ? labelRect.width : -1,
                                labelHeight: labelRect ? labelRect.height : -1,
                                scopeHeight: scopeRect ? scopeRect.height : 999,
                                catalogFits: Boolean(catalogCard && catalogCard.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth),
                            };
                        });
                        assert.ok(mobileTabMetrics.width >= 40 && mobileTabMetrics.height >= 40);
                        assert.ok(mobileTabMetrics.labelWidth > 20 && mobileTabMetrics.labelHeight > 10);
                        assert.ok(mobileTabMetrics.scopeHeight < 52);
                        assert.equal(mobileTabMetrics.catalogFits, true);
                        await page.setViewportSize({ width: 1280, height: 800 });

                        // 4. Service › Models (/settings/models): Providers & API keys disclosure, read-only !302AI_API_KEY, OpenRouter live search + Set + Reset
                        await page.locator('header [data-scope-link="service"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/models" && new URL(url).search === "");
                        await page.waitForLoadState("load");
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="models"]')?.getAttribute("data-panel-scope") === "service" && document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const providersDisc = modelsPanel.locator("details[data-providers-disclosure]");
                        await providersDisc.waitFor({ state: "visible" });
                        const initialReadyText = await providersDisc.locator('[data-text="providers-ready-summary"]').textContent() ?? "";
                        const initialReadyCount = Number(/\((\d+) ready\)/u.exec(initialReadyText)?.[1] ?? "0");
                        assert.ok(initialReadyCount >= 2, `expected >= 2 ready providers, got ${initialReadyText}`);
                        await providersDisc.locator("> summary").click();

                        const alibabaRow = providersDisc.locator('li[data-provider-id="alibaba"]');
                        await alibabaRow.waitFor({ state: "visible" });
                        await alibabaRow.locator("details[data-entity-disclosure] > summary").click();
                        assert.equal(await alibabaRow.locator('[data-text="provider-key-source"]').textContent(), "Set in host environment");
                        assert.equal(await alibabaRow.locator("[data-provider-key-set]").textContent(), "Change");
                        assert.equal(await alibabaRow.locator("[data-provider-key-clear]").isVisible(), false);

                        const openaiRow = providersDisc.locator('li[data-provider-id="openai"]');
                        await openaiRow.locator("details[data-entity-disclosure] > summary").click();
                        assert.ok((await openaiRow.locator('[data-text="provider-key-name"]').allTextContents()).includes("OPENAI_BASE_URL"));

                        assert.equal(await providersDisc.locator("input[data-providers-show-unconfigured]").isChecked(), true, "Show unconfigured defaults to checked");
                        const row302 = providersDisc.locator('li[data-provider-id="302ai"]');
                        if (await row302.count() > 0) {
                            await row302.locator("details[data-entity-disclosure] > summary").click();
                            assert.equal(await row302.locator("input[data-provider-key-input]").isVisible(), false, "non-editable key renders no dead disabled input");
                        }
                        await providersDisc.locator("input[data-providers-show-unconfigured]").uncheck();
                        assert.equal(await providersDisc.locator('li[data-provider-id="openrouter"]').count(), 0, "unchecking Show unconfigured hides unconfigured providers");
                        await providersDisc.locator("input[data-providers-show-unconfigured]").check();

                        await providersDisc.locator("input[data-providers-filter]").fill("openrouter");
                        const openrouterRow = providersDisc.locator('li[data-provider-id="openrouter"]');
                        await openrouterRow.waitFor({ state: "visible" });
                        assert.equal(await openrouterRow.locator("details[data-entity-disclosure]").evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                        assert.equal(await openrouterRow.locator("[data-provider-key-set]").textContent(), "Set");
                        await openrouterRow.locator("[data-provider-key-set]").click();
                        const openrouterForm = openrouterRow.locator("form[data-provider-key-form]");
                        await openrouterForm.waitFor({ state: "visible" });
                        await openrouterForm.locator("input[data-provider-key-input]").fill("sk-or-intg-test-key");
                        await openrouterForm.getByRole("button", { name: "Save", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("Saved OPENROUTER_API_KEY"));
                        assert.equal(await openrouterRow.locator('[data-text="provider-status"]').textContent(), "Ready");
                        assert.equal(await openrouterRow.locator("[data-provider-key-set]").textContent(), "Change");
                        assert.equal(await openrouterRow.locator("[data-provider-key-clear]").isVisible(), true);
                        await openrouterRow.locator("[data-provider-key-clear]").click();
                        await page.waitForFunction(() => (document.querySelector("#workspace-settings [data-text='ws-settings-message']")?.textContent ?? "").includes("Cleared OPENROUTER_API_KEY"));
                        await providersDisc.locator("input[data-providers-filter]").fill("");
                        await providersDisc.locator("> summary").click();

                        const editableAliasBtn = modelsPanel.locator("[data-models-alias-rows] li [data-model-edit-alias]").first();
                        if (await editableAliasBtn.isVisible()) {
                            await editableAliasBtn.click();
                            const aliasDisclosure = modelsPanel.locator('details[data-family-disclosure="model-alias"]');
                            assert.equal(await aliasDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                            assert.ok((await aliasDisclosure.locator('input[name="alias"]').inputValue()).length > 0);
                            assert.ok((await aliasDisclosure.locator('input[name="route"]').inputValue()).includes("/"));
                            await aliasDisclosure.locator("> summary").click();
                        }

                        for (const width of [320, 768, 1280]) {
                            await page.setViewportSize({ width, height: 800 });
                            const providersGeom = await page.evaluate(() => {
                                const disc = document.querySelector("details[data-providers-disclosure]")?.getBoundingClientRect();
                                const list = document.querySelector("ul[data-providers-rows]");
                                const rows = [...document.querySelectorAll("li[data-provider-row]")].map((r) => r.getBoundingClientRect());
                                return {
                                    contained: Boolean(disc && rows.every((r) => r.top >= disc.top && r.left >= disc.left - 1 && r.right <= disc.right + 1)),
                                    noOverflow: Boolean(disc && list && list.scrollWidth <= disc.width + 1 && document.documentElement.scrollWidth <= innerWidth),
                                };
                            });
                            assert.equal(providersGeom.contained, true);
                            assert.equal(providersGeom.noOverflow, true);
                        }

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
