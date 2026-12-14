import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv, promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";
import { DEFAULT_BRAND, loadBrandAssets, parseReloadableThemeBrand, statThemeSignature } from "../src/brand.js";
import { DEFAULT_AUTH_CONFIG } from "../src/http.js";
import createModule from "../src/module.js";
import { readAssetBytes } from "../src/static-assets.js";
import prepareAssets from "./assets.mjs";
import { MEDIA_TYPES, buildWeb } from "./build.mjs";

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const CODECS = /** @type {const} */ ([["br", compressBrotli], ["gzip", compressGzip]]);

/**
 * {§web-asset-encoding} Pre-compress live assets in memory with the same Brotli/gzip discipline as dist/.
 * @param {Buffer} body
 * @param {string} mediaType
 * @returns {Promise<import("../src/static-assets.js").LoadedAsset>}
 */
async function encodeAsset(body, mediaType) {
    /** @type {Array<readonly [string, import("../src/static-assets.js").AssetRepresentation]>} */
    const variants = mediaType === "text/html" ? [] : (await Promise.all(CODECS.map(async ([encoding, compress]) => {
        const bytes = /** @type {Buffer} */ (await compress(body));
        return bytes.byteLength < body.byteLength ? /** @type {const} */ ([encoding, { byteLength: bytes.byteLength, body: bytes }]) : null;
    }))).filter((entry) => entry !== null);
    /** @type {Map<string, import("../src/static-assets.js").AssetRepresentation>} */
    const representations = new Map([["identity", { byteLength: body.byteLength, body }], ...variants]);
    const preferred = [...representations].toSorted(([, a], [, b]) => a.byteLength - b.byteLength).map(([encoding]) => encoding);
    return { mediaType, representations, preferred };
}

/** @param {string} directory */
async function treeSignature(directory) {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    const files = entries
        .filter((entry) => entry.isFile())
        .map((entry) => resolve(entry.parentPath, entry.name))
        .sort();
    const parts = await Promise.all(files.map(async (file) => {
        const info = await stat(file);
        return `${relative(directory, file)}:${info.size}:${info.mtimeMs}`;
    }));
    return parts.join("\n");
}

/**
 * {§web-build} Live-source development module: compiles `web/`, `src/shells/`, and `src/documents.js`
 * into a disposable directory whenever source mtime/size changes, preserving production CSP and
 * compressed asset negotiation without restarting the daemon.
 *
 * @param {{
 *   webRoot?: URL,
 *   documentsUrl?: URL,
 *   shellsDir?: URL,
 * }} [options]
 */
