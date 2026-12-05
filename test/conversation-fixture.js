import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import Documents from "../src/documents.js";
import { privateHeaders } from "../src/http.js";
import createModule from "../src/module.js";
import { createAcpServerFixture } from "./acp-server-fixture.js";

/** @type {Promise<Map<string, { body: Buffer | string, type: string }>> | null} */
let baseAssetsPromise = null;
/** @type {Map<string, Promise<{ assets: Map<string, { body: Buffer | string, type: string }>, document: Buffer, documents: Documents }>>} */
const compiledEntries = new Map();

/**
 * @param {string} source
 * @param {string} templateId
 */
function readTemplateInner(source, templateId) {
    const match = new RegExp(`<template\\s+id="${templateId}">([\\s\\S]*?)<\\/template>`, "u").exec(source);
    if (!match) throw new Error(`Missing template #${templateId} in compiled web document.`);
    return match[1].trim();
}

/**
 * Pre-seed a session workbench HTML document from `Documents#session` + `web/index.html` templates
 * so isolated component tests mount `#session-conversation`, `#session-status`, and `#workspace-tabs` directly.
 * @param {Documents} documents
 * @param {string} template
 */
export function buildPreseededSessionDocument(documents, template, {
    workspaceId = 7,
    workspaceName = "conversation",
    sessionName = "session1",
    sessions = [
        { id: 9, name: "session1", kind: "root", lifecycle: "idle" },
        { id: 10, name: "user", kind: "root", lifecycle: "idle" },
    ],
} = {}) {
    const encodedWs = encodeURIComponent(workspaceName);
    const encodedSess = encodeURIComponent(sessionName);
    const sessionPath = `/~/${encodedWs}#${encodedSess}`;
    const searchSettingsHref = `/settings/search?workspace=${encodedWs}&amp;session=${encodedSess}`;
    const wsSettingsHref = `/settings/workspaces?workspace=${encodedWs}`;
    const sessionSettingsHref = `/settings/sessions?workspace=${encodedWs}&amp;session=${encodedSess}`;
    const newSessionHref = `/settings/sessions?workspace=${encodedWs}&amp;new=1`;
    const modelsSettingsHref = `/settings/models?workspace=${encodedWs}&amp;session=${encodedSess}`;

    const sessionMain = readTemplateInner(template, "workspace-session-main")
        .replace(
            'data-page="session" data-session-name=""',
            `data-page="session" data-requested-workspace="${workspaceName}" data-session-name="${sessionName}"`,
        )
        .replace('id="session-reconnect" action="/"', `id="session-reconnect" action="${sessionPath}"`)
        .replace(
            'data-bind="data-return-path:session-path"',
            `data-bind="data-return-path:session-path" data-return-path="${sessionPath}"`,
        );

    const sessionFooter = readTemplateInner(template, "workspace-session-footer")
        .replace(
            'data-workspace-id="" data-session-id="" data-session-name=""',
            `data-workspace-id="${workspaceId}" data-session-id="${workspaceId}#${sessionName}" data-session-name="${sessionName}"`,
        )
        .replaceAll(
            'href="/settings/models" data-bind="href:models-settings-path"',
            `href="${modelsSettingsHref}" data-bind="href:models-settings-path"`,
        );

    const tabItems = sessions.map((item) => {
        const current = item.name === sessionName ? ' aria-current="true"' : "";
        return `<li data-tab-id="${workspaceId}:${item.id}" data-session-kind="${item.kind}">`
            + `<a href="/~/${encodedWs}#${encodeURIComponent(item.name)}" data-workspace-route="session" data-tab-session="${item.name}"${current}>`
            + `<span data-lifecycle="${item.lifecycle}" aria-hidden="true"></span>`
            + `<span data-tab-label>#${item.name}</span></a></li>`;
    }).join("");

    const shell = documents.session(workspaceName).toString()
        .replace(
            `<title data-text="page-title">${workspaceName} — Plurnk</title>`,
            `<title data-text="page-title">${workspaceName}#${sessionName} — Plurnk</title>`,
        )
        .replace(
            'href="/settings/search" data-nav="search"',
            `href="${searchSettingsHref}" data-nav="search"`,
        )
        .replace(
            `href="/settings/workspaces?workspace=${encodedWs}"`,
            `href="${wsSettingsHref}"`,
        )
        .replace(
            `<a id="header-session" href="/settings/sessions?workspace=${encodedWs}" data-bind="href:header-session-settings-path" aria-label="Sessions" title="Sessions" hidden><span data-header-glyph aria-hidden="true" data-text="header-session-icon">💬</span> <span data-header-session-label>#<span data-text="header-session-name"></span></span></a>`,
            `<a id="header-session" href="${sessionSettingsHref}" data-bind="href:header-session-settings-path" aria-label="Sessions" title="Sessions"><span data-header-glyph aria-hidden="true" data-text="header-session-icon">💬</span> <span data-header-session-label>#<span data-text="header-session-name">${sessionName}</span></span></a>`,
        )
        .replace(
            `href="/settings/sessions?workspace=${encodedWs}&amp;new=1" data-tab-new`,
            `href="${newSessionHref}" data-tab-new`,
        )
        .replace(/<main id="main" data-page="session"[^>]*>[\s\S]*?<\/main>/u, sessionMain)
        .replace(
            `<nav id="workspace-tabs" aria-label="Workspace sessions" data-workspace-name="${workspaceName}" data-tab-count="0">`,
            `${sessionFooter}<nav id="workspace-tabs" aria-label="Workspace sessions" data-workspace-id="${workspaceId}" data-workspace-name="${workspaceName}" data-tab-count="${sessions.length}">`,
        )
        .replace(/(<nav id="workspace-tabs"[\s\S]*?)<ul><\/ul>/u, `$1<ul>${tabItems}</ul>`);

    return Buffer.from(shell);
}

