import { spawn } from "node:child_process";
import { glob } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));

const UNIT_FILES = [
    "test/ime.test.js",
    "test/deadline.test.js",
    "test/engines.test.js",
    "test/acp-transport.test.js",
    "test/session-command-parser.test.js",
    "test/module.test.js",
    "test/route-settlement.test.js",
    "test/diagrams.test.js",
    "test/build.test.js",
    "test/development.test.js",
    "test/authoring.test.js",
    "test/directory-addresses.test.js",
    "test/oidc.test.js",
    "test/documents.test.js",
    "test/session-status.test.js",
    "test/watch-store.test.js",
    "test/file-merge.test.js",
    "test/capability-files.test.js",
    "test/settings-optin-session.test.js",
    "test/schedule-panel.test.js",
    "test/reading-slate.test.js",
    "test/history-pages.test.js",
    "test/conversation.test.js",
    "test/conversation-renderers.test.js",
    "test/conversation-gates.test.js",
    "test/conversation-observer.test.js",
    "test/package.test.js",
];

// Measured peak RSS per browser worker:
// - unit: Node + multi-engine Playwright fixtures (~1.5 GiB)
// - intg: Node + packed @plurnk/plurnk-service daemon + Piscina + Chromium/Firefox/WebKit (~2.5 GiB)
const UNIT_WORKER_BYTES = 1536 * 2 ** 20;
const INTG_WORKER_BYTES = 2560 * 2 ** 20;

const TIER_SPECS = {
    unit: {
        maxConcurrency: 6,
        workerBytes: UNIT_WORKER_BYTES,
        envOverride: "PLURNK_WEB_UNIT_CONCURRENCY",
        testTimeoutMs: 120_000,
        wallTimeoutMs: 8 * 60 * 1_000,
        nodeFlags: ["--env-file=.env.defaults"],
        resolveFiles: async () => UNIT_FILES,
    },
    intg: {
        maxConcurrency: 4,
        workerBytes: INTG_WORKER_BYTES,
        envOverride: "PLURNK_WEB_INTG_CONCURRENCY",
        testTimeoutMs: 300_000,
        wallTimeoutMs: 12 * 60 * 1_000,
        nodeFlags: ["--conditions=plurnk-dev", "--env-file=.env.defaults"],
        resolveFiles: async () => {
            /** @type {string[]} */
            const files = [];
            for await (const file of glob("test/intg/*.test.js", { cwd: rootDir })) {
                files.push(file);
            }
            return files.toSorted();
        },
    },
};

const [tierName, ...extraArgs] = process.argv.slice(2);
if ((tierName !== "unit" && tierName !== "intg") || extraArgs.length > 0) {
    throw new Error("Usage: node scripts/run-tests.mjs <unit|intg>");
}

const spec = TIER_SPECS[tierName];
const explicit = Number(process.env[spec.envOverride] ?? "");
const availMem = process.availableMemory();
const concurrency = Number.isInteger(explicit) && explicit > 0
    ? explicit
    : Math.max(
        1,
        Math.min(
            spec.maxConcurrency,
            availableParallelism(),
            Math.floor(availMem / spec.workerBytes),
        ),
    );

const files = await spec.resolveFiles();
if (files.length === 0) {
    throw new Error(`No test files resolved for tier '${tierName}'.`);
}

console.log(
    `[plurnk-web:${tierName}] concurrency=${concurrency} (${availableParallelism()} cores, ${Math.floor(availMem / 2 ** 20)} MiB available, ${files.length} files)`,
);

const args = [
    ...spec.nodeFlags,
    "--test",
    `--test-concurrency=${concurrency}`,
    `--test-timeout=${spec.testTimeoutMs}`,
    "--test-force-exit",
    ...files,
];

const child = spawn(process.execPath, args, {
    cwd: rootDir,
    stdio: "inherit",
    detached: process.platform !== "win32",
});

const killChildGroup = () => {
    try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
    } catch { /* already exited */ }
};

let timedOut = false;
const timer = setTimeout(() => {
    timedOut = true;
    console.error(`[plurnk-web:${tierName}] timed out after ${spec.wallTimeoutMs}ms; reaping process group.`);
    killChildGroup();
}, spec.wallTimeoutMs);
timer.unref?.();

for (const sig of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
    process.once(sig, () => {
        killChildGroup();
        process.exit(sig === "SIGINT" ? 130 : 143);
    });
}

const exitCode = await new Promise((resolve, reject) => {
    child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
    });
    child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(timedOut ? 124 : (code ?? 1));
    });
});

if (exitCode !== 0) process.exitCode = exitCode;
