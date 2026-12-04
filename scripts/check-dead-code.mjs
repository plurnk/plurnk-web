import { readFile, readdir } from "node:fs/promises";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));

const IMPORT_PATTERNS = [
    /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["'](\.[^"']+)["']/gu,
    /import\s*\(\s*["'](\.[^"']+)["']\s*\)/gu,
    /new\s+URL\s*\(\s*["'](\.[^"']+\.m?js)["']\s*,\s*import\.meta\.url\s*\)/gu,
    /resolve\s*\(\s*__dirname\s*,\s*["'](\.[^"']+\.m?js)["']\s*\)/gu,
    /fileURLToPath\s*\(\s*new\s+URL\s*\(\s*["'](\.[^"']+\.m?js)["']\s*,\s*import\.meta\.url\s*\)\s*\)/gu,
];

/**
 * Collect all `.js` / `.mjs` files under `dir`.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listJsFiles(dir) {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries
        .filter((e) => e.isFile() && (extname(e.name) === ".js" || extname(e.name) === ".mjs"))
        .map((e) => resolve(e.parentPath, e.name))
        .sort();
}

/**
 * Extract relative JS module specifiers from source text (stripping JSDoc `import(...)` type comments).
 * @param {string} source
 * @param {string} fromFile
 * @returns {string[]}
 */
function extractNeighborFiles(source, fromFile) {
    const codeOnly = source
        .replace(/\/\*[\s\S]*?\*\//gu, "")
        .replace(/^\s*\/\/.*$/gmu, "");
    /** @type {Set<string>} */
    const found = new Set();
    for (const pattern of IMPORT_PATTERNS) {
        for (const match of codeOnly.matchAll(pattern)) {
            const spec = match[1];
            if (!spec) continue;
            const clean = spec.split("?")[0].split("#")[0];
            if (!clean.endsWith(".js") && !clean.endsWith(".mjs")) continue;
            found.add(resolve(dirname(fromFile), clean));
        }
    }
    return [...found];
}

/**
 * Walk reachable files starting from `seeds`.
 * @param {readonly string[]} seeds
 * @param {ReadonlySet<string>} knownFiles
 * @returns {Promise<Set<string>>}
 */
async function walkReachable(seeds, knownFiles) {
    /** @type {Set<string>} */
    const visited = new Set();
    const queue = [...seeds];
    while (queue.length > 0) {
        const current = queue.pop();
        if (!current || visited.has(current) || !knownFiles.has(current)) continue;
        visited.add(current);
        const content = await readFile(current, "utf8");
        for (const dep of extractNeighborFiles(content, current)) {
            if (!visited.has(dep) && knownFiles.has(dep)) {
                queue.push(dep);
            }
        }
    }
    return visited;
}

const [srcFiles, webFiles, testFiles, scriptFiles] = await Promise.all([
    listJsFiles(resolve(rootDir, "src")),
    listJsFiles(resolve(rootDir, "web")),
    listJsFiles(resolve(rootDir, "test")),
    listJsFiles(resolve(rootDir, "scripts")),
]);

const allRepoFiles = new Set([
    ...srcFiles,
    ...webFiles,
    ...testFiles,
    ...scriptFiles,
    resolve(rootDir, "vite.config.js"),
]);

// 1. Runtime reachability: every file in `src/` and `web/` must be reachable from `src/module.js` or `web/app.js`.
const runtimeSeeds = [
    resolve(rootDir, "src/module.js"),
    resolve(rootDir, "web/app.js"),
];
const reachableRuntime = await walkReachable(runtimeSeeds, allRepoFiles);
const unreachableRuntime = [...srcFiles, ...webFiles].filter((f) => !reachableRuntime.has(f));

// 2. Test & script reachability: every file in `test/` must be reachable from `*.test.js` suites or `scripts/*.mjs`.
const testSuiteSeeds = [
    ...testFiles.filter((f) => f.endsWith(".test.js")),
    ...scriptFiles,
    resolve(rootDir, "vite.config.js"),
];
const reachableTests = await walkReachable(testSuiteSeeds, allRepoFiles);
const unreachableTests = testFiles.filter((f) => !reachableTests.has(f));

if (unreachableRuntime.length > 0 || unreachableTests.length > 0) {
    for (const file of unreachableRuntime) {
        console.error(`dead runtime module: ${relative(rootDir, file)}`);
    }
    for (const file of unreachableTests) {
        console.error(`orphaned test module: ${relative(rootDir, file)}`);
    }
    process.exit(1);
}
