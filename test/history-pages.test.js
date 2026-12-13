import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import HistoryPages from "../web/history-pages.js";
import SessionAgent, { buildPromptBlocks } from "../web/session-agent.js";
import { applyCursorUpdate, applySessionRewound, rewindMessages } from "../web/session-state-projection.js";
import { SessionTranslator } from "../web/session-translator.js";
import { createAcpServerFixture } from "./acp-server-fixture.js";

const message = (id, content = id) => ({ id, role: /** @type {const} */ ("user"), content });
const snapshot = (messages, older) => ({ messages, older });
const ids = (history) => history.view().messages.map(({ id }) => id);

test("{§web-session-history} explicit pages preserve chronology and never mutate live input", () => {
    const history = new HistoryPages();
    const live = Object.freeze([Object.freeze(message("c")), Object.freeze(message("d"))]);
    history.snapshot(snapshot(live, "/older/b"));
    history.live(live);
    assert.deepEqual(history.view().gaps, [{ url: "/older/b", before: "c" }]);
    history.accept("/older/b", { final: true, messages: [message("b"), message("c", "old")], older: "/older/a" });
    history.accept("/older/a", { final: true, messages: [message("a"), message("b")], older: null });
    assert.deepEqual(ids(history), ["a", "b", "c", "d"]);
    assert.equal(history.view().messages[2].content, "c", "live content wins overlap at its original position");
    assert.deepEqual(history.view().gaps, []);
    assert.deepEqual(live, [message("c"), message("d")]);
    assert.deepEqual(history.mutable(), []);
});

test("{§web-session-history} reconnect exposes a gap without fetching or losing selected pages", () => {
    const history = new HistoryPages();
    history.snapshot(snapshot([message("c")], "/b"));
    history.live([message("c")]);
    history.accept("/b", { final: true, messages: [message("b")], older: "/a" });
    history.snapshot(snapshot([message("e")], "/d"));
    history.live([message("e")]);
    assert.deepEqual(ids(history), ["b", "e"]);
    assert.deepEqual(history.view().gaps, [{ url: "/a", before: "b" }, { url: "/d", before: "e" }]);
    history.accept("/d", { final: true, messages: [message("d")], older: "/c" });
    history.accept("/c", { final: true, messages: [message("c")], older: "/b" });
    assert.deepEqual(ids(history), ["b", "c", "d", "e"]);
    assert.deepEqual(history.view().gaps, [{ url: "/a", before: "b" }]);
});

test("{§web-session-history} late results update an archived call once, then survive its final refetch", () => {
    const history = new HistoryPages();
    const call = { id: "call-message", role: /** @type {const} */ ("assistant"), toolCalls: [{ toolCallId: "call", name: "read", rawInput: {} }] };
    const result = { id: "result", role: /** @type {const} */ ("tool"), toolCallId: "call", content: "live result" };
    history.snapshot(snapshot([message("new")], "/old"));
    history.live([message("new")]);
    history.accept("/old", { final: false, messages: [call], older: null });
    assert.deepEqual(history.mutable(), ["/old"]);
    history.live([message("new"), result]);
    assert.deepEqual(ids(history), ["call-message", "result", "new"]);
    history.snapshot(snapshot([message("new")], "/old"));
    history.live([message("new")]);
    assert.deepEqual(ids(history), ["call-message", "result", "new"], "a revalidation failure cannot erase an already observed result");
    history.accept("/old", { final: false, messages: [call], older: null });
    assert.deepEqual(ids(history), ["call-message", "result", "new"], "a read begun before the result does not erase it either");
    history.live([message("new"), result]);
    history.accept("/old", { final: true, messages: [call, { ...result, content: "snapshot result" }], older: null });
    assert.deepEqual(ids(history), ["call-message", "result", "new"]);
    assert.equal(history.view().messages[1].content, "live result");
    assert.deepEqual(history.mutable(), []);
    history.snapshot(snapshot([message("newer")], "/new"));
    history.live([message("newer")]);
    assert.deepEqual(ids(history), ["call-message", "result", "newer"]);
});

