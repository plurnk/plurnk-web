import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, constants as fsConstants, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv, promisify } from "node:util";
import candidatePackages from "./candidate-packages.js";
import startMockOidcIdp from "./mock-oidc-idp.js";
import startModel from "./model-fixture.js";

const run = promisify(execFile);
const webRepoRoot = fileURLToPath(new URL("../", import.meta.url));

/**
 * @typedef {object} SharedDaemonEntry
 * @property {Awaited<ReturnType<typeof startModel>>} model
 * @property {Awaited<ReturnType<typeof startMockOidcIdp>> | null} idp
 * @property {string} base
 * @property {Record<string, string>} headers
 * @property {() => Promise<void>} close
 */

/** @type {Map<string, Promise<SharedDaemonEntry>>} */
const sharedDaemons = new Map();

/**
 * Reuse one warm daemon + model fixture per `(authenticated, env)` configuration across isolated workspace tests.
 * @param {(overrides: Record<string, string>, verify: (base: string) => Promise<void>) => Promise<void>} withDaemon
 * @param {boolean} authenticated
 * @param {Record<string, string>} [env]
 */
export async function acquireSharedDaemon(withDaemon, authenticated, env = {}) {
    const key = JSON.stringify({
        authenticated,
        env: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
    });
    let pending = sharedDaemons.get(key);
    if (!pending) {
        pending = (async () => {
            const model = await startModel();
            /** @type {Awaited<ReturnType<typeof startMockOidcIdp>> | null} */
            let idp = null;
            const ready = Promise.withResolvers();
            const release = Promise.withResolvers();
            /** @type {Promise<void> | undefined} */
            let done;
            try {
                idp = authenticated ? await startMockOidcIdp({ autoApprove: true }) : null;
                done = withDaemon(
                    { ...model.env, ...(idp ? idp.env : {}), ...env },
                    async (base) => {
                        ready.resolve(base);
                        await release.promise;
                    },
                );
                done.catch((error) => ready.reject(error));
                const base = /** @type {string} */ (await ready.promise);
                /** @type {Record<string, string>} */
                const headers = {};
                if (idp) {
                    headers.Authorization = `Bearer ${idp.mintToken()}`;
                }
                const activeDone = done;
                const activeIdp = idp;
                return {
                    model,
                    idp: activeIdp,
                    base,
                    headers,
                    async close() {
                        release.resolve();
                        await Promise.allSettled([activeDone, model.close(), ...(activeIdp ? [activeIdp.close()] : [])]);
                    },
                };
            } catch (error) {
                sharedDaemons.delete(key);
                release.resolve();
                await Promise.allSettled([
                    ...(done ? [done] : []),
                    model.close(),
                    ...(idp ? [idp.close()] : []),
                ]);
                throw error;
            }
        })();
        sharedDaemons.set(key, pending);
    }
    return pending;
}

export async function closeSharedDaemons() {
    const entries = [...sharedDaemons.values()];
    sharedDaemons.clear();
    await Promise.allSettled(entries.map(async (entry) => {
        const resolved = await entry.catch(() => null);
        if (resolved) await resolved.close();
    }));
}

/** @type {Promise<{
 *   withDaemon: (overrides: Record<string, string>, verify: (base: string, daemon: any) => Promise<void>) => Promise<void>,
 *   startDaemon: (overrides?: Record<string, string>, userHome?: string) => Promise<any>,
 *   consumer: string | undefined,
 *   webPackage: string,
 *   workDir: string,
 *   cleanup: () => Promise<void>,
 * }> | null} */
let sharedHarness = null;

/**
 * Resolve a real `@plurnk/plurnk-service` daemon target:
 * - Installed candidate consumer (`PLURNK_WEB_INSTALLED_CONSUMER` or `PLURNK_WEB_TEST_PACKAGES`), or
 * - Local sibling/explicit checkout (`PLURNK_SERVICE_CHECKOUT` or `../plurnk-service`) wired directly to this `plurnk-web` checkout.
 */
