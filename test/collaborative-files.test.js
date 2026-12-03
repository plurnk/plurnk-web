import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import createModule from "../src/module.js";
import { privateHeaders } from "../src/http.js";
import browserDiagnostics, { httpFailure } from "./browser-diagnostics.js";
import { engines } from "./engines.js";

/** @param {Buffer} bytes */
function sha256Hex(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

/** @param {string} relPath */
function guessMime(relPath) {
    if (relPath.endsWith(".md")) return "text/markdown";
    if (relPath.endsWith(".png")) return "image/png";
    if (relPath.endsWith(".json")) return "application/json";
    return "text/plain";
}

function sessionMeta(lifecycle = "idle") {
    return {
        workspace: { id: 1, name: "collab", projectRoot: "/srv/collab", projectLabel: "~/collab", preparation: [], activity: null },
        status: {
            lifecycle,
            model: { alias: "local", provider: "fixture", model: "small", effort: "low", effortSource: "default" },
            loopId: null,
            packetCount: 0,
            waitUntil: null,
            descendants: [],
            inbox: [],
            claimedAt: null,
            terminatedAt: null,
            spend: {
                requests: 0,
                usage: { inputTokens: 0, outputTokens: 0 },
                knownUsage: { inputTokens: 0, outputTokens: 0 },
                costUsd: "0",
                knownCostUsd: "0",
            },
        },
        budget: { contextTokens: null, contextCapacity: null, curationWeight: null, curationBudget: null },
        history: { older: null },
    };
}

/**
 * Boot the real built `@plurnk/plurnk-web` module paired with a stateful in-memory mock daemon
 * implementing `workspace.files.*`, streaming `GET/HEAD/PUT /acp/:workspaceId/files`, and Watch SSE `/notifications`.
 */
async function startCollaborativeFixture() {
    const webModule = createModule();
    /** @type {((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void> | void) | null} */
    let webHandler = null;
    await webModule.start(/** @type {any} */ ({
        registerHttpRoute(_path, handler) {
            webHandler = handler;
        },
    }));
    if (webHandler === null) throw new Error("Web module did not register an HTTP route.");
    const serveWeb = webHandler;

    let clock = 1_700_000_000_000;
    let notifSeq = 0;
    let connSeq = 0;
    let failNextUploadWith507 = false;
    /** @type {{ notifyStarted: () => void, gate: Promise<void> } | null} */
    let heldWrite = null;

    /** @type {Map<string, { bytes: Buffer, mimetype: string, editable: boolean, writable: boolean, origin: "git" | "members" | "create", mtimeMs: number, hash: string, fingerprint: string }>} */
    const files = new Map();
    /** @type {Array<{ alias: string, origin: string, state: string, definition: Record<string, unknown> }>} */
    let memberRules = [
        { alias: "docs/**", origin: "workspace", state: "active", definition: { pattern: "docs/**" } },
    ];

    /** @type {Map<string, { res: import("node:http").ServerResponse | null, queue: string[], closed: boolean }>} */
    const acpStreams = new Map();
    /** @type {Set<import("node:http").ServerResponse>} */
    const notificationStreams = new Set();

    const getAcpStream = (/** @type {string} */ key) => {
        let entry = acpStreams.get(key);
        if (!entry) {
            entry = { res: null, queue: [], closed: false };
            acpStreams.set(key, entry);
        }
        return entry;
    };

    const writeAcpSse = (/** @type {string} */ key, /** @type {string} */ chunk) => {
        const entry = getAcpStream(key);
        if (entry.res && !entry.res.writableEnded) entry.res.write(chunk);
        else entry.queue.push(chunk);
    };

    /** @param {string[]} paths @param {"client" | "model" | "external"} source @param {"create" | "write" | "move" | "delete" | "untrack"} event */
    const emitFileChanged = (paths, source, event) => {
        const envelope = {
            id: ++notifSeq,
            timestamp: new Date().toISOString(),
            event: "workspace/file-changed",
            workspaceId: 1,
            data: { workspaceId: 1, paths, source, event },
        };
        const chunk = `id: ${envelope.id}\nevent: workspace/file-changed\ndata: ${JSON.stringify(envelope)}\n\n`;
        for (const res of notificationStreams) {
            if (!res.writableEnded) res.write(chunk);
        }
    };

    /** @param {string} relPath @param {string | Buffer} content @param {{ mimetype?: string, editable?: boolean, writable?: boolean, origin?: "git" | "members" | "create" }} [opts] */
    const putFile = (relPath, content, opts = {}) => {
        const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
        const mimetype = opts.mimetype ?? guessMime(relPath);
        const editable = opts.editable ?? !mimetype.startsWith("image/");
        const writable = opts.writable ?? true;
        const origin = opts.origin ?? "members";
        clock += 1000;
        const hash = sha256Hex(bytes);
        const fingerprint = `${bytes.length}:${clock}`;
        const entry = { bytes, mimetype, editable, writable, origin, mtimeMs: clock, hash, fingerprint };
        files.set(relPath, entry);
        return entry;
    };

    /** @param {string} relPath @param {{ bytes: Buffer, mimetype: string, editable: boolean, writable: boolean, origin: "git" | "members" | "create", mtimeMs: number, hash: string, fingerprint: string }} entry */
    const summarize = (relPath, entry) => ({
        path: relPath,
        sizeBytes: entry.bytes.length,
        mimetype: entry.mimetype,
        editable: entry.editable,
        writable: entry.writable,
        origin: entry.origin,
        mtimeMs: entry.mtimeMs,
        revision: { hash: entry.hash, fingerprint: entry.fingerprint },
    });

    const resetFiles = () => {
        files.clear();
        failNextUploadWith507 = false;
        memberRules = [
            { alias: "docs/**", origin: "workspace", state: "active", definition: { pattern: "docs/**" } },
        ];
        putFile("docs/bylaws.md", [
            "# Association Bylaws",
            "",
            "Article 1: Meetings are held quarterly.",
            "",
            "Article 2: Quorum requires **five** members.",
            "",
        ].join("\n"), { origin: "git" });
        putFile("README.md", "# Collab Workspace\n\nWelcome.\n", { origin: "git" });
        putFile("assets/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
            mimetype: "image/png",
            editable: false,
            writable: true,
            origin: "members",
        });
    };
    resetFiles();

    const workspaces = [
        { id: 1, name: "collab", projectRoot: "/srv/collab", projectLabel: "~/collab", archivedAt: null },
        { id: 2, name: "folderless", projectRoot: null, projectLabel: null, archivedAt: null },
    ];

    /** @param {number} status @param {string} detail @param {string} recovery @param {Record<string, unknown>} [extra] */
    const rpcProblem = (status, detail, recovery = "", extra = {}) => ({
        error: {
            code: -32000,
            message: detail,
            data: {
                type: `https://problems.plurnk.xyz/http/${status}`,
                title: status === 412 ? "Precondition Failed" : status === 404 ? "Not Found" : "Error",
                status,
                detail,
                ...(recovery ? { recovery } : {}),
                ...extra,
            },
        },
    });

    /** @param {Record<string, any>} input */
    let sessionTitle = "Bylaws review";
    let failNextArchiveWith409 = false;
    const dispatchAcp = (input) => {
        if (input.method === "session/set_title") {
            const nextTitle = String(input.params?.title ?? "").trim();
            if (nextTitle) sessionTitle = nextTitle;
            return { result: { title: sessionTitle } };
        }
        if (input.method === "session/archive") {
            if (failNextArchiveWith409) {
                failNextArchiveWith409 = false;
                return rpcProblem(409, "Session has active work.", "Stop the running loop before archiving.");
            }
            return { result: {} };
        }
        if (input.method === "providers/list") {
            return {
                result: {
                    providers: [
                        { providerId: "local", supported: ["fixture"], required: false, _meta: { plurnk: { alias: "local", provider: "fixture", model: "small", effort: "low", effortSource: "default", active: true } } },
                    ],
                },
            };
        }
        if (input.method === "session/options") {
            return {
                result: {
                    configOptions: [],
                    availableCommands: [],
                    _meta: { plurnk: { status: { model: null } } },
                },
            };
        }
        if (input.method === "session/list") {
            return {
                result: {
                    sessions: [
                        {
                            sessionId: "1#session1",
                            cwd: "/srv/collab",
                            title: sessionTitle,
                            _meta: {
                                plurnk: {
                                    id: 10,
                                    name: "session1",
                                    origin: "model",
                                    kind: "root",
                                    lifecycle: "idle",
                                    title: sessionTitle,
                                    archived: false,
                                    parentSessionId: null,
                                    gates: 0,
                                    reply: null,
                                },
                            },
                        },
                    ],
                },
            };
        }
        if (input.method !== "_plurnk/action") {
            return { result: {} };
        }
        const { kind, params = {} } = input.params ?? {};
        const wsId = typeof input.params?.workspaceId === "number"
            ? input.params.workspaceId
            : typeof params.workspaceId === "number"
                ? params.workspaceId
                : 1;
        switch (kind) {
            case "workspace.list":
                return { result: { workspaces } };
            case "workspace.sessions":
                return {
                    result: {
                        sessions: [
                            { id: 10, name: "session1", origin: "model", kind: "root", lifecycle: "idle", title: sessionTitle, archivedAt: null },
                        ],
                    },
                };
            case "session.loops":
                return { result: { loops: [] } };
            case "storage.status":
                return {
                    result: {
                        state: "ok",
                        scope: "auto",
                        quotaBytes: 100 * 1024 * 1024,
                        pressureThreshold: 0.8,
                        headroomBytes: 10 * 1024 * 1024,
                        usedBytes: 12 * 1024 * 1024,
                        percent: 12,
                        reclaimableBytes: 0,
                        breakdown: { filesBytes: 4 * 1024 * 1024, extendedBytes: 2 * 1024 * 1024, sessionsBytes: 2 * 1024 * 1024, otherBytes: 4 * 1024 * 1024 },
                        workspaces: [],
                        largest: [],
                        measuredAt: "2026-12-02T00:00:00Z",
                    },
                };
            case "config.list":
                return { result: { entries: [] } };
            case "models.list":
                return { result: { items: [], offset: 0, total: 0, providers: ["fixture"] } };
            case "models.providers":
                return { result: { providers: [] } };
            case "workspace.members.list":
                return {
                    result: {
                        family: "members",
                        definitions: memberRules,
                        offset: 0,
                        total: memberRules.length,
                    },
                };
            case "workspace.files.list": {
                if (wsId === 2) {
                    return { result: { projectRootKind: "headless", items: [], offset: 0, total: 0 } };
                }
                const items = [...files.entries()]
                    .toSorted(([a], [b]) => a.localeCompare(b))
                    .map(([relPath, entry]) => summarize(relPath, entry));
                return { result: { projectRootKind: "project", items, offset: 0, total: items.length } };
            }
            case "workspace.files.read": {
                const relPath = String(params.path ?? "");
                const entry = files.get(relPath);
                if (!entry) return rpcProblem(404, `File '${relPath}' not found.`);
                return {
                    result: {
                        ...summarize(relPath, entry),
                        content: entry.bytes.toString("utf8"),
                    },
                };
            }
            case "workspace.files.write": {
                const relPath = String(params.path ?? "");
                const content = String(params.content ?? "");
                const existing = files.get(relPath);
                if (params.createOnly === true && existing) {
                    return rpcProblem(412, `File '${relPath}' already exists.`, "Choose a different filename.", {
                        currentRevision: { hash: existing.hash, fingerprint: existing.fingerprint },
                    });
                }
                if (params.expectedRevision && existing) {
                    const expectedHash = params.expectedRevision.hash;
                    if (typeof expectedHash === "string" && expectedHash !== existing.hash) {
                        return rpcProblem(412, `Revision conflict on '${relPath}'.`, "Reload and merge latest changes.", {
                            currentRevision: { hash: existing.hash, fingerprint: existing.fingerprint },
                        });
                    }
                }
                const event = existing ? "write" : "create";
                const updated = putFile(relPath, content, { origin: existing?.origin ?? "create" });
                emitFileChanged([relPath], "client", event);
                return { result: summarize(relPath, updated) };
            }
            case "workspace.files.move": {
                const from = String(params.from ?? "");
                const to = String(params.to ?? "");
                const existing = files.get(from);
                if (!existing) return rpcProblem(404, `File '${from}' not found.`);
                if (files.has(to)) return rpcProblem(412, `Destination '${to}' already exists.`);
                files.delete(from);
                const moved = putFile(to, existing.bytes, {
                    mimetype: guessMime(to),
                    editable: !guessMime(to).startsWith("image/"),
                    writable: existing.writable,
                    origin: existing.origin,
                });
                emitFileChanged([from, to], "client", "move");
                return { result: summarize(to, moved) };
            }
            case "workspace.files.delete": {
                const relPath = String(params.path ?? "");
                const existing = files.get(relPath);
                if (!existing) return rpcProblem(404, `File '${relPath}' not found.`);
                files.delete(relPath);
                emitFileChanged([relPath], "client", "delete");
                return { result: { path: relPath, reclaimedBytes: existing.bytes.length } };
            }
            case "workspace.files.untrack": {
                const relPath = String(params.path ?? "");
                if (!files.has(relPath)) return rpcProblem(404, `File '${relPath}' not found.`);
                files.delete(relPath);
                memberRules = [
                    ...memberRules,
                    { alias: `!${relPath}`, origin: "workspace", state: "active", definition: { pattern: `!${relPath}` } },
                ];
                emitFileChanged([relPath], "client", "untrack");
                return { result: { path: relPath, mode: "excluded" } };
            }
            default:
                return { result: {} };
        }
    };

    const server = createServer(async (req, res) => {
        req.on("error", () => {});
        res.on("error", () => {});
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = parsed.pathname;

        if (pathname === "/notifications" && req.method === "GET") {
            res.writeHead(200, {
                ...privateHeaders,
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                "connection": "keep-alive",
            });
            res.flushHeaders();
            res.write(":\n\n");
            notificationStreams.add(res);
            req.on("close", () => { notificationStreams.delete(res); });
            return;
        }

        const fileMatch = /^\/acp\/(\d+)\/files$/u.exec(pathname);
        if (fileMatch) {
            const relPath = (parsed.searchParams.get("path") ?? "").trim();
            if (req.method === "GET" || req.method === "HEAD") {
                const entry = files.get(relPath);
                if (!entry) {
                    res.writeHead(404, { ...privateHeaders, "content-type": "application/problem+json" });
                    res.end(JSON.stringify({ status: 404, detail: `File '${relPath}' not found.` }));
                    return;
                }
                const filename = relPath.split("/").pop() || "file";
                const headers = {
                    ...privateHeaders,
                    "content-type": entry.mimetype,
                    "etag": `"${entry.hash}"`,
                    "x-content-type-options": "nosniff",
                    "cache-control": "no-store",
                    ...(parsed.searchParams.get("download") === "1"
                        ? { "content-disposition": `attachment; filename="${filename}"` }
                        : {}),
                };
                res.writeHead(200, headers);
                if (req.method === "HEAD") res.end();
                else res.end(entry.bytes);
                return;
            }
            if (req.method === "PUT") {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                const body = Buffer.concat(chunks);
                if (failNextUploadWith507) {
                    failNextUploadWith507 = false;
                    res.writeHead(507, { ...privateHeaders, "content-type": "application/problem+json" });
                    res.end(JSON.stringify({
                        type: "https://problems.plurnk.xyz/storage/quota-exceeded",
                        title: "Insufficient Storage",
                        status: 507,
                        detail: "Storage quota exceeded while uploading file.",
                        recovery: "Delete unused files or free workspace storage before retrying.",
                    }));
                    return;
                }
                if (req.headers["if-none-match"] === "*" && files.has(relPath)) {
                    res.writeHead(412, { ...privateHeaders, "content-type": "application/problem+json" });
                    res.end(JSON.stringify({
                        status: 412,
                        detail: `File '${relPath}' already exists.`,
                        recovery: "Rename the file or delete the existing copy first.",
                    }));
                    return;
                }
                const contentType = typeof req.headers["content-type"] === "string"
                    ? req.headers["content-type"].split(";", 1)[0].trim()
                    : guessMime(relPath);
                const created = putFile(relPath, body, { mimetype: contentType || guessMime(relPath), origin: "create" });
                emitFileChanged([relPath], "client", "create");
                res.writeHead(201, {
                    ...privateHeaders,
                    "content-type": "application/json",
                    "etag": `"${created.hash}"`,
                });
                res.end(JSON.stringify(summarize(relPath, created)));
                return;
            }
        }

        if (pathname === "/acp") {
            if (req.method === "GET") {
                const connId = String(req.headers["acp-connection-id"] ?? "");
                const sessionId = String(req.headers["acp-session-id"] ?? "");
                const key = `${connId}:${sessionId}`;
                res.writeHead(200, {
                    ...privateHeaders,
                    "content-type": "text/event-stream",
                    "cache-control": "no-cache",
                    "connection": "keep-alive",
                });
                res.flushHeaders();
                res.write(":\n\n");
                const entry = getAcpStream(key);
                entry.res = res;
                for (const chunk of entry.queue.splice(0)) res.write(chunk);
                if (entry.closed) res.end();
                req.on("close", () => { if (entry.res === res) entry.res = null; });
                return;
            }
            if (req.method === "DELETE") {
                const connId = String(req.headers["acp-connection-id"] ?? "");
                for (const [key, entry] of acpStreams) {
                    if (key.startsWith(`${connId}:`)) {
                        acpStreams.delete(key);
                        entry.closed = true;
                        if (entry.res && !entry.res.writableEnded) entry.res.end();
                    }
                }
                res.writeHead(202, privateHeaders);
                res.end();
                return;
            }
            if (req.method === "POST") {
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                if (input.method === "initialize") {
                    const connId = `conn-${++connSeq}`;
                    res.writeHead(200, {
                        ...privateHeaders,
                        "content-type": "application/json",
                        "acp-connection-id": connId,
                    });
                    res.end(JSON.stringify({
                        jsonrpc: "2.0",
                        id: input.id,
                        result: {
                            protocolVersion: 2,
                            capabilities: {},
                            info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
                        },
                    }));
                    return;
                }
                const connId = String(req.headers["acp-connection-id"] ?? "");
                const headerSessionId = String(req.headers["acp-session-id"] ?? "");
                const sessionId = headerSessionId || String(input.params?.sessionId ?? "");
                const candidateKey = `${connId}:${sessionId}`;
                const key = headerSessionId === "" && acpStreams.has(`${connId}:`) && !acpStreams.has(candidateKey)
                    ? `${connId}:`
                    : candidateKey;
                res.writeHead(202, privateHeaders);
                res.end();
                if (input.method === undefined) return;
                if (input.method === "_plurnk/action" && input.params?.kind === "workspace.files.write" && heldWrite !== null) {
                    const currentHold = heldWrite;
                    heldWrite = null;
                    currentHold.notifyStarted();
                    await currentHold.gate;
                }
                const outcome = dispatchAcp(input);
                const frame = outcome.error
                    ? { jsonrpc: "2.0", id: input.id, error: outcome.error }
                    : { jsonrpc: "2.0", id: input.id, result: outcome.result ?? {} };
                writeAcpSse(key, `data: ${JSON.stringify(frame)}\n\n`);
                return;
            }
        }

        await serveWeb(req, res);
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
    return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        resetFiles,
        setFailNextUpload507(/** @type {boolean} */ value) { failNextUploadWith507 = value; },
        holdNextWrite() {
            /** @type {() => void} */
            let notifyStarted = () => {};
            /** @type {() => void} */
            let release = () => {};
            const started = new Promise((resolve) => { notifyStarted = /** @type {() => void} */ (resolve); });
            const gate = new Promise((resolve) => { release = /** @type {() => void} */ (resolve); });
            heldWrite = { notifyStarted, gate };
            return { started, release };
        },
        setFailNextArchive409(/** @type {boolean} */ value) { failNextArchiveWith409 = value; },
        /** Mutate server file directly (simulating model or out-of-band edit). */
        mutateFile(/** @type {string} */ relPath, /** @type {string} */ content, /** @type {"model" | "external" | "client"} */ source, /** @type {boolean} */ broadcast = true) {
            const updated = putFile(relPath, content);
            if (broadcast) emitFileChanged([relPath], source, "write");
            return updated;
        },
        readFileText(/** @type {string} */ relPath) {
            return files.get(relPath)?.bytes.toString("utf8") ?? null;
        },
        async close() {
            for (const entry of acpStreams.values()) {
                if (entry.res && !entry.res.writableEnded) entry.res.end();
            }
            acpStreams.clear();
            for (const res of notificationStreams) {
                if (!res.writableEnded) res.end();
            }
            notificationStreams.clear();
            await webModule.close?.();
            await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        },
    };
}

/**
 * Install a Playwright WebSocket mock for `/acp` that tracks exact connection count and serves a connected session
 * containing a clickable deep link to `docs/bylaws.md`.
 * @param {import("playwright").Page} page
 */
async function installMockSessionWebSocket(page) {
    let connectCount = 0;
    await page.routeWebSocket("**/acp*", (ws) => {
        connectCount += 1;
        ws.onMessage((raw) => {
            let msg;
            try {
                msg = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (msg.method === "initialize") {
                ws.send(JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                        protocolVersion: 2,
                        capabilities: {},
                        info: { name: "@plurnk/plurnk-service", version: "1.0.0" },
                    },
                }));
                return;
            }
            if (msg.method === "session/resume") {
                ws.send(JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                        sessionId: msg.params?.sessionId ?? "1#session1",
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            messageId: "bylaws-intro",
                            content: {
                                type: "text",
                                text: "Plurnk drafted the bylaws. Open [docs/bylaws.md](/~/collab?pane=members&file=docs%2Fbylaws.md#session1) to revise together.",
                            },
                            _meta: { plurnk: { id: 1, coordinate: "1/1/1" } },
                        },
                    },
                }));
                ws.send(JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                        configOptions: [],
                        availableCommands: [],
                        _meta: { plurnk: sessionMeta("idle") },
                    },
                }));
                return;
            }
            if (msg.id !== undefined) {
                ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
            }
        });
    });
    return {
        get connectCount() { return connectCount; },
    };
}

