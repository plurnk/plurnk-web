import { once } from "node:events";
import { watch } from "node:fs";
import { access, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as esbuild from "esbuild";
import { assembleTemplatesHtml } from "../src/documents.js";
import indexDocument from "../src/index-document.js";
import prepareAssets from "./assets.mjs";
import { ASSET_LOADERS, MEDIA_TYPES, createLazyCssLinkPlugin } from "./build.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO_NODE_MODULES = resolve(REPO_ROOT, "node_modules");
const DEV_WATCH_DEBOUNCE_MS = 40;
const DEV_WATCH_POLL_MS = 100;

/**
 * @param {string} rootDir
 * @returns {Promise<Map<string, string>>}
 */
async function snapshotWebTree(rootDir) {
    /** @type {Map<string, string>} */
    const snapshot = new Map();
    const entries = await readdir(rootDir, { recursive: true, withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const abs = resolve(entry.parentPath, entry.name);
        const rel = relative(rootDir, abs).replaceAll("\\", "/");
        try {
            const info = await stat(abs);
            snapshot.set(rel, `${info.size}:${info.mtimeMs}`);
        } catch {
            // File disappeared mid-scan.
        }
    }));
    return snapshot;
}

const DEV_RELOAD_CLIENT_JS = [
    'const events = new EventSource("/__dev/events");',
    'events.addEventListener("css", (event) => {',
    "    const stamp = event.data || String(Date.now());",
    '    for (const link of document.head.querySelectorAll(\'link[rel="stylesheet"]\')) {',
    '        const href = link.getAttribute("href") || "";',
    '        if (!href.startsWith("/styles/")) continue;',
    '        const clean = href.split("?")[0];',
    '        const replacement = document.createElement("link");',
    '        replacement.rel = "stylesheet";',
    "        replacement.href = `${clean}?t=${encodeURIComponent(stamp)}`;",
    '        replacement.addEventListener("load", () => { link.remove(); }, { once: true });',
    "        link.after(replacement);",
    "    }",
    "});",
    'events.addEventListener("reload", () => {',
    "    location.reload();",
    "});",
    "",
].join("\n");

/** @param {string} mediaType */
function contentTypeHeader(mediaType) {
    if (
        mediaType.startsWith("text/")
        || mediaType === "application/json"
        || mediaType === "application/manifest+json"
        || mediaType === "image/svg+xml"
    ) {
        return `${mediaType}; charset=utf-8`;
    }
    return mediaType;
}

/**
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {string | null}
 */
function resolveWithin(rootDir, targetPath) {
    if (!targetPath.startsWith("/") || targetPath.endsWith("/")) return null;
    let decoded;
    try {
        decoded = decodeURIComponent(targetPath);
    } catch {
        return null;
    }
    if (decoded.includes("\0")) return null;
    const candidate = resolve(rootDir, `.${decoded}`);
    const prefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
    return candidate.startsWith(prefix) ? candidate : null;
}