export async function getDaemonHarness() {
    if (!sharedHarness) {
        sharedHarness = (async () => {
            const workDir = await mkdtemp(join(tmpdir(), "plurnk-web-intg-"));
            /** @type {Set<{ stop(): Promise<unknown> }>} */
            const activeDaemons = new Set();

            try {
                let consumer = process.env.PLURNK_WEB_INSTALLED_CONSUMER
                    ? resolve(process.env.PLURNK_WEB_INSTALLED_CONSUMER)
                    : undefined;
                let webPackage = webRepoRoot;
                /** @type {any} */
                let Launch;
                /** @type {string[]} */
                let command;
                /** @type {string} */
                let cwd;
                /** @type {Record<string, string>} */
                let floorEnv = {};

                if (!consumer && process.env.PLURNK_WEB_TEST_PACKAGES) {
                    const packages = await candidatePackages();
                    consumer = join(workDir, "consumer");
                    await mkdir(consumer, { recursive: true });
                    const { stdout } = await run("npm", ["pack", "--json", "--pack-destination", workDir], { cwd: webRepoRoot });
                    const [archive] = Object.values(JSON.parse(stdout));
                    await writeFile(join(consumer, "package.json"), JSON.stringify({
                        name: "web-intg-consumer",
                        private: true,
                        type: "module",
                        overrides: { "@plurnk/plurnk-web": "$@plurnk/plurnk-web" },
                    }));
                    await run(
                        "npm",
                        ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...packages, join(workDir, archive.filename)],
                        { cwd: consumer, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 },
                    );
                }

                if (consumer) {
                    webPackage = join(consumer, "node_modules", "@plurnk", "plurnk-web");
                    const consumerRequire = createRequire(join(consumer, "package.json"));
                    Launch = (await import(pathToFileURL(consumerRequire.resolve("@plurnk/plurnk-service/launch")).href)).default;
                    command = [join(consumer, "node_modules", ".bin", "plurnk-service"), "start"];
                    cwd = consumer;
                } else {
                    const explicitCheckout = process.env.PLURNK_SERVICE_CHECKOUT;
                    const serviceRoot = explicitCheckout
                        ? resolve(webRepoRoot, explicitCheckout)
                        : resolve(webRepoRoot, "../plurnk-service");
                    const entry = await realpath(join(serviceRoot, "plurnk-core", "src", "service.ts"));
                    await access(entry, fsConstants.R_OK);
                    const serviceRequire = createRequire(entry);
                    Launch = (await import(pathToFileURL(serviceRequire.resolve("@plurnk/plurnk-service/launch")).href)).default;

                    const pkgUrl = pathToFileURL(join(webRepoRoot, "package.json")).href;
                    const modUrl = pathToFileURL(join(webRepoRoot, "src", "module.js")).href;
                    const hookPath = join(workDir, "local-web-hook.mjs");
                    await writeFile(hookPath, [
                        'import { registerHooks } from "node:module";',
                        "registerHooks({",
                        "    resolve(specifier, context, nextResolve) {",
                        `        if (specifier === "@plurnk/plurnk-web/package.json") return { url: ${JSON.stringify(pkgUrl)}, shortCircuit: true };`,
                        `        if (specifier === "@plurnk/plurnk-web/module") return { url: ${JSON.stringify(modUrl)}, shortCircuit: true };`,
                        "        return nextResolve(specifier, context);",
                        "    },",
                        "});",
                        "",
                    ].join("\n"));

                    const rawDefaults = await readFile(join(webRepoRoot, ".env.defaults"), "utf8");
                    floorEnv = /** @type {Record<string, string>} */ (parseEnv(rawDefaults));
                    command = [
                        process.execPath,
                        "--conditions=plurnk-dev",
                        `--import=${pathToFileURL(hookPath).href}`,
                        entry,
                        "start",
                    ];
                    cwd = resolve(dirname(entry), "..");
                }

                const defaultHome = join(workDir, "home");
                await mkdir(defaultHome, { recursive: true });

                const startDaemon = (/** @type {Record<string, string>} */ overrides = {}, userHome = defaultHome) => Launch.start({
                    command,
                    cwd,
                    env: {
                        ...floorEnv,
                        PATH: process.env.PATH,
                        HOME: userHome,
                        XDG_CONFIG_HOME: join(userHome, ".config"),
                        XDG_DATA_HOME: join(userHome, ".local", "share"),
                        XDG_STATE_HOME: join(userHome, ".local", "state"),
                        XDG_CACHE_HOME: join(userHome, ".cache"),
                        XDG_RUNTIME_DIR: join(userHome, "run"),
                        PLURNK_SERVICE_PROPOSALS: "accept",
                        ...overrides,
                    },
                    host: "127.0.0.1",
                    port: 0,
                    readyTimeoutMs: 30_000,
                    stopGraceMs: 10_000,
                });

                /**
                 * @param {Record<string, string>} overrides
                 * @param {(base: string, daemon: any) => Promise<void>} verify
                 */
                const withDaemon = async (overrides, verify) => {
                    const scenarioHome = await mkdtemp(join(workDir, "scenario-"));
                    const daemon = await startDaemon(overrides, scenarioHome);
                    activeDaemons.add(daemon);
                    const failures = [];
                    try {
                        await verify(new URL("/", daemon.url).href, daemon);
                    } catch (error) {
                        failures.push(error);
                    }
                    try {
                        activeDaemons.delete(daemon);
                        assert.deepEqual(await daemon.stop(), { code: 0, signal: null }, daemon.stderr());
                    } catch (error) {
                        failures.push(error);
                    }
                    if (failures.length === 1) throw failures[0];
                    if (failures.length > 1) throw new AggregateError(failures, "Verification and daemon cleanup failed", { cause: failures[0] });
                };

                return {
                    withDaemon,
                    startDaemon,
                    consumer,
                    webPackage,
                    workDir,
                    async cleanup() {
                        await closeSharedDaemons();
                        await Promise.allSettled([...activeDaemons].map((daemon) => daemon.stop()));
                        activeDaemons.clear();
                        await rm(workDir, { recursive: true, force: true });
                    },
                };
            } catch (error) {
                sharedHarness = null;
                await rm(workDir, { recursive: true, force: true });
                throw error;
            }
        })();
    }
    return sharedHarness;
}

after(async () => {
    await closeSharedDaemons();
    if (sharedHarness) {
        const harness = await sharedHarness.catch(() => null);
        sharedHarness = null;
        if (harness) await harness.cleanup();
    }
});
