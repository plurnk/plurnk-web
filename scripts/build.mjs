import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";
import * as esbuild from "esbuild";
import { assembleTemplatesHtml } from "../src/documents.js";
import prepareAssets from "./assets.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO_NODE_MODULES = resolve(REPO_ROOT, "node_modules");

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const CODECS = /** @type {const} */ ([
    ["br", ".br", compressBrotli],
    ["gzip", ".gz", compressGzip],
]);

/** @type {Readonly<Record<string, string>>} */
export const MEDIA_TYPES = Object.freeze({
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".txt": "text/plain",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
});

/** @type {Readonly<Record<string, esbuild.Loader>>} */
export const ASSET_LOADERS = Object.freeze({
    ".woff2": "file",
    ".woff": "file",
    ".svg": "file",
    ".png": "file",
});

/**
 * Create an esbuild plugin that compiles `.css` imported by `.js` modules (such as lazy math
 * and syntax-highlight renderers) into standalone content-hashed `/assets/*.css` stylesheets
 * loaded via CSP-compliant same-origin `<link rel="stylesheet">` elements.
 *
 * @param {{
 *   readonly outDir: string,
 *   readonly write: boolean,
 *   readonly minify: boolean,
 *   readonly extraOutputs: Map<string, Uint8Array>,
 *   readonly metafiles: esbuild.Metafile[],
 * }} options
 * @returns {esbuild.Plugin}
 */
export function createLazyCssLinkPlugin({ outDir, write, minify, extraOutputs, metafiles }) {
    /** @type {Map<string, Promise<string>>} */
    const compiledHrefByKey = new Map();
    return {
        name: "plurnk-lazy-css-link",
        setup(build) {
            build.onLoad({ filter: /\.css$/ }, async (args) => {
                const stem = basename(args.path, ".css") === "Temml-Local"
                    ? "math-renderer"
                    : basename(args.path, ".css") === "code-highlight"
                        ? "code-highlight-renderer"
                        : basename(args.path, ".css");
                const cacheKey = `${stem}:${args.path}`;
                let pending = compiledHrefByKey.get(cacheKey);
                if (!pending) {
                    pending = (async () => {
                        const sub = await esbuild.build({
                            absWorkingDir: REPO_ROOT,
                            nodePaths: [REPO_NODE_MODULES],
                            entryPoints: { [stem]: args.path },
                            bundle: true,
                            minify,
                            sourcemap: false,
                            legalComments: "none",
                            outdir: outDir,
                            entryNames: "assets/[name]-[hash]",
                            assetNames: "assets/[name]-[hash]",
                            loader: ASSET_LOADERS,
                            metafile: true,
                            write,
                        });
                        if (sub.metafile) metafiles.push(sub.metafile);
                        if (!write && sub.outputFiles) {
                            for (const file of sub.outputFiles) {
                                const rel = relative(outDir, file.path).replaceAll("\\", "/");
                                extraOutputs.set(rel, file.contents);
                            }
                        }
                        const cssRel = Object.keys(sub.metafile?.outputs ?? {})
                            .map((outPath) => relative(outDir, resolve(REPO_ROOT, outPath)).replaceAll("\\", "/"))
                            .find((rel) => rel.endsWith(".css"));
                        if (!cssRel) {
                            throw new Error(`Failed to emit lazy stylesheet for ${args.path}`);
                        }
                        return `/${cssRel}`;
                    })();
                    compiledHrefByKey.set(cacheKey, pending);
                }
                const href = await pending;
                const contents = [
                    `const href = ${JSON.stringify(href)};`,
                    "let ready;",
                    'if (typeof document !== "undefined") {',
                    '    const existing = document.head.querySelector(`link[rel="stylesheet"][href="${href}"]`);',
                    "    if (!existing) {",
                    '        const link = document.createElement("link");',
                    '        link.rel = "stylesheet";',
                    "        link.href = href;",
                    "        ready = new Promise((resolveLink, rejectLink) => {",
                    '            link.addEventListener("load", () => resolveLink(), { once: true });',
                    '            link.addEventListener("error", () => rejectLink(new Error(`Failed to load ${href}`)), { once: true });',
                    "        });",
                    "        document.head.append(link);",
                    "    }",
                    "}",
                    "await ready;",
                ].join("\n");
                return { contents, loader: "js" };
            });
        },
    };
}

/**
 * Extract the owning `node_modules/<pkg>` directory from an resolved file path.
 * @param {string} absInput
 * @returns {string | null}
 */
function findBundledPackageDir(absInput) {
    const normalized = absInput.replaceAll("\\", "/");
    const marker = "/node_modules/";
    const idx = normalized.lastIndexOf(marker);
    if (idx === -1) return null;
    const after = normalized.slice(idx + marker.length);
    const parts = after.split("/");
    const pkgSegments = parts[0]?.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1);
    if (pkgSegments.length === 0 || pkgSegments.some((s) => !s)) return null;
    return `${normalized.slice(0, idx + marker.length)}${pkgSegments.join("/")}`;
}