async function compileEntry(entryURL) {
    let pending = compiledEntries.get(entryURL.href);
    if (!pending) {
        pending = (async () => {
            if (!baseAssetsPromise) {
                baseAssetsPromise = (async () => {
                    const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
                    return new Map(await Promise.all(inventory.map(async ([path, file, type]) =>
                        [path, { body: await readFile(new URL(`../dist/${file}`, import.meta.url)), type }])));
                })();
            }
            const baseAssets = await baseAssetsPromise;
            const assets = new Map(baseAssets);
            const built = await build({
                logLevel: "error",
                build: { write: false, rolldownOptions: { input: fileURLToPath(entryURL) } },
            });
            const [{ output }] = /** @type {{ output: any[] }[]} */ (Array.isArray(built) ? built : [built]);
            for (const entry of output) assets.set(`/${entry.fileName}`, {
                body: entry.type === "chunk" ? entry.code : entry.source,
                type: entry.type === "chunk" ? "text/javascript" : entry.fileName.endsWith(".css") ? "text/css" : entry.fileName.endsWith(".woff2") ? "font/woff2" : "text/plain",
            });
            const entry = output.find((entry) => entry.type === "chunk" && entry.isEntry);
            const preloads = (entry.imports ?? []).map((imp) => `<link rel="modulepreload" crossorigin href="/${imp}">`).join("");
            const template = baseAssets.get("/index.html").body.toString()
                // The component entry has its own module graph, not the production entry's preloads.
                .replace(/<link\b[^>]*rel="modulepreload"[^>]*>/gu, "")
                .replace(/<script\b[^>]*src="\/assets\/[^"]+\.js"[^>]*><\/script>/u, `<script type="module" crossorigin src="/${entry.fileName}"></script>${preloads}`);
            const documents = new Documents(template, { overviewSessions: 64 });
            const document = buildPreseededSessionDocument(documents, template);
            return { assets, document, documents };
        })();
        compiledEntries.set(entryURL.href, pending);
    }
    return pending;
}

