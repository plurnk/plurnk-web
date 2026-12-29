import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import createModule from "../src/module.js";
import { recordDaemonPolicy } from "../web/endpoints.js";
import {
    formatFamilyDetails,
    formatFamilyDetailsFull,
    formatHttpEgressPolicyNote,
    parseActivationPosture,
    parsePersonaBindingTokens,
} from "../web/workspace-settings-families-policy.js";
import {
    canAuthorizeSettingsPage,
    isSettingsSectionAvailable,
    topicAffectsActiveSection,
} from "../web/workspace-settings-scope.js";
import { createAcpServerFixture } from "./acp-server-fixture.js";
import browserDiagnostics from "./browser-diagnostics.js";
import { launchBrowser } from "./engines.js";

/**
 * Start an isolated web module + official-SDK ACP server + `/notifications` HTTP fixture for Settings UI verification.
 * @param {import("node:test").TestContext} t
 * @param {{
 *   policy?: Record<string, unknown> | null,
 *   workspaces?: readonly Record<string, unknown>[],
 *   sessions?: readonly Record<string, unknown>[],
 *   onAction?: (kind: string, ctx: { workspaceId: number, sessionId: string, params: Record<string, unknown> }) => unknown,
 * }} [options]
 */
async function startSettingsFixture(t, options = {}) {
    const workspaces = options.workspaces ?? [
        { id: 1, name: "rooted", projectRoot: "/srv/workspaces/rooted", projectLabel: "~/rooted", archivedAt: null },
        { id: 2, name: "headless", projectRoot: null, projectLabel: null, archivedAt: null },
    ];
    const sessions = options.sessions ?? [
        { id: 10, name: "s1", origin: "model", kind: "root", lifecycle: "idle", gates: 0, archivedAt: null },
    ];
    const acp = createAcpServerFixture({
        defaultWorkspaces: workspaces,
        defaultSessions: sessions,
    });
    if (options.policy !== undefined) acp.setPolicy(options.policy);

    /** @type {{ readonly kind: string, readonly workspaceId: number, readonly sessionId: string, readonly params: Record<string, unknown> }[]} */
    const recordedActions = [];

    acp.onAcp((msg) => {
        const paramsRec = typeof msg.params === "object" && msg.params !== null ? msg.params : {};
        if (msg.method === "providers/list") {
            return { result: { providers: [] } };
        }
        if (msg.method === "session/options") {
            return {
                result: {
                    configOptions: [
                        {
                            id: "persona",
                            name: "Persona",
                            type: "select",
                            currentValue: "none",
                            options: [{ value: "none", name: "None (default)" }],
                        },
                    ],
                },
            };
        }
        if (msg.method !== "_plurnk/action") return { result: {} };
        const kind = typeof paramsRec.kind === "string" ? paramsRec.kind : "";
        const actionParams = typeof paramsRec.params === "object" && paramsRec.params !== null
            ? /** @type {Record<string, unknown>} */ (paramsRec.params)
            : {};
        const workspaceId = typeof paramsRec.workspaceId === "number"
            ? paramsRec.workspaceId
            : typeof actionParams.workspaceId === "number"
                ? actionParams.workspaceId
                : 0;
        const sessionId = typeof paramsRec.sessionId === "string" ? paramsRec.sessionId : "";

        recordedActions.push({ kind, workspaceId, sessionId, params: actionParams });

        if (options.onAction) {
            const override = options.onAction(kind, { workspaceId, sessionId, params: actionParams });
            if (override !== undefined) return override;
        }
        if (kind === "workspace.list") {
            return { result: { workspaces } };
        }
        if (kind === "workspace.sessions") {
            return { result: { sessions } };
        }
        if (kind === "models.list") {
            return { result: { items: [], providers: ["openai"], total: 0, offset: 0 } };
        }
        if (kind === "models.providers") {
            return {
                result: {
                    providers: [
                        {
                            provider: "openai",
                            providerName: "OpenAI",
                            ready: true,
                            readiness: "Ready",
                            requiredKeys: ["OPENAI_API_KEY"],
                            credentialKeys: [{ key: "OPENAI_API_KEY", configured: true, editable: true, secret: true, origin: "host" }],
                            baseUrlKey: null,
                        },
                    ],
                },
            };
        }
        if (kind.endsWith(".config.list")) {
            return { result: { entries: [] } };
        }
        if (kind.endsWith(".mcp.secrets.list")) {
            return { result: { byServer: {} } };
        }
        if (kind.endsWith(".list")) {
            return { result: { definitions: [], total: 0, offset: 0, limit: 10 } };
        }
        return { result: { ok: true } };
    });

    const mod = createModule();
    /** @type {import("node:http").RequestListener | undefined} */
    let webHandler;
    await mod.start({
        credentials: null,
        registerHttpRoute(_prefix, serve) { webHandler = serve; },
    });

    /** @type {Set<import("node:http").ServerResponse>} */
    const sseClients = new Set();

    const server = createServer((req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        if (parsed.pathname === "/acp") {
            acp.handleHttp(req, res);
            return;
        }
        if (parsed.pathname === "/notifications") {
            res.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache",
            });
            res.write(": connected\n\n");
            sseClients.add(res);
            req.on("close", () => sseClients.delete(res));
            return;
        }
        webHandler?.(req, res);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;

    t.after(async () => {
        for (const client of sseClients) {
            if (!client.writableEnded) client.end();
        }
        sseClients.clear();
        await acp.close();
        await mod.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    return {
        base,
        recordedActions,
        setPolicy: (/** @type {Record<string, unknown> | null} */ next) => acp.setPolicy(next),
    };
}

test("{§web-workspace-settings} activation posture, persona skills/MCP token parsing, summary formatting, egress notes, and session scope authorization", (t) => {
    t.after(() => recordDaemonPolicy(null));

    assert.equal(parseActivationPosture(undefined), undefined);
    assert.equal(parseActivationPosture(""), undefined);
    assert.equal(parseActivationPosture("active"), undefined);
    assert.equal(parseActivationPosture("opt-in"), "opt-in");

    assert.equal(parsePersonaBindingTokens("", "Skills"), undefined);
    assert.deepEqual(parsePersonaBindingTokens("", "Skills", { hadExisting: true }), []);
    assert.deepEqual(parsePersonaBindingTokens("[]", "Skills"), []);
    assert.deepEqual(
        parsePersonaBindingTokens(" *, !noisy, plurnk-book, !noisy ", "Skills"),
        ["*", "!noisy", "plurnk-book"],
    );
    assert.deepEqual(
        parsePersonaBindingTokens('["*", "!playwright", "github"]', "MCP servers"),
        ["*", "!playwright", "github"],
    );
    assert.throws(
        () => parsePersonaBindingTokens("* !noisy", "Skills"),
        /comma-separated without spaces/u,
    );
    assert.throws(
        () => parsePersonaBindingTokens("[1, 2]", "MCP servers"),
        /array of strings/u,
    );

    const personaSummary = formatFamilyDetails("personas", {
        alias: "auditor",
        definition: {
            title: "Auditor",
            description: "Security reviewer",
            effort: "high",
            skills: ["*", "!noisy", "plurnk-book"],
            mcp: ["github"],
        },
    });
    assert.equal(personaSummary, "Auditor — Security reviewer [high, skills: *, !noisy, plurnk-book, mcp: github]");

    const emptyBindingsSummary = formatFamilyDetailsFull("personas", {
        alias: "hermit",
        detail: {
            description: "Zero external tools",
            skills: [],
            mcp: [],
        },
    });
    assert.match(emptyBindingsSummary, /\[skills: \[\], mcp: \[\]\]/u);
    assert.match(emptyBindingsSummary, /\nskills: \[\]\nmcp: \[\]/u);

    assert.equal(formatHttpEgressPolicyNote(null, "endpoints"), "");
    assert.equal(
        formatHttpEgressPolicyNote({ publicOnly: true, httpsOnly: false }, "endpoints"),
        "Public HTTP(S) endpoints only (private and loopback addresses are refused).",
    );
    assert.equal(
        formatHttpEgressPolicyNote({ publicOnly: false, httpsOnly: true, hosts: ["mcp.acme.example"] }, "endpoints"),
        "HTTPS endpoints only (plain HTTP is refused). Allowed hosts: mcp.acme.example.",
    );
    assert.equal(
        formatHttpEgressPolicyNote({ publicOnly: true, httpsOnly: true, hosts: [] }, "provider endpoints"),
        "Public HTTPS provider endpoints only (HTTP, private, and loopback addresses are refused). No remote provider endpoints hosts are permitted by daemon policy.",
    );

    recordDaemonPolicy({
        projectRoot: "confined",
        capabilities: { acp: false, session: true, files: "read" },
        families: ["personas", "skills", "mcp", "env"],
        familyScopes: {
            personas: ["workspace", "session"],
            skills: ["workspace", "session"],
            mcp: ["workspace", "session"],
            env: ["session"],
        },
    });
    const sessionWs = {
        id: 1,
        name: "ws",
        projectRoot: "/srv/ws",
        projectLabel: "~/ws",
        archivedAt: null,
        capabilities: /** @type {const} */ (["session", "files:read"]),
    };
    const actorWs = {
        id: 2,
        name: "actor-ws",
        projectRoot: null,
        projectLabel: null,
        archivedAt: null,
        capabilities: /** @type {const} */ (["actor"]),
    };
    for (const sec of ["skills", "mcp", "personas", "env"]) {
        assert.equal(canAuthorizeSettingsPage(sec, { scope: "session", sessionName: "s1", workspace: sessionWs }), true, `session principal authorized on session ${sec}`);
        assert.equal(isSettingsSectionAvailable(sec, { scope: "session", sessionName: "s1", workspace: sessionWs }), true, `session ${sec} available`);
        assert.equal(canAuthorizeSettingsPage(sec, { scope: "workspace", workspace: sessionWs }), false, `session principal blocked from workspace ${sec}`);
        assert.equal(canAuthorizeSettingsPage(sec, { scope: "session", sessionName: "s1", workspace: actorWs }), false, `actor-only principal blocked from session ${sec}`);
    }
    assert.equal(topicAffectsActiveSection("skills", "policy"), true);
    assert.equal(topicAffectsActiveSection("mcp", "policy"), true);
    assert.equal(topicAffectsActiveSection("skills", "personas"), true);
    assert.equal(topicAffectsActiveSection("mcp", "personas"), true);
});

test("{§web-workspace-settings} confined daemon policy applies symmetrically across Service and Workspace scopes for providers, MCP, skills, and personas", { timeout: 60_000 }, async (t) => {
    const fx = await startSettingsFixture(t, {
        policy: {
            projectRoot: "confined",
            providers: { publicOnly: true, httpsOnly: true, hosts: ["llm.acme.example"] },
            mcp: { workspaceTransports: ["streamable-http"], publicOnly: true, httpsOnly: true, hosts: ["mcp.acme.example"] },
            skills: { workspaceSources: ["git", "local"], publicOnly: false, httpsOnly: true, hosts: ["git.acme.example"] },
        },
    });

    const browser = await launchBrowser(chromium);
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    const checkBrowser = browserDiagnostics(context);
    const page = await context.newPage();

    // 1. Service & Workspace Models: custom provider endpoint policy note and httpsOnly validation
    for (const url of [`${fx.base}/settings/models`, `${fx.base}/settings/models?workspace=rooted`]) {
        await page.goto(url);
        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
        const providersDisc = page.locator("details[data-providers-disclosure]");
        if (!(await providersDisc.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open))) {
            await providersDisc.locator("> summary").click();
        }
        const customDisc = providersDisc.locator("details[data-custom-provider-disclosure]");
        await customDisc.locator("> summary").click();
        const noteText = await customDisc.locator('[data-policy-note="providers"]').textContent() ?? "";
        assert.match(noteText, /Public HTTPS provider endpoints only/u, url);
        assert.match(noteText, /Allowed hosts: llm\.acme\.example\./u, url);

        const beforeConfigSets = fx.recordedActions.filter((a) => a.kind.endsWith(".config.set")).length;
        await customDisc.locator('input[name="providerId"]').fill("vllm");
        await customDisc.locator('input[name="baseUrl"]').fill("http://llm.acme.example/v1");
        await customDisc.getByRole("button", { name: "Save endpoint", exact: true }).click();
        assert.match(await page.locator('[data-text="ws-settings-message"]').textContent() ?? "", /HTTPS Base URL/u, url);
        assert.equal(fx.recordedActions.filter((a) => a.kind.endsWith(".config.set")).length, beforeConfigSets);
    }

    // 2. Service & Workspace MCP: stdio disabled at BOTH service and workspace scopes, HTTPS + hosts hint shown
    for (const url of [`${fx.base}/settings/mcp`, `${fx.base}/settings/mcp?workspace=rooted`]) {
        await page.goto(url);
        await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
        const mcpDisc = page.locator('details[data-family-disclosure="mcp"]');
        await mcpDisc.locator("> summary").click();
        assert.equal(await mcpDisc.locator('select[name="transport"] option[value="stdio"]').isDisabled(), true, url);
        assert.equal(await mcpDisc.locator('select[name="transport"]').inputValue(), "streamable-http", url);
        const mcpNote = await mcpDisc.locator('[data-policy-note="mcp-http"]').textContent() ?? "";
        assert.match(mcpNote, /Public HTTPS endpoints only/u, url);
        assert.match(mcpNote, /Allowed hosts: mcp\.acme\.example\./u, url);
    }

    // 3. Service vs Workspace Skills under projectRoot: "confined"
    await page.goto(`${fx.base}/settings/skills`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    const svcSkillsDisc = page.locator('details[data-family-disclosure="skills"]');
    await svcSkillsDisc.locator("> summary").click();
    const svcSkillsNote = await svcSkillsDisc.locator('[data-policy-note="skills"]').textContent() ?? "";
    assert.match(svcSkillsNote, /Local filesystem skill sources are disabled at Service scope under confined project-root policy\./u);
    assert.match(svcSkillsNote, /HTTPS Git sources only/u);
    assert.match(svcSkillsNote, /Allowed Git hosts: git\.acme\.example\./u);
    assert.match(svcSkillsNote, /Allowed skill sources: git\./u);

    await page.goto(`${fx.base}/settings/skills?workspace=rooted`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    const wsSkillsDisc = page.locator('details[data-family-disclosure="skills"]');
    await wsSkillsDisc.locator("> summary").click();
    const wsSkillsNote = await wsSkillsDisc.locator('[data-policy-note="skills"]').textContent() ?? "";
    assert.match(wsSkillsNote, /inside this workspace's project folder/u);
    assert.match(wsSkillsNote, /HTTPS Git sources only/u);
    assert.match(wsSkillsNote, /Allowed Git hosts: git\.acme\.example\./u);

    // 4. Service vs Workspace Personas under projectRoot: "confined"
    await page.goto(`${fx.base}/settings/personas`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    const svcPersonasDisc = page.locator('details[data-family-disclosure="personas"]');
    await svcPersonasDisc.locator("> summary").click();
    assert.equal(await svcPersonasDisc.locator('select[name="personaMode"] option[value="source"]').isDisabled(), true);
    assert.equal(await svcPersonasDisc.locator('[data-family-discover-form] input[name="source"]').isVisible(), false);
    assert.match(
        await svcPersonasDisc.locator('[data-policy-note="personas"]').textContent() ?? "",
        /Local filesystem persona files are disabled at Service scope under confined project-root policy/u,
    );

    await page.goto(`${fx.base}/settings/personas?workspace=rooted`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    const wsPersonasDisc = page.locator('details[data-family-disclosure="personas"]');
    await wsPersonasDisc.locator("> summary").click();
    assert.equal(await wsPersonasDisc.locator('select[name="personaMode"] option[value="source"]').isDisabled(), false);
    assert.equal(await wsPersonasDisc.locator('[data-policy-note="personas"]').isVisible(), false);

    checkBrowser();
});

test("{§web-workspace-settings} 3-state opt-in catalog posture, session-scope skills/MCP selection, and persona skills/MCP bindings", { timeout: 60_000 }, async (t) => {
    /** @type {Record<string, unknown>[]} */
    const workspaceSkills = [
        {
            alias: "plurnk-book",
            origin: "host",
            state: "disabled",
            posture: "opt-in",
            definition: { source: "/opt/skills/plurnk-book" },
        },
        {
            alias: "active-skill",
            origin: "workspace",
            state: "active",
            definition: { source: "https://git.acme.example/active.git" },
        },
        {
            alias: "banned-skill",
            origin: "host",
            state: "disabled",
            disabledBy: "host",
            definition: { source: "/opt/skills/banned" },
        },
    ];
    /** @type {Record<string, unknown>[]} */
    const sessionSkills = [
        {
            alias: "plurnk-book",
            origin: "host",
            state: "disabled",
            posture: "opt-in",
            definition: { source: "/opt/skills/plurnk-book" },
        },
        {
            alias: "noisy-skill",
            origin: "workspace",
            state: "disabled",
            disabledBy: "persona",
            definition: { source: "https://git.acme.example/noisy.git" },
        },
        {
            alias: "sess-skill",
            origin: "session",
            state: "active",
            definition: { source: "https://git.acme.example/sess.git" },
        },
    ];
    /** @type {Record<string, unknown>[]} */
    const sessionMcp = [
        {
            alias: "playwright",
            origin: "service",
            state: "disabled",
            disabledBy: "persona",
            definition: { type: "stdio", command: "npx", args: ["@playwright/mcp"] },
        },
        {
            alias: "github",
            origin: "session",
            state: "disabled",
            definition: { type: "streamable-http", url: "https://mcp.github.example/mcp" },
        },
    ];
    /** @type {Record<string, unknown>[]} */
    let workspacePersonas = [];

    const fx = await startSettingsFixture(t, {
        onAction(kind, { params }) {
            if (kind === "workspace.skills.list") {
                return { result: { definitions: workspaceSkills, total: workspaceSkills.length, offset: 0, limit: 10 } };
            }
            if (kind === "session.skills.list") {
                return { result: { definitions: sessionSkills, total: sessionSkills.length, offset: 0, limit: 10 } };
            }
            if (kind === "session.mcp.list") {
                return { result: { definitions: sessionMcp, total: sessionMcp.length, offset: 0, limit: 10 } };
            }
            if (kind === "workspace.personas.list") {
                return { result: { definitions: workspacePersonas, total: workspacePersonas.length, offset: 0, limit: 10 } };
            }
            if (kind === "workspace.personas.replace") {
                const alias = String(params.alias ?? "");
                const nextEntry = {
                    alias,
                    origin: "workspace",
                    state: params.posture === "opt-in" ? "disabled" : "active",
                    ...(params.posture === "opt-in" ? { posture: "opt-in" } : {}),
                    definition: { ...params },
                };
                workspacePersonas = [
                    ...workspacePersonas.filter((p) => p.alias !== alias),
                    nextEntry,
                ];
                return { result: { ok: true } };
            }
            return undefined;
        },
    });

    const browser = await launchBrowser(chromium);
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    const checkBrowser = browserDiagnostics(context);
    const page = await context.newPage();

    // 1. Workspace › Skills: opt-in row unlocked (Enable + Override active), banned row locked, active row exposes Opt-in, and + Add skill omits posture on Active vs sends posture: "opt-in" on Opt-in
    await page.goto(`${fx.base}/settings/skills?workspace=rooted`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);

    const optInBookRow = page.locator('li[data-family-alias="plurnk-book"]');
    assert.equal((await optInBookRow.locator('[data-text="family-status"]').textContent() ?? "").trim(), "opt-in");
    await optInBookRow.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await optInBookRow.locator("button[data-family-enable]").isVisible(), true);
    assert.equal(await optInBookRow.locator("button[data-family-override]").isVisible(), true);
    assert.equal(await optInBookRow.locator("button[data-family-opt-in]").isVisible(), false);

    await optInBookRow.locator("button[data-family-enable]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("plurnk-book  enabled"));
    assert.deepEqual(
        fx.recordedActions.find((a) => a.kind === "workspace.skills.enable")?.params,
        { alias: "plurnk-book" },
    );

    const bannedRow = page.locator('li[data-family-alias="banned-skill"]');
    assert.equal((await bannedRow.locator('[data-text="family-status"]').textContent() ?? "").trim(), "disabled (host)");
    await bannedRow.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await bannedRow.locator("button[data-family-enable]").isVisible(), false);
    assert.equal(await bannedRow.locator("button[data-family-opt-in]").isVisible(), false);
    assert.equal(await bannedRow.locator("button[data-family-override]").isVisible(), false);

    const activeSkillRow = page.locator('li[data-family-alias="active-skill"]');
    await activeSkillRow.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await activeSkillRow.locator("button[data-family-opt-in]").isVisible(), true);
    await activeSkillRow.locator("button[data-family-opt-in]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("active-skill  opt-in"));
    assert.deepEqual(
        fx.recordedActions.find((a) => a.kind === "workspace.skills.disable")?.params,
        { alias: "active-skill", posture: "opt-in" },
    );

    const skillsDisc = page.locator('details[data-family-disclosure="skills"]');
    const skillsSaveForm = skillsDisc.locator("form[data-skills-save-form]");
    await skillsDisc.locator("> summary").click();
    await skillsSaveForm.locator('input[name="alias"]').fill("default-active-skill");
    await skillsSaveForm.locator('input[name="source"]').fill("https://git.acme.example/default.git");
    await skillsSaveForm.getByRole("button", { name: "Save skill", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("default-active-skill  saved"));
    const savedDefaultSkill = fx.recordedActions.find((a) => a.kind === "workspace.skills.replace" && a.params.alias === "default-active-skill");
    assert.ok(savedDefaultSkill);
    assert.equal("posture" in savedDefaultSkill.params, false, "default Active posture omits posture property for 14.9.1 compatibility");

    await skillsDisc.locator("> summary").click();
    await skillsSaveForm.locator('input[name="alias"]').fill("curated-optin-skill");
    await skillsSaveForm.locator('input[name="source"]').fill("https://git.acme.example/curated.git");
    await skillsSaveForm.locator('select[name="posture"]').selectOption("opt-in");
    await skillsSaveForm.getByRole("button", { name: "Save skill", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("curated-optin-skill  saved"));
    const savedOptInSkill = fx.recordedActions.find((a) => a.kind === "workspace.skills.replace" && a.params.alias === "curated-optin-skill");
    assert.equal(savedOptInSkill?.params.posture, "opt-in");

    // 1b. Service › MCP: + Add server omits posture on default Active and sends posture: "opt-in" on Opt-in
    await page.goto(`${fx.base}/settings/mcp`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    const mcpDisc = page.locator('details[data-family-disclosure="mcp"]');
    const mcpSaveForm = mcpDisc.locator("form[data-mcp-save-form]");
    await mcpDisc.locator("> summary").click();
    await mcpSaveForm.locator('input[name="alias"]').fill("default-mcp");
    await mcpSaveForm.locator('input[name="command"]').fill("echo");
    await mcpSaveForm.getByRole("button", { name: "Save server", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("default-mcp  saved"));
    const savedDefaultMcp = fx.recordedActions.find((a) => a.kind === "service.mcp.replace" && a.params.alias === "default-mcp");
    assert.ok(savedDefaultMcp);
    assert.equal("posture" in savedDefaultMcp.params, false);

    await mcpDisc.locator("> summary").click();
    await mcpSaveForm.locator('select[name="posture"]').selectOption("opt-in");
    await mcpSaveForm.locator('input[name="alias"]').fill("optin-mcp");
    await mcpSaveForm.locator('input[name="command"]').fill("echo");
    await mcpSaveForm.getByRole("button", { name: "Save server", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("optin-mcp  saved"));
    const savedOptInMcp = fx.recordedActions.find((a) => a.kind === "service.mcp.replace" && a.params.alias === "optin-mcp");
    assert.equal(savedOptInMcp?.params.posture, "opt-in");

    // 2. Workspace › Personas: optional skills & mcp bindings (omitted when blank, sent as arrays when populated, rendered on row, pre-filled on Edit, sent as [] when cleared on Edit) + opt-in posture
    await page.goto(`${fx.base}/settings/personas?workspace=rooted`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    const personasDisc = page.locator('details[data-family-disclosure="personas"]');
    const personasSaveForm = personasDisc.locator("form[data-personas-save-form]");
    await personasDisc.locator("> summary").click();
    await personasSaveForm.locator('input[name="alias"]').fill("plain-bot");
    await personasSaveForm.locator('input[name="description"]').fill("Plain helper");
    await personasSaveForm.locator('textarea[name="body"]').fill("Help cleanly.");
    await personasSaveForm.getByRole("button", { name: "Save persona", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("plain-bot  saved"));
    const plainPersonaCall = fx.recordedActions.find((a) => a.kind === "workspace.personas.replace" && a.params.alias === "plain-bot");
    assert.ok(plainPersonaCall);
    assert.equal("skills" in plainPersonaCall.params, false);
    assert.equal("mcp" in plainPersonaCall.params, false);
    assert.equal("posture" in plainPersonaCall.params, false);

    await personasDisc.locator("> summary").click();
    await personasSaveForm.locator('select[name="posture"]').selectOption("opt-in");
    await personasSaveForm.locator('input[name="alias"]').fill("specialist");
    await personasSaveForm.locator('input[name="description"]').fill("Focused specialist");
    await personasSaveForm.locator('textarea[name="body"]').fill("Use bound skills and tools.");
    await personasSaveForm.locator('input[name="skills"]').fill("*, !noisy, plurnk-book");
    await personasSaveForm.locator('input[name="mcp"]').fill("*, !playwright, github");
    await personasSaveForm.getByRole("button", { name: "Save persona", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("specialist  saved"));

    const specialistCalls = fx.recordedActions.filter((a) => a.kind === "workspace.personas.replace" && a.params.alias === "specialist");
    assert.equal(specialistCalls.length, 1);
    assert.equal(specialistCalls[0]?.params.posture, "opt-in");
    assert.deepEqual(specialistCalls[0]?.params.skills, ["*", "!noisy", "plurnk-book"]);
    assert.deepEqual(specialistCalls[0]?.params.mcp, ["*", "!playwright", "github"]);

    const specialistRow = page.locator('li[data-family-alias="specialist"]');
    assert.equal((await specialistRow.locator('[data-text="family-status"]').textContent() ?? "").trim(), "opt-in");
    assert.match(
        await specialistRow.locator('[data-text="family-summary"]').textContent() ?? "",
        /Focused specialist \[skills: \*, !noisy, plurnk-book, mcp: \*, !playwright, github\]/u,
    );

    await specialistRow.locator("details[data-entity-disclosure] > summary").click();
    await specialistRow.getByRole("button", { name: "Edit", exact: true }).click();
    assert.equal(await personasSaveForm.locator('select[name="posture"]').inputValue(), "opt-in");
    assert.equal(await personasSaveForm.locator('input[name="skills"]').inputValue(), "*, !noisy, plurnk-book");
    assert.equal(await personasSaveForm.locator('input[name="mcp"]').inputValue(), "*, !playwright, github");

    // Explicitly clearing skills & mcp on Edit sends []
    await personasSaveForm.locator('input[name="skills"]').fill("");
    await personasSaveForm.locator('input[name="mcp"]').fill("");
    await personasSaveForm.getByRole("button", { name: "Save persona", exact: true }).click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("specialist  saved"));
    const clearedCall = fx.recordedActions.filter((a) => a.kind === "workspace.personas.replace" && a.params.alias === "specialist").at(-1);
    assert.deepEqual(clearedCall?.params.skills, []);
    assert.deepEqual(clearedCall?.params.mcp, []);

    // 3. Session › Skills & Session › MCP: sub-navigation, hidden creation disclosures, session.*.list/enable/disable, Reset on origin === "session", and unlocked disabled (persona)
    await page.goto(`${fx.base}/settings/skills?workspace=rooted&session=s1`);
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    assert.deepEqual(
        await page.locator("#workspace-settings [data-service-subnav] a[data-settings-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-settings-section"))),
        ["sessions", "models", "personas", "skills", "mcp", "env"],
    );
    assert.equal(await page.locator('details[data-family-disclosure="skills"]').isVisible(), false);
    const sessSkillsListCall = fx.recordedActions.find((a) => a.kind === "session.skills.list");
    assert.ok(sessSkillsListCall);
    assert.equal(sessSkillsListCall.sessionId, "1#s1");

    const personaDisabledSkill = page.locator('li[data-family-alias="noisy-skill"]');
    assert.equal((await personaDisabledSkill.locator('[data-text="family-status"]').textContent() ?? "").trim(), "disabled (persona)");
    await personaDisabledSkill.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await personaDisabledSkill.locator("button[data-family-enable]").isVisible(), true);
    assert.equal(await personaDisabledSkill.locator("button[data-family-reset]").isVisible(), false);
    assert.equal(await personaDisabledSkill.locator("button[data-family-remove]").isVisible(), false);
    await personaDisabledSkill.locator("button[data-family-enable]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("noisy-skill  enabled"));
    const sessEnableSkill = fx.recordedActions.find((a) => a.kind === "session.skills.enable");
    assert.equal(sessEnableSkill?.sessionId, "1#s1");
    assert.deepEqual(sessEnableSkill?.params, { alias: "noisy-skill" });

    const sessOwnedSkill = page.locator('li[data-family-alias="sess-skill"]');
    await sessOwnedSkill.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await sessOwnedSkill.locator("button[data-family-disable]").isVisible(), true);
    assert.equal(await sessOwnedSkill.locator("button[data-family-reset]").isVisible(), true);
    assert.equal(await sessOwnedSkill.locator("button[data-family-remove]").isVisible(), false);
    await sessOwnedSkill.locator("button[data-family-disable]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("sess-skill  disabled"));
    assert.deepEqual(fx.recordedActions.find((a) => a.kind === "session.skills.disable")?.params, { alias: "sess-skill" });
    await sessOwnedSkill.locator("button[data-family-reset]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("sess-skill  reset"));
    const sessResetSkill = fx.recordedActions.find((a) => a.kind === "session.skills.remove");
    assert.equal(sessResetSkill?.sessionId, "1#s1");
    assert.deepEqual(sessResetSkill?.params, { alias: "sess-skill" });

    // Navigate via Session sub-tab to Session › MCP
    await page.locator('#workspace-settings [data-service-subnav] a[data-settings-section="mcp"]').click();
    await page.waitForURL((url) => new URL(url).pathname === "/settings/mcp" && new URL(url).searchParams.get("session") === "s1");
    await page.waitForFunction(() => document.querySelector("#workspace-settings")?.getAttribute("aria-busy") === null);
    assert.equal(await page.locator('details[data-family-disclosure="mcp"]').isVisible(), false);
    assert.ok(fx.recordedActions.some((a) => a.kind === "session.mcp.list" && a.sessionId === "1#s1"));
    assert.equal(
        fx.recordedActions.some((a) => a.kind === "workspace.mcp.secrets.list"),
        false,
        "Session › MCP does not probe workspace.mcp.secrets.list",
    );

    const personaDisabledMcp = page.locator('li[data-family-alias="playwright"]');
    assert.equal((await personaDisabledMcp.locator('[data-text="family-status"]').textContent() ?? "").trim(), "disabled (persona)");
    await personaDisabledMcp.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await personaDisabledMcp.locator("button[data-family-enable]").isVisible(), true);
    await personaDisabledMcp.locator("button[data-family-enable]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("playwright  enabled"));
    assert.deepEqual(fx.recordedActions.find((a) => a.kind === "session.mcp.enable")?.params, { alias: "playwright" });

    const sessOwnedMcp = page.locator('li[data-family-alias="github"]');
    await sessOwnedMcp.locator("details[data-entity-disclosure] > summary").click();
    assert.equal(await sessOwnedMcp.locator("button[data-family-reset]").isVisible(), true);
    await sessOwnedMcp.locator("button[data-family-reset]").click();
    await page.waitForFunction(() => (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("github  reset"));
    assert.deepEqual(fx.recordedActions.find((a) => a.kind === "session.mcp.remove")?.params, { alias: "github" });

    checkBrowser();
});