test("{§web-session-history} multiple late receipts preserve their supplied order beside an archived call", () => {
    const history = new HistoryPages();
    const call = { id: "calls", role: /** @type {const} */ ("assistant"), toolCalls: ["one", "two"].map((toolCallId) => ({ toolCallId, name: "read", rawInput: {} })) };
    const results = ["one", "two"].map((id) => ({ id: `result-${id}`, role: /** @type {const} */ ("tool"), toolCallId: id, content: id }));
    history.snapshot(snapshot([message("now")], "/old"));
    history.live([message("now")]);
    history.accept("/old", { final: false, messages: [call], older: null });
    history.live([message("now"), ...results]);
    assert.deepEqual(ids(history), ["calls", "result-one", "result-two", "now"]);
});

test("{§web-session-history} abandoned reads and invalid cursor cycles cannot change the view", () => {
    const history = new HistoryPages();
    history.snapshot(snapshot([message("new")], "/old"));
    history.live([message("new")]);
    history.snapshot(snapshot([message("newer")], "/later"));
    history.live([message("newer")]);
    assert.equal(history.accept("/old", { final: true, messages: [message("old")], older: null }), false);
    assert.deepEqual(ids(history), ["newer"]);
    assert.throws(() => history.accept("/later", { final: true, messages: [], older: "/later" }), /History page repeats its own cursor/u);
    assert.throws(() => history.snapshot(snapshot([], /** @type {any} */ (42))), /History boundary must be a URL or null/u);
    assert.throws(() => history.snapshot(/** @type {any} */ ({ messages: [] })), /History boundary must be a URL or null/u);
    assert.throws(() => history.live([message("duplicate"), message("duplicate")]), /duplicate message identities/u);
    assert.deepEqual(ids(history), ["newer"]);
});

test("{§web-session-history} a cyclic daemon page chain fails without accepting the page", () => {
    const history = new HistoryPages();
    history.snapshot(snapshot([message("latest")], "/b"));
    history.live([message("latest")]);
    history.accept("/b", { final: true, messages: [message("b")], older: "/a" });
    assert.throws(() => history.accept("/a", { final: true, messages: [message("a")], older: "/b" }), /History page cursors form a cycle/u);
    assert.deepEqual(ids(history), ["b", "latest"]);
});

test("{§web-session-conversation} {§web-session-history} ambient call tracking is isolated per session projection", () => {
    const sessionAAmbient = new Set();
    const afterAmbientCall = SessionTranslator.projectMessages([
        {
            sessionUpdate: "tool_call",
            toolCallId: "shared-call-1",
            name: "read",
            _meta: { plurnk: { coordinate: "shared-call-1", origin: "system", op: "read" } },
        },
    ], [], sessionAAmbient);
    assert.deepEqual(afterAmbientCall, []);
    assert.equal(sessionAAmbient.has("shared-call-1"), true);

    const sessionADischarge = SessionTranslator.projectMessages([
        {
            sessionUpdate: "tool_call_update",
            toolCallId: "shared-call-1",
            rawOutput: "ambient receipt",
            _meta: { plurnk: { coordinate: "obs:1", origin: "system", op: "read" } },
        },
    ], afterAmbientCall, sessionAAmbient);
    assert.deepEqual(sessionADischarge, [], "ambient call discharge stays suppressed within the originating session");

    const sessionBDischarge = SessionTranslator.projectMessages([
        {
            sessionUpdate: "tool_call_update",
            toolCallId: "shared-call-1",
            rawOutput: "model receipt",
            _meta: { plurnk: { coordinate: "obs:1", origin: "model", op: "read" } },
        },
    ]);
    assert.equal(sessionBDischarge.length, 1, "another session sharing toolCallId is unaffected by session A's ambient set");
    assert.equal(sessionBDischarge[0].id, "obs:1");
});

/**
 * @param {{
 *   capabilities?: Record<string, unknown>,
 *   onRequest: (input: Record<string, unknown>) => Promise<{ updates?: readonly Record<string, unknown>[], result?: Record<string, unknown>, closeStream?: boolean }> | { updates?: readonly Record<string, unknown>[], result?: Record<string, unknown>, closeStream?: boolean },
 * }} options
 */
async function startAcpTestServer({ capabilities = {}, onRequest }) {
    const fixture = createAcpServerFixture({ capabilities, serviceVersion: "6.0.0" });
    fixture.onAcp((rpc) => onRequest(rpc));
    const server = createServer((req, res) => fixture.handleHttp(req, res));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    return {
        url: `http://127.0.0.1:${port}/acp`,
        requests: fixture.requests,
        assertNoUnhandledError: fixture.assertNoUnhandledError,
        close: async () => {
            await fixture.close();
            await new Promise((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve(undefined));
            });
        },
    };
}

