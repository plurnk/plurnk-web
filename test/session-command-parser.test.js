import assert from "node:assert/strict";
import { test } from "node:test";
import { unwrapAcpFailure } from "../web/acp-http.js";
import {
    coerceElicitationAnswer,
    extractCopyTarget,
    formatShellTurnPrompt,
    formatUsageStatusReport,
    parseCopyArgs,
    parseUsageArgs,
} from "@plurnk/plurnk-client-kit";
import describeFailure from "../web/failure.js";
import problemFromResponse from "../web/problem-response.js";
import {
    expandPromptCommand,
    extractOpenPaths,
    formatExecResults,
    formatFamilyResult,
    isCommand,
    isLocalExec,
    parseCommand,
    prepareComposerPrompt,
    resolvePromptCommand,
    selectGate,
} from "../web/session-command-parser.js";
import {
    computeCommandSuggestions,
    extractDeliveredReplies,
    resolveRewindCursorId,
} from "../web/session-commands.js";

test("{§web-session-input} isLocalExec distinguishes local shell, plurnk/workspace MCP expressions, and mcp fences from prose and escaped prompts", () => {
    assert.equal(isLocalExec("!git status"), true);
    assert.equal(isLocalExec("  !echo hello"), true);
    assert.equal(isLocalExec("!!git status"), false);
    assert.equal(isLocalExec("  !! ! test -f missing"), false);
    assert.equal(isLocalExec('plurnk.read("README.md")'), true);
    assert.equal(isLocalExec('  await plurnk.note({ body: "ok" })'), true);
    assert.equal(isLocalExec('gitea.list_issues({ state: "open" })', { mcpServers: ["gitea", "funishments"] }), true);
    assert.equal(isLocalExec('await funishments["assign-chore"]({ actor: "maya" })', { mcpServers: new Set(["funishments"]) }), true);
    assert.equal(isLocalExec('gitea.list_issues({ state: "open" })', { mcpServers: [] }), false);
    assert.equal(isLocalExec("```mcp\nplurnk.read({ path: \"ops://\" })\n```"), true);
    assert.equal(isLocalExec("~~~mcp\ngitea.list_issues({})\n~~~"), true);
    assert.equal(isLocalExec("```mcp\n```"), true);
    assert.equal(isLocalExec("```ts\nconst x = 1;\n```"), false);
    assert.equal(isLocalExec(": !git status"), false);
    assert.equal(isLocalExec(': plurnk.read("README.md")'), false);
    assert.equal(isLocalExec(": gitea.list_issues({})", { mcpServers: ["gitea"] }), false);
    assert.equal(isLocalExec(": ```mcp\nplurnk.read({ path: \"ops://\" })\n```"), false);
    assert.equal(isLocalExec(":"), false);
    assert.equal(isLocalExec(":)"), false);
    assert.equal(isLocalExec("Explain plurnk.read to me"), false);
});

test("{§web-session-input} extractOpenPaths collects safe relative @path tokens and respects folderless workspaces", () => {
    assert.deepEqual(
        extractOpenPaths("Inspect @src/module.js, @README.md, @Makefile, @Dockerfile, @.gitignore, and (@docs/guide.md)! Duplicate: @README.md.", "/repo"),
        ["src/module.js", "README.md", "Makefile", "Dockerfile", ".gitignore", "docs/guide.md"],
    );
    assert.deepEqual(
        extractOpenPaths("Ignore user@example.com @/etc/passwd @../secret.txt @./local.js @workspace:///foo.md @alice", "/repo"),
        [],
    );
    assert.deepEqual(
        extractOpenPaths("Inspect @src/module.js and @README.md", null),
        [],
    );
});