export default function createDevModule(options = {}) {
    const webRoot = options.webRoot ?? new URL("../web/", import.meta.url);
    const documentsUrl = options.documentsUrl ?? new URL("../src/documents.js", import.meta.url);
    const shellsDir = options.shellsDir ?? new URL("./shells/", documentsUrl);
    const webDir = fileURLToPath(webRoot);
    const documentsPath = fileURLToPath(documentsUrl);
    const shellsPath = fileURLToPath(shellsDir);
    const templatesDir = new URL("./templates/", webRoot);
    for (const [key, value] of Object.entries(parseEnv(readFileSync(new URL("../.env.defaults", import.meta.url), "utf8")))) {
        if (value !== undefined) process.env[key] ??= value;
    }

    /** @type {string | null} */
    let outDir = null;
    /** @type {import("../src/module.js").DocumentKnobs | null} */
    let knobs = null;
    let currentSignature = "";
    let currentDocumentsMtime = -1;
    let generation = 0;
    /** @type {typeof import("../src/documents.js").default | null} */
    let DocumentsClass = null;
    /** @type {{ documents: import("../src/documents.js").default, resources: Map<string, import("../src/module.js").LoadedAsset>, stylesheetPath: string, scriptPaths: readonly string[] } | null} */
    let compiled = null;
    /** @type {Promise<void> | null} */
    let building = null;

    async function sourceSignature() {
        const themeFile = knobs?.brand?.themeCssFile ?? null;
        const [webSig, shellsSig, docStat, themeSig] = await Promise.all([
            treeSignature(webDir),
            treeSignature(shellsPath),
            stat(documentsPath),
            statThemeSignature(themeFile),
        ]);
        return {
            signature: `${webSig}\n@shells:${shellsSig}\n@documents:${docStat.size}:${docStat.mtimeMs}\n@theme:${themeSig}`,
            docMtime: docStat.mtimeMs,
        };
    }

    async function ensureCurrent() {
        const { signature, docMtime } = await sourceSignature();
        if (compiled !== null && signature === currentSignature) return compiled;
        if (building !== null) {
            await building;
            if (compiled !== null && (await sourceSignature()).signature === currentSignature) return compiled;
        }
        building = (async () => {
            if (outDir === null) outDir = await mkdtemp(join(tmpdir(), "plurnk-web-dev-"));
            if (DocumentsClass === null || docMtime !== currentDocumentsMtime) {
                generation += 1;
                const mod = await import(`${pathToFileURL(documentsPath).href}?v=${generation}`);
                DocumentsClass = mod.default;
                currentDocumentsMtime = docMtime;
            }
            await buildWeb({
                webRoot,
                outDir,
                write: true,
                compress: false,
                prepare: false,
            });
            const currentOutDir = outDir;
            const entries = (await readdir(currentOutDir, { recursive: true, withFileTypes: true }))
                .filter((entry) => {
                    if (!entry.isFile()) return false;
                    if (entry.name.endsWith(".br") || entry.name.endsWith(".gz")) return false;
                    if ((entry.name === "assets.json" || entry.name === "templates.html") && resolve(entry.parentPath) === resolve(currentOutDir)) {
                        return false;
                    }
                    return true;
                });
            const assetPairs = await Promise.all(entries.map(async (entry) => {
                const full = resolve(entry.parentPath, entry.name);
                const rel = relative(currentOutDir, full).replaceAll("\\", "/");
                const mediaType = MEDIA_TYPES[extname(rel)];
                if (!mediaType) throw new Error(`Undeclared media type for built asset: ${rel}`);
                return /** @type {const} */ ([`/${rel}`, await encodeAsset(await readFile(full), mediaType)]);
            }));
            /** @type {Map<string, import("../src/module.js").LoadedAsset>} */
            const resources = new Map(assetPairs);
            const root = resources.get("/index.html");
            if (root === undefined) throw new Error("The web asset inventory must include index.html.");
            const rootHtml = (await readAssetBytes(root)).toString("utf8");
            const stylesheetPath = DocumentsClass.stylesheet(rootHtml);
            const scriptPaths = DocumentsClass.scripts(rootHtml);
            const stylesheetAsset = resources.get(stylesheetPath);
            if (!stylesheetAsset || stylesheetAsset.mediaType !== "text/css") {
                throw new Error("The application stylesheet is absent from the web asset inventory.");
            }
            const activeKnobs = knobs ?? {
                acpUrl: "/acp",
                overviewSessions: null,
                overviewExcerptChars: null,
                brand: DEFAULT_BRAND,
                auth: DEFAULT_AUTH_CONFIG,
            };
            const { brand: activeBrand, settingsTabs } = await loadBrandAssets(activeKnobs.brand, resources);
            const documents = new DocumentsClass({
                stylesheetHref: stylesheetPath,
                scriptHrefs: scriptPaths,
                templatesDir,
                shellsDir,
                ...activeKnobs,
                brand: activeBrand,
                settingsTabs,
            });
            compiled = { documents, resources, stylesheetPath, scriptPaths };
            currentSignature = (await sourceSignature()).signature;
        })();
        try {
            await building;
        } finally {
            building = null;
        }
        if (compiled === null) throw new Error("Development build produced no assets.");
        return compiled;
    }

    return createModule({
        async start(initialKnobs) {
            knobs = initialKnobs;
            if (compiled === null) {
                await prepareAssets(webRoot);
                await ensureCurrent();
                return;
            }
            if (DocumentsClass === null) {
                compiled = null;
                await ensureCurrent();
                return;
            }
            const { brand: activeBrand, settingsTabs } = await loadBrandAssets(initialKnobs.brand, compiled.resources);
            compiled = {
                ...compiled,
                documents: new DocumentsClass({
                    stylesheetHref: compiled.stylesheetPath,
                    scriptHrefs: compiled.scriptPaths,
                    templatesDir,
                    shellsDir,
                    ...initialKnobs,
                    brand: activeBrand,
                    settingsTabs,
                }),
            };
        },
        async reload() {
            if (knobs !== null) {
                try {
                    knobs = { ...knobs, brand: parseReloadableThemeBrand(knobs.brand, process.env) };
                    currentSignature = "";
                } catch {
                    // Retain last-known-good knobs on reload error.
                }
            }
        },
        async snapshot() {
            const state = await ensureCurrent();
            return { documents: state.documents, resources: state.resources };
        },
        async close() {
            if (outDir !== null) {
                const dir = outDir;
                outDir = null;
                await rm(dir, { recursive: true, force: true });
            }
        },
    });
}