/**
 * Build `DEPENDENCIES-LICENSE.txt` deterministically from `esbuild` metafiles.
 * @param {readonly esbuild.Metafile[]} metafiles
 * @returns {Promise<string>}
 */
async function buildDependenciesLicenseText(metafiles) {
    /** @type {Set<string>} */
    const packageDirs = new Set();
    for (const meta of metafiles) {
        for (const rawInput of Object.keys(meta.inputs)) {
            if (rawInput.includes(":")) continue;
            const pkgDir = findBundledPackageDir(resolve(REPO_ROOT, rawInput));
            if (pkgDir !== null) packageDirs.add(pkgDir);
        }
    }

    /** @type {Array<{ readonly name: string, readonly section: string }>} */
    const sections = [];
    /** @type {Set<string>} */
    const seenPackages = new Set();

    for (const pkgDir of [...packageDirs].toSorted()) {
        const manifestRaw = await readFile(join(pkgDir, "package.json"), "utf8");
        const manifest = JSON.parse(manifestRaw);
        const name = typeof manifest.name === "string" ? manifest.name : basename(pkgDir);
        const version = typeof manifest.version === "string" ? manifest.version : "0.0.0";
        const key = `${name}@${version}`;
        if (seenPackages.has(key)) continue;
        seenPackages.add(key);

        const licenseId = typeof manifest.license === "string"
            ? manifest.license
            : (typeof manifest.license?.type === "string" ? manifest.license.type : "UNLICENSED");

        const entries = await readdir(pkgDir);
        const licenseFile = entries
            .filter((entry) => /^(?:licen[cs]e|copying)(?:\..+)?$/iu.test(entry))
            .toSorted((a, b) => a.length - b.length || a.localeCompare(b))[0];

        let licenseBody = "";
        if (licenseFile !== undefined) {
            licenseBody = (await readFile(join(pkgDir, licenseFile), "utf8")).trim();
        }
        const heading = `## ${name} - ${version} (${licenseId})`;
        const section = licenseBody.length > 0 ? `${heading}\n\n${licenseBody}` : heading;
        sections.push({ name, section });
    }

    sections.sort((a, b) => a.name.localeCompare(b.name));
    return `${sections.map((item) => item.section).join("\n\n")}\n`;
}

/**
 * Discover HTML page entries under `webDir` (excluding `templates/` and `public/`).
 * @param {string} webDir
 * @returns {Promise<string[]>}
 */
async function discoverHtmlPages(webDir) {
    const entries = await readdir(webDir, { recursive: true, withFileTypes: true });
    return entries
        .filter((entry) => {
            if (!entry.isFile() || !entry.name.endsWith(".html")) return false;
            const rel = relative(webDir, resolve(entry.parentPath, entry.name)).replaceAll("\\", "/");
            return !rel.startsWith("templates/") && !rel.startsWith("public/");
        })
        .map((entry) => resolve(entry.parentPath, entry.name))
        .toSorted();
}

/**
 * Assemble a compiled HTML page by rewriting `/styles/index.css` and `/app.js` to their
 * hashed output paths and injecting the `<template>` partial bank before `</body>`.
 *
 * @param {string} sourceHtml
 * @param {{ readonly stylesheetHref: string, readonly scriptHref: string, readonly templatesHtml: string }} options
 * @returns {string}
 */
export function assembleCompiledHtml(sourceHtml, { stylesheetHref, scriptHref, templatesHtml }) {
    let html = sourceHtml
        .replace('href="/styles/index.css"', () => `href="${stylesheetHref}"`)
        .replace('src="/app.js"', () => `src="${scriptHref}"`);
    if (templatesHtml.length > 0) {
        html = html.replace("</body>", () => `${templatesHtml}\n</body>`);
    }
    return html;
}

/**
 * Bundle an arbitrary browser JS entry in memory for isolated component fixtures.
 * @param {string} entryPath
 * @returns {Promise<{
 *   readonly entryScriptHref: string,
 *   readonly assets: ReadonlyMap<string, { readonly body: Buffer, readonly type: string }>,
 * }>}
 */