test("{§web-session-commands} resolvePromptCommand and expandPromptCommand validate /learn scopes across rooted and folderless workspaces", () => {
    assert.equal(resolvePromptCommand("/help"), null);
    assert.equal(resolvePromptCommand("/learned"), null);

    const rootedDefault = resolvePromptCommand("/learn capture release checklist", { projectRoot: "/repo" });
    assert.equal(rootedDefault?.ok, true);
    if (rootedDefault?.ok) {
        assert.equal(rootedDefault.scope, "project");
        assert.match(rootedDefault.prompt, /\.agents\/skills\/<name>\/SKILL\.md/u);
        assert.match(rootedDefault.prompt, /Focus: capture release checklist$/u);
    }

    const headlessDefault = resolvePromptCommand("/learn", { projectRoot: null });
    assert.equal(headlessDefault?.ok, true);
    if (headlessDefault?.ok) {
        assert.equal(headlessDefault.scope, "plurnk");
        assert.match(headlessDefault.prompt, /plurnk\/skills\/<name>\/SKILL\.md/u);
    }

    const explicitEq = resolvePromptCommand("/learn --scope=plurnk prefer strict schemas", { projectRoot: "/repo" });
    assert.equal(explicitEq?.ok, true);
    if (explicitEq?.ok) {
        assert.equal(explicitEq.scope, "plurnk");
        assert.match(explicitEq.prompt, /Focus: prefer strict schemas$/u);
    }

    const missingScope = resolvePromptCommand("/learn --scope");
    assert.deepEqual(missingScope, { ok: false, error: "Missing /learn --scope value: expected 'project' or 'plurnk'." });

    const invalidScope = resolvePromptCommand("/learn --scope global");
    assert.deepEqual(invalidScope, { ok: false, error: "Invalid /learn scope 'global': expected 'project' or 'plurnk'." });

    const headlessProject = resolvePromptCommand("/learn --scope project", { projectRoot: null });
    assert.equal(headlessProject?.ok, false);

    assert.equal(expandPromptCommand("plain text"), "plain text");
    assert.match(expandPromptCommand("/learn", { projectRoot: "/repo" }), /SKILL\.md/u);
});

test("{§web-session-input} prepareComposerPrompt handles literal escape, /learn, forced review, follow-up, and @path extraction", () => {
    assert.deepEqual(prepareComposerPrompt(":"), { ok: false, error: "Usage: : <message>" });
    assert.deepEqual(prepareComposerPrompt(":   "), { ok: false, error: "Usage: : <message>" });
    assert.deepEqual(
        prepareComposerPrompt(":)", { projectRoot: "/repo" }),
        { ok: true, prompt: ":)", forceReview: false, openPaths: [] },
    );
    assert.deepEqual(
        prepareComposerPrompt(": /model fast @src/index.js", { projectRoot: "/repo" }),
        { ok: true, prompt: "/model fast @src/index.js", forceReview: false, openPaths: ["src/index.js"] },
    );
    assert.deepEqual(
        prepareComposerPrompt(": ```mcp\nplurnk.read({ path: \"ops://\" })\n```", { projectRoot: null }),
        { ok: true, prompt: "```mcp\nplurnk.read({ path: \"ops://\" })\n```", forceReview: false, openPaths: [] },
    );

    assert.deepEqual(prepareComposerPrompt("?   "), { ok: false, error: "Usage: ? <message>" });
    assert.deepEqual(
        prepareComposerPrompt("? Audit @web/oidc.js", { projectRoot: "/repo" }),
        { ok: true, prompt: "Audit @web/oidc.js", forceReview: true, openPaths: ["web/oidc.js"] },
    );

    assert.deepEqual(
        prepareComposerPrompt("...   ", { projectRoot: "/repo" }),
        { ok: true, prompt: "...   ", forceReview: false, openPaths: [] },
    );
    assert.deepEqual(
        prepareComposerPrompt("... Check @SPEC.md and @Makefile next", { projectRoot: "/repo" }),
        { ok: true, prompt: "... Check @SPEC.md and @Makefile next", forceReview: false, openPaths: ["SPEC.md", "Makefile"] },
    );

    assert.deepEqual(prepareComposerPrompt("!!"), { ok: false, error: "Usage: !! <command>" });
    assert.deepEqual(prepareComposerPrompt("  !!   "), { ok: false, error: "Usage: !! <command>" });
    assert.deepEqual(
        prepareComposerPrompt("!! ! test -f missing", { projectRoot: "/repo" }),
        { ok: true, prompt: "!! ! test -f missing", shellCommand: "! test -f missing", forceReview: false, openPaths: [] },
    );
    assert.deepEqual(
        prepareComposerPrompt(": !! echo literal", { projectRoot: "/repo" }),
        { ok: true, prompt: "!! echo literal", forceReview: false, openPaths: [] },
    );
    assert.equal(
        formatShellTurnPrompt("pytest -q", { status: 200, exitCode: 1, stdout: "1 failed\n", stderr: "" }),
        "$ pytest -q (exit 1)\n```\n1 failed\n```",
    );

    const badLearn = prepareComposerPrompt("/learn --scope invalid");
    assert.equal(badLearn.ok, false);
});