// A component fixture using the real document and browser modules, not a second HTML implementation.
export default async function conversationFixture(entryURL = new URL("./conversation-entry.js", import.meta.url), routes = new Map()) {
    const { assets, document, documents } = await compileEntry(entryURL);
    let module = null;
    let serve = null;
    const ensureModule = async () => {
        if (!serve) {
            module = createModule();
            await module.start(/** @type {any} */ ({ registerHttpRoute(_path, handler) { serve = handler; } }));
        }
        return serve;
    };
    const acp = createAcpServerFixture({ privateHeaders });
    /** @type {((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => boolean) | null} */
    let httpAcpInterceptor = null;
    /** @type {Set<import("node:http").ServerResponse>} */
    const notificationStreams = new Set();
    const server = createServer((request, response) => {
        const parsed = new URL(request.url, "http://fixture.invalid");
        const path = parsed.pathname;
        if (routes.has(path)) { routes.get(path)(request, response); return; }
        if (path === "/notifications" && request.method === "GET") {
            response.writeHead(200, {
                ...privateHeaders,
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                "connection": "keep-alive",
            });
            response.flushHeaders();
            response.write(":\n\n");
            notificationStreams.add(response);
            request.on("close", () => {
                notificationStreams.delete(response);
            });
            return;
        }
        if (path === "/acp" && acp.hasHandler()) {
            if (httpAcpInterceptor && httpAcpInterceptor(request, response)) {
                return;
            }
            acp.handleHttp(request, response);
            return;
        }
        if (path === "/render/mermaid") {
            void ensureModule()
                .then((handler) => handler(request, response))
                .catch((err) => {
                    if (!response.headersSent) {
                        response.writeHead(500, { ...privateHeaders, "content-type": "text/plain" });
                    }
                    response.end(err instanceof Error ? err.message : "Mermaid module failed.");
                });
            return;
        }
        if (path.startsWith("/settings/")) {
            const rawSec = path.slice("/settings/".length).replace(/\/$/u, "");
            if (rawSec === "about") {
                response.writeHead(303, { ...privateHeaders, location: `/settings/help${parsed.search}#about` });
                response.end();
                return;
            }
            if (!documents.settingsSections.has(rawSec)) {
                response.writeHead(404, { ...privateHeaders, "content-type": "text/plain" });
                response.end("Not found");
                return;
            }
            const wsName = parsed.searchParams.get("workspace") ?? "";
            const sessName = parsed.searchParams.get("session");
            const openCreate = parsed.searchParams.get("new") === "1";
            const validSession = !sessName || sessName === "session1" || sessName === "user" || sessName === "ops";
            const serviceSections = new Set(["service", "models", "personas", "skills", "mcp", "env", "help", "search"]);
            const validWorkspace = wsName === "conversation"
                || wsName === "sandbox"
                || (wsName === "" && (serviceSections.has(rawSec) || (rawSec === "workspaces" && openCreate)));
            if (!validWorkspace || !validSession) {
                response.writeHead(404, { ...privateHeaders, "content-type": "text/plain" });
                response.end("Not found");
                return;
            }
            const body = documents.settings(rawSec, {
                workspace: wsName,
                session: sessName,
                openCreate,
            });
            response.writeHead(200, { ...privateHeaders, "content-type": "text/html; charset=utf-8" });
            response.end(body);
            return;
        }
        const asset = path === "/conversation-test" ? { body: document, type: "text/html" } : assets.get(path);
        response.writeHead(asset ? 200 : 404, { ...privateHeaders, "content-type": asset?.type ?? "text/plain" });
        response.end(asset?.body ?? "Not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        onAcp: acp.onAcp,
        onHttpAcp: (/** @type {((req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => boolean) | null} */ fn) => {
            httpAcpInterceptor = fn;
        },
        setCapabilities: acp.setCapabilities,
        setPolicy: acp.setPolicy,
        push: acp.push,
        pushFrame: acp.pushFrame,
        pushNotification: (envelope) => {
            const eventName = typeof envelope?.event === "string" ? envelope.event : "message";
            const idPart = typeof envelope?.id === "number" ? `id: ${envelope.id}\n` : "";
            const chunk = `${idPart}event: ${eventName}\ndata: ${JSON.stringify(envelope)}\n\n`;
            for (const res of notificationStreams) {
                if (!res.writableEnded) res.write(chunk);
            }
        },
        server: {
            close: async () => {
                await acp.close();
                for (const res of notificationStreams) {
                    if (!res.writableEnded) res.end();
                }
                notificationStreams.clear();
                await module?.close();
                server.closeAllConnections();
                await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
                acp.assertNoUnhandledError();
            },
        },
        url: `http://127.0.0.1:${server.address().port}/conversation-test`,
    };
}