export async function bundleBrowserEntry(entryPath) {
    const virtualOutDir = resolve(REPO_ROOT, "dist");
    /** @type {Map<string, Uint8Array>} */
    const extraOutputs = new Map();
    /** @type {esbuild.Metafile[]} */
    const metafiles = [];

    const result = await esbuild.build({
        absWorkingDir: REPO_ROOT,
        nodePaths: [REPO_NODE_MODULES],
        entryPoints: [entryPath],
        bundle: true,
        splitting: true,
        format: "esm",
        target: "esnext",
        minify: true,
        sourcemap: false,
        legalComments: "none",
        outdir: virtualOutDir,
        entryNames: "assets/[name]-[hash]",
        chunkNames: "assets/[name]-[hash]",
        assetNames: "assets/[name]-[hash]",
        loader: ASSET_LOADERS,
        plugins: [createLazyCssLinkPlugin({ outDir: virtualOutDir, write: false, minify: true, extraOutputs, metafiles })],
        metafile: true,
        write: false,
    });

    /** @type {Map<string, { readonly body: Buffer, readonly type: string }>} */
    const assets = new Map();
    for (const file of result.outputFiles ?? []) {
        const rel = relative(virtualOutDir, file.path).replaceAll("\\", "/");
        const type = MEDIA_TYPES[extname(rel)] ?? "application/octet-stream";
        assets.set(`/${rel}`, { body: Buffer.from(file.contents), type });
    }
    for (const [rel, contents] of extraOutputs) {
        const type = MEDIA_TYPES[extname(rel)] ?? "application/octet-stream";
        assets.set(`/${rel}`, { body: Buffer.from(contents), type });
    }

    const absEntry = resolve(entryPath);
    let entryRel = null;
    for (const [outPath, info] of Object.entries(result.metafile?.outputs ?? {})) {
        if (info.entryPoint && resolve(REPO_ROOT, info.entryPoint) === absEntry) {
            entryRel = relative(virtualOutDir, resolve(REPO_ROOT, outPath)).replaceAll("\\", "/");
            break;
        }
    }
    if (!entryRel) {
        throw new Error(`Failed to locate bundled entry output for ${entryPath}`);
    }

    return {
        entryScriptHref: `/${entryRel}`,
        assets,
    };
}

/**
 * {§web-build} {§web-assets} {§web-asset-encoding}
 * Compile `web/` into `outDir` directly via `esbuild`, generating `DEPENDENCIES-LICENSE.txt`,
 * static HTML with inlined `web/templates/*.html` banks, Brotli/gzip sidecars, and `assets.json`.
 *
 * @param {{
 *   readonly webRoot?: URL,
 *   readonly outDir?: string,
 *   readonly write?: boolean,
 *   readonly compress?: boolean,
 *   readonly prepare?: boolean,
 * }} [options]
 */