test("{§web-session-commands} isCommand and parseCommand enforce arity, shell-style quoting, and server-advertised commands", () => {
    assert.equal(isCommand("/model fast"), true);
    assert.equal(isCommand("/"), true);
    assert.equal(isCommand(": /model fast"), false);
    assert.equal(isCommand("/learn"), false);
    assert.equal(isCommand("/deploy", [{ name: "deploy", type: "prompt" }]), false);
    assert.equal(isCommand("/lint-guide", [{ name: "lint-guide", type: "skill" }]), true);

    assert.deepEqual(parseCommand("/"), { name: "help", rest: "", args: [] });
    assert.deepEqual(parseCommand("/model anthropic/claude-sonnet-4-6 high"), {
        name: "model",
        rest: "anthropic/claude-sonnet-4-6 high",
        args: ["anthropic/claude-sonnet-4-6", "high"],
    });
    assert.deepEqual(
        parseCommand('/schedule add audit "0 9 * * 1-5" \'{"prompt":"Check \\"all\\" systems"}\''),
        {
            name: "schedule",
            rest: 'add audit "0 9 * * 1-5" \'{"prompt":"Check \\"all\\" systems"}\'',
            args: ["add", "audit", "0 9 * * 1-5", '{"prompt":"Check \\"all\\" systems"}'],
        },
    );
    assert.deepEqual(
        parseCommand('/personas add pure --scopes "" --visibility actor --description "Zero I/O" --body "Pure reasoning."'),
        {
            name: "personas",
            rest: 'add pure --scopes "" --visibility actor --description "Zero I/O" --body "Pure reasoning."',
            args: ["add", "pure", "--scopes", "", "--visibility", "actor", "--description", "Zero I/O", "--body", "Pure reasoning."],
        },
    );
    assert.deepEqual(
        parseCommand('/actors set maya --handle maya --name "Maya Lin" --role parent'),
        {
            name: "actors",
            rest: 'set maya --handle maya --name "Maya Lin" --role parent',
            args: ["set", "maya", "--handle", "maya", "--name", "Maya Lin", "--role", "parent"],
        },
    );
    assert.deepEqual(
        parseCommand('/config --scope workspace set PLURNK_ACTORS_POLICY "closed"'),
        {
            name: "config",
            rest: '--scope workspace set PLURNK_ACTORS_POLICY "closed"',
            args: ["--scope", "workspace", "set", "PLURNK_ACTORS_POLICY", "closed"],
        },
    );
    assert.deepEqual(
        parseCommand('/find file:///src --pattern "foo bar" --limit 5'),
        {
            name: "find",
            rest: 'file:///src --pattern "foo bar" --limit 5',
            args: ["file:///src", "--pattern", "foo bar", "--limit", "5"],
        },
    );
    assert.deepEqual(parseCommand("/rename Security & Compliance"), {
        name: "rename",
        rest: "Security & Compliance",
        args: ["Security", "&", "Compliance"],
    });

    assert.throws(() => parseCommand("not-a-command"), /Expected a slash command/u);
    assert.throws(() => parseCommand("/nonexistent"), /Unknown command \/nonexistent/u);
    assert.throws(() => parseCommand("/yolo on"), /Invalid arguments for \/yolo/u);
    assert.throws(() => parseCommand("/effort low high"), /Invalid arguments for \/effort/u);
    assert.throws(() => parseCommand("/rewind"), /Invalid arguments for \/rewind/u);
    assert.deepEqual(parseCommand("/rewind after:1/1/2"), {
        name: "rewind",
        rest: "after:1/1/2",
        args: ["after:1/1/2"],
    });
    assert.equal(resolveRewindCursorId("before:1/1/1"), "before:1/1/1");
    assert.equal(resolveRewindCursorId("after:1/1/2"), "after:1/1/2");
    assert.equal(resolveRewindCursorId("1/1/2"), "after:1/1/2");
    assert.equal(resolveRewindCursorId("log:///1/1/2/edit"), "after:1/1/2");
    assert.equal(
        resolveRewindCursorId("1/1/1", {
            "before:1/1/1": {
                cursorId: "before:1/1/1",
                anchor: { type: "user_message", messageId: "u1", position: "before" },
                capabilities: { rewind: {} },
            },
        }),
        "before:1/1/1",
    );
    assert.throws(() => parseCommand("/rename   "), /Invalid arguments for \/rename/u);
    assert.deepEqual(parseCommand("/share"), {
        name: "share",
        rest: "",
        args: [],
    });
    assert.deepEqual(parseCommand("/share /tmp/out"), {
        name: "share",
        rest: "/tmp/out",
        args: ["/tmp/out"],
    });
    assert.throws(() => parseCommand("/loop 0"), /Invalid arguments for \/loop/u);
    assert.throws(() => parseCommand("/loop abc"), /Invalid arguments for \/loop/u);
    assert.throws(() => parseCommand('/schedule add "unterminated'), /Unclosed double quote/u);
    assert.throws(() => parseCommand("/schedule add 'unterminated"), /Unclosed single quote/u);

    // /copy, /usage, and /title parsing + autocomplete parity
    assert.deepEqual(parseCommand("/copy"), { name: "copy", rest: "", args: [] });
    assert.deepEqual(parseCommand("/copy code 2"), { name: "copy", rest: "code 2", args: ["code", "2"] });
    assert.deepEqual(parseCopyArgs([]), { mode: "reply", index: 1 });
    assert.deepEqual(parseCopyArgs(["code"]), { mode: "code", index: 1 });
    assert.deepEqual(parseCopyArgs(["code", "2"]), { mode: "code", index: 2 });
    assert.throws(() => parseCopyArgs(["other"]), /Usage: \/copy/u);

    assert.deepEqual(parseCommand('/usage --days 7 --tz UTC --workspace "My Project"'), {
        name: "usage",
        rest: '--days 7 --tz UTC --workspace "My Project"',
        args: ["--days", "7", "--tz", "UTC", "--workspace", "My Project"],
    });
    assert.deepEqual(parseUsageArgs(["--days", "7", "--tz", "UTC", "--workspace", "My Project"]), {
        days: 7,
        timeZone: "UTC",
        workspace: "My Project",
    });
    assert.match(
        formatUsageStatusReport({
            from: "2026-12-22",
            through: "2026-12-28",
            windowDays: 7,
            timeZone: "UTC",
            window: { requests: 2, prompts: 1, sessions: 1, activeDays: 1, usage: { totalTokens: 150, inputTokens: 100, outputTokens: 50 }, costUsd: "0.0125" },
            lifetime: { requests: 2, prompts: 1, sessions: 1, activeDays: 1, usage: { totalTokens: 150, inputTokens: 100, outputTokens: 50 }, costUsd: "0.0125" },
            models: [],
            days: [],
        }),
        /Usage: daemon \(2026-12-22\.\.2026-12-28, 7d, UTC\)/u,
    );

    assert.deepEqual(parseCommand("/title Fix OAuth PKCE flow"), {
        name: "title",
        rest: "Fix OAuth PKCE flow",
        args: ["Fix", "OAuth", "PKCE", "flow"],
    });

    assert.deepEqual(computeCommandSuggestions("/copy ").items, ["code"]);
    assert.deepEqual(computeCommandSuggestions("/usage ").items, ["--days", "--tz", "--workspace"]);
    assert.deepEqual(computeCommandSuggestions("/usage --workspace ", { workspaces: ["alpha", "beta"] }).items, ["alpha", "beta"]);
    assert.equal(computeCommandSuggestions("/models ").items.includes("--sort"), true);
    assert.deepEqual(computeCommandSuggestions("/models --sort ").items, ["selector", "cost-asc", "cost-desc", "context-desc"]);

    const delivered = extractDeliveredReplies([
        /** @type {any} */ ({ id: "u1", role: "user", content: "Write two snippets" }),
        /** @type {any} */ ({ id: "n1", role: "tool", toolCallId: "c1", content: "working note", _meta: { plurnk: { op: "note" } } }),
        /** @type {any} */ ({ id: "a1", role: "assistant", content: "First:\n```js\nconst a = 1;\n```\nSecond:\n```py\nx = 2\n```" }),
        /** @type {any} */ ({ id: "d1", role: "tool", toolCallId: "c2", content: "", _meta: { plurnk: { op: "done", data: { ok: true } } } }),
    ]);
    assert.equal(delivered.length, 2);
    assert.deepEqual(extractCopyTarget(delivered, { mode: "code", index: 1 }), {
        kind: "code",
        language: "json",
        text: '{\n  "ok": true\n}',
    });
    assert.deepEqual(extractCopyTarget(delivered, { mode: "code", index: 2 }), {
        kind: "code",
        language: "py",
        text: "x = 2",
    });
    assert.deepEqual(extractCopyTarget(delivered, { mode: "code", index: 3 }), {
        kind: "code",
        language: "js",
        text: "const a = 1;",
    });

    // Schema-keyed /answer coercion
    assert.deepEqual(
        coerceElicitationAnswer("PostgreSQL", {
            type: "object",
            properties: { database: { type: "string" } },
            required: ["database"],
        }),
        { database: "PostgreSQL" },
    );
    assert.deepEqual(
        coerceElicitationAnswer("yes", {
            type: "object",
            properties: { approved: { type: "boolean" } },
            required: ["approved"],
        }),
        { approved: true },
    );
    assert.deepEqual(
        coerceElicitationAnswer('{"database":"SQLite"}', {
            type: "object",
            properties: { database: { type: "string" } },
            required: ["database"],
        }),
        { database: "SQLite" },
    );
});