/** @param {string} filePath */
async function readRegularFile(filePath) {
    try {
        const info = await stat(filePath);
        if (!info.isFile()) return null;
        return await readFile(filePath);
    } catch {
        return null;
    }
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {string} method
 * @param {number} status
 * @param {string} mediaType
 * @param {Buffer | string} payload
 */
function respondBytes(res, method, status, mediaType, payload) {
    const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
    res.writeHead(status, {
        "content-type": contentTypeHeader(mediaType),
        "content-length": body.byteLength,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
    });
    res.end(method === "HEAD" ? undefined : body);
}

/**
 * {§web-build} {§web-index-documents} Loopback static preview server for compiled `dist/` output.
 *
 * @param {{
 *   readonly outDir?: string,
 *   readonly port?: number,
 *   readonly host?: string,
 *   readonly middleware?: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => boolean | Promise<boolean>,
 * }} [options]
 */
export async function createPreviewServer({
    outDir = fileURLToPath(new URL("../dist/", import.meta.url)),
    port = 0,
    host = "127.0.0.1",
    middleware,
} = {}) {
    const absOutDir = resolve(outDir);
    const httpServer = createServer(async (req, res) => {
        try {
            if (middleware && await middleware(req, res)) return;
            const method = req.method ?? "GET";
            if (method !== "GET" && method !== "HEAD") {
                res.setHeader("allow", "GET, HEAD");
                respondBytes(res, method, 405, "text/plain", "Method not allowed.\n");
                return;
            }
            const rawPathname = (req.url ?? "/").split("?")[0] || "/";
            const targetPath = indexDocument(rawPathname);
            if (targetPath === "/assets.json" || targetPath === "/templates.html" || targetPath.endsWith(".br") || targetPath.endsWith(".gz")) {
                respondBytes(res, method, 404, "text/plain", "Not found.\n");
                return;
            }
            const resolved = resolveWithin(absOutDir, targetPath);
            const bytes = resolved ? await readRegularFile(resolved) : null;
            if (!bytes) {
                respondBytes(res, method, 404, "text/plain", "Not found.\n");
                return;
            }
            const mediaType = MEDIA_TYPES[extname(resolved)] ?? "application/octet-stream";
            respondBytes(res, method, 200, mediaType, bytes);
        } catch (error) {
            respondBytes(res, req.method ?? "GET", 500, "text/plain", error instanceof Error ? error.message : "Preview error.\n");
        }
    });

    httpServer.listen(port, host);
    await once(httpServer, "listening");
    const address = /** @type {import("node:net").AddressInfo} */ (httpServer.address());

    return {
        httpServer,
        port: address.port,
        url: `http://${address.address}:${address.port}`,
        async close() {
            httpServer.closeAllConnections();
            await new Promise((resolveClose, rejectClose) => {
                httpServer.close((err) => (err ? rejectClose(err) : resolveClose(undefined)));
            });
        },
    };
}

/**
 * {§web-build} {§web-index-documents} Loopback development server bundling `web/` via `esbuild`
 * with live CSS hot updates and HTML/template reload without starting a daemon.
 *
 * @param {{
 *   readonly webRoot?: URL,
 *   readonly port?: number,
 *   readonly host?: string,
 *   readonly middleware?: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, helpers: { transformHtml: (html: string) => string }) => boolean | Promise<boolean>,
 * }} [options]
 */
export async function createDevServer({
    webRoot = new URL("../web/", import.meta.url),
    port = 0,
    host = "127.0.0.1",
    middleware,
} = {}) {
    const webDir = resolve(fileURLToPath(webRoot));
    const publicDir = join(webDir, "public");
    const templatesUrl = new URL("./templates/", webRoot);
    try {
        await access(join(publicDir, "icons", "plurnk.svg"));
        await prepareAssets(webRoot);
    } catch {
        // Fixture directories without icon sources skip icon preparation.
    }

    const bundleDir = await mkdtemp(join(tmpdir(), "plurnk-web-devsrv-"));
    /** @type {Map<string, Uint8Array>} */
    const extraOutputs = new Map();
    /** @type {esbuild.Metafile[]} */
    const metafiles = [];

    const jsContext = await esbuild.context({
        absWorkingDir: REPO_ROOT,
        nodePaths: [REPO_NODE_MODULES],
        entryPoints: { app: join(webDir, "app.js") },
        bundle: true,
        splitting: true,
        format: "esm",
        target: "esnext",
        minify: false,
        sourcemap: false,
        outdir: bundleDir,
        entryNames: "[name]",
        chunkNames: "assets/[name]-[hash]",
        assetNames: "assets/[name]-[hash]",
        loader: ASSET_LOADERS,
        plugins: [createLazyCssLinkPlugin({ outDir: bundleDir, write: true, minify: false, extraOutputs, metafiles })],
        write: true,
    });

    const cssContext = await esbuild.context({
        absWorkingDir: REPO_ROOT,
        nodePaths: [REPO_NODE_MODULES],
        entryPoints: { "styles/index": join(webDir, "styles", "index.css") },
        bundle: true,
        minify: false,
        sourcemap: false,
        outdir: bundleDir,
        entryNames: "[dir]/[name]",
        assetNames: "assets/[name]-[hash]",
        loader: ASSET_LOADERS,
        write: true,
    });

    /** @type {Promise<unknown>} */
    let jsBuildChain = jsContext.rebuild();
    /** @type {Promise<unknown>} */
    let cssBuildChain = cssContext.rebuild();
    await Promise.all([jsBuildChain, cssBuildChain]);

    /** @param {string} sourceHtml */
    const transformHtml = (sourceHtml) => {
        const templatesHtml = assembleTemplatesHtml(templatesUrl);
        const reloadTag = '<script type="module" src="/__dev/reload.js"></script>';
        const injection = templatesHtml.length > 0 ? `${templatesHtml}\n${reloadTag}` : reloadTag;
        return sourceHtml.replace("</body>", () => `${injection}\n</body>`);
    };

    /** @type {Set<import("node:http").ServerResponse>} */
    const sseClients = new Set();
    /** @param {"css" | "reload"} event @param {string} data */
    const broadcast = (event, data) => {
        const frame = `event: ${event}\ndata: ${data}\n\n`;
        for (const client of sseClients) {
            if (!client.writableEnded) client.write(frame);
        }
    };

    /** @type {ReturnType<typeof setTimeout> | null} */
    let watchTimer = null;
    /** @type {Set<string>} */
    const changedFiles = new Set();
    /** @param {string | Buffer | null | undefined} filename */
    const recordWatchChange = (filename) => {
        if (!filename) return;
        const normalized = String(filename).replaceAll("\\", "/");
        if (normalized.startsWith("public/icons/plurnk-maskable.svg") || normalized.startsWith("public/vendor/OTM-LICENSE.txt")) {
            return;
        }
        changedFiles.add(normalized);
        if (watchTimer !== null) clearTimeout(watchTimer);
        watchTimer = setTimeout(() => {
            watchTimer = null;
            const batch = [...changedFiles];
            changedFiles.clear();
            const hasNonCss = batch.some((f) => !f.endsWith(".css"));
            const hasJs = batch.some((f) => f.endsWith(".js"));
            const hasCss = batch.some((f) => f.endsWith(".css"));
            void (async () => {
                try {
                    if (hasJs) {
                        jsBuildChain = jsBuildChain.then(() => jsContext.rebuild());
                        await jsBuildChain;
                    }
                    if (hasCss) {
                        cssBuildChain = cssBuildChain.then(() => cssContext.rebuild());
                        await cssBuildChain;
                    }
                    broadcast(hasNonCss ? "reload" : "css", String(Date.now()));
                } catch {
                    // Retain last good build while user is mid-edit.
                }
            })();
        }, DEV_WATCH_DEBOUNCE_MS);
    };

    let watcherClosed = false;
    /** @type {import("node:fs").FSWatcher | null} */
    let watcher = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let pollTimer = null;
    try {
        watcher = watch(webDir, { recursive: true }, (_eventType, filename) => {
            recordWatchChange(filename);
        });
    } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : "";
        if (code !== "EMFILE" && code !== "ENOSPC") throw error;
        let previous = await snapshotWebTree(webDir);
        const schedulePoll = () => {
            if (watcherClosed) return;
            pollTimer = setTimeout(() => {
                pollTimer = null;
                void (async () => {
                    if (watcherClosed) return;
                    try {
                        const next = await snapshotWebTree(webDir);
                        for (const [rel, sig] of next) {
                            if (previous.get(rel) !== sig) recordWatchChange(rel);
                        }
                        for (const rel of previous.keys()) {
                            if (!next.has(rel)) recordWatchChange(rel);
                        }
                        previous = next;
                    } catch {
                        // Directory teardown or transient mid-edit race.
                    } finally {
                        schedulePoll();
                    }
                })();
            }, DEV_WATCH_POLL_MS);
            pollTimer.unref?.();
        };
        schedulePoll();
    }

    const httpServer = createServer(async (req, res) => {
        try {
            const rawPathname = (req.url ?? "/").split("?")[0] || "/";
            if (rawPathname === "/__dev/events" && req.method === "GET") {
                res.writeHead(200, {
                    "content-type": "text/event-stream; charset=utf-8",
                    "cache-control": "no-store",
                    "connection": "keep-alive",
                });
                res.write("event: connected\ndata: ok\n\n");
                sseClients.add(res);
                req.on("close", () => { sseClients.delete(res); });
                return;
            }
            if (rawPathname === "/__dev/reload.js" && (req.method === "GET" || req.method === "HEAD")) {
                respondBytes(res, req.method, 200, "text/javascript", DEV_RELOAD_CLIENT_JS);
                return;
            }
            if (middleware && await middleware(req, res, { transformHtml })) return;

            const method = req.method ?? "GET";
            if (method !== "GET" && method !== "HEAD") {
                res.setHeader("allow", "GET, HEAD");
                respondBytes(res, method, 405, "text/plain", "Method not allowed.\n");
                return;
            }

            const targetPath = indexDocument(rawPathname);
            if (!targetPath.startsWith("/templates/") && !targetPath.startsWith("/public/") && targetPath.endsWith(".html")) {
                const htmlCandidate = resolveWithin(webDir, targetPath);
                const htmlBytes = htmlCandidate ? await readRegularFile(htmlCandidate) : null;
                if (htmlBytes) {
                    const transformed = transformHtml(htmlBytes.toString("utf8"));
                    respondBytes(res, method, 200, "text/html", transformed);
                    return;
                }
            }

            await Promise.all([jsBuildChain, cssBuildChain]);
            const bundledCandidate = resolveWithin(bundleDir, targetPath);
            const bundledBytes = bundledCandidate ? await readRegularFile(bundledCandidate) : null;
            if (bundledBytes) {
                const mediaType = MEDIA_TYPES[extname(bundledCandidate)] ?? "application/octet-stream";
                respondBytes(res, method, 200, mediaType, bundledBytes);
                return;
            }

            const publicCandidate = resolveWithin(publicDir, targetPath);
            const publicBytes = publicCandidate ? await readRegularFile(publicCandidate) : null;
            if (publicBytes) {
                const mediaType = MEDIA_TYPES[extname(publicCandidate)] ?? "application/octet-stream";
                respondBytes(res, method, 200, mediaType, publicBytes);
                return;
            }

            respondBytes(res, method, 404, "text/plain", "Not found.\n");
        } catch (error) {
            respondBytes(res, req.method ?? "GET", 500, "text/plain", error instanceof Error ? error.message : "Dev server error.\n");
        }
    });

    httpServer.listen(port, host);
    await once(httpServer, "listening");
    const address = /** @type {import("node:net").AddressInfo} */ (httpServer.address());

    return {
        httpServer,
        port: address.port,
        url: `http://${address.address}:${address.port}`,
        transformHtml,
        async close() {
            watcherClosed = true;
            if (watchTimer !== null) clearTimeout(watchTimer);
            if (pollTimer !== null) clearTimeout(pollTimer);
            watcher?.close();
            for (const client of sseClients) {
                if (!client.writableEnded) client.end();
            }
            sseClients.clear();
            await Promise.allSettled([jsContext.dispose(), cssContext.dispose()]);
            httpServer.closeAllConnections();
            await new Promise((resolveClose, rejectClose) => {
                httpServer.close((err) => (err ? rejectClose(err) : resolveClose(undefined)));
            });
            await rm(bundleDir, { recursive: true, force: true });
        },
    };
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            preview: { type: "boolean", default: false },
            port: { type: "string" },
            host: { type: "string", default: "127.0.0.1" },
        },
    });
    const port = values.port ? Number(values.port) : (values.preview ? 4173 : 5173);
    const server = values.preview
        ? await createPreviewServer({ port, host: values.host })
        : await createDevServer({ port, host: values.host });
    console.error(`plurnk-web ${values.preview ? "preview" : "dev"} listening at ${server.url}/`);
    const shutdown = () => {
        void server.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}