export async function buildWeb({
    webRoot = new URL("../web/", import.meta.url),
    outDir = fileURLToPath(new URL("../dist/", import.meta.url)),
    write = true,
    compress = write,
    prepare = write,
} = {}) {
    const webDir = fileURLToPath(webRoot);
    const absOutDir = resolve(outDir);

    if (prepare) {
        await prepareAssets(webRoot);
    }
    if (write) {
        await rm(absOutDir, { recursive: true, force: true });
        await mkdir(absOutDir, { recursive: true });
        const publicDir = join(webDir, "public");
        await cp(publicDir, absOutDir, { recursive: true });
    }

    /** @type {Map<string, Uint8Array>} */
    const extraOutputs = new Map();
    /** @type {esbuild.Metafile[]} */
    const metafiles = [];

    const [jsResult, cssResult] = await Promise.all([
        esbuild.build({
            absWorkingDir: REPO_ROOT,
            nodePaths: [REPO_NODE_MODULES],
            entryPoints: [join(webDir, "app.js")],
            bundle: true,
            splitting: true,
            format: "esm",
            target: "esnext",
            minify: true,
            sourcemap: false,
            legalComments: "none",
            outdir: absOutDir,
            entryNames: "assets/[name]-[hash]",
            chunkNames: "assets/[name]-[hash]",
            assetNames: "assets/[name]-[hash]",
            loader: ASSET_LOADERS,
            plugins: [createLazyCssLinkPlugin({ outDir: absOutDir, write, minify: true, extraOutputs, metafiles })],
            metafile: true,
            write,
        }),
        esbuild.build({
            absWorkingDir: REPO_ROOT,
            nodePaths: [REPO_NODE_MODULES],
            entryPoints: [join(webDir, "styles", "index.css")],
            bundle: true,
            minify: true,
            sourcemap: false,
            legalComments: "none",
            outdir: absOutDir,
            entryNames: "assets/[name]-[hash]",
            assetNames: "assets/[name]-[hash]",
            loader: ASSET_LOADERS,
            metafile: true,
            write,
        }),
    ]);

    if (jsResult.metafile) metafiles.push(jsResult.metafile);
    if (cssResult.metafile) metafiles.push(cssResult.metafile);

    const appEntryAbs = resolve(webDir, "app.js");
    const cssEntryAbs = resolve(webDir, "styles", "index.css");

    let scriptRel = null;
    for (const [outPath, info] of Object.entries(jsResult.metafile?.outputs ?? {})) {
        if (info.entryPoint && resolve(REPO_ROOT, info.entryPoint) === appEntryAbs) {
            scriptRel = relative(absOutDir, resolve(REPO_ROOT, outPath)).replaceAll("\\", "/");
            break;
        }
    }
    let stylesheetRel = null;
    for (const [outPath, info] of Object.entries(cssResult.metafile?.outputs ?? {})) {
        if (info.entryPoint && resolve(REPO_ROOT, info.entryPoint) === cssEntryAbs) {
            stylesheetRel = relative(absOutDir, resolve(REPO_ROOT, outPath)).replaceAll("\\", "/");
            break;
        }
    }
    if (!scriptRel || !stylesheetRel) {
        throw new Error("esbuild did not produce expected app.js and index.css entry outputs.");
    }

    const scriptHref = `/${scriptRel}`;
    const stylesheetHref = `/${stylesheetRel}`;

    /** @type {Map<string, Buffer>} */
    const memoryFiles = new Map();
    if (!write) {
        for (const file of [...(jsResult.outputFiles ?? []), ...(cssResult.outputFiles ?? [])]) {
            const rel = relative(absOutDir, file.path).replaceAll("\\", "/");
            memoryFiles.set(rel, Buffer.from(file.contents));
        }
        for (const [rel, contents] of extraOutputs) {
            memoryFiles.set(rel, Buffer.from(contents));
        }
    }

    const templatesHtml = assembleTemplatesHtml(new URL("./templates/", webRoot));
    const htmlPages = await discoverHtmlPages(webDir);
    for (const pagePath of htmlPages) {
        const relPage = relative(webDir, pagePath).replaceAll("\\", "/");
        const sourceHtml = await readFile(pagePath, "utf8");
        const compiledHtml = assembleCompiledHtml(sourceHtml, {
            stylesheetHref,
            scriptHref,
            templatesHtml,
        });
        if (write) {
            const destPath = join(absOutDir, relPage);
            await mkdir(dirname(destPath), { recursive: true });
            await writeFile(destPath, compiledHtml, "utf8");
        } else {
            memoryFiles.set(relPage, Buffer.from(compiledHtml, "utf8"));
        }
    }

    const licenseText = await buildDependenciesLicenseText(metafiles);
    if (write) {
        const vendorDir = join(absOutDir, "vendor");
        await mkdir(vendorDir, { recursive: true });
        await writeFile(join(vendorDir, "DEPENDENCIES-LICENSE.txt"), licenseText, "utf8");
    } else {
        memoryFiles.set("vendor/DEPENDENCIES-LICENSE.txt", Buffer.from(licenseText, "utf8"));
    }

    if (!write) {
        return {
            outDir: absOutDir,
            scriptHref,
            stylesheetHref,
            files: memoryFiles,
            inventory: [],
        };
    }

    // {§web-assets} An inventory makes every emitted asset required at startup.
    const emittedEntries = (await readdir(absOutDir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => {
            const file = relative(absOutDir, resolve(entry.parentPath, entry.name)).replaceAll("\\", "/");
            const type = MEDIA_TYPES[extname(file)];
            if (!type) throw new Error(`Undeclared media type for built asset: ${file}`);
            return /** @type {const} */ ([`/${file}`, file, type]);
        })
        .toSorted(([a], [b]) => a.localeCompare(b));

    // {§web-asset-encoding} Sidecars belong to their resource, never the public URL inventory.
    const inventory = await Promise.all(emittedEntries.map(async ([pathname, file, type]) => {
        if (!compress || type === "text/html") {
            return [pathname, file, type, {}];
        }
        const body = await readFile(resolve(absOutDir, file));
        const encoded = await Promise.all(CODECS.map(async ([encoding, suffix, encode]) => {
            const bytes = /** @type {Buffer} */ (await encode(body));
            if (bytes.byteLength >= body.byteLength) return null;
            const target = `${file}${suffix}`;
            await writeFile(resolve(absOutDir, target), bytes);
            return /** @type {const} */ ([encoding, target]);
        }));
        return [pathname, file, type, Object.fromEntries(encoded.filter((item) => item !== null))];
    }));

    await writeFile(join(absOutDir, "templates.html"), `${templatesHtml}\n`, "utf8");
    await writeFile(join(absOutDir, "assets.json"), `${JSON.stringify(inventory, null, 2)}\n`, "utf8");
    return {
        outDir: absOutDir,
        scriptHref,
        stylesheetHref,
        files: memoryFiles,
        inventory,
    };
}

if (import.meta.main) {
    // Keep npm pack --json's stdout machine-readable, including during prepack.
    const { inventory } = await buildWeb();
    console.error(`Built ${inventory.length} production assets in dist/.`);
}