test("{§web-session-commands} formatExecResults, formatFamilyResult, and selectGate project deterministic diagnostics", () => {
    assert.equal(formatExecResults(null), "");
    assert.equal(
        formatExecResults({
            results: [
                { content: "line one" },
                { message: "noted" },
                { problem: { detail: "Refused by policy." } },
                {
                    problem: {
                        title: "Forbidden",
                        detail: "Write denied.",
                        diagnostic: "missing scope files:write:7",
                        recovery: "Sign in with write access.",
                    },
                },
                { status: 204 },
            ],
        }),
        "line one\nnoted\nRefused by policy.\nWrite denied. — missing scope files:write:7 Sign in with write access.\n204",
    );

    assert.deepEqual(
        formatFamilyResult(
            "mcp",
            /** @type {any} */ ({ actionName: "workspace.mcp.oauth.begin", params: { alias: "remote" } }),
            { alias: "remote", authorization: { url: "https://idp.example/auth" } },
        ),
        { message: "remote: authorization required.", literal: "https://idp.example/auth" },
    );
    assert.deepEqual(
        formatFamilyResult(
            "schedule",
            /** @type {any} */ ({ actionName: "workspace.schedule.run", params: { alias: "macro" } }),
            {
                alias: "macro",
                status: "done",
                results: [
                    { index: 0, server: "plurnk", tool: "write", status: 200, uri: "workspace:///a.md", preview: "ok" },
                    {
                        index: 1,
                        server: "git",
                        tool: "status",
                        status: 502,
                        problem: {
                            title: "Bad Gateway",
                            detail: "offline",
                            diagnostic: "ECONNREFUSED 127.0.0.1:9000",
                            recovery: "Start the git server.",
                        },
                    },
                ],
            },
        ),
        {
            message: "macro  done (2 steps)",
            literal: "[1] plurnk.write  200  workspace:///a.md\n    ok\n[2] git.status  502\n    ! offline — ECONNREFUSED 127.0.0.1:9000 Start the git server.",
        },
    );
    assert.deepEqual(
        formatFamilyResult("env", /** @type {any} */ ({ actionName: "workspace.env.remove", params: {} }), {
            alias: "FOO",
            removed: true,
        }),
        { message: "FOO  unset" },
    );

    const g1 = /** @type {any} */ ({ id: "g1", kind: "permission" });
    const g2 = /** @type {any} */ ({ id: "g2", kind: "elicitation" });
    assert.equal(selectGate([g1], undefined, "accept"), g1);
    assert.equal(selectGate([g1, g2], "@g2", "accept"), g2);
    assert.throws(() => selectGate([], undefined, "accept"), /No pending gates/u);
    assert.throws(() => selectGate([g1, g2], undefined, "accept"), /Specify @<id> for \/accept/u);
    assert.throws(() => selectGate([g1], "@missing", "accept"), /No pending gate with id @missing/u);
});

