import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import candidatePackages from "../test/candidate-packages.js";

const STEP_TIMEOUT_MS = 10 * 60 * 1000;

const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length) throw new Error("Usage: npm run test:candidate -- <packed-platform-directory>");
const resolvedDirectory = resolve(directory);
process.env.PLURNK_WEB_TEST_PACKAGES = resolvedDirectory;
const archives = await candidatePackages();
const checkout = fileURLToPath(new URL("../", import.meta.url));
const runExec = promisify(execFile);

/**
 * Spawn `npm` in its own process group with a hard wall-clock deadline so a hung browser or daemon
 * subprocess tree is reaped deterministically.
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number} [timeoutMs]
 */
const npm = (args, cwd, env = process.env, timeoutMs = STEP_TIMEOUT_MS) => new Promise((accept, reject) => {
    const child = spawn("npm", args, {
        cwd,
        env,
        stdio: "inherit",
        detached: process.platform !== "win32",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
        } catch { /* already exited */ }
    }, timeoutMs);
    timer.unref?.();
    child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
    });
    child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (timedOut) {
            reject(new Error(`npm ${args.join(" ")} timed out after ${timeoutMs}ms`));
            return;
        }
        if (code === 0) accept(undefined);
        else reject(new Error(`npm ${args.join(" ")} exited ${code ?? signal}`));
    });
});

// The gate proves the committed HEAD in a throwaway clone that shares the checkout's objects: the checkout, which may be the one
// a daemon serves, is only read.
const clone = await mkdtemp(join(tmpdir(), "plurnk-web-gate-"));
/** @param {string[]} args @param {string} cwd @returns {Promise<string>} */
const git = (args, cwd) => new Promise((accept, reject) => {
    execFile("git", args, { cwd, timeout: 60_000 }, (error, stdout) => error ? reject(error) : accept(stdout.trim()));
});
const head = await git(["rev-parse", "HEAD"], checkout);
console.log(`Gating ${head} in ${clone}`);
await git(["clone", "--quiet", "--shared", "--no-checkout", checkout, clone], checkout);
await git(["checkout", "--quiet", "--detach", head], clone);
try {
    const preCiManifestPath = join(clone, "package.json");
    const preCiManifestRaw = await readFile(preCiManifestPath, "utf8");
    const preCiLock = JSON.parse(await readFile(join(clone, "package-lock.json"), "utf8"));
    const preCiManifest = JSON.parse(preCiManifestRaw);
    if (preCiManifest.peerDependencies) {
        for (const peerName of Object.keys(preCiManifest.peerDependencies)) {
            if (peerName.startsWith("@plurnk/") && !Object.hasOwn(preCiLock.packages ?? {}, `node_modules/${peerName}`)) {
                delete preCiManifest.peerDependencies[peerName];
            }
        }
        await writeFile(preCiManifestPath, `${JSON.stringify(preCiManifest, null, 4)}\n`);
    }
    await npm(["ci", "--no-audit", "--no-fund"], clone);
    await writeFile(preCiManifestPath, preCiManifestRaw);
    await npm(["run", "deps:check"], clone);
    // Candidate public declarations, authorization specimens and substrate archives beside the locked registry graph.
    const substrateArchives = (await readdir(resolvedDirectory))
        .filter((name) => /^on_the_money-[^/]*\.tgz$/u.test(name))
        .map((name) => join(resolvedDirectory, name));
    const peerArchives = [
        ...archives.filter((path) => /\/plurnk-plurnk-(?:acp|client-kit|contracts|meta|mimetypes|modules|parser|schemes|spec-check)-/u.test(path)),
        ...substrateArchives,
    ];
    // Align the throwaway clone's @plurnk/* dependency and peer ranges to the candidate archive majors
    // so cross-major service release trains can gate against single-major peer contracts before publication.
    const candidateVersions = new Map();
    for (const archivePath of peerArchives) {
        const { stdout } = await runExec("tar", ["-xOf", archivePath, "package/package.json"], { maxBuffer: 4 * 1024 * 1024 });
        const pkg = JSON.parse(stdout);
        if (typeof pkg.name === "string" && pkg.name.startsWith("@plurnk/") && typeof pkg.version === "string") {
            candidateVersions.set(pkg.name, pkg.version);
        }
    }
    const cloneManifestPath = join(clone, "package.json");
    const cloneManifest = JSON.parse(await readFile(cloneManifestPath, "utf8"));
    let manifestChanged = false;
    for (const section of ["dependencies", "peerDependencies"]) {
        const entries = cloneManifest[section];
        if (!entries || typeof entries !== "object") continue;
        for (const [name, version] of candidateVersions) {
            if (Object.hasOwn(entries, name) && entries[name] !== `^${version}`) {
                entries[name] = `^${version}`;
                manifestChanged = true;
            }
        }
    }
    if (manifestChanged) {
        await writeFile(cloneManifestPath, `${JSON.stringify(cloneManifest, null, 4)}\n`);
    }
    await npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", ...peerArchives], clone);
    await npm(["test"], clone);

    // Stage one shared consumer installation of the packed @plurnk/plurnk-web tarball + candidate archives for parallel test:intg workers.
    const packDir = join(clone, ".candidate-pack");
    const consumerDir = join(clone, ".candidate-consumer");
    await mkdir(packDir, { recursive: true });
    await mkdir(consumerDir, { recursive: true });
    const { stdout: packStdout } = await runExec("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packDir], {
        cwd: clone,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 60_000,
    });
    const [packedWeb] = Object.values(JSON.parse(packStdout));
    if (!packedWeb?.filename) throw new Error("Failed to pack @plurnk/plurnk-web candidate tarball.");
    await writeFile(join(consumerDir, "package.json"), JSON.stringify({
        name: "web-candidate-intg-consumer",
        private: true,
        type: "module",
        overrides: {
            "@plurnk/plurnk-web": "$@plurnk/plurnk-web",
        },
    }));
    await npm([
        "install", "--ignore-scripts", "--no-audit", "--no-fund",
        ...archives, join(packDir, packedWeb.filename),
    ], consumerDir);
    await npm(["ls", "--all"], consumerDir);

    await npm(["run", "test:intg"], clone, {
        ...process.env,
        PLURNK_WEB_INSTALLED_CONSUMER: consumerDir,
    });
    await npm(["run", "test:installation"], clone);
} catch (error) {
    console.error(`The gate failed; its clone remains at ${clone}`);
    throw error;
}
await rm(clone, { recursive: true, force: true });