test("{§web-session-observer} {§web-session-reasoning} replay_complete transitions resume from historical replay to live thought and error Problem intake", async (t) => {
    const catalogProblem = {
        type: "https://plurnk.dev/problems/providers/catalog-unavailable",
        title: "Provider catalog unavailable",
        status: 503,
        detail: "Provider catalog probe failed.",
    };
    const transport = await startAcpTestServer({
        onRequest: (rpc) => {
            if (rpc.method === "session/resume") {
                return {
                    updates: [
                        {
                            sessionUpdate: "user_message_chunk",
                            messageId: "hist-user-1",
                            content: { type: "text", text: "Earlier prompt" },
                            _meta: { plurnk: { id: 1, coordinate: "1/1/1", loopId: 1, loopSeq: 1 } },
                        },
                        {
                            sessionUpdate: "agent_thought_chunk",
                            messageId: "hist-thought-1",
                            content: { type: "text", text: "Historical thought during replay" },
                            _meta: { plurnk: { sessionName: "session1", loopSeq: 1, turnSeq: 1 } },
                        },
                        {
                            sessionUpdate: "notice",
                            severity: "error",
                            title: "Historical error",
                            _meta: {
                                plurnk: {
                                    problem: {
                                        type: "https://plurnk.dev/problems/history/past-error",
                                        title: "Historical error",
                                        status: 500,
                                        detail: "Already settled in an earlier turn.",
                                    },
                                },
                            },
                        },
                        { sessionUpdate: "replay_complete" },
                        {
                            sessionUpdate: "agent_thought_chunk",
                            messageId: "live-thought-2",
                            content: { type: "text", text: "Live held thought after replay_complete" },
                            _meta: { plurnk: { sessionName: "session1", loopSeq: 2, turnSeq: 1 } },
                        },
                        {
                            sessionUpdate: "notice",
                            severity: "error",
                            title: catalogProblem.title,
                            description: catalogProblem.detail,
                            _meta: { plurnk: { problem: catalogProblem } },
                        },
                    ],
                    result: {
                        configOptions: [],
                        availableCommands: [],
                        _meta: {
                            plurnk: {
                                workspace: { id: 7, name: "alpha", projectRoot: null, projectLabel: null, preparation: [], activity: null },
                                history: { older: null },
                            },
                        },
                    },
                    closeStream: true,
                };
            }
            return { result: {} };
        },
    });
    t.after(() => transport.close());
    const observedThoughtUpdates = [];
    const liveThoughtChunks = [];
    const errors = [];
    const agent = new SessionAgent({
        url: transport.url,
        sessionId: "7#session1",
    });
    const outcome = await agent.resume({}, {
        onSessionUpdate({ update }) {
            if (update.sessionUpdate === "agent_thought_chunk") {
                observedThoughtUpdates.push(update.messageId);
            }
        },
        onThoughtChunk({ update }) {
            liveThoughtChunks.push(update.messageId);
        },
        onError(err) {
            errors.push(err);
        },
    });
    assert.deepEqual(observedThoughtUpdates, ["live-thought-2"], "historical thought before replay_complete stays suppressed while held live thought is delivered");
    assert.deepEqual(liveThoughtChunks, ["live-thought-2"], "held live thought after replay_complete fires onThoughtChunk after snapshot projection");
    assert.equal(agent.messages.some((m) => m.id === "hist-user-1"), true, "replayed user message remains in snapshot");
    assert.equal(agent.messages.some((m) => m.id === "live-thought-2"), true, "post-replay live thought survives snapshot assembly");
    assert.equal(outcome.stopReason, "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, catalogProblem.detail, "post-replay error Problem notice is recorded and surfaced");
    agent.close();
    transport.assertNoUnhandledError();

    // Fallback when a fixture omits replay_complete: settlement clears replay mode and historical error notice does not become a stream error.
    const fallbackTransport = await startAcpTestServer({
        onRequest: () => ({
            updates: [
                {
                    sessionUpdate: "user_message_chunk",
                    messageId: "fallback-user-1",
                    content: { type: "text", text: "Fixture without replay_complete" },
                    _meta: { plurnk: { id: 1, coordinate: "1/1/1", loopId: 1, loopSeq: 1 } },
                },
                {
                    sessionUpdate: "notice",
                    severity: "error",
                    title: "Historical error",
                    _meta: {
                        plurnk: {
                            problem: {
                                type: "https://plurnk.dev/problems/history/past-error",
                                title: "Historical error",
                                status: 500,
                                detail: "Past problem.",
                            },
                        },
                    },
                },
            ],
            result: {
                configOptions: [],
                availableCommands: [],
                _meta: {
                    plurnk: {
                        workspace: { id: 7, name: "alpha", projectRoot: null, projectLabel: null, preparation: [], activity: null },
                        history: { older: null },
                    },
                },
            },
            closeStream: true,
        }),
    });
    t.after(() => fallbackTransport.close());
    const fallbackErrors = [];
    const fallbackAgent = new SessionAgent({
        url: fallbackTransport.url,
        sessionId: "7#session1",
    });
    const fallbackOutcome = await fallbackAgent.resume({}, {
        onError(err) { fallbackErrors.push(err); },
    });
    assert.equal(fallbackOutcome.stopReason, "end_turn");
    assert.deepEqual(fallbackErrors, []);
    assert.equal(fallbackAgent.messages.length, 1);
    fallbackAgent.close();
    fallbackTransport.assertNoUnhandledError();
});

test("{§web-session-observer} {§web-session-input} {§web-session-conversation} ACP 2.7.0 skill capability, inline $skill prompt blocks, and skill chunk projection", async (t) => {
    const availableCommands = [
        { type: "skill", name: "triage", description: "Triage build failures" },
        { type: "skill", name: "release.audit", description: "Audit release" },
        { type: "command", name: "compact", description: "Non-skill command" },
    ];
    assert.deepEqual(
        buildPromptBlocks(
            "Check ($triage, $release.audit.) and keep $HOME/$100/$compact literal",
            availableCommands,
        ),
        [
            { type: "text", text: "Check (" },
            { type: "skill", name: "triage" },
            { type: "text", text: ", " },
            { type: "skill", name: "release.audit" },
            { type: "text", text: ".) and keep $HOME/$100/$compact literal" },
        ],
    );
    assert.deepEqual(buildPromptBlocks("$triage", availableCommands), [
        { type: "skill", name: "triage" },
    ]);

    const projected = SessionTranslator.projectMessages([
        {
            sessionUpdate: "user_message_chunk",
            messageId: "skill-msg-1",
            content: { type: "text", text: "Run " },
        },
        {
            sessionUpdate: "user_message_chunk",
            messageId: "skill-msg-1",
            content: { type: "skill", name: "triage" },
        },
        {
            sessionUpdate: "user_message_chunk",
            messageId: "skill-msg-1",
            content: { type: "text", text: " now" },
        },
    ]);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].content, "Run $triage now");

    for (const inlineSupported of [true, false]) {
        const transport = await startAcpTestServer({
            capabilities: inlineSupported
                ? { session: { prompt: { skill: { inline: {} } } } }
                : { session: { prompt: {} } },
            onRequest: (rpc) => {
                if (rpc.method === "session/prompt") {
                    const p = /** @type {{ messageId?: string }} */ (rpc.params);
                    return {
                        updates: [
                            {
                                sessionUpdate: "state_update",
                                state: "idle",
                                stopReason: "end_turn",
                                _meta: { plurnk: { terminal: { status: 200 } } },
                            },
                        ],
                        result: { messageId: p.messageId ?? "prompt-1", stopReason: "end_turn" },
                    };
                }
                return { result: {} };
            },
        });
        t.after(() => transport.close());
        const agent = new SessionAgent({
            url: transport.url,
            sessionId: "7#session1",
            state: { plurnk: { availableCommands } },
        });
        await agent.send({
            message: { id: "prompt-1", role: "user", content: "Apply $triage please" },
        });
        assert.equal(agent.promptSkillSupported, inlineSupported);
        const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
        const initReq = transport.requests.find((r) => r.method === "initialize");
        assert.deepEqual(initReq?.params, {
            protocolVersion: 2,
            info: { name: "@plurnk/plurnk-web", version: manifest.version },
            capabilities: { session: { commands: { skill: {} }, promptSuggestions: {}, rewind: {} } },
        });
        const promptReq = transport.requests.find((r) => r.method === "session/prompt");
        const promptParams = /** @type {{ prompt: unknown[] }} */ (promptReq?.params);
        assert.deepEqual(
            promptParams.prompt,
            inlineSupported
                ? [
                    { type: "text", text: "Apply " },
                    { type: "skill", name: "triage" },
                    { type: "text", text: " please" },
                ]
                : [{ type: "text", text: "Apply $triage please" }],
        );
        agent.close();
        transport.assertNoUnhandledError();
    }
});