test("{§web-session-commands} {§web-workspace-settings} describeFailure, problemFromResponse, and unwrapAcpFailure unwrap all ProblemDetails carriers, fall back from empty detail to title, and deduplicate diagnostic case-insensitively", async () => {
    const baseProblem = {
        type: "https://problems.plurnk.xyz/acp/conflict",
        title: "Conflict",
        status: 409,
        detail: "Session is busy.",
        diagnostic: "loop 3\nis running",
        recovery: "Wait for loop 3 or run /stop.",
        retryable: false,
    };

    for (const carrier of [
        new Error("wrapped", { cause: baseProblem }),
        { problem: baseProblem },
        { result: { problem: baseProblem } },
        { code: -32000, message: "RPC failed", data: { plurnk: { problem: baseProblem } } },
        { code: -32000, message: "RPC failed", data: { problem: baseProblem } },
        { code: -32603, message: "HTTP 503", data: { status: 409, body: baseProblem } },
        { status: 409, body: JSON.stringify(baseProblem) },
        { code: -32000, message: "RPC failed", data: baseProblem },
        baseProblem,
    ]) {
        const described = await describeFailure(carrier);
        assert.deepEqual(described, {
            message: "Session is busy. — loop 3 is running",
            detail: "Session is busy.",
            diagnostic: "loop 3\nis running",
            recovery: "Wait for loop 3 or run /stop.",
            retryable: false,
            status: 409,
        });
    }

    // Empty or whitespace-only `detail` falls back cleanly to `title` across describeFailure, problemFromResponse, and unwrapAcpFailure.
    const emptyDetailProblem = {
        type: "https://problems.plurnk.xyz/http/bad-gateway",
        title: "Bad Gateway",
        status: 502,
        detail: "   ",
        diagnostic: "upstream ECONNREFUSED",
        recovery: "Retry once the upstream restarts.",
        retryable: true,
    };
    assert.deepEqual(await describeFailure(emptyDetailProblem), {
        message: "Bad Gateway — upstream ECONNREFUSED",
        detail: "Bad Gateway",
        diagnostic: "upstream ECONNREFUSED",
        recovery: "Retry once the upstream restarts.",
        retryable: true,
        status: 502,
    });

    const httpResp = new Response(JSON.stringify({ ...emptyDetailProblem, detail: "" }), {
        status: 502,
        headers: { "content-type": "application/problem+json; charset=utf-8" },
    });
    const fromHttp = await problemFromResponse(httpResp);
    assert.ok(fromHttp instanceof Error);
    assert.equal(fromHttp.message, "Bad Gateway — upstream ECONNREFUSED");
    assert.equal(fromHttp.status, 502);

    const unwrapped = await unwrapAcpFailure({
        code: -32000,
        message: "Internal error",
        data: { plurnk: { problem: { ...emptyDetailProblem, detail: "" } } },
    });
    assert.ok(unwrapped instanceof Error);
    assert.equal(unwrapped.message, "Bad Gateway — upstream ECONNREFUSED");
    assert.equal(Reflect.get(unwrapped, "status"), 502);

    // Case-insensitive diagnostic deduplication against `title` and `detail`.
    const dupByDetail = await describeFailure({
        type: "https://problems.plurnk.xyz/acp/denied",
        title: "Forbidden",
        status: 403,
        detail: "Token lacks FILES:WRITE scope.",
        diagnostic: "files:write",
    });
    assert.equal(dupByDetail.diagnostic, "");
    assert.equal(dupByDetail.message, "Token lacks FILES:WRITE scope.");
    assert.equal(dupByDetail.retryable, null);

    const dupByTitle = await describeFailure({
        type: "https://problems.plurnk.xyz/acp/denied",
        title: "Forbidden",
        status: 403,
        detail: "Access denied.",
        diagnostic: "FORBIDDEN",
    });
    assert.equal(dupByTitle.diagnostic, "");
    assert.equal(dupByTitle.message, "Access denied.");
});
