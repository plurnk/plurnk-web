import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import browserDiagnostics from "../browser-diagnostics.js";
import createDaemonTestAgent from "../daemon-action.js";
import { getDaemonHarness } from "../daemon-fixture.js";
import { engines } from "../engines.js";
import startModel from "../model-fixture.js";

const run = promisify(execFile);

/**
 * Start a real local Streamable HTTP MCP 2026-07-28 server (`svc-git`) + local MCP Registry v0.1 endpoint.
 */
async function startLocalMcpAndRegistry() {
    let failMcp = false;
    /** @type {import("node:http").IncomingHttpHeaders} */
    let lastMcpHeaders = {};
    const server = createServer(async (req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        if (parsed.pathname === "/v0.1/servers" && req.method === "GET") {
            const mcpUrl = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}/mcp`;
            const search = (parsed.searchParams.get("search") ?? "").trim().toLowerCase();
            const cursor = (parsed.searchParams.get("cursor") ?? "").trim();
            let body;
            if (!search) {
                if (cursor === "reg-page-2") {
                    body = {
                        servers: [{
                            server: {
                                name: "io.example/postgres-mcp",
                                version: "1.0.0",
                                description: "PostgreSQL inspector (page 2)",
                                remotes: [{ type: "streamable-http", url: mcpUrl }],
                            },
                        }],
                    };
                } else {
                    body = {
                        servers: [{
                            server: {
                                name: "io.example/browse-mcp",
                                version: "1.0.0",
                                description: "Registry catalog item (page 1)",
                                remotes: [{ type: "streamable-http", url: mcpUrl }],
                            },
                        }],
                        metadata: { nextCursor: "reg-page-2" },
                    };
                }
            } else {
                body = {
                    servers: [{
                        server: {
                            name: "io.example/sqlite-mcp",
                            version: "1.0.0",
                            description: `SQLite inspector (${search})`,
                            remotes: [{ type: "streamable-http", url: mcpUrl }],
                        },
                    }],
                };
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
            return;
        }

        if (parsed.pathname === "/mcp" && req.method === "POST") {
            lastMcpHeaders = { ...req.headers };
            if (failMcp) {
                res.writeHead(503, { "content-type": "text/plain" });
                res.end("MCP server temporarily unavailable.");
                return;
            }
            let raw = "";
            for await (const chunk of req) raw += chunk;
            const { id, method, params } = JSON.parse(raw);
            let result;
            if (method === "server/discover") {
                result = {
                    supportedVersions: ["2026-07-28"],
                    capabilities: { tools: {} },
                    ttlMs: 0,
                    cacheScope: "private",
                };
            } else if (method === "tools/list") {
                result = {
                    tools: [
                        {
                            name: "git_status",
                            description: "Inspect repository working tree status.",
                            inputSchema: {
                                type: "object",
                                required: ["branch"],
                                properties: {
                                    branch: { type: "string", description: "Branch name to inspect." },
                                    short: { type: "boolean", description: "Compact output." },
                                },
                            },
                            annotations: { readOnlyHint: true },
                        },
                        {
                            name: "git_log",
                            description: "Show recent commits.",
                            inputSchema: { type: "object", properties: {} },
                            annotations: { readOnlyHint: true },
                        },
                    ],
                    ttlMs: 0,
                    cacheScope: "private",
                };
            } else if (method === "tools/call") {
                result = {
                    content: [{ type: "text", text: `clean tree on ${params?.arguments?.branch ?? "main"}` }],
                };
            } else {
                res.writeHead(400).end();
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } }));
            return;
        }

        res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    return {
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        registryUrl: `http://127.0.0.1:${port}`,
        setFailMcp(/** @type {boolean} */ next) { failMcp = next; },
        getLastMcpHeaders() { return lastMcpHeaders; },
        async close() {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
        },
    };
}

/**
 * Create a local Git repository containing two standard Agent Skills (`lint-guide`, `sql-guide`).
 * @param {string} skillsRepoDir
 */
async function createLocalSkillsGitRepo(skillsRepoDir) {
    await mkdir(join(skillsRepoDir, "lint-guide"), { recursive: true });
    await mkdir(join(skillsRepoDir, "sql-guide"), { recursive: true });
    await writeFile(
        join(skillsRepoDir, "lint-guide", "SKILL.md"),
        "---\nname: lint-guide\ndescription: Linting conventions\n---\nRun npm run test:lint.\n",
        "utf8",
    );
    await writeFile(
        join(skillsRepoDir, "sql-guide", "SKILL.md"),
        "---\nname: sql-guide\ndescription: SQL formatting rules\n---\nUse parameterized queries.\n",
        "utf8",
    );
    await run("git", ["init", "-q"], { cwd: skillsRepoDir });
    await run("git", ["config", "user.name", "Test"], { cwd: skillsRepoDir });
    await run("git", ["config", "user.email", "test@example.invalid"], { cwd: skillsRepoDir });
    await run("git", ["config", "commit.gpgsign", "false"], { cwd: skillsRepoDir });
    await run("git", ["config", "core.hooksPath", "/dev/null"], { cwd: skillsRepoDir });
    await run("git", ["add", "."], { cwd: skillsRepoDir });
    await run("git", ["commit", "-q", "--no-verify", "-m", "chore: skills"], { cwd: skillsRepoDir });
}

test("{§web-workspace-settings} MCP registry, multi-key secrets, Skills Git discovery, Members preview, Schedule & Macro control panel, and headless confinement policy on the daemon across engines", { timeout: 240_000 }, async (t) => {
    const { withDaemon, workDir } = await getDaemonHarness();
    const model = await startModel();
    const mcpFixture = await startLocalMcpAndRegistry();
    t.after(async () => {
        await Promise.allSettled([model.close(), mcpFixture.close()]);
    });

    const skillsRepoDir = join(workDir, "skills-repo");
    await createLocalSkillsGitRepo(skillsRepoDir);

    await withDaemon({
        ...model.env,
        PLURNK_MCP_REGISTRY_URL: mcpFixture.registryUrl,
        PLURNK_MCP_RETRY_FLOOR_MS: "100",
        PLURNK_MCP_RETRY_CEILING_MS: "250",
    }, async (base) => {
        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                // Clean service-level MCP servers between engines and register svc-git while temporarily unavailable so we test 1-click Retry!
                mcpFixture.setFailMcp(true);
                {
                    const cleaner = createDaemonTestAgent({ url: new URL("/acp", base).href });
                    await cleaner.send({ action: { kind: "service.mcp.remove", params: { alias: "svc-git" } } }).catch(() => {});
                    await cleaner.send({ action: { kind: "service.mcp.remove", params: { alias: "weather-tracker" } } }).catch(() => {});
                    await cleaner.send({
                        action: {
                            kind: "service.mcp.replace",
                            params: { alias: "svc-git", type: "streamable-http", url: mcpFixture.mcpUrl },
                        },
                    });
                    cleaner.close();
                }

                const wsName = `fam-${engine.name()}`;
                const projectRoot = join(workDir, `proj-fam-${engine.name()}`);
                await mkdir(join(projectRoot, "docs", "drafts"), { recursive: true });
                for (let i = 1; i <= 12; i++) {
                    await writeFile(join(projectRoot, "docs", `page-${i}.md`), `# Page ${i}\n`, "utf8");
                }
                await writeFile(join(projectRoot, "README.md"), "# Root\n", "utf8");
                // Initialize Git repo tracking ONLY README.md so docs/page-1..12.md are untracked candidates for Members preview!
                await run("git", ["init", "-q"], { cwd: projectRoot });
                await run("git", ["config", "user.name", "Test"], { cwd: projectRoot });
                await run("git", ["config", "user.email", "test@example.invalid"], { cwd: projectRoot });
                await run("git", ["config", "commit.gpgsign", "false"], { cwd: projectRoot });
                await run("git", ["config", "core.hooksPath", "/dev/null"], { cwd: projectRoot });
                await run("git", ["add", "README.md"], { cwd: projectRoot });
                await run("git", ["commit", "-q", "--no-verify", "-m", "chore: root"], { cwd: projectRoot });

                const setup = createDaemonTestAgent({ url: new URL("/acp", base).href });
                try {
                    const created = await setup.send({ action: { kind: "workspace.create", name: wsName, projectRoot } });
                    assert.equal(created.result.ok, true, JSON.stringify(created.result));
                    await setup.send({
                        workspace: wsName,
                        action: {
                            kind: "workspace.personas.replace",
                            params: { alias: "auditor", description: "Security reviewer", body: "Audit boundaries.", effort: "high" },
                        },
                    });
                    await setup.send({
                        workspace: wsName,
                        action: {
                            kind: "workspace.env.replace",
                            params: { alias: "EDGE_TOKEN", value: "edge-token-val" },
                        },
                    });
                    setup.sessionId = "user";
                    await setup.send({
                        workspace: wsName,
                        action: { kind: "session/set_config_option", configId: "model", value: "browser" },
                    });
                } finally {
                    setup.close();
                }

                const browser = await engine.launch();
                try {
                    const context = await browser.newContext({ viewport: { width: 320, height: 740 } });
                    context.setDefaultTimeout(10_000);
                    const checkBrowser = browserDiagnostics(context);
                    const page = await context.newPage();

                    try {
                        // 1. Workspace › MCP (/settings/mcp): unavailable Retry, 320px/1280px layout, Registry cursor pagination & search, Filter bar, active-loop 409 refusal, multi-key encrypted secrets!
                        await page.goto(new URL(`/settings/mcp?workspace=${encodeURIComponent(wsName)}`, base).href);
                        const settingsArticle = page.locator("#workspace-settings");
                        await settingsArticle.waitFor({ state: "visible" });
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 1,
                        );
                        assert.equal(await page.title(), `${wsName} · MCP — Plurnk`);

                        for (const width of [320, 1280]) {
                            await page.setViewportSize({ width, height: 740 });
                            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                            assert.equal(
                                await page.evaluate(() => {
                                    const panel = document.querySelector('#workspace-settings [data-settings-panel="mcp"]');
                                    const list = panel?.querySelector('ul[data-entity-list="disclosure"][data-family-rows]');
                                    return Boolean(panel && list && list.scrollWidth <= panel.clientWidth + 1);
                                }),
                                true,
                            );
                        }
                        await page.setViewportSize({ width: 320, height: 740 });

                        const mcpPanel = settingsArticle.locator('[data-settings-panel="mcp"]');
                        const mcpDisclosure = mcpPanel.locator('details[data-family-disclosure="mcp"]');
                        assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

                        const svcRow = mcpPanel.locator("[data-family-rows] > li").first();
                        await svcRow.locator("details[data-entity-disclosure] > summary").click();
                        assert.equal(await svcRow.getByRole("button", { name: "Remove", exact: true, includeHidden: true }).isVisible(), false, "service-origin MCP server has no Remove button at workspace scope");
                        assert.equal(await svcRow.getByRole("button", { name: "Retry", exact: true }).isVisible(), true);
                        mcpFixture.setFailMcp(false);
                        await svcRow.getByRole("button", { name: "Retry", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li [data-text="family-status"]')?.textContent === "active");
                        assert.equal(await svcRow.locator("details[data-entity-disclosure]").evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "row disclosure preserves open state across list refresh");
                        assert.equal(await svcRow.getByRole("button", { name: "Retry", exact: true, includeHidden: true }).isVisible(), false);

                        // MCP Registry empty-query browsing + Next/Previous cursor pagination + search + Add
                        await mcpDisclosure.locator("> summary").click();
                        await mcpDisclosure.locator("[data-family-discover-form]").getByRole("button", { name: "Discover", exact: true }).click();
                        await mcpDisclosure.locator("[data-candidate-rows] li").first().waitFor({ state: "visible" });
                        assert.match(await mcpDisclosure.locator("[data-candidate-rows] li").first().textContent() ?? "", /browse-mcp/u);
                        await mcpDisclosure.locator("[data-candidate-next]").click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-settings-panel="mcp"] [data-candidate-rows] li')?.textContent ?? "").includes("postgres-mcp"));
                        await mcpDisclosure.locator("[data-candidate-prev]").click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-settings-panel="mcp"] [data-candidate-rows] li')?.textContent ?? "").includes("browse-mcp"));

                        await mcpDisclosure.getByRole("searchbox", { name: "Search MCP registry", exact: true }).fill("sqlite");
                        await mcpDisclosure.locator("[data-family-discover-form]").getByRole("button", { name: "Discover", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-settings-panel="mcp"] [data-candidate-rows] li')?.textContent ?? "").includes("sqlite-mcp"));
                        await mcpDisclosure.locator("[data-candidate-rows] li").first().getByRole("button", { name: "Add", exact: true }).click();
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 2);
                        assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

                        const mcpFilter = mcpPanel.getByRole("searchbox", { name: "Filter MCP servers", exact: true });
                        await mcpFilter.fill("sqlite");
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 1);
                        assert.equal(await mcpPanel.locator('[data-text="collection-summary"]').textContent(), "Showing 1–1 of 1");
                        await mcpFilter.fill("");
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 2);

                        // Active-loop 409 refusal on real daemon preserves unsaved MCP server draft & keeps disclosure open!
                        const heldTag = `held-mcp-409-${engine.name()}`;
                        const runner = createDaemonTestAgent({ url: new URL("/acp", base).href, sessionId: "user" });
                        const thoughtSeen = Promise.withResolvers();
                        const runPromise = runner.send({
                            workspace: wsName,
                            message: { id: crypto.randomUUID(), role: "user", content: `Lifecycle fixture: ${heldTag}.` },
                        }, {
                            onThoughtChunk: () => thoughtSeen.resolve(undefined),
                        });
                        await thoughtSeen.promise;

                        await mcpDisclosure.locator("> summary").click();
                        await mcpDisclosure.getByRole("combobox", { name: "MCP transport", exact: true }).selectOption("streamable-http");
                        await mcpDisclosure.getByRole("combobox", { name: "Endpoint authentication", exact: true }).selectOption("bearer");
                        await mcpDisclosure.getByRole("textbox", { name: "Server alias", exact: true }).fill("edge-api");
                        await mcpDisclosure.getByLabel("Endpoint URL", { exact: true }).fill(mcpFixture.mcpUrl);
                        await mcpDisclosure.locator('input[name="bearerToken"]').fill("${EDGE_TOKEN}");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector("#workspace-settings [data-settings-feedback]")?.getAttribute("data-feedback-level") === "error");
                        assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "409 refusal keeps disclosure open");
                        assert.equal(await mcpDisclosure.getByRole("textbox", { name: "Server alias", exact: true }).inputValue(), "edge-api");
                        await settingsArticle.locator("[data-feedback-dismiss]").click();
                        assert.equal(await settingsArticle.locator("[data-settings-feedback]").getAttribute("data-feedback-level"), "idle");

                        model.release(heldTag);
                        await runPromise;
                        runner.close();

                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 3);
                        assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);
                        const edgeRow = mcpPanel.locator("[data-family-rows] > li", { hasText: "edge-api" });
                        await edgeRow.locator("details[data-entity-disclosure] > summary").click();
                        await edgeRow.locator("button[data-family-remove]").click();
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 2);

                        // Workspace-scope inline secrets atomic staging, admission diagnostics, and custom HTTP headers (#237, #238)
                        await mcpDisclosure.locator("> summary").click();
                        await mcpDisclosure.locator('select[name="transport"]').selectOption("streamable-http");
                        await mcpDisclosure.locator('input[name="alias"]').fill("copilot-api");
                        await mcpDisclosure.getByLabel("Endpoint URL", { exact: true }).fill(mcpFixture.mcpUrl);
                        await mcpDisclosure.locator('select[name="authMode"]').selectOption("bearer");
                        await mcpDisclosure.locator('input[name="bearerToken"]').fill("${UNSET_LIVE_TOKEN}");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector("#workspace-settings [data-settings-feedback]")?.getAttribute("data-feedback-level") === "error");
                        assert.match(
                            await settingsArticle.locator('[data-text="ws-settings-message"]').textContent() ?? "",
                            /UNSET_LIVE_TOKEN/u,
                            "MCP admission failure surfaces Problem diagnostic detail",
                        );

                        await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerName"]').first().fill("Authorization");
                        await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerValue"]').first().fill("Bearer clash");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        assert.match(
                            await settingsArticle.locator('[data-text="ws-settings-message"]').textContent() ?? "",
                            /Authorization header/u,
                            "Explicit Authorization header is rejected when Bearer/OAuth auth mode is active",
                        );

                        await mcpDisclosure.locator('input[name="bearerToken"]').fill("${COPILOT_TOKEN}");
                        await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerName"]').first().fill("X-MCP-Toolsets");
                        await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerValue"]').first().fill("repos,issues");
                        await mcpDisclosure.locator("[data-mcp-add-header-row]").click();
                        await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerName"]').nth(1).fill("X-MCP-Readonly");
                        await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerValue"]').nth(1).fill("true");
                        await mcpDisclosure.locator('[data-mcp-secret-row] input[name="secretName"]').first().fill("COPILOT_TOKEN");
                        await mcpDisclosure.locator('[data-mcp-secret-row] input[name="secretValue"]').first().fill("ghp-inline-secret-777");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => [...document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li')].some((li) => li.textContent?.includes("copilot-api")));
                        assert.equal(mcpFixture.getLastMcpHeaders().authorization, "Bearer ghp-inline-secret-777", "Inline secret stages atomically during workspace.mcp.replace admission");
                        assert.equal(mcpFixture.getLastMcpHeaders()["x-mcp-toolsets"], "repos,issues");
                        assert.equal(mcpFixture.getLastMcpHeaders()["x-mcp-readonly"], "true");
                        assert.doesNotMatch(await mcpPanel.textContent() ?? "", /ghp-inline-secret-777/u);
                        const copilotRow = mcpPanel.locator("[data-family-rows] > li", { hasText: "copilot-api" });
                        await copilotRow.locator("details[data-entity-disclosure] > summary").click();
                        assert.match(await copilotRow.locator('[data-text="family-details-full"]').textContent() ?? "", /headers: X-MCP-Toolsets: repos,issues, X-MCP-Readonly: true/u);
                        await copilotRow.locator("button[data-family-edit]").click();
                        assert.equal(await mcpDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                        assert.equal(await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerName"]').first().inputValue(), "X-MCP-Toolsets");
                        assert.equal(await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerValue"]').first().inputValue(), "repos,issues");
                        assert.equal(await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerName"]').nth(1).inputValue(), "X-MCP-Readonly");
                        assert.equal(await mcpDisclosure.locator('[data-mcp-header-row] input[name="headerValue"]').nth(1).inputValue(), "true");
                        await mcpDisclosure.locator("> summary").click();
                        await copilotRow.locator("button[data-family-remove]").click();
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 2);

                        // Direct raw Bearer token + Edit preservation/rotation + direct API key header (X-API-Key) auto-stage encrypted secrets atomically!
                        await mcpDisclosure.locator("> summary").click();
                        await mcpDisclosure.locator('select[name="transport"]').selectOption("streamable-http");
                        await mcpDisclosure.locator('input[name="alias"]').fill("direct-bearer-api");
                        await mcpDisclosure.getByLabel("Endpoint URL", { exact: true }).fill(mcpFixture.mcpUrl);
                        await mcpDisclosure.locator('select[name="authMode"]').selectOption("bearer");
                        await mcpDisclosure.locator('input[name="bearerToken"]').fill("sk-direct-bearer-555");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => [...document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li')].some((li) => li.textContent?.includes("direct-bearer-api")));
                        assert.equal(mcpFixture.getLastMcpHeaders().authorization, "Bearer sk-direct-bearer-555");
                        assert.doesNotMatch(await mcpPanel.textContent() ?? "", /sk-direct-bearer-555/u);
                        const directBearerRow = mcpPanel.locator("[data-family-rows] > li", { hasText: "direct-bearer-api" });
                        await directBearerRow.locator("details[data-entity-disclosure] > summary").click();
                        await directBearerRow.locator("button[data-family-edit]").click();
                        assert.equal(await mcpDisclosure.locator('select[name="authMode"]').inputValue(), "bearer");
                        assert.equal(await mcpDisclosure.locator('input[name="bearerToken"]').inputValue(), "");
                        assert.match(await mcpDisclosure.locator('input[name="bearerToken"]').getAttribute("placeholder") ?? "", /Stored \(\$\{MCP_BEARER_TOKEN\}\) — enter new token to rotate/u);
                        // Saving Edit with blank bearerToken preserves the existing encrypted MCP_BEARER_TOKEN!
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        assert.equal(mcpFixture.getLastMcpHeaders().authorization, "Bearer sk-direct-bearer-555");
                        await directBearerRow.locator("button[data-family-remove]").click();
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 2);

                        await mcpDisclosure.locator("> summary").click();
                        await mcpDisclosure.locator('select[name="transport"]').selectOption("streamable-http");
                        await mcpDisclosure.locator('input[name="alias"]').fill("direct-apikey-api");
                        await mcpDisclosure.getByLabel("Endpoint URL", { exact: true }).fill(mcpFixture.mcpUrl);
                        await mcpDisclosure.locator('select[name="authMode"]').selectOption("api-key");
                        assert.equal(await mcpDisclosure.locator('input[name="apiKeyHeader"]').inputValue(), "X-API-Key");
                        await mcpDisclosure.locator('input[name="apiKeyValue"]').fill("sk-direct-apikey-888");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => [...document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li')].some((li) => li.textContent?.includes("direct-apikey-api")));
                        assert.equal(mcpFixture.getLastMcpHeaders()["x-api-key"], "sk-direct-apikey-888");
                        assert.doesNotMatch(await mcpPanel.textContent() ?? "", /sk-direct-apikey-888/u);
                        const directApiKeyRow = mcpPanel.locator("[data-family-rows] > li", { hasText: "direct-apikey-api" });
                        await directApiKeyRow.locator("details[data-entity-disclosure] > summary").click();
                        await directApiKeyRow.locator("button[data-family-edit]").click();
                        assert.equal(await mcpDisclosure.locator('select[name="authMode"]').inputValue(), "api-key");
                        assert.equal(await mcpDisclosure.locator('input[name="apiKeyHeader"]').inputValue(), "X-API-Key");
                        assert.equal(await mcpDisclosure.locator('input[name="apiKeyValue"]').inputValue(), "");
                        await mcpDisclosure.locator("> summary").click();
                        await directApiKeyRow.locator("button[data-family-remove]").click();
                        await page.waitForFunction(() => document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li').length === 2);

                        // Multi-key encrypted MCP secrets inline inside each server row across Service & Workspace scopes + Workspace Override & Manage in Service
                        await page.locator('header [data-scope-link="service"]').click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/mcp" && new URL(url).search === "");
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="mcp"]')?.getAttribute("data-panel-scope") === "service" && document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        await mcpDisclosure.locator("> summary").click();
                        await mcpDisclosure.locator('select[name="transport"]').selectOption("streamable-http");
                        await mcpDisclosure.locator('input[name="alias"]').fill("weather-tracker");
                        await mcpDisclosure.getByLabel("Endpoint URL", { exact: true }).fill(mcpFixture.mcpUrl);
                        await mcpDisclosure.locator('[data-mcp-secret-row] input[name="secretName"]').first().fill("WEATHER_KEY");
                        await mcpDisclosure.locator('[data-mcp-secret-row] input[name="secretValue"]').first().fill("sk-nyc-secret-111");
                        await mcpDisclosure.locator("[data-mcp-add-secret-row]").click();
                        await mcpDisclosure.locator('[data-mcp-secret-row] input[name="secretName"]').nth(1).fill("WEATHER_BACKUP_KEY");
                        await mcpDisclosure.locator('[data-mcp-secret-row] input[name="secretValue"]').nth(1).fill("sk-nyc-backup-222");
                        await mcpDisclosure.getByRole("button", { name: "Save server", exact: true }).click();
                        await page.waitForFunction(() => [...document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li')].some((li) => li.textContent?.includes("weather-tracker")));
                        assert.doesNotMatch(await mcpPanel.textContent() ?? "", /sk-nyc-secret-111|sk-nyc-backup-222/u);
                        const svcWeatherRow = mcpPanel.locator("[data-family-rows] > li", { hasText: "weather-tracker" });
                        await svcWeatherRow.locator("details[data-entity-disclosure] > summary").click();
                        const svcSecretsBox = svcWeatherRow.locator("[data-mcp-inline-secrets]");
                        await svcSecretsBox.waitFor({ state: "visible" });
                        assert.equal(await svcSecretsBox.locator("[data-mcp-configured-keys] li").count(), 2);

                        await page.locator("header select[data-scope-workspace-select]").selectOption(wsName);
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/mcp" && new URL(url).searchParams.get("workspace") === wsName);
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="mcp"]')?.getAttribute("data-panel-scope") === "workspace" && document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const wsWeatherRow = mcpPanel.locator("[data-family-rows] > li", { hasText: "weather-tracker" });
                        await wsWeatherRow.waitFor({ state: "visible" });
                        if (!(await wsWeatherRow.locator("details[data-entity-disclosure]").evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open))) {
                            await wsWeatherRow.locator("details[data-entity-disclosure] > summary").click();
                        }
                        assert.equal(await wsWeatherRow.locator("button[data-family-override]").isVisible(), true);
                        assert.equal(await wsWeatherRow.locator("a[data-family-manage-service]").getAttribute("href"), "/settings/mcp");
                        const wsSecretsBox = wsWeatherRow.locator("[data-mcp-inline-secrets]");
                        await wsSecretsBox.waitFor({ state: "visible" });
                        assert.match(await wsSecretsBox.locator("[data-mcp-secrets-inherited]").textContent() ?? "", /Inherited from Service: WEATHER_BACKUP_KEY, WEATHER_KEY/u);
                        await wsSecretsBox.locator('[data-mcp-secret-row] input[name="secretName"]').first().fill("WEATHER_KEY");
                        await wsSecretsBox.locator('[data-mcp-secret-row] input[name="secretValue"]').first().fill("sk-elpaso-secret-999");
                        await wsSecretsBox.getByRole("button", { name: "Save keys", exact: true }).click();
                        await page.waitForFunction(() => {
                            const row = [...document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li')].find((li) => li.textContent?.includes("weather-tracker"));
                            return (row?.querySelectorAll("[data-mcp-configured-keys] li").length ?? 0) === 1;
                        });
                        assert.doesNotMatch(await mcpPanel.textContent() ?? "", /sk-elpaso-secret-999/u);
                        await wsSecretsBox.locator("[data-mcp-configured-keys] li").first().getByRole("button", { name: "Remove", exact: true }).click();
                        await page.waitForFunction(() => {
                            const row = [...document.querySelectorAll('#workspace-settings [data-settings-panel="mcp"] [data-family-rows] > li')].find((li) => li.textContent?.includes("weather-tracker"));
                            return (row?.querySelectorAll("[data-mcp-configured-keys] li").length ?? 0) === 0;
                        });

                        // Environment (/settings/env): explicit Secret (encrypted) toggle encrypts arbitrary key names without _KEY/_TOKEN suffix!
                        await settingsArticle.getByRole("link", { name: "Environment", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/env");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const envPanel = settingsArticle.locator('[data-settings-panel="env"]');
                        const envDisclosure = envPanel.locator('details[data-family-disclosure="env"]');
                        await envDisclosure.locator("> summary").click();
                        await envDisclosure.getByRole("textbox", { name: "Variable name", exact: true }).fill("ACME_WEBHOOK_PASSCODE");
                        assert.equal(await envDisclosure.locator("input[data-env-set-secret]").isChecked(), true);
                        await envDisclosure.getByLabel("Variable value", { exact: true }).fill("super-secret-passcode-321");
                        await envDisclosure.getByRole("button", { name: "Set", exact: true }).click();
                        await page.waitForFunction(() => document.querySelector('#workspace-settings [data-settings-panel="env"] li[data-env-alias="ACME_WEBHOOK_PASSCODE"]') !== null);
                        assert.doesNotMatch(await envPanel.textContent() ?? "", /super-secret-passcode-321/u);

                        // 2. Skills (/settings/skills): real local Git repo discovery with query filter + Add
                        await settingsArticle.getByRole("link", { name: "Skills", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/skills");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const skillsPanel = settingsArticle.locator('[data-settings-panel="skills"]');
                        const initialSkillCount = await skillsPanel.locator("[data-family-rows] > li").count();
                        const skillsDisclosure = skillsPanel.locator('details[data-family-disclosure="skills"]');
                        await skillsDisclosure.locator("> summary").click();
                        await skillsDisclosure.getByRole("textbox", { name: "Skill discovery source", exact: true }).fill(skillsRepoDir);
                        await skillsDisclosure.getByRole("searchbox", { name: "Filter discovered skills", exact: true }).fill("lint");
                        await skillsDisclosure.locator("[data-family-discover-form]").getByRole("button", { name: "Discover", exact: true }).click();
                        await skillsDisclosure.locator("[data-candidate-rows] li").first().waitFor({ state: "visible" });
                        assert.equal(await skillsDisclosure.locator("[data-candidate-rows] li").count(), 1);
                        await skillsDisclosure.locator("[data-candidate-rows] li").first().getByRole("button", { name: "Add", exact: true }).click();
                        await page.waitForFunction((expectedCount) =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="skills"] [data-family-rows] > li').length === expectedCount,
                        initialSkillCount + 1);
                        assert.equal(await skillsDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

                        // 3. File rules (/settings/members): dedicated File membership rules panel with Open Files link, debounced live preview, Add rules, row Remove
                        await settingsArticle.getByRole("link", { name: "File rules", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/members");
                        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                        const membersPanel = settingsArticle.locator('[data-settings-panel="members"]');
                        assert.equal(await membersPanel.locator("[data-files-browser]").count(), 0, "Files tree browser lives on /files/<workspace>, not /settings/members");
                        assert.equal(await membersPanel.locator("a[data-members-open-files]").getAttribute("href"), `/files/${encodeURIComponent(wsName)}`);
                        const initialMemberCount = await membersPanel.locator("[data-family-rows] > li").count();
                        const membersDisclosure = membersPanel.locator('details[data-family-disclosure="members"]');
                        assert.equal(await membersDisclosure.locator("[data-family-discover-form]").count(), 0);
                        await membersDisclosure.locator("> summary").click();
                        const membersFilesInput = membersDisclosure.getByRole("textbox", { name: "Member globs", exact: true });
                        await membersFilesInput.fill("docs/**");
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="members-preview-summary"]')?.textContent ?? "").includes("12 matches"));
                        assert.equal(await membersDisclosure.locator("[data-members-preview-list] li").count(), 10);
                        await membersDisclosure.getByRole("button", { name: "Add rules", exact: true }).click();
                        await page.waitForFunction((expected) =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="members"] [data-family-rows] > li').length === expected,
                        initialMemberCount + 1);
                        assert.equal(await membersDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);
                        await membersDisclosure.locator("> summary").click();
                        await membersFilesInput.fill("!docs/drafts/**");
                        await membersDisclosure.getByRole("button", { name: "Add rules", exact: true }).click();
                        await page.waitForFunction((expected) =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="members"] [data-family-rows] > li').length === expected,
                        initialMemberCount + 2);
                        const draftsExcludeRow = membersPanel.locator('li[data-family-alias="!docs/drafts/**"]');
                        await draftsExcludeRow.locator("details[data-entity-disclosure] > summary").click();
                        await draftsExcludeRow.getByRole("button", { name: "Remove", exact: true }).click();
                        await page.waitForFunction((expected) =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="members"] [data-family-rows] > li').length === expected,
                        initialMemberCount + 1);

                        // 4. Schedule & Macro Control Panel (/settings/schedule): button height parity, cron Preview, prompt schedule + Edit round-trip, multi-step "once" Macro against real plurnk + svc-git schemas, Run now + Reopen!
                        await settingsArticle.getByRole("link", { name: "Schedule", exact: true }).click();
                        await page.waitForURL((url) => new URL(url).pathname === "/settings/schedule");
                        const schedulePanel = settingsArticle.locator('[data-settings-panel="schedule"]');
                        const scheduleDisclosure = schedulePanel.locator('details[data-family-disclosure="schedule"]');
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="schedule-clock"]')?.textContent ?? "").length > 0);
                        await scheduleDisclosure.locator("> summary").click();
                        const buttonHeightDelta = await page.evaluate(() => {
                            const resetBtn = document.querySelector("#workspace-settings [data-schedule-reset]")?.getBoundingClientRect();
                            const saveBtn = document.querySelector('#workspace-settings [data-schedule-save-form] footer button[type="submit"]')?.getBoundingClientRect();
                            return resetBtn && saveBtn ? Math.abs(resetBtn.height - saveBtn.height) : 999;
                        });
                        assert.ok(buttonHeightDelta <= 2, `Schedule Reset button height matches Save schedule button (delta=${buttonHeightDelta}px)`);
                        await scheduleDisclosure.getByRole("textbox", { name: "Schedule name", exact: true }).fill("daily-audit");
                        await scheduleDisclosure.getByRole("combobox", { name: "Schedule timing", exact: true }).selectOption("repeating");
                        await scheduleDisclosure.getByRole("combobox", { name: "Repeat frequency", exact: true }).selectOption("weekdays");
                        await scheduleDisclosure.getByLabel("Repeat time", { exact: true }).fill("09:00");
                        await scheduleDisclosure.getByRole("button", { name: "Preview", exact: true }).click();
                        await page.waitForFunction(() => (document.querySelector('#workspace-settings [data-text="schedule-preview"]')?.textContent ?? "").startsWith("0 9 * * 1-5 —"));
                        const targetInput = scheduleDisclosure.getByRole("combobox", { name: "Target session", exact: true });
                        await targetInput.fill("user");
                        await targetInput.press("Escape");
                        await scheduleDisclosure.getByRole("combobox", { name: "Target session persona", exact: true }).selectOption("auditor");
                        await scheduleDisclosure.getByRole("textbox", { name: "Scheduled prompt", exact: true }).fill("Check status.");
                        await scheduleDisclosure.getByRole("button", { name: "Save schedule", exact: true }).click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="schedule"] [data-family-rows] > li').length === 1,
                        );
                        assert.equal(await scheduleDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

                        // Multi-step "once" Macro using real mcp:///plurnk.json and real mcp:///svc-git.json schemas!
                        await scheduleDisclosure.locator("> summary").click();
                        await scheduleDisclosure.getByRole("textbox", { name: "Schedule name", exact: true }).fill("repo-macro");
                        await scheduleDisclosure.getByRole("combobox", { name: "Schedule kind", exact: true }).selectOption("run");
                        await scheduleDisclosure.getByRole("combobox", { name: "Schedule timing", exact: true }).selectOption("once");
                        const step1 = scheduleDisclosure.locator("[data-schedule-step]").nth(0);
                        const step1Tool = step1.getByRole("combobox", { name: "Step tool", exact: true });
                        await step1Tool.click();
                        const step1ToolList = step1.locator('[data-schedule-combobox="tool"] [data-combobox-list]');
                        await step1ToolList.waitFor({ state: "visible" });
                        assert.equal(await step1ToolList.locator('[data-combobox-option="done"]').count(), 0, "turn-only done verb is filtered out");
                        assert.equal(await step1ToolList.locator('[data-combobox-option="wait"]').count(), 0, "turn-only wait verb is filtered out");
                        await step1ToolList.locator('[data-combobox-option="edit"]').click();
                        await step1.getByLabel("path argument", { exact: true }).fill("workspace:///notes.md");
                        await step1.getByLabel("text argument", { exact: true }).fill("hello");

                        await scheduleDisclosure.getByRole("button", { name: "+ Add step", exact: true }).click();
                        const step2 = scheduleDisclosure.locator("[data-schedule-step]").nth(1);
                        const step2Server = step2.getByRole("combobox", { name: "Step server", exact: true });
                        await step2Server.click();
                        const step2ServerList = step2.locator('[data-schedule-combobox="server"] [data-combobox-list]');
                        await step2ServerList.waitFor({ state: "visible" });
                        await step2ServerList.locator('[data-combobox-option="svc-git"]').click();
                        const step2Tool = step2.getByRole("combobox", { name: "Step tool", exact: true });
                        await step2Tool.click();
                        const step2ToolList = step2.locator('[data-schedule-combobox="tool"] [data-combobox-list]');
                        await step2ToolList.waitFor({ state: "visible" });
                        await step2ToolList.locator('[data-combobox-option="git_status"]').click();
                        await step2.getByLabel("branch argument", { exact: true }).waitFor({ state: "visible" });
                        await step2.getByLabel("branch argument", { exact: true }).fill("main");
                        await step2.getByLabel("short argument", { exact: true }).selectOption("true");

                        // Switching server back to plurnk clears incompatible tool & stale arguments, then switching back to svc-git works cleanly
                        await step2Server.click();
                        await step2ServerList.waitFor({ state: "visible" });
                        await step2ServerList.locator('[data-combobox-option="plurnk"]').click();
                        assert.equal(await step2Tool.inputValue(), "");
                        assert.equal(await step2.getByLabel("Step arguments JSON", { exact: true }).inputValue(), "{}");
                        await step2Server.click();
                        await step2ServerList.waitFor({ state: "visible" });
                        await step2ServerList.locator('[data-combobox-option="svc-git"]').click();
                        await step2Tool.click();
                        await step2ToolList.waitFor({ state: "visible" });
                        await step2ToolList.locator('[data-combobox-option="git_status"]').click();
                        await step2.getByLabel("branch argument", { exact: true }).waitFor({ state: "visible" });
                        await step2.getByLabel("branch argument", { exact: true }).fill("main");
                        await step2.getByLabel("short argument", { exact: true }).selectOption("true");
                        await step2.getByLabel("Step aside label", { exact: true }).fill("Check git tree");

                        await scheduleDisclosure.getByRole("button", { name: "Save schedule", exact: true }).click();
                        await page.waitForFunction(() =>
                            document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null
                            && document.querySelectorAll('#workspace-settings [data-settings-panel="schedule"] [data-family-rows] > li').length === 2,
                        );

                        const macroRow = schedulePanel.locator("[data-family-rows] > li", { hasText: "repo-macro" });
                        await macroRow.locator("details[data-entity-disclosure] > summary").click();
                        await macroRow.getByRole("button", { name: "Run now", exact: true }).click();
                        const receiptBox = schedulePanel.locator("[data-schedule-receipt]");
                        await receiptBox.waitFor({ state: "visible" });
                        assert.equal(await receiptBox.locator("[data-receipt-step]").count(), 2);
                        assert.match(await receiptBox.textContent() ?? "", /plurnk\.edit[\s\S]*svc-git\.git_status[\s\S]*clean tree on main/u);
                        assert.equal(await macroRow.getByRole("button", { name: "Run now", exact: true }).isDisabled(), true);
                        assert.equal(await macroRow.getByRole("button", { name: "Reopen", exact: true }).isVisible(), true);
                        await macroRow.getByRole("button", { name: "Reopen", exact: true }).click();
                        await page.waitForFunction(() => {
                            if (document.querySelector("#workspace-settings")?.getAttribute("aria-busy") !== null) return false;
                            const row = [...document.querySelectorAll('#workspace-settings [data-settings-panel="schedule"] [data-family-rows] > li')]
                                .find((li) => li.textContent?.includes("repo-macro"));
                            return row?.getAttribute("data-schedule-obligation") === "open";
                        });
                        assert.equal(await macroRow.getByRole("button", { name: "Run now", exact: true }).isDisabled(), false);
                        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "320px schedule panel fits with receipt open");

                        // Edit round-trips prompt schedule into timing dropdowns + persona + prompt
                        const promptRow = schedulePanel.locator("[data-family-rows] > li", { hasText: "daily-audit" });
                        await promptRow.locator("details[data-entity-disclosure] > summary").click();
                        await promptRow.getByRole("button", { name: "Edit", exact: true }).click();
                        assert.equal(await scheduleDisclosure.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true);
                        assert.equal(await scheduleDisclosure.getByRole("textbox", { name: "Schedule name", exact: true }).inputValue(), "daily-audit");
                        assert.equal(await scheduleDisclosure.getByRole("combobox", { name: "Schedule timing", exact: true }).inputValue(), "repeating");
                        assert.equal(await scheduleDisclosure.getByRole("combobox", { name: "Repeat frequency", exact: true }).inputValue(), "weekdays");
                        assert.equal(await scheduleDisclosure.getByRole("combobox", { name: "Target session", exact: true }).inputValue(), "user");
                        assert.equal(await scheduleDisclosure.getByRole("combobox", { name: "Target session persona", exact: true }).inputValue(), "auditor");
                        assert.equal(await scheduleDisclosure.getByRole("textbox", { name: "Scheduled prompt", exact: true }).inputValue(), "Check status.");
                        await scheduleDisclosure.getByRole("button", { name: "Cancel", exact: true }).click();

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

    // 5. Real headless confinement daemon (PLURNK_SERVICE_PROJECT_ROOT_BASE=none, empty workspace MCP transports, mcp-only skills)
    await withDaemon({
        PLURNK_SERVICE_PROJECT_ROOT_BASE: "none",
        PLURNK_MCP_WORKSPACE_TRANSPORTS: "",
        PLURNK_MCP_PUBLIC_ONLY: "1",
        PLURNK_SKILLS_WORKSPACE_SOURCES: "mcp",
        PLURNK_SKILLS_PUBLIC_ONLY: "1",
    }, async (base) => {
        const setup = createDaemonTestAgent({ url: new URL("/acp", base).href });
        await setup.send({ action: { kind: "workspace.create", name: "headless-confined", projectRoot: null } });
        setup.close();

        const browser = await engines[0].launch();
        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            context.setDefaultTimeout(10_000);
            const checkBrowser = browserDiagnostics(context);
            const page = await context.newPage();
            try {
                await page.goto(new URL("/settings/members?workspace=headless-confined", base).href);
                const settingsArticle = page.locator("#workspace-settings");
                await settingsArticle.waitFor({ state: "visible" });
                await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                assert.equal(await settingsArticle.locator('[data-service-subnav] [data-settings-section="members"]').isVisible(), false, "projectRoot=none hides Files sub-tab");
                assert.equal(await settingsArticle.locator('[data-settings-panel="members"]').isVisible(), false);
                assert.equal(await settingsArticle.locator('[data-text="ws-settings-message"]').textContent(), "This settings section is unavailable for this workspace.");

                await page.locator("header select[data-scope-workspace-select]").selectOption("__new__");
                await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces" && new URL(url).searchParams.get("new") === "1");
                await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                assert.equal(await settingsArticle.locator("[data-service-subnav-wrap]").isVisible(), false);
                assert.equal(await settingsArticle.locator("form#workspace-create [data-project-folder-toggle]").isVisible(), false);

                await page.locator("header select[data-scope-workspace-select]").selectOption("headless-confined");
                await page.waitForURL((url) => new URL(url).pathname === "/settings/workspaces" && new URL(url).searchParams.get("workspace") === "headless-confined");
                await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

                await settingsArticle.getByRole("link", { name: "MCP", exact: true }).click();
                await page.waitForURL((url) => new URL(url).pathname === "/settings/mcp");
                await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                assert.equal(await settingsArticle.locator('details[data-family-disclosure="mcp"]').isVisible(), false, "empty workspaceTransports hides + Add server disclosure");

                await settingsArticle.getByRole("link", { name: "Skills", exact: true }).click();
                await page.waitForURL((url) => new URL(url).pathname === "/settings/skills");
                await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                const skillsDisc = settingsArticle.locator('details[data-family-disclosure="skills"]');
                await skillsDisc.locator("> summary").click();
                assert.equal(await skillsDisc.locator('input[name="ref"]').isVisible(), false);
                assert.match(await skillsDisc.locator('[data-policy-note="skills"]').textContent() ?? "", /Allowed skill sources: mcp/u);

                await settingsArticle.getByRole("link", { name: "Personas", exact: true }).click();
                await page.waitForURL((url) => new URL(url).pathname === "/settings/personas");
                await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
                const personasDisc = settingsArticle.locator('details[data-family-disclosure="personas"]');
                await personasDisc.locator("> summary").click();
                assert.equal(await personasDisc.locator('select[name="personaMode"] option[value="source"]').isDisabled(), true);

                checkBrowser();
            } finally {
                await context.close();
            }
        } finally {
            await browser.close();
        }
    });
});
