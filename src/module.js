import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { STATUS_CODES } from "node:http";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import { admitBearerRequest, Problems } from "@plurnk/plurnk-contracts";
import {
    BRAND_THEME_CSS_PATH,
    loadBrandAssets,
    loadThemeStylesheet,
    parseBrandConfig,
    parseReloadableThemeBrand,
    statThemeSignature,
} from "./brand.js";
import indexDocument from "./index-document.js";
import { parseDirectory, parseFilesDirectory, parseSettingsSection } from "./directory-addresses.js";
import Documents from "./documents.js";
import {
    parseAcpEndpoint,
    parseAuthConfig,
    prefersProblemJson,
    privateHeaders,
    privateHeadersFor,
    redirect,
    RequestError,
    resolveIssuerOrigin,
    resolveOauthClientId,
    sameOriginRequest,
} from "./http.js";
import { readAsset, readAssetBytes, sendAsset } from "./static-assets.js";
import Diagrams from "./diagrams.js";

/** @typedef {import("../types/module.js").WebModulePort} WebModulePort */
/** @typedef {import("./static-assets.js").LoadedAsset} LoadedAsset */

/** @type {Readonly<Record<number, string>>} */
const HTTP_PROBLEM_CODES = Object.freeze({
    400: "bad-request",
    401: "unauthorized",
    403: "forbidden",
    404: "route-not-found",
    405: "method-not-allowed",
    406: "not-acceptable",
    408: "request-timeout",
    413: "payload-too-large",
    415: "unsupported-media-type",
    422: "unprocessable-content",
    429: "too-many-requests",
    500: "internal-server-error",
    502: "bad-gateway",
    503: "service-unavailable",
});

/**
 * {§web-directory-documents} {§web-page-shell} Build an RFC 9457 Problem for a non-diagram `4xx`/`5xx` route error.
 * @param {number} status
 * @param {string} detail
 */
function createRouteProblem(status, detail) {
    const title = STATUS_CODES[status] ?? "Request Rejected";
    const slug = HTTP_PROBLEM_CODES[status]
        ?? (title.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "") || "request-rejected");
    return Problems.create("web", slug, status, detail, {}, { title });
}
/**
 * @typedef {{
 *   readonly acpUrl: string | null,
 *   readonly overviewSessions: number | null,
 *   readonly overviewExcerptChars: number | null,
 *   readonly brand: import("./brand.js").BrandConfig,
 *   readonly auth: import("./http.js").AuthConfig,
 * }} DocumentKnobs
 */
/**
 * @typedef {{
 *   start: (knobs: DocumentKnobs) => Promise<void>,
 *   reload?: () => Promise<void> | void,
 *   snapshot: () => Promise<{ documents: Documents, resources: ReadonlyMap<string, LoadedAsset> }>,
 *   close?: () => Promise<void> | void,
 * }} ModuleAssetSource
 */