test("{§web-workspace-files} {§web-companion-pane} collaborative project files, 3-way merge, and dockable companion pane across engines", { timeout: 120_000 }, async (t) => {
    const fixture = await startCollaborativeFixture();
    try {
        for (const engine of engines) {
            await t.test(engine.name(), async (t) => {
                const browser = await engine.launch();
                try {
                    await t.test("{§web-workspace-files} folderless workspaces present an honest empty state without exposing Extended Storage", async () => {
                        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        try {
                            await page.goto(`${fixture.baseUrl}/settings/members?workspace=folderless`);
                            const headlessNotice = page.locator("[data-files-headless]");
                            await headlessNotice.waitFor({ state: "visible" });
                            assert.match(await headlessNotice.textContent() ?? "", /This workspace has no project folder/u);
                            assert.equal(await page.locator("[data-files-browser]").isVisible(), false);
                            assert.equal(await page.locator("[data-files-editor-view]").isVisible(), false);
                            assert.equal(await page.locator("details[data-members-rules]").isVisible(), false);
                            assert.doesNotMatch(await page.locator('[data-settings-panel="members"]').textContent() ?? "", /workspace:\/\/|session:\/\//u);
                            checkBrowser();
                        } finally {
                            await context.close();
                        }
                    });

                    await t.test("{§web-workspace-files} rooted Files browser starts collapsed at top level and supports per-folder upload/new, filter, 507 handling, move, untrack, delete confirmation, and button-styled download", async () => {
                        fixture.resetFiles();
                        const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        try {
                            await page.goto(`${fixture.baseUrl}/settings/members?workspace=collab`);
                            await page.locator('[data-files-tree] li[data-file-row][data-file-path="README.md"]').waitFor({ state: "visible" });

                            // Directories start collapsed at top level (like Turn 0); expanding reveals children.
                            const docsDir = page.locator('details[data-files-dir][data-dir-path="docs"]');
                            const assetsDir = page.locator('details[data-files-dir][data-dir-path="assets"]');
                            assert.equal(await docsDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false, "top-level folders start collapsed");
                            assert.equal(await assetsDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), false);

                            await assetsDir.locator("> summary").click();
                            const binaryRow = page.locator('li[data-file-row][data-file-path="assets/logo.png"]');
                            await binaryRow.waitFor({ state: "visible" });
                            // Non-editable binary file renders static name (no open button) while retaining button-styled Download.
                            assert.equal(await binaryRow.locator("button[data-file-open]").isVisible(), false);
                            assert.equal(await binaryRow.locator("[data-file-static-name]").isVisible(), true);
                            const downloadLink = binaryRow.locator("a[data-file-download]");
                            const downloadHref = await downloadLink.getAttribute("href");
                            assert.ok(downloadHref?.includes("/acp/1/files?path=assets%2Flogo.png&download=1"), `Unexpected download href: ${downloadHref}`);
                            const downloadBorder = await downloadLink.evaluate((el) => getComputedStyle(el).borderTopWidth);
                            assert.notEqual(downloadBorder, "0px", "Download anchor renders with uniform button border");
                            assert.equal((await binaryRow.locator("button[data-file-untrack]").textContent())?.trim(), "Untrack");

                            // Contextual per-folder Upload uploads directly into docs/ and auto-expands docs/.
                            await docsDir.locator('button[data-dir-upload="docs"]').click();
                            await page.locator("input[data-files-upload-input]").setInputFiles({
                                name: "agenda.txt",
                                mimeType: "text/plain",
                                buffer: Buffer.from("Agenda\n", "utf8"),
                            });
                            await page.locator('li[data-file-row][data-file-path="docs/agenda.txt"]').waitFor({ state: "visible" });
                            assert.equal(fixture.readFileText("docs/agenda.txt"), "Agenda\n");
                            assert.equal(await assetsDir.evaluate((el) => /** @type {HTMLDetailsElement} */ (el).open), true, "previously expanded folder stays open across refresh");

                            // Flat path search filter finds nested files across all depths.
                            await page.locator("input[data-files-filter]").fill("bylaws");
                            assert.equal(await page.locator("li[data-file-row]").count(), 1);
                            assert.equal(await page.locator('li[data-file-row][data-file-path="docs/bylaws.md"]').count(), 1);
                            await page.locator("input[data-files-filter]").fill("");

                            // Root HTTP PUT Upload (success + 507 quota error inline)
                            await page.locator("input[data-files-upload-input]").setInputFiles({
                                name: "notes.txt",
                                mimeType: "text/plain",
                                buffer: Buffer.from("Meeting notes\n", "utf8"),
                            });
                            await page.locator('li[data-file-row][data-file-path="notes.txt"]').waitFor({ state: "visible" });
                            assert.equal(fixture.readFileText("notes.txt"), "Meeting notes\n");

                            fixture.setFailNextUpload507(true);
                            await page.locator("input[data-files-upload-input]").setInputFiles({
                                name: "huge.txt",
                                mimeType: "text/plain",
                                buffer: Buffer.from("Over quota\n", "utf8"),
                            });
                            await page.waitForFunction(() =>
                                (document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? "").includes("Storage quota exceeded"),
                            );
                            checkBrowser([httpFailure("/acp/1/files", 507)]);

                            // Move / Rename
                            await page.locator('li[data-file-row][data-file-path="notes.txt"] button[data-file-move]').click();
                            const moveForm = page.locator("form[data-files-move-form]");
                            await moveForm.waitFor({ state: "visible" });
                            await moveForm.locator('input[name="to"]').fill("docs/notes-renamed.txt");
                            await moveForm.locator('button[type="submit"]').click();
                            await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"]').waitFor({ state: "visible" });

                            // Untrack removes from list while noting file kept on disk & updating rules count
                            await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"] button[data-file-untrack]').click();
                            await page.locator('li[data-file-row][data-file-path="docs/notes-renamed.txt"]').waitFor({ state: "detached" });
                            await page.waitForFunction(() =>
                                /kept on disk/u.test(document.querySelector('[data-text="ws-settings-message"]')?.textContent ?? ""),
                            );

                            // Contextual per-folder New file prefills folder prefix, opens editor -> save -> back to files
                            await docsDir.locator('button[data-dir-new="docs"]').click();
                            const newForm = page.locator("form[data-files-new-form]");
                            await newForm.waitFor({ state: "visible" });
                            assert.equal(await newForm.locator('input[name="path"]').inputValue(), "docs/");
                            await newForm.locator('input[name="path"]').fill("draft.md");
                            await newForm.locator('button[type="submit"]').click();
                            await page.locator("textarea[data-file-editor]").waitFor({ state: "visible" });
                            await page.locator("textarea[data-file-editor]").fill("# Draft\n");
                            await page.locator("button[data-file-save]").click();
                            await page.waitForFunction(() => document.querySelector('[data-file-sync-status]')?.textContent === "Saved.");
                            // Typing while an in-flight save completes preserves subsequent keystrokes and keeps the dirty badge lit.
                            const writeHold = fixture.holdNextWrite();
                            await page.locator("textarea[data-file-editor]").fill("# Draft v2\n");
                            await page.locator("button[data-file-save]").click();
                            await writeHold.started;
                            await page.locator("textarea[data-file-editor]").fill("# Draft v2\nTyped mid-save\n");
                            writeHold.release();
                            await page.waitForFunction(() => document.querySelector("button[data-file-save]")?.hasAttribute("disabled") === false);
                            assert.equal(await page.locator("textarea[data-file-editor]").inputValue(), "# Draft v2\nTyped mid-save\n");
                            assert.equal(await page.locator("[data-file-dirty-badge]").isVisible(), true, "mid-save edits keep buffer dirty");
                            await page.locator("button[data-file-save]").click();
                            await page.waitForFunction(() => document.querySelector('[data-file-sync-status]')?.textContent === "Saved.");
                            await page.locator("button[data-file-back]").click();
                            await page.locator('li[data-file-row][data-file-path="draft.md"]').waitFor({ state: "visible" });

                            // Confirmation-gated Delete (no window.confirm)
                            let dialogOpened = false;
                            page.on("dialog", () => { dialogOpened = true; });
                            await page.locator('li[data-file-row][data-file-path="draft.md"] button[data-file-delete]').click();
                            const confirmBox = page.locator("aside[data-files-delete-confirm]");
                            await confirmBox.waitFor({ state: "visible" });
                            await confirmBox.locator("button[data-files-delete-confirm-btn]").click();
                            await page.locator('li[data-file-row][data-file-path="draft.md"]').waitFor({ state: "detached" });
                            assert.equal(dialogOpened, false, "Delete uses inline confirmation, never window.confirm");
                            checkBrowser();
                        } finally {
                            await context.close();
                        }
                    });

                    await t.test("{§web-workspace-files} multi-tab collaborative editing merges non-overlapping edits from humans and model cleanly and surfaces non-destructive 4-action conflict banner", async () => {
                        fixture.resetFiles();
                        const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
                        const checkBrowser = browserDiagnostics(context);
                        const tabA = await context.newPage();
                        const tabB = await context.newPage();
                        try {
                            await Promise.all([
                                tabA.goto(`${fixture.baseUrl}/settings/members?workspace=collab&file=docs%2Fbylaws.md`),
                                tabB.goto(`${fixture.baseUrl}/settings/members?workspace=collab&file=docs%2Fbylaws.md`),
                            ]);
                            const editorA = tabA.locator("textarea[data-file-editor]");
                            const editorB = tabB.locator("textarea[data-file-editor]");
                            await Promise.all([
                                editorA.waitFor({ state: "visible" }),
                                editorB.waitFor({ state: "visible" }),
                            ]);

                            // Tab B edits Article 2 (line 5) locally and stays unsaved.
                            const initialText = await editorB.inputValue();
                            const bDraft = initialText.replace("**five**", "**seven**");
                            await editorB.fill(bDraft);
                            assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true);

                            // Tab A edits heading (line 1) and saves -> SSE broadcast triggers clean 3-way merge in Tab B.
                            const aDraft = initialText.replace("# Association Bylaws", "# Rockford Association Bylaws");
                            await editorA.fill(aDraft);
                            await tabA.locator("button[data-file-save]").click();
                            await tabA.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");

                            await tabB.waitForFunction(() => {
                                const el = document.querySelector("textarea[data-file-editor]");
                                return el instanceof HTMLTextAreaElement
                                    && el.value.includes("# Rockford Association Bylaws")
                                    && el.value.includes("**seven**");
                            });
                            assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true, "Clean merge stays dirty for user review, never auto-saving");
                            assert.match(await tabB.locator("[data-file-sync-status]").textContent() ?? "", /Merged updates from another collaborator/u);

                            // Model concurrently edits Article 1 (line 3) -> Tab B cleanly merges model update too.
                            const afterA = fixture.readFileText("docs/bylaws.md") ?? "";
                            fixture.mutateFile("docs/bylaws.md", afterA.replace("quarterly", "monthly"), "model", true);
                            await tabB.waitForFunction(() => {
                                const el = document.querySelector("textarea[data-file-editor]");
                                return el instanceof HTMLTextAreaElement
                                    && el.value.includes("monthly")
                                    && el.value.includes("**seven**")
                                    && el.value.includes("# Rockford Association Bylaws");
                            });
                            assert.match(await tabB.locator("[data-file-sync-status]").textContent() ?? "", /Merged updates from the model/u);

                            // Tab B saves merged result -> Tab A (clean buffer) silently advances.
                            await tabB.locator("button[data-file-save]").click();
                            await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                            await tabA.waitForFunction(() => {
                                const el = document.querySelector("textarea[data-file-editor]");
                                return el instanceof HTMLTextAreaElement && el.value.includes("**seven**") && el.value.includes("monthly");
                            });

                            // Overlapping conflict on Article 2 (line 5): Tab B edits locally, model edits same line.
                            const synced = await editorB.inputValue();
                            await editorB.fill(synced.replace("**seven**", "**nine**"));
                            fixture.mutateFile("docs/bylaws.md", synced.replace("**seven**", "**eleven**"), "model", true);

                            const banner = tabB.locator("aside[data-file-conflict-banner]");
                            await banner.waitFor({ state: "visible" });
                            // Show diff toggles inline diff preview without destroying Tab B's draft.
                            await banner.locator('button[data-conflict-action="diff"]').click();
                            const diffPre = banner.locator("pre[data-file-conflict-diff]");
                            await diffPre.waitFor({ state: "visible" });
                            assert.match(await diffPre.textContent() ?? "", /\*\*nine\*\*/u);
                            assert.match(await diffPre.textContent() ?? "", /\*\*eleven\*\*/u);
                            assert.ok((await editorB.inputValue()).includes("**nine**"), "Conflict banner preserves local draft intact");

                            // Insert conflict markers updates draft in-place without auto-saving.
                            await banner.locator('button[data-conflict-action="markers"]').click();
                            await banner.waitFor({ state: "hidden" });
                            const marked = await editorB.inputValue();
                            assert.ok(marked.includes("<<<<<<< Mine") && marked.includes("=======") && marked.includes(">>>>>>> Latest"));
                            assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), true);

                            // Simulate 412 race on Save (out-of-band edit without SSE): never auto-saves, triggers conflict banner.
                            await editorB.fill(synced.replace("**seven**", "**ten**"));
                            fixture.mutateFile("docs/bylaws.md", synced.replace("**seven**", "**twelve**"), "external", false);
                            await tabB.locator("button[data-file-save]").click();
                            await banner.waitFor({ state: "visible" });
                            assert.ok((await editorB.inputValue()).includes("**ten**"));

                            // Keep mine & save resolves conflict explicitly using latest revision.
                            await banner.locator('button[data-conflict-action="keep-mine"]').click();
                            await tabB.waitForFunction(() => document.querySelector("[data-file-sync-status]")?.textContent === "Saved.");
                            assert.ok((fixture.readFileText("docs/bylaws.md") ?? "").includes("**ten**"));

                            // Discard mine & load latest path.
                            const afterKeep = await editorB.inputValue();
                            await editorB.fill(afterKeep.replace("**ten**", "**draft-discarded**"));
                            fixture.mutateFile("docs/bylaws.md", afterKeep.replace("**ten**", "**fifteen**"), "model", true);
                            await banner.waitFor({ state: "visible" });
                            await banner.locator('button[data-conflict-action="load-latest"]').click();
                            await banner.waitFor({ state: "hidden" });
                            assert.ok((await editorB.inputValue()).includes("**fifteen**"));
                            assert.equal(await tabB.locator("[data-file-dirty-badge]").isVisible(), false);

                            checkBrowser();
                        } finally {
                            await context.close();
                        }
                    });

                    await t.test("{§web-companion-pane} {§web-workspace-files} dockable [Chat | Companion Pane] and [Chat | [Edit | Preview]] keep zero WebSocket drops across docking, tabs, resize, deep links, Back/Forward, and responsive viewports", async () => {
                        fixture.resetFiles();
                        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
                        const checkBrowser = browserDiagnostics(context);
                        const page = await context.newPage();
                        try {
                            const wsTracker = await installMockSessionWebSocket(page);
                            await page.goto(`${fixture.baseUrl}/~/collab#session1`);
                            await page.waitForFunction(() => document.querySelector("#session-status")?.dataset.connection === "connected");
                            assert.equal(wsTracker.connectCount, 1);
                            assert.equal(await page.locator("#companion-pane").count(), 0, "Companion pane defaults closed");

                            // 1. Clicking chat deep link to docs/bylaws.md opens docked editor directly with ZERO WS teardown.
                            const chatFileLink = page.locator('#session-conversation a[href*="pane=members"]');
                            await chatFileLink.waitFor({ state: "visible" });
                            await chatFileLink.click();
                            await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                            assert.equal(wsTracker.connectCount, 1, "Opening companion pane via chat link must not reconnect chat WebSocket");
                            assert.match(page.url(), /\?pane=members&file=docs%2Fbylaws\.md#session1$/u);
                            assert.equal(await page.evaluate(() => document.body.dataset.companionOpen), "true");

                            // 2. Switching companion tabs (Models -> Files) keeps WS intact.
                            await page.locator('#companion-pane button[data-companion-tab="models"]').click();
                            await page.locator('#companion-pane [data-settings-panel="models"]').waitFor({ state: "visible" });
                            assert.equal(wsTracker.connectCount, 1);
                            await page.locator('#companion-pane button[data-companion-tab="members"]').click();
                            await page.locator('#companion-pane details[data-files-dir][data-dir-path="docs"] > summary').click();
                            await page.locator('#companion-pane li[data-file-row][data-file-path="docs/bylaws.md"] button[data-file-open]').click();
                            await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                            assert.equal(wsTracker.connectCount, 1);

                            // 3. Keyboard resizing on #companion-splitter adjusts discrete data-split-ratio & sessionStorage.
                            const splitter = page.locator("#companion-splitter");
                            await splitter.focus();
                            await splitter.press("ArrowLeft");
                            assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "45");
                            await splitter.press("Home");
                            assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "30");
                            await splitter.press("End");
                            assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "70");
                            await splitter.press("Enter");
                            assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "50");
                            await splitter.press("ArrowLeft");
                            await splitter.press("ArrowLeft");
                            assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "40");
                            assert.equal(await page.evaluate(() => sessionStorage.getItem("plurnk_companion_split")), "40");
                            assert.equal(wsTracker.connectCount, 1);

                            // 4. Ultrawide [Chat | [Edit | Preview]] composition at 1920x1080 with 40/60 split (companion >= 52rem).
                            await page.setViewportSize({ width: 1920, height: 1080 });
                            await page.locator('#companion-pane article[data-file-preview] h1').waitFor({ state: "visible" });
                            const layoutBoxes = await page.evaluate(() => {
                                const chat = document.querySelector("#main")?.getBoundingClientRect();
                                const editor = document.querySelector("#companion-pane textarea[data-file-editor]")?.getBoundingClientRect();
                                const preview = document.querySelector("#companion-pane article[data-file-preview]")?.getBoundingClientRect();
                                return {
                                    chatRight: chat?.right ?? 0,
                                    editorLeft: editor?.left ?? 0,
                                    editorRight: editor?.right ?? 0,
                                    previewLeft: preview?.left ?? 0,
                                    previewWidth: preview?.width ?? 0,
                                    overflow: document.documentElement.scrollWidth > window.innerWidth,
                                };
                            });
                            assert.ok(layoutBoxes.chatRight <= layoutBoxes.editorLeft + 16, `Chat and editor overlap: ${JSON.stringify(layoutBoxes)}`);
                            assert.ok(layoutBoxes.editorRight <= layoutBoxes.previewLeft + 8, `Editor and preview not side-by-side: ${JSON.stringify(layoutBoxes)}`);
                            assert.ok(layoutBoxes.previewWidth > 200, `Preview column too narrow: ${JSON.stringify(layoutBoxes)}`);
                            assert.equal(layoutBoxes.overflow, false, "1920px [Chat | [Edit | Preview]] has zero horizontal overflow");
                            assert.equal(await page.locator("#companion-pane article[data-file-preview] strong").textContent(), "five");

                            // 5. Browser Back closes/reverts docked pane with zero WS reconnect.
                            const beforeBackWs = wsTracker.connectCount;
                            await page.goBack(); // back to models
                            await page.locator('#companion-pane [data-settings-panel="models"]').waitFor({ state: "visible" });
                            await page.goBack(); // back to members?file=docs/bylaws.md
                            await page.goBack(); // back to closed workbench
                            await page.waitForFunction(() => document.querySelector("#companion-pane") === null);
                            assert.equal(wsTracker.connectCount, beforeBackWs, "popstate Back/Forward must never drop chat WebSocket");

                            // 6. Unified docking: #header-place carries only workspace/session, #session-model above composer docks Models, #session-workspace docks Workspace, #header-companion toggles Files — all with ZERO WS drop.
                            assert.deepEqual(await page.locator("#header-place > a").evaluateAll((links) => links.map((a) => a.id)), ["session-workspace", "header-session"]);
                            await page.locator("#session-model").click();
                            await page.locator('#companion-pane [data-settings-panel="models"]').waitFor({ state: "visible" });
                            assert.equal(wsTracker.connectCount, beforeBackWs);
                            await page.locator("#session-workspace").click();
                            await page.locator('#companion-pane [data-settings-panel="workspaces"]').waitFor({ state: "visible" });
                            await page.waitForFunction(() => document.querySelector("#companion-pane #workspace-settings")?.getAttribute("aria-busy") === null);
                            assert.equal(await page.locator('#companion-pane form#workspace-rename input[name="name"]').inputValue(), "collab");
                            assert.equal(await page.locator('#companion-pane [data-settings-folder] [data-text="project-label"]').textContent(), "~/collab");
                            assert.equal(await page.locator("#companion-pane [data-workspace-archive-btn]").isVisible(), true);
                            assert.equal(await page.locator("#companion-pane [data-workspace-delete-btn]").isVisible(), true);
                            assert.equal(wsTracker.connectCount, beforeBackWs);

                            // Clicking #header-session docks full Session management card (Save title, Fork, Archive) directly beside chat with zero WS drop.
                            await page.locator("#header-session").click();
                            await page.locator('#companion-pane [data-settings-panel="sessions"] form#session-title').waitFor({ state: "visible" });
                            await page.waitForFunction(() => document.querySelector("#companion-pane #workspace-settings")?.getAttribute("aria-busy") === null);
                            assert.equal(await page.locator('#companion-pane [data-text="session-heading-code"]').textContent(), "#session1");
                            assert.equal(await page.locator("#companion-pane [data-session-fork]").isVisible(), true);
                            assert.equal(await page.locator("#companion-pane [data-session-archive-btn]").isVisible(), true);
                            const nextTitle = `${engine.name()} Bylaws`;
                            await page.locator('#companion-pane form#session-title input[name="title"]').fill(nextTitle);
                            await page.locator('#companion-pane form#session-title button[type="submit"]:not([form])').click();
                            await page.waitForFunction(
                                (expected) => (document.querySelector('#companion-pane [data-text="ws-settings-message"]')?.textContent ?? "").includes(`Title: ${expected}.`),
                                nextTitle,
                            );
                            assert.equal(await page.locator('#companion-pane form#session-title input[name="title"]').inputValue(), nextTitle);
                            assert.equal(wsTracker.connectCount, beforeBackWs);

                            // Docked multi-scope bar switches Session -> Workspace -> Service in-place, and docked Help includes #about.
                            await page.locator('#companion-pane button[data-companion-tab="models"]').click();
                            await page.locator('#companion-pane [data-service-scope-bar][data-active-scope="session"]').waitFor({ state: "visible" });
                            await page.locator('#companion-pane a[data-scope-link="workspace"]').click();
                            await page.locator('#companion-pane [data-service-scope-bar][data-active-scope="workspace"]').waitFor({ state: "visible" });
                            assert.match(page.url(), /\?pane=models&scope=workspace#session1$/u);
                            await page.locator('#companion-pane a[data-scope-link="service"]').click();
                            await page.locator('#companion-pane [data-service-scope-bar][data-active-scope="service"]').waitFor({ state: "visible" });
                            assert.match(page.url(), /\?pane=models&scope=service#session1$/u);
                            await page.locator('#companion-pane button[data-companion-tab="help"]').click();
                            await page.locator("#companion-pane [data-about-section]").waitFor({ state: "visible" });
                            assert.equal(wsTracker.connectCount, beforeBackWs);

                            await page.locator("#header-companion").click(); // closes companion pane
                            await page.waitForFunction(() => document.querySelector("#companion-pane") === null);
                            await page.locator("#header-companion").click(); // opens straight to Files on rooted workspace
                            await page.locator('#companion-pane [data-settings-panel="members"]').waitFor({ state: "visible" });
                            assert.equal(wsTracker.connectCount, beforeBackWs);
                            // Clicking chat file link while already on ?pane=members pushes ?file=...; Browser Back closes editor back to tree!
                            await chatFileLink.click();
                            await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                            await page.goBack();
                            await page.locator("#companion-pane [data-files-browser]").waitFor({ state: "visible" });
                            assert.equal(await page.locator("#companion-pane textarea[data-file-editor]").isVisible(), false);
                            await page.goForward();
                            await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });

                            // 7. Reload restores `?pane=members&file=docs%2Fbylaws.md#session1` and split ratio from sessionStorage.
                            await page.reload();
                            await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });
                            assert.equal(await page.evaluate(() => document.body.dataset.splitRatio), "40");

                            // 8. Inline tab × archive: daemon 409 surfaces diagnostic without hiding tab; succeeding on last session lands on honest #workspace-empty (no phantom session).
                            fixture.setFailNextArchive409(true);
                            await page.locator('#workspace-tabs button[data-tab-archive="session1"]').click();
                            await page.locator('#session-diagnostics [data-diagnostic-level="error"]').waitFor({ state: "visible" });
                            assert.equal(await page.locator('#workspace-tabs a[data-tab-session="session1"]').count(), 1, "refused archive keeps tab intact");
                            assert.equal(await page.locator('#workspace-tabs button[data-tab-archive="session1"]').isDisabled(), false, "refused archive re-enables button");
                            await page.locator('#workspace-tabs button[data-tab-archive="session1"]').click();
                            await page.locator("#workspace-empty").waitFor({ state: "visible" });
                            assert.equal(await page.locator("#workspace-tabs").getAttribute("data-tab-count"), "0");
                            await page.goto(`${fixture.baseUrl}/~/collab?pane=members&file=docs%2Fbylaws.md#session1`);
                            await page.locator("#companion-pane textarea[data-file-editor]").waitFor({ state: "visible" });

                            // 9. Expand (↗) navigates to full-screen /settings/members preserving ?file=, where Dock (◫) is visible on >= 64rem and hidden on narrow viewports.
                            await page.locator("#companion-pane a[data-companion-expand]").click();
                            await page.waitForURL((url) => url.pathname === "/settings/members" && url.searchParams.get("file") === "docs/bylaws.md");
                            await page.locator("textarea[data-file-editor]").waitFor({ state: "visible" });
                            assert.equal(await page.locator("a[data-settings-dock]").isVisible(), true);

                            // Responsive overflow & dock-visibility checks across 1024px, 768px, 320px.
                            for (const [width, height, expectDockVisible] of /** @type {const} */ ([
                                [1024, 768, true],
                                [768, 900, false],
                                [320, 700, false],
                            ])) {
                                await page.setViewportSize({ width, height });
                                assert.equal(
                                    await page.locator("a[data-settings-dock]").isVisible(),
                                    expectDockVisible,
                                    `Dock button visibility at ${width}px`,
                                );
                                const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
                                assert.equal(overflow, false, `No horizontal overflow on /settings/members at ${width}px`);
                            }

                            checkBrowser();
                        } finally {
                            await context.close();
                        }
                    });
                } finally {
                    await browser.close();
                }
            });
        }
    } finally {
        await fixture.close();
    }
});
