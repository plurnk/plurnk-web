import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { builtinModules } from "node:module";
import { test } from "node:test";

// {§web-package} The installed module resolves only what its manifest declares; hoisting is not a declaration.
test("{§web-package} every package the module imports is a declared dependency", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.deepEqual(Object.keys(manifest.peerDependencies ?? {}).toSorted(), [
        "@plurnk/plurnk-acp",
        "@plurnk/plurnk-client-kit",
        "@plurnk/plurnk-contracts",
        "@plurnk/plurnk-modules",
    ]);
    const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]);
    const directory = new URL("../src/", import.meta.url);
    const undeclared = [];
    for (const name of (await readdir(directory)).filter((file) => file.endsWith(".js")).toSorted()) {
        const source = await readFile(new URL(name, directory), "utf8");
        for (const [, specifier] of source.matchAll(/(?:^|[;\n])\s*(?:import\b[^;"']*?\bfrom\s+|import\s*\(\s*|import\s+)["']([^"'./][^"']*)["']/gu)) {
            if (specifier.startsWith("node:") || builtinModules.includes(specifier)) continue;
            const pkg = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
            if (!declared.has(pkg)) undeclared.push(`${name}: ${pkg}`);
        }
    }
    assert.deepEqual(undeclared, [], "a runtime import resolves through a declared dependency");
});

test("{§web-package} the package exports its native module, ships root defaults, and declares npm metadata", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(typeof manifest.description, "string");
    assert.ok(manifest.description.trim().length > 0, "package.json declares a non-empty description");
    assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0, "package.json declares non-empty keywords");
    assert.ok(
        manifest.keywords.every((kw) => typeof kw === "string" && kw.trim().length > 0),
        "every package.json keyword is a non-empty string",
    );
    assert.equal(manifest.bugs?.url, "https://github.com/plurnk/plurnk-web/issues");
    assert.deepEqual(manifest.exports, {
        "./module": {
            types: "./types/module.d.ts",
            default: "./src/module.js",
        },
        "./package.json": "./package.json",
    });
    assert.ok(manifest.files.includes(".env.defaults"));
    assert.ok(manifest.files.includes("src/shells/"));
    assert.ok(manifest.files.includes("types/module.d.ts"));
    assert.ok(manifest.files.includes("dist/"));
    const defaults = await readFile(new URL("../.env.defaults", import.meta.url), "utf8");
    assert.match(defaults, /^PLURNK_WEB_ENABLED=1$/mu);
    assert.match(defaults, /^PLURNK_WEB_OVERVIEW_SESSIONS=200$/mu);
});

test("{§web-package} browser ACP client info versions stay in lockstep with package.json and ondine stays zero-dependency", async () => {
    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const ondineManifest = JSON.parse(await readFile(new URL("../node_modules/ondine/package.json", import.meta.url), "utf8"));
    const { webVersion } = await import("../web/endpoints.js");
    assert.equal(manifest.dependencies.ondine, "0.0.2");
    assert.deepEqual(Object.keys(ondineManifest.dependencies ?? {}), [], "ondine runtime package must carry zero dependencies");
    assert.equal(webVersion(), manifest.version, "webVersion() fallback matches package.json#version");
    for (const relativePath of ["../web/session-agent.js", "../web/management-action.js"]) {
        const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
        assert.match(
            source,
            /info:\s*\{\s*name:\s*"@plurnk\/plurnk-web",\s*version:\s*webVersion\(\)\s*\}/u,
            `${relativePath} delegates ACP client info.version to webVersion()`,
        );
    }
});