/** {§web-assets} {§web-brand} @returns {ModuleAssetSource} */
function productionAssets() {
    /** @type {{
     *   documents: Documents,
     *   resources: Map<string, LoadedAsset>,
     *   stylesheetPath: string,
     *   scriptPaths: readonly string[],
     *   acpUrl: string | null,
     *   overviewSessions: number | null,
     *   overviewExcerptChars: number | null,
     *   baseBrand: import("./brand.js").BrandConfig,
     *   activeBrand: import("./brand.js").BrandConfig,
     *   settingsTabs: readonly import("./brand.js").LoadedSettingsTab[],
     *   auth: import("./http.js").AuthConfig,
     *   defaultManifest: LoadedAsset | undefined,
     *   themeSignature: string,
     * } | null} */
    let loaded = null;
    /** @type {Promise<void> | null} */
    let refreshing = null;

    /** @param {{ force: boolean }} opts */
    const refreshTheme = async ({ force }) => {
        if (loaded === null) return;
        const current = loaded;
        try {
            const candidateBrand = force
                ? parseReloadableThemeBrand(current.baseBrand, process.env)
                : current.activeBrand;
            if (!force) {
                const sig = await statThemeSignature(candidateBrand.themeCssFile);
                if (sig === current.themeSignature) return;
            }
            const nextResources = new Map(current.resources);
            const { brand: nextBrand, themeSignature } = await loadThemeStylesheet(
                candidateBrand,
                nextResources,
                current.defaultManifest,
            );
            const documents = new Documents({
                stylesheetHref: current.stylesheetPath,
                scriptHrefs: current.scriptPaths,
                acpUrl: current.acpUrl,
                overviewSessions: current.overviewSessions,
                overviewExcerptChars: current.overviewExcerptChars,
                brand: nextBrand,
                settingsTabs: current.settingsTabs,
                auth: current.auth,
            });
            loaded = {
                ...current,
                documents,
                resources: nextResources,
                activeBrand: nextBrand,
                themeSignature,
            };
        } catch (error) {
            console.error(
                "plurnk-web: retained previous theme snapshot after reload error:",
                error instanceof Error ? error.message : String(error),
            );
        }
    };

    const serializeRefresh = (/** @type {boolean} */ force) => {
        const task = (refreshing ?? Promise.resolve()).then(() => refreshTheme({ force }));
        refreshing = task.finally(() => {
            if (refreshing === task) refreshing = null;
        });
        return task;
    };

    return {
        async start({ acpUrl, overviewSessions, overviewExcerptChars, brand, auth }) {
            // {§web-assets} Requests select entries, never filesystem paths.
            /** @type {import("./static-assets.js").AssetEntry[]} */
            const inventory = JSON.parse(await readFile(new URL("../dist/assets.json", import.meta.url), "utf8"));
            const resources = new Map(await Promise.all(inventory.map(async ([pathname, file, mediaType, encoded]) => /** @type {const} */ ([
                pathname,
                await readAsset(file, mediaType, encoded),
            ]))));
            const root = resources.get("/index.html");
            if (root === undefined) throw new Error("The web asset inventory must include index.html.");
            const rootHtml = (await readAssetBytes(root)).toString("utf8");
            const stylesheetPath = Documents.stylesheet(rootHtml);
            const scriptPaths = Documents.scripts(rootHtml);
            const stylesheetAsset = resources.get(stylesheetPath);
            if (!stylesheetAsset || stylesheetAsset.mediaType !== "text/css") {
                throw new Error("The application stylesheet is absent from the web asset inventory.");
            }
            const defaultManifest = resources.get("/manifest.webmanifest");
            const { brand: activeBrand, settingsTabs, themeSignature } = await loadBrandAssets(brand, resources);
            const documents = new Documents({
                stylesheetHref: stylesheetPath,
                scriptHrefs: scriptPaths,
                acpUrl,
                overviewSessions,
                overviewExcerptChars,
                brand: activeBrand,
                settingsTabs,
                auth,
            });
            loaded = {
                documents,
                resources,
                stylesheetPath,
                scriptPaths,
                acpUrl,
                overviewSessions,
                overviewExcerptChars,
                baseBrand: brand,
                activeBrand,
                settingsTabs,
                auth,
                defaultManifest,
                themeSignature,
            };
        },
        async reload() {
            await serializeRefresh(true);
        },
        async snapshot() {
            if (loaded === null) throw new Error("Web assets must be loaded before serving requests.");
            await serializeRefresh(false);
            return { documents: loaded.documents, resources: loaded.resources };
        },
    };
}

/** {§web-host} {§web-configuration} {§web-package}
 * @param {ModuleAssetSource} [assets]
 * @returns {import("../types/module.js").WebDaemonModule}
 */