test("{§web-session-conversation} unpublished inter-session inbox user_message_chunk reconciles by source when published", () => {
    const queued = SessionTranslator.projectMessages([
        {
            sessionUpdate: "user_message_chunk",
            messageId: "message://worker/1",
            content: { type: "text", text: "Worker fixture: held-worker." },
            _meta: {
                plurnk: {
                    loopId: 1,
                    lifecycle: "queued",
                    published: false,
                    source: "log:///1/1/1/work",
                },
            },
        },
    ], []);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.id, "message://worker/1");

    const published = SessionTranslator.projectMessages([
        {
            sessionUpdate: "user_message_chunk",
            messageId: "1/1/1",
            content: { type: "text", text: "Worker fixture: held-worker." },
            _meta: {
                plurnk: {
                    id: 42,
                    coordinate: "1/1/1",
                    op: "send",
                    origin: "_plurnk",
                    loopId: 1,
                    loopSeq: 1,
                    source: "log:///1/1/1/work",
                },
            },
        },
    ], queued);
    assert.equal(published.length, 1, "published Turn 1 entry upgrades the queued inbox entry instead of duplicating it");
    assert.equal(published[0]?.id, "1/1/1");
    assert.equal(published[0]?._meta?.plurnk?.op, "send");
    assert.equal(published[0]?._meta?.plurnk?.published, undefined);
});

