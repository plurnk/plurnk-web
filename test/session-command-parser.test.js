import assert from "node:assert/strict";
import { test } from "node:test";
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

test("{§web-session-input} isLocalExec distinguishes local shell and plurnk expressions from escaped prompts", () => {
    assert.equal(isLocalExec("!git status"), true);
    assert.equal(isLocalExec("  !echo hello"), true);
    assert.equal(isLocalExec('plurnk.read("README.md")'), true);
    assert.equal(isLocalExec('  await plurnk.note({ body: "ok" })'), true);
    assert.equal(isLocalExec(": !git status"), false);
    assert.equal(isLocalExec(': plurnk.read("README.md")'), false);
    assert.equal(isLocalExec("Explain plurnk.read to me"), false);
});

test("{§web-session-input} extractOpenPaths collects safe relative @path tokens and respects folderless workspaces", () => {
    assert.deepEqual(
        extractOpenPaths("Inspect @src/module.js, @README.md, and (@docs/guide.md)! Duplicate: @README.md.", "/repo"),
        ["src/module.js", "README.md", "docs/guide.md"],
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
    assert.deepEqual(prepareComposerPrompt(":   "), { ok: false, error: "Usage: : <message>" });
    assert.deepEqual(
        prepareComposerPrompt(": /model fast @src/index.js", { projectRoot: "/repo" }),
        { ok: true, prompt: "/model fast @src/index.js", forceReview: false, openPaths: ["src/index.js"] },
    );

    assert.deepEqual(prepareComposerPrompt("?   "), { ok: false, error: "Usage: ? <message>" });
    assert.deepEqual(
        prepareComposerPrompt("? Audit @web/oidc.js", { projectRoot: "/repo" }),
        { ok: true, prompt: "Audit @web/oidc.js", forceReview: true, openPaths: ["web/oidc.js"] },
    );

    assert.deepEqual(prepareComposerPrompt("...   "), { ok: false, error: "Usage: ... <message>" });
    assert.deepEqual(
        prepareComposerPrompt("... Check @SPEC.md next", { projectRoot: "/repo" }),
        { ok: true, prompt: "Check @SPEC.md next", forceReview: false, openPaths: ["SPEC.md"] },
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
    assert.deepEqual(parseCommand("/rename Security & Compliance"), {
        name: "rename",
        rest: "Security & Compliance",
        args: ["Security", "&", "Compliance"],
    });

    assert.throws(() => parseCommand("not-a-command"), /Expected a slash command/u);
    assert.throws(() => parseCommand("/nonexistent"), /Unknown command \/nonexistent/u);
    assert.throws(() => parseCommand("/yolo on"), /Invalid arguments for \/yolo/u);
    assert.throws(() => parseCommand("/effort low high"), /Invalid arguments for \/effort/u);
    assert.throws(() => parseCommand("/rollback"), /Invalid arguments for \/rollback/u);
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
});

test("{§web-session-commands} formatExecResults, formatFamilyResult, and selectGate project deterministic diagnostics", () => {
    assert.equal(formatExecResults(null), "");
    assert.equal(
        formatExecResults({
            results: [
                { content: "line one" },
                { message: "noted" },
                { problem: { detail: "Refused by policy." } },
                { status: 204 },
            ],
        }),
        "line one\nnoted\nRefused by policy.\n204",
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
                    { index: 1, server: "git", tool: "status", status: 502, problem: { detail: "offline" } },
                ],
            },
        ),
        {
            message: "macro  done (2 steps)",
            literal: "[1] plurnk.write  200  workspace:///a.md\n    ok\n[2] git.status  502\n    ! offline",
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