export default function createModule(assets = productionAssets()) {
    /** @type {import("@plurnk/plurnk-modules").ContainedConfiguration[]} */
    const contained = [];
    /** @template T @param {() => T} read @returns {T | null} */
    const contain = (read) => {
        try { return read(); }
        catch (error) {
            if (!(error instanceof ConfigurationError)) throw error;
            contained.push({ key: error.key, message: error.message });
            return null;
        }
    };
    const enabled = contain(() => Knob.flag("PLURNK_WEB_ENABLED"));
    if (enabled !== true) {
        return {
            mounts: [],
            contained: Object.freeze(contained),
            setup() {},
            async start() {},
            async reload() {},
            stop() {},
            async close() {},
        };
    }
    const brand = parseBrandConfig(process.env);
    const auth = parseAuthConfig(process.env);
    const acpEndpoint = contain(() => parseAcpEndpoint(process.env.PLURNK_ACP_URL));
    const overviewSessions = contain(() => Knob.integer("PLURNK_WEB_OVERVIEW_SESSIONS", 1));
    const overviewExcerptChars = contain(() => Knob.integer("PLURNK_WEB_OVERVIEW_EXCERPT_CHARS", 1));
    const diagrams = Diagrams.create(contain);
    let stopped = false;
    /** @type {Set<Promise<void>>} */
    const requests = new Set();
    const stop = () => { stopped = true; };

    return {
        mounts: ["/"],
        contained: Object.freeze(contained),
        setup() {},
        async start(seam) {
            const oauthClientId = resolveOauthClientId(auth, seam.credentials?.face?.() ?? null, process.env);
            const effectiveAuth = oauthClientId === (auth.oauthClientId ?? null)
                ? auth
                : Object.freeze({ ...auth, oauthClientId });
            await assets.start({
                acpUrl: acpEndpoint?.acpUrl ?? null,
                overviewSessions,
                overviewExcerptChars,
                brand,
                auth: effectiveAuth,
            });

            /** @param {import("node:http").IncomingMessage} req @param {string | null} [styleNonce] */
            const responseHeadersFor = (req, styleNonce = null) => privateHeadersFor({
                acpHttpOrigin: acpEndpoint?.httpOrigin ?? null,
                acpWsOrigin: acpEndpoint?.wsOrigin ?? null,
                issuerOrigin: resolveIssuerOrigin(seam.credentials?.face?.() ?? null, req),
                styleNonce,
            });

            /** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
            const serve = async (req, res) => {
                const { documents, resources } = await assets.snapshot();
                const rawUrl = req.url ?? "/";
                const pathname = rawUrl.split("?")[0];
                const diagram = pathname === "/render/mermaid";
                const styleNonce = diagram ? null : randomBytes(16).toString("base64");
                const headers = responseHeadersFor(req, styleNonce);
                try {
                    if (diagram) {
                        if (req.method !== "POST") {
                            res.setHeader("allow", "POST");
                            throw new RequestError(405, "Use POST for diagram compilation.");
                        }
                        sameOriginRequest(req);
                        if (diagrams === null) {
                            throw new RequestError(503, "Diagram compilation is unavailable because its configuration is invalid.");
                        }
                        const credentials = seam.credentials ?? null;
                        if (credentials !== null) {
                            const admitted = await admitBearerRequest(
                                /** @type {import("@plurnk/plurnk-contracts").CredentialAuthority} */ (credentials),
                                req,
                                { domain: "web", codePrefix: "web/diagram" },
                            );
                            if ("problem" in admitted) {
                                const body = Buffer.from(JSON.stringify(admitted.problem));
                                res.writeHead(admitted.problem.status, {
                                    ...headers,
                                    "www-authenticate": admitted.challenge,
                                    "content-type": "application/problem+json",
                                    "content-length": body.byteLength,
                                });
                                res.end(body);
                                return;
                            }
                        }
                        await diagrams.serve(req, res);
                        return;
                    }
                    const directory = parseDirectory(pathname);
                    const filesDir = parseFilesDirectory(pathname);
                    const home = indexDocument(pathname) === "/index.html";
                    const searchPage = pathname === "/search" || pathname === "/search/";
                    const settingsIndex = indexDocument(pathname) === "/settings/index.html";
                    const settingsAbout = /^\/settings\/about\/?$/u.test(pathname);
                    const settingsSection = parseSettingsSection(pathname, documents.settingsSections);
                    const callback = pathname === "/auth/callback";

                    if (
                        directory !== null
                        || filesDir !== null
                        || home
                        || searchPage
                        || settingsIndex
                        || settingsAbout
                        || settingsSection !== null
                        || callback
                    ) {
                        if (req.method !== "GET" && req.method !== "HEAD") {
                            res.setHeader("allow", "GET, HEAD");
                            throw new RequestError(405, "Method not allowed.");
                        }
                        if (directory?.kind === "daemon") {
                            redirect(res, "/search", headers);
                            return;
                        }
                        if (filesDir?.kind === "root") {
                            redirect(res, "/", headers);
                            return;
                        }
                        if (settingsIndex) {
                            const qsIndex = rawUrl.indexOf("?");
                            const qs = qsIndex >= 0 ? rawUrl.slice(qsIndex) : "";
                            redirect(res, `/settings/service${qs}`, headers);
                            return;
                        }
                        if (settingsAbout) {
                            const qsIndex = rawUrl.indexOf("?");
                            const qs = qsIndex >= 0 ? rawUrl.slice(qsIndex) : "";
                            redirect(res, `/settings/help${qs}#about`, headers);
                            return;
                        }
                        if (acpEndpoint === null) {
                            throw new RequestError(503, "The web client is unavailable because PLURNK_ACP_URL is invalid.");
                        }
                        if (searchPage && (overviewSessions === null || overviewExcerptChars === null)) {
                            throw new RequestError(503, "Search is unavailable because its overview configuration is invalid.");
                        }
                        let body;
                        if (home) {
                            body = documents.home({ styleNonce });
                        } else if (callback) {
                            body = documents.callback({ styleNonce });
                        } else if (searchPage) {
                            const params = new URL(rawUrl, "http://search.local").searchParams;
                            body = documents.search({
                                workspace: params.get("workspace") ?? undefined,
                                session: params.get("session"),
                                q: params.get("q") ?? undefined,
                                status: params.get("status") ?? undefined,
                                kind: params.get("kind") ?? undefined,
                                filterWorkspace: params.get("filterWorkspace") ?? undefined,
                                styleNonce,
                            });
                        } else if (settingsSection !== null) {
                            const params = new URL(rawUrl, "http://settings.local").searchParams;
                            body = documents.settings(settingsSection, {
                                workspace: params.get("workspace") ?? undefined,
                                session: params.get("session"),
                                openCreate: params.get("new") === "1",
                                from: params.get("from"),
                                styleNonce,
                            });
                        } else if (filesDir !== null) {
                            const params = new URL(rawUrl, "http://files.local").searchParams;
                            body = documents.files(filesDir.workspace, {
                                file: params.get("file") ?? undefined,
                                styleNonce,
                            });
                        } else if (directory !== null) {
                            body = documents.session(directory.workspace, { styleNonce });
                        } else {
                            throw new RequestError(404, "The requested page does not exist.");
                        }
                        res.writeHead(200, {
                            ...headers,
                            "content-type": "text/html; charset=utf-8",
                            "content-length": body.byteLength,
                            "x-plurnk-theme-color": documents.themeColor,
                            ...(documents.themeCssHref !== null ? { "x-plurnk-theme-stylesheet": documents.themeCssHref } : {}),
                        });
                        res.end(req.method === "HEAD" ? undefined : body);
                        return;
                    }

                    if (req.method !== "GET" && req.method !== "HEAD") {
                        res.setHeader("allow", "GET, HEAD");
                        throw new RequestError(405, "Use GET or HEAD for this resource.");
                    }
                    const resource = resources.get(indexDocument(pathname));
                    if (resource === undefined) throw new RequestError(404, "The requested page or resource does not exist.");
                    if (pathname === BRAND_THEME_CSS_PATH) {
                        res.setHeader("cache-control", "no-cache");
                    }
                    await sendAsset(req, res, resource);
                } catch (error) {
                    if (!(error instanceof RequestError)) throw error;
                    const problemJson = !diagram && prefersProblemJson(req);
                    const body = diagram
                        ? Buffer.from(JSON.stringify(Problems.create("web", "diagram-request-rejected", error.status, error.message)))
                        : problemJson
                            ? Buffer.from(JSON.stringify(createRouteProblem(error.status, error.message)))
                            : documents.error(error.status, error.message, { styleNonce });
                    res.writeHead(error.status, {
                        ...(problemJson ? responseHeadersFor(req, null) : headers),
                        "content-type": diagram
                            ? "application/problem+json"
                            : problemJson
                                ? "application/problem+json; charset=utf-8"
                                : "text/html; charset=utf-8",
                        "content-length": body.byteLength,
                    });
                    res.end(req.method === "HEAD" ? undefined : body);
                } finally {
                    if (diagram) req.resume();
                }
            };

            // {§web-route-settlement} Every admitted handler retains its host resources until settlement.
            seam.registerHttpRoute("/", async (req, res) => {
                if (stopped) {
                    const body = Buffer.from(JSON.stringify(Problems.create("web", "service-stopping", 503, "The PLURNK service is shutting down.")));
                    res.writeHead(503, { ...privateHeaders, "content-type": "application/problem+json", "content-length": body.byteLength });
                    res.end(req.method === "HEAD" ? undefined : body);
                    req.resume();
                    return;
                }
                const request = serve(req, res);
                requests.add(request);
                try { await request; }
                finally { requests.delete(request); }
            });
        },
        async reload() {
            await assets.reload?.();
        },
        stop,
        async close() {
            stop();
            const cleanup = new AsyncDisposableStack();
            cleanup.defer(() => assets.close?.());
            cleanup.defer(async () => { await Promise.allSettled(requests); });
            cleanup.defer(() => diagrams?.close());
            await cleanup.disposeAsync();
        },
    };
}
