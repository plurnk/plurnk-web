// {§web-package} Live registry freshness, watched verification age budget, self-expiring waiver predicates, and ownerVeto gate.
import { readFile } from "node:fs/promises";
import { hasValidWaiver, runDepsCheck, waiverMatchesLatest } from "./deps-check.mjs";

const UNREACHABLE_RE = /network timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT|FETCH_ERROR|fetch failed|socket hang up|timed out/iu;
const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const DAY_MS = 86_400_000;

/**
 * @param {any} policy
 * @param {number} [nowMs]
 * @returns {string[]}
 */
export const evaluateDriftAge = (policy, nowMs = Date.now()) => {
    /** @type {string[]} */
    const violations = [];
    for (const entry of policy?.watched ?? []) {
        const verifiedMs = Date.parse(`${String(entry.verifiedAt)}T00:00:00Z`);
        if (Number.isNaN(verifiedMs)) {
            violations.push(`${entry.name}: invalid verifiedAt '${String(entry.verifiedAt)}'`);
            continue;
        }
        const elapsedDays = Math.floor((nowMs - verifiedMs) / DAY_MS);
        if (elapsedDays > entry.budgetDays) {
            violations.push(
                `${entry.name}: verifiedAt ${entry.verifiedAt} is ${elapsedDays}d old (budget: ${entry.budgetDays}d) — ` +
                `inspect 'npm view ${entry.name} version' and bump or refresh verifiedAt in deps-waivers.json`,
            );
        }
    }
    return violations;
};

/**
 * @param {{
 *   results: Array<{ section: string, name: string, spec: string, latest: string }>,
 *   lock: any,
 *   policy: any,
 * }} input
 * @returns {{
 *   blockers: string[],
 *   waived: Array<{ name: string, from: string, latest: string, whileLatest: string, issue: string, lane: string }>,
 * }}
 */
export const evaluateRegistryDrift = ({ results, lock, policy }) => {
    const waivers = policy?.waivers ?? {};
    const ownerVeto = new Set(Array.isArray(policy?.ownerVeto) ? policy.ownerVeto : []);
    /** @type {string[]} */
    const blockers = [];
    /** @type {Array<{ name: string, from: string, latest: string, whileLatest: string, issue: string, lane: string }>} */
    const waived = [];
    for (const { section, name, spec, latest } of results) {
        const floor = spec.replace(/^\^/u, "");
        const locked = lock?.packages?.[`node_modules/${name}`]?.version;
        if (floor === latest && locked === latest) continue;
        if (hasValidWaiver(waivers, ownerVeto, name)) {
            const w = waivers[name];
            if (waiverMatchesLatest(w, latest)) {
                waived.push({
                    name,
                    from: locked ?? floor,
                    latest,
                    whileLatest: String(w.whileLatest),
                    issue: String(w.issue),
                    lane: String(w.lane),
                });
                continue;
            }
            blockers.push(
                `${section}.${name}: spec=${spec} locked=${locked ?? "missing"} latest=${latest} ` +
                `[waiver self-expired — latest ${latest} moved past whileLatest '${String(w.whileLatest)}' (${String(w.issue)}); adopt ${latest} and remove waiver]`,
            );
            continue;
        }
        blockers.push(
            `${section}.${name}: spec=${spec} locked=${locked ?? "missing"} latest=${latest}` +
            `${ownerVeto.has(name) ? " [ownerVeto — waiver forbidden]" : ""}`,
        );
    }
    return { blockers, waived };
};

if (import.meta.main) {
    const hermeticViolations = await runDepsCheck();
    if (hermeticViolations.length > 0) {
        console.error(`deps:drift FAILED — ${hermeticViolations.length} local policy violation(s):`);
        for (const v of hermeticViolations) console.error(`  ${v}`);
        process.exit(1);
    }

    const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
    const policy = JSON.parse(await readFile(new URL("../deps-waivers.json", import.meta.url), "utf8"));

    const ageViolations = evaluateDriftAge(policy);
    if (ageViolations.length > 0) {
        console.error(`deps:drift FAILED — ${ageViolations.length} watched verification age violation(s):`);
        for (const v of ageViolations) console.error(`  ${v}`);
        process.exit(1);
    }

    const entries = [];
    for (const section of SECTIONS) {
        for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
            entries.push({ section, name, spec: String(spec) });
        }
    }

    let results;
    try {
        results = await Promise.all(entries.map(async ({ section, name, spec }) => {
            const encoded = encodeURIComponent(name).replace("%40", "@");
            const response = await fetch(`https://registry.npmjs.org/${encoded}/latest`);
            if (!response.ok) throw new Error(`registry ${response.status} for ${name}`);
            const { version: latest } = await response.json();
            return { section, name, spec, latest };
        }));
    } catch (cause) {
        const message = cause instanceof Error ? `${cause.message}\n${String(cause.cause ?? "")}` : String(cause);
        if (!UNREACHABLE_RE.test(message)) throw cause;
        console.warn(`deps:drift: registry unreachable — continuing offline.\n${message.trim().slice(0, 240)}`);
        process.exit(0);
    }

    const { blockers, waived } = evaluateRegistryDrift({ results, lock, policy });
    for (const w of waived) {
        console.log(`waived  ${w.name} ${w.from} → ${w.latest} (whileLatest ${w.whileLatest})  ${w.issue} (${w.lane})`);
    }

    if (blockers.length > 0) {
        console.error(`deps:drift FAILED — ${blockers.length} outdated & unwaived:`);
        for (const line of blockers) console.error(`  ${line}`);
        process.exit(1);
    }

    console.log(`deps:drift OK — ${entries.length} checked, ${waived.length} waived, 0 blocking`);
}