test("{§web-package} deps:check and deps:drift enforce caret range grammar, watched ledger, whileLatest waiver predicates, single-major peers, and allowScripts", async () => {
    const { evaluateDepsPolicy, runDepsCheck, waiverMatchesLatest } = await import("../scripts/deps-check.mjs");
    const { evaluateDriftAge, evaluateRegistryDrift } = await import("../scripts/deps-drift.mjs");
    assert.deepEqual(await runDepsCheck(), []);

    const [policyRaw, manifestRaw, lockfileRaw] = await Promise.all([
        readFile(new URL("../deps-waivers.json", import.meta.url), "utf8"),
        readFile(new URL("../package.json", import.meta.url), "utf8"),
        readFile(new URL("../package-lock.json", import.meta.url), "utf8"),
    ]);
    const policy = JSON.parse(policyRaw);
    const manifest = JSON.parse(manifestRaw);
    const lockfile = JSON.parse(lockfileRaw);

    const adHocExact = structuredClone(manifest);
    adHocExact.devDependencies.esbuild = "0.28.2";
    assert.ok(
        evaluateDepsPolicy({ policy, manifest: adHocExact, lockfile })
            .some((v) => v.includes("devDependencies.esbuild requires caret range '^x.y.z'")),
    );

    const unionPeer = structuredClone(manifest);
    unionPeer.peerDependencies["@plurnk/plurnk-acp"] = "^5.0.0 || ^6.0.0";
    assert.ok(
        evaluateDepsPolicy({ policy, manifest: unionPeer, lockfile })
            .some((v) => v.includes("peerDependencies.@plurnk/plurnk-acp requires single-major caret range")),
    );

    const unreviewedScript = structuredClone(lockfile);
    unreviewedScript.packages["node_modules/native-addon"] = { version: "1.0.0", hasInstallScript: true };
    assert.ok(
        evaluateDepsPolicy({ policy, manifest, lockfile: unreviewedScript })
            .some((v) => v.includes("allowScripts does not review install script for native-addon@1.0.0")),
    );

    const missingWhileLatest = structuredClone(policy);
    delete missingWhileLatest.waivers.ondine.whileLatest;
    assert.ok(
        evaluateDepsPolicy({ policy: missingWhileLatest, manifest, lockfile })
            .some((v) => v.includes("waiver for ondine requires") && v.includes("whileLatest")),
    );

    for (const badPredicate of ["", ">=0.0.4", "^0.0.3", "<0.0", "< 0.0.4"]) {
        const malformedWhileLatest = structuredClone(policy);
        malformedWhileLatest.waivers.ondine.whileLatest = badPredicate;
        assert.ok(
            evaluateDepsPolicy({ policy: malformedWhileLatest, manifest, lockfile })
                .some((v) => v.includes("waiver for ondine requires") && v.includes("whileLatest")),
            `malformed whileLatest '${badPredicate}' fails deps:check`,
        );
    }

    assert.equal(waiverMatchesLatest({ whileLatest: "<0.0.4" }, "0.0.2"), true);
    assert.equal(waiverMatchesLatest({ whileLatest: "<0.0.4" }, "0.0.3"), true);
    assert.equal(waiverMatchesLatest({ whileLatest: "<0.0.4" }, "0.0.4"), false);
    assert.equal(waiverMatchesLatest({ whileLatest: "<0.0.4" }, "0.1.0"), false);
    assert.equal(waiverMatchesLatest({ whileLatest: "<=0.0.3" }, "0.0.3"), true);
    assert.equal(waiverMatchesLatest({ whileLatest: "<=0.0.3" }, "0.0.4"), false);
    assert.equal(waiverMatchesLatest({ whileLatest: "0.0.3" }, "0.0.2"), false);
    assert.equal(waiverMatchesLatest({ whileLatest: "0.0.3" }, "0.0.3"), true);
    assert.equal(waiverMatchesLatest({ whileLatest: "0.0.3" }, "0.0.4"), false);
    assert.equal(waiverMatchesLatest({ whileLatest: "0.0.3" }, "0.0.3-alpha.1"), false);

    const activeWaiverDrift = evaluateRegistryDrift({
        results: [{ section: "dependencies", name: "ondine", spec: "0.0.2", latest: "0.0.3" }],
        lock: lockfile,
        policy,
    });
    assert.deepEqual(activeWaiverDrift.blockers, []);
    assert.equal(activeWaiverDrift.waived.length, 1);
    assert.equal(activeWaiverDrift.waived[0].name, "ondine");
    assert.equal(activeWaiverDrift.waived[0].latest, "0.0.3");
    assert.equal(activeWaiverDrift.waived[0].whileLatest, "<0.0.4");

    for (const bumpedLatest of ["0.0.4", "0.1.0"]) {
        const expiredWaiverDrift = evaluateRegistryDrift({
            results: [{ section: "dependencies", name: "ondine", spec: "0.0.2", latest: bumpedLatest }],
            lock: lockfile,
            policy,
        });
        assert.deepEqual(expiredWaiverDrift.waived, []);
        assert.equal(expiredWaiverDrift.blockers.length, 1);
        assert.match(expiredWaiverDrift.blockers[0], /waiver self-expired.*moved past whileLatest '<0\.0\.4'/u);
    }

    const expiredNow = Date.parse("2027-02-01T00:00:00Z");
    assert.equal(evaluateDriftAge(policy, expiredNow).length, 2);
});
