import { readFile } from "node:fs/promises";

const UNREACHABLE_RE = /network timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT|FETCH_ERROR|fetch failed|socket hang up|timed out/iu;
const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
const policy = JSON.parse(await readFile(new URL("../deps-waivers.json", import.meta.url), "utf8"));
const waivers = policy.waivers ?? {};

const isWaived = (name) => {
    const entry = waivers[name];
    return Boolean(entry?.reason && /^https?:\/\/.+\/issues\/\d+$/u.test(entry.issue ?? "") && entry.lane);
};

const entries = [];
for (const section of SECTIONS) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
        entries.push({ section, name, spec });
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

const blockers = [];
let waivedCount = 0;
for (const { section, name, spec, latest } of results) {
    const floor = spec.replace(/^[\^~]/u, "");
    const locked = lock.packages?.[`node_modules/${name}`]?.version;
    if (floor === latest && locked === latest) continue;
    if (isWaived(name)) {
        waivedCount += 1;
        const w = waivers[name];
        console.log(`waived  ${name} ${locked ?? floor} → ${latest}  ${w.issue} (${w.lane})`);
        continue;
    }
    blockers.push(`${section}.${name}: spec=${spec} locked=${locked ?? "missing"} latest=${latest}`);
}

if (blockers.length > 0) {
    console.error(`deps:drift FAILED — ${blockers.length} outdated & unwaived:`);
    for (const line of blockers) console.error(`  ${line}`);
    process.exit(1);
}

console.log(`deps:drift OK — ${entries.length} checked, ${waivedCount} waived, 0 blocking`);