test("{§web-session-observer} {§web-session-history} session_rewound truncates user prompts and 2-item tool-call pairs, cancels removed pending gates, and prunes invalidated cursors and history pages", async (t) => {
    // 1. Direct projection: 2-item tool-call pair (`call:<id>` + `<id>:result`) stays intact on `after` rewind,
    //    while subsequent user/tool/assistant items and invalidated cursors are pruned.
    const transcript = SessionTranslator.projectMessages([
        {
            sessionUpdate: "user_message_chunk",
            messageId: "u1",
            content: { type: "text", text: "First prompt" },
            _meta: { plurnk: { coordinate: "1/1/1", loopId: 1 } },
        },
        {
            sessionUpdate: "tool_call_update",
            toolCallId: "1/1/2",
            name: "read",
            status: "completed",
            rawInput: { path: "a.md" },
            rawOutput: { status: 200 },
            content: [{ type: "content", content: { type: "text", text: "alpha" } }],
            _meta: { plurnk: { coordinate: "1/1/2", op: "read", origin: "model", loopId: 1 } },
        },
        {
            sessionUpdate: "agent_message_chunk",
            messageId: "a1",
            content: { type: "text", text: "First reply" },
            _meta: { plurnk: { coordinate: "1/1/3", loopId: 1 } },
        },
        {
            sessionUpdate: "user_message_chunk",
            messageId: "u2",
            content: { type: "text", text: "Second prompt" },
            _meta: { plurnk: { coordinate: "2/1/1", loopId: 2 } },
        },
        {
            sessionUpdate: "tool_call_update",
            toolCallId: "2/1/2",
            name: "edit",
            status: "completed",
            rawInput: { path: "b.md" },
            rawOutput: { status: 200 },
            content: [{ type: "content", content: { type: "text", text: "beta" } }],
            _meta: { plurnk: { coordinate: "2/1/2", op: "edit", origin: "model", loopId: 2 } },
        },
    ], []);
    assert.deepEqual(
        transcript.map((m) => m.id),
        ["u1", "call:1/1/2", "1/1/2:result", "a1", "u2", "call:2/1/2", "2/1/2:result"],
    );

    let state = {};
    for (const cursor of [
        { cursorId: "before:1/1/1", anchor: { type: "user_message", messageId: "u1", position: "before" }, capabilities: { rewind: {} } },
        { cursorId: "after:1/1/2", anchor: { type: "tool_call", toolCallId: "1/1/2", position: "after" }, capabilities: { rewind: {} } },
        { cursorId: "after:1/1/3", anchor: { type: "agent_message", messageId: "a1", position: "after" }, capabilities: { rewind: {} } },
        { cursorId: "before:2/1/1", anchor: { type: "user_message", messageId: "u2", position: "before" }, capabilities: { rewind: {} } },
        { cursorId: "after:2/1/2", anchor: { type: "tool_call", toolCallId: "2/1/2", position: "after" }, capabilities: { rewind: {} } },
    ]) {
        state = applyCursorUpdate(state, cursor).state;
    }

    // Rewind to `after:1/1/2`: keeps `u1`, `call:1/1/2`, AND `1/1/2:result`, drops `a1`, `u2`, `2/1/2`,
    // and prunes `after:1/1/2` plus every later cursor while preserving `before:1/1/1`.
    const afterToolAnchor = /** @type {any} */ (state.cursors)["after:1/1/2"].anchor;
    const afterToolRewind = rewindMessages(transcript, "after:1/1/2", afterToolAnchor);
    assert.deepEqual(afterToolRewind.messages.map((m) => m.id), ["u1", "call:1/1/2", "1/1/2:result"]);
    const stateAfterTool = applySessionRewound(state, "after:1/1/2", afterToolRewind.messages, afterToolRewind.removed);
    assert.equal(stateAfterTool.changed, true);
    assert.deepEqual(Object.keys(/** @type {any} */ (stateAfterTool.state.cursors)), ["before:1/1/1"]);
    assert.equal(stateAfterTool.removedToolCallIds.has("2/1/2"), true);
    assert.equal(stateAfterTool.removedToolCallIds.has("1/1/2"), false);

    // Rewind to `before:1/1/1` (`user_message` `position: "before"`): removes `u1` and everything after it,
    // leaving zero messages and zero cursors.
    const beforeUserAnchor = /** @type {any} */ (stateAfterTool.state.cursors)["before:1/1/1"].anchor;
    const beforeUserRewind = rewindMessages(afterToolRewind.messages, "before:1/1/1", beforeUserAnchor);
    assert.deepEqual(beforeUserRewind.messages, []);
    const stateBeforeUser = applySessionRewound(
        stateAfterTool.state,
        "before:1/1/1",
        beforeUserRewind.messages,
        beforeUserRewind.removed,
    );
    assert.deepEqual(/** @type {any} */ (stateBeforeUser.state.cursors), {});

    // Coordinate-tuple fallback when cursorId was not in loaded `state.cursors`.
    const coordFallback = rewindMessages(transcript, "before:2/1/1", undefined);
    assert.deepEqual(coordFallback.messages.map((m) => m.id), ["u1", "call:1/1/2", "1/1/2:result", "a1"]);

    // HistoryPages.rewind truncates across loaded older pages and drops completely rewound newer pages.
    const pages = new HistoryPages();
    pages.snapshot({ messages: transcript.slice(3), older: "/older/loop1" });
    pages.accept("/older/loop1", { final: true, messages: transcript.slice(0, 3), older: null });
    assert.deepEqual(ids(pages), ["u1", "call:1/1/2", "1/1/2:result", "a1", "u2", "call:2/1/2", "2/1/2:result"]);
    pages.rewind("after:1/1/2", { type: "tool_call", toolCallId: "1/1/2", position: "after" });
    pages.live([]);
    assert.deepEqual(ids(pages), ["u1", "call:1/1/2", "1/1/2:result"]);
    assert.deepEqual(pages.view().gaps, []);

    // 2. End-to-end SessionAgent live `session_rewound` cancels pending gates for removed tool calls and notifies subscribers.
    const acp = createAcpServerFixture();
    const server = createServer((req, res) => acp.handleHttp(req, res));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
    const acpEndpoint = `http://127.0.0.1:${port}/acp`;
    t.after(async () => {
        await acp.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve(undefined)));
    });

    acp.onAcp((msg) => {
        if (msg.method === "session/resume") {
            const pushTimer = setTimeout(() => {
                acp.pushFrame({
                    jsonrpc: "2.0",
                    id: "perm-1",
                    method: "session/request_permission",
                    params: {
                        sessionId: "7#session1",
                        title: "edit x.ts",
                        subject: {
                            type: "tool_call",
                            toolCall: { toolCallId: "1/2/1", title: "edit x.ts" },
                        },
                        options: [{ optionId: "allow_once", name: "Accept", kind: "allow_once" }],
                        _meta: {
                            plurnk: {
                                proposal: {
                                    logEntryId: 55,
                                    sessionId: 9,
                                    session: "session1",
                                    loopId: 1,
                                    turnId: 2,
                                    coordinate: "1/2/1",
                                    op: "edit",
                                    target: { raw: "x.ts" },
                                    body: "new",
                                    attrs: {},
                                    owner: "session1",
                                    disposition: "pending",
                                },
                            },
                        },
                    },
                });
            }, 15);
            void pushTimer;
            return {
                updates: [
                    {
                        sessionUpdate: "user_message_chunk",
                        messageId: "u1",
                        content: { type: "text", text: "Hello" },
                        _meta: { plurnk: { coordinate: "1/1/1", loopId: 1 } },
                    },
                    {
                        sessionUpdate: "cursor_update",
                        cursorId: "before:1/1/1",
                        anchor: { type: "user_message", messageId: "u1", position: "before" },
                        capabilities: { rewind: {} },
                    },
                    {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "1/1/2",
                        name: "read",
                        status: "completed",
                        rawOutput: { status: 200 },
                        content: [{ type: "content", content: { type: "text", text: "ok" } }],
                        _meta: { plurnk: { coordinate: "1/1/2", op: "read", origin: "model", loopId: 1 } },
                    },
                    {
                        sessionUpdate: "cursor_update",
                        cursorId: "after:1/1/2",
                        anchor: { type: "tool_call", toolCallId: "1/1/2", position: "after" },
                        capabilities: { rewind: {} },
                    },
                    {
                        sessionUpdate: "tool_call",
                        toolCallId: "1/2/1",
                        name: "edit",
                        status: "pending",
                        rawInput: { path: "x.ts" },
                        _meta: { plurnk: { coordinate: "1/2/1", op: "edit", origin: "model", loopId: 1 } },
                    },
                    { sessionUpdate: "replay_complete" },
                ],
                result: {
                    configOptions: [],
                    availableCommands: [],
                    _meta: {
                        plurnk: {
                            history: { older: null, hasMore: false, beforeLoopSeq: null },
                            status: { id: 9, name: "session1", lifecycle: "parked", inbox: [], descendants: [] },
                        },
                    },
                },
            };
        }
        return { result: {} };
    });

    const agent = new SessionAgent({ url: acpEndpoint, sessionId: "7#session1" });
    /** @type {string[][]} */
    const seenMessageSnapshots = [];
    const interrupted = await agent.resume({}, {
        onMessagesChanged: ({ messages }) => {
            seenMessageSnapshots.push(messages.map((m) => m.id));
        },
    });
    assert.equal(interrupted.stopReason, "interrupt");
    assert.equal(agent.pendingGates.length, 1);
    assert.deepEqual(agent.messages.map((m) => m.id), ["u1", "call:1/1/2", "1/1/2:result", "call:1/2/1"]);

    // Hold the interrupted session while the daemon emits `session_rewound` to `after:1/1/2`.
    const heldPromise = agent.resume(
        { gates: agent.pendingGates.map((g) => g.id) },
        {
            onMessagesChanged: ({ messages }) => {
                seenMessageSnapshots.push(messages.map((m) => m.id));
            },
        },
    );
    setTimeout(() => {
        acp.push({ sessionUpdate: "session_rewound", cursorId: "after:1/1/2" }, "7#session1");
    }, 20);

    const afterRewind = await heldPromise;
    assert.equal(afterRewind.stopReason, "end_turn");
    assert.equal(agent.pendingGates.length, 0, "pending gate for removed tool call 1/2/1 is cancelled");
    assert.deepEqual(agent.messages.map((m) => m.id), ["u1", "call:1/1/2", "1/1/2:result"]);
    assert.deepEqual(Object.keys(/** @type {any} */ (agent.state.cursors)), ["before:1/1/1"]);
    assert.deepEqual(seenMessageSnapshots.at(-1), ["u1", "call:1/1/2", "1/1/2:result"]);
    agent.close();
});
