// {§web-session-commands} {§web-session-input} {§web-workspace-settings}
// DOM-safe delegation to @plurnk/plurnk-client-kit with pre-release 14.2.0 fallback.

import * as ClientKit from "@plurnk/plurnk-client-kit";
import {
    PLURNK_OPS,
    Problems,
    SKILL_NAME,
    formatProblemSummary,
    isRecord,
    isSessionVisibility,
    normalizeSessionCapabilityScope,
    SESSION_VISIBILITIES,
} from "@plurnk/plurnk-contracts";

/** @type {Record<string, unknown>} */
const kit = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ClientKit));

class BridgeUsageError extends Error {
    /**
     * @param {string} detail
     * @param {{ readonly recovery?: string, readonly cause?: unknown }} [options]
     */
    constructor(detail, options) {
        super(detail, options?.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = "BridgeUsageError";
        /** @type {import("@plurnk/plurnk-contracts").ProblemDetails} */
        this.problem = Problems.create(
            "client",
            "usage",
            400,
            detail,
            options?.recovery !== undefined ? { recovery: options.recovery, retryable: false } : { retryable: false },
        );
    }
}

/** @type {readonly string[]} */
export const BUILTIN_VM_TOOLS = Object.freeze(
    Array.isArray(kit.PLURNK_BUILTIN_TOOLS)
        ? /** @type {readonly string[]} */ (kit.PLURNK_BUILTIN_TOOLS)
        : [
            ...PLURNK_OPS.map((op) => op.toLowerCase()),
            "mcp",
            "skills",
            "personas",
            "members",
            "env",
            "schedule",
            "storage",
            "sh",
            "js",
            "python3",
        ],
);

/** @type {readonly string[]} */
export const WORKSPACE_URI_SCHEMES = Object.freeze(
    Array.isArray(kit.WORKSPACE_URI_SCHEME_PREFIXES)
        ? /** @type {readonly string[]} */ (kit.WORKSPACE_URI_SCHEME_PREFIXES)
        : [
            "ops://",
            "mcp:///",
            "skill://",
            "persona://",
            "note://",
            "reasoning://",
            "exec:///",
            "session://",
            "workspace:///",
            "acp://",
            "log:///",
            "schedule:///",
            "file:///",
        ],
);

/** @type {readonly string[]} */
export const MCP_HTTP_AUTH_MODES = Object.freeze(
    Array.isArray(kit.MCP_AUTH_MODES)
        ? /** @type {readonly string[]} */ (kit.MCP_AUTH_MODES)
        : ["none", "bearer", "api-key", "oauth", "wag", "client-credentials"],
);

/** @type {readonly string[]} */
export const MCP_MUTATE_FLAG_NAMES = Object.freeze(
    Array.isArray(kit.MCP_ADD_FLAGS)
        ? /** @type {readonly { readonly value: string }[]} */ (kit.MCP_ADD_FLAGS).map((item) => item.value)
        : [
            "--url",
            "--command",
            "--arg",
            "--env",
            "--cwd",
            "--header",
            "--auth",
            "--bearer",
            "--api-key",
            "--api-key-header",
            "--oauth",
            "--wag",
            "--issuer",
            "--oauth-scope",
            "--client-id",
            "--client-secret",
            "--client-metadata-url",
            "--redirect-url",
            "--audience",
            "--secret",
            "--skill",
            "--skills",
            "--no-skills",
        ],
);

const KIT_SUPPORTS_PERSONA_TITLE_METADATA = Array.isArray(kit.PERSONAS_ADD_FLAGS)
    && /** @type {readonly unknown[]} */ (kit.PERSONAS_ADD_FLAGS).some(
        (item) => isRecord(item) && item.value === "--title",
    );

/** @type {readonly string[]} */
export const PERSONAS_MUTATE_FLAG_NAMES = Object.freeze((() => {
    const base = Array.isArray(kit.PERSONAS_ADD_FLAGS)
        ? /** @type {readonly { readonly value: string }[]} */ (kit.PERSONAS_ADD_FLAGS).map((item) => item.value)
        : [
            "--source",
            "--title",
            "--description",
            "--body",
            "--model",
            "--effort",
            "--scopes",
            "--visibility",
            "--output-schema",
            "--metadata",
        ];
    const seen = new Set(base);
    const out = [...base];
    for (const extra of ["--title", "--metadata"]) {
        if (!seen.has(extra)) out.push(extra);
    }
    return out;
})());

/** @type {readonly string[]} */
export const ACTORS_SET_FLAG_NAMES = Object.freeze(
    Array.isArray(kit.ACTORS_SET_FLAGS)
        ? /** @type {readonly { readonly value: string }[]} */ (kit.ACTORS_SET_FLAGS).map((item) => item.value)
        : [
            "--handle",
            "--name",
            "--email",
            "--photo",
            "--role",
            "--tz",
            "--locale",
            "--title",
            "--active",
            "--inactive",
            "--json",
            "--replace",
        ],
);

/** @type {readonly import("@plurnk/plurnk-client-kit").InteractiveCommandSpec[]} */
const EXTRA_INTERACTIVE_COMMANDS = Object.freeze([
    {
        name: "actors",
        usage: "/actors [list|set|remove|policy] [options]",
        summary: "List or manage the workspace actor roster and admission policy.",
        settingsSection: "actors",
    },
    {
        name: "config",
        usage: "/config [--scope session|workspace|service] [list|get|set|unset] [KEY] [VALUE]",
        summary: "Inspect or update session, workspace, or service configuration.",
        settingsSection: "env",
    },
    {
        name: "read",
        usage: "/read <uri|path|L/T/S> [--channel <name>] [--offset <n>]",
        summary: "Read a workspace URI, project file, or log row at zero tokens.",
    },
    {
        name: "find",
        usage: "/find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]",
        summary: "Search workspace URIs or project files at zero tokens.",
    },
]);

/** @type {import("@plurnk/plurnk-client-kit").InteractiveCommandSpec} */
const VERSION_COMMAND_SPEC = Object.freeze({
    name: "version",
    usage: "/version",
    summary: "Show the client and connected daemon versions.",
    settingsSection: "help",
});

/** @type {readonly import("@plurnk/plurnk-client-kit").InteractiveCommandSpec[]} */
export const INTERACTIVE_COMMANDS_COMPAT = (() => {
    const base = ClientKit.INTERACTIVE_COMMANDS;
    const withActors = base.some((c) => c.name === "actors")
        ? base
        : (() => {
            const sessionsIdx = base.findIndex((c) => c.name === "sessions");
            if (sessionsIdx < 0) {
                return [...base, ...EXTRA_INTERACTIVE_COMMANDS];
            }
            return [
                ...base.slice(0, sessionsIdx + 1),
                ...EXTRA_INTERACTIVE_COMMANDS,
                ...base.slice(sessionsIdx + 1),
            ];
        })();
    if (withActors.some((c) => c.name === "version")) {
        return Object.freeze([...withActors]);
    }
    const helpIdx = withActors.findIndex((c) => c.name === "help");
    if (helpIdx < 0) {
        return Object.freeze([VERSION_COMMAND_SPEC, ...withActors]);
    }
    return Object.freeze([
        ...withActors.slice(0, helpIdx + 1),
        VERSION_COMMAND_SPEC,
        ...withActors.slice(helpIdx + 1),
    ]);
})();

/**
 * Format a single-line client + daemon version report.
 * @param {{
 *   readonly clientName: string,
 *   readonly clientVersion: string,
 *   readonly daemonName?: string | null,
 *   readonly daemonVersion?: string | null,
 * }} input
 * @returns {string}
 */
export function formatVersionReportCompat(input) {
    const kitRecord = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ClientKit));
    if (typeof kitRecord.formatVersionReport === "function") {
        return String(kitRecord.formatVersionReport(input));
    }
    const daemonName = typeof input.daemonName === "string" && input.daemonName.trim().length > 0
        ? input.daemonName.trim()
        : "@plurnk/plurnk-service";
    const daemonVersion = typeof input.daemonVersion === "string" && input.daemonVersion.trim().length > 0
        ? input.daemonVersion.trim()
        : "disconnected";
    return `${input.clientName} ${input.clientVersion} · ${daemonName} ${daemonVersion}`;
}

/**
 * Extract enabled `mcp:<alias>` server names and advertised tool lists from ACP `configOptions`.
 * @param {unknown} rawConfigOptions
 * @returns {{
 *   readonly mcpServers: readonly string[],
 *   readonly mcpToolsByServer: Readonly<Record<string, readonly string[]>>,
 * }}
 */
export function extractEnabledMcpCatalog(rawConfigOptions) {
    /** @type {string[]} */
    const mcpServers = [];
    /** @type {Record<string, readonly string[]>} */
    const mcpToolsByServer = {};
    if (!Array.isArray(rawConfigOptions)) {
        return { mcpServers, mcpToolsByServer };
    }
    for (const item of rawConfigOptions) {
        if (!isRecord(item)) continue;
        const id = typeof item.configId === "string"
            ? item.configId
            : typeof item.id === "string"
                ? item.id
                : "";
        if (!id.startsWith("mcp:") || item.currentValue !== true) continue;
        const alias = id.slice("mcp:".length);
        if (alias.length === 0) continue;
        mcpServers.push(alias);
        const metaPlurnk = isRecord(item._meta) && isRecord(item._meta.plurnk) ? item._meta.plurnk : null;
        if (Array.isArray(metaPlurnk?.tools)) {
            const tools = metaPlurnk.tools.filter(/** @returns {t is string} */ (t) => typeof t === "string" && t.length > 0);
            if (tools.length > 0) {
                mcpToolsByServer[alias] = tools;
            }
        }
    }
    return { mcpServers, mcpToolsByServer };
}

const FENCED_MCP_RE = /^(`{3,}|~{3,})mcp[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?[ \t]*\1[ \t]*$/iu;
const DIRECT_CALL_RE = /^(?:await\s+)?([a-z][a-z0-9_-]*)\s*(?:\.\s*[A-Za-z_$][A-Za-z0-9_$-]*|\[\s*["'`][^"'`\r\n]+["'`]\s*\])\s*\(/u;

/**
 * Recognize standalone ```` ```mcp … ``` ```` / `~~~mcp … ~~~` fences and direct `[await ]<server>.<tool>(...)` calls.
 * @param {string} raw
 * @param {{ readonly mcpServers?: ReadonlySet<string> | readonly string[] }} [options]
 * @returns {{ readonly kind: "statement", readonly text: string } | { readonly kind: "statement-empty" } | null}
 */
export function extractDirectMcpExpressionCompat(raw, options) {
    if (typeof kit.extractDirectMcpExpression === "function") {
        return /** @type {(r: string, o?: { readonly mcpServers?: ReadonlySet<string> | readonly string[] }) => { readonly kind: "statement", readonly text: string } | { readonly kind: "statement-empty" } | null} */ (
            kit.extractDirectMcpExpression
        )(raw, options);
    }
    const trimmedStart = raw.trimStart();
    if (trimmedStart === ":" || /^:[ \t\r\n]/u.test(trimmedStart)) {
        return null;
    }
    const trimmed = trimmedStart.trimEnd();
    const fenceMatch = FENCED_MCP_RE.exec(trimmed);
    if (fenceMatch !== null) {
        const fenceChar = fenceMatch[1]?.[0] ?? "`";
        const fenceLen = fenceMatch[1]?.length ?? 3;
        const inner = fenceMatch[2] ?? "";
        const prematureClose = new RegExp(`^[ \\t]*${fenceChar}{${String(fenceLen)},}[ \\t]*$`, "mu");
        if (!prematureClose.test(inner)) {
            const body = inner.trim();
            return body.length === 0 ? { kind: "statement-empty" } : { kind: "statement", text: body };
        }
    }
    const callMatch = DIRECT_CALL_RE.exec(trimmed);
    if (callMatch !== null) {
        const server = callMatch[1] ?? "";
        /** @type {ReadonlySet<string>} */
        const serverSet = options?.mcpServers === undefined
            ? new Set()
            : "has" in options.mcpServers
                ? options.mcpServers
                : new Set(options.mcpServers);
        if (server === "plurnk" || serverSet.has(server)) {
            return { kind: "statement", text: trimmed };
        }
    }
    return null;
}

/**
 * @typedef {{
 *   readonly sub: "list" | "set" | "remove" | "policy.get" | "policy.set" | "policy.unset",
 *   readonly actionName: string,
 *   readonly params: Record<string, unknown>,
 * }} ParsedActorsCommandCompat
 */

/**
 * @param {readonly string[]} args
 * @returns {ParsedActorsCommandCompat}
 */
export function parseActorsCommandCompat(args) {
    if (typeof kit.parseActorsCommand === "function") {
        return /** @type {(a: readonly string[]) => ParsedActorsCommandCompat} */ (kit.parseActorsCommand)(args);
    }
    const filtered = args.filter((tok) => tok.length > 0);
    const head = filtered[0];
    const isImplicitList = head === undefined || head === "--all" || head === "--include-inactive";
    const sub = isImplicitList ? "list" : head.toLowerCase();
    const rest = isImplicitList ? filtered : filtered.slice(1);

    if (sub === "list") {
        let includeInactive = false;
        for (const tok of rest) {
            if (tok === "--all" || tok === "--include-inactive") includeInactive = true;
            else throw new BridgeUsageError(`Unknown actors list option '${tok}'. Expected --all or --include-inactive.`);
        }
        return { sub: "list", actionName: "workspace.actors.list", params: includeInactive ? { includeInactive: true } : {} };
    }
    if (sub === "policy") {
        if (rest.length === 0) return { sub: "policy.get", actionName: "workspace.actors.list", params: {} };
        if (rest.length > 1) throw new BridgeUsageError("Usage: /actors policy [open|closed|default]");
        const mode = (rest[0] ?? "").toLowerCase();
        if (mode === "open" || mode === "closed") {
            return { sub: "policy.set", actionName: "workspace.config.set", params: { key: "PLURNK_ACTORS_POLICY", value: mode } };
        }
        if (mode === "default" || mode === "auto" || mode === "unset") {
            return { sub: "policy.unset", actionName: "workspace.config.unset", params: { key: "PLURNK_ACTORS_POLICY" } };
        }
        throw new BridgeUsageError(`Invalid actor policy '${rest[0] ?? ""}'; expected 'open', 'closed', or 'default'.`);
    }
    if (sub === "remove") {
        const id = (rest[0] ?? "").trim();
        if (id.length === 0 || rest.length > 1 || id.startsWith("--")) {
            throw new BridgeUsageError("Usage: /actors remove <id>");
        }
        return { sub: "remove", actionName: "workspace.actors.remove", params: { id } };
    }
    if (sub === "set") {
        /** @type {string | undefined} */
        let handle;
        /** @type {string | undefined} */
        let displayName;
        /** @type {string | undefined} */
        let email;
        /** @type {string | undefined} */
        let photo;
        /** @type {string | undefined} */
        let timezone;
        /** @type {string | undefined} */
        let locale;
        /** @type {string | undefined} */
        let title;
        /** @type {boolean | undefined} */
        let active;
        let replace = false;
        /** @type {string | undefined} */
        let rawJson;
        /** @type {string[]} */
        const roles = [];
        /** @type {string[]} */
        const posArgs = [];
        /** @param {string} flag @param {string | undefined} next */
        const takeVal = (flag, next) => {
            if (next === undefined) throw new BridgeUsageError(`${flag} requires a value.`);
            return next;
        };
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--handle" || tok === "--username") handle = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--handle=")) handle = tok.slice("--handle=".length);
            else if (tok.startsWith("--username=")) handle = tok.slice("--username=".length);
            else if (tok === "--name" || tok === "--display-name") displayName = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--name=")) displayName = tok.slice("--name=".length);
            else if (tok.startsWith("--display-name=")) displayName = tok.slice("--display-name=".length);
            else if (tok === "--email") email = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--email=")) email = tok.slice("--email=".length);
            else if (tok === "--photo") photo = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--photo=")) photo = tok.slice("--photo=".length);
            else if (tok === "--role") roles.push(takeVal(tok, rest[++i]));
            else if (tok.startsWith("--role=")) roles.push(tok.slice("--role=".length));
            else if (tok === "--tz" || tok === "--timezone") timezone = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--tz=")) timezone = tok.slice("--tz=".length);
            else if (tok.startsWith("--timezone=")) timezone = tok.slice("--timezone=".length);
            else if (tok === "--locale") locale = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--locale=")) locale = tok.slice("--locale=".length);
            else if (tok === "--title") title = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--title=")) title = tok.slice("--title=".length);
            else if (tok === "--json") rawJson = takeVal(tok, rest[++i]);
            else if (tok.startsWith("--json=")) rawJson = tok.slice("--json=".length);
            else if (tok === "--active") {
                if (active === false) throw new BridgeUsageError("Cannot combine --active and --inactive.");
                active = true;
            } else if (tok === "--inactive") {
                if (active === true) throw new BridgeUsageError("Cannot combine --active and --inactive.");
                active = false;
            } else if (tok === "--replace") replace = true;
            else if (tok.startsWith("--")) throw new BridgeUsageError(`Unknown actors set option '${tok}'.`);
            else posArgs.push(tok);
        }
        /** @type {Record<string, unknown>} */
        let baseActor = {};
        if (rawJson !== undefined) {
            /** @type {unknown} */
            let parsed;
            try {
                parsed = JSON.parse(rawJson);
            } catch (err) {
                throw new BridgeUsageError(`Invalid --json SCIM object: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
            }
            if (!isRecord(parsed)) throw new BridgeUsageError("--json must be a JSON object.");
            baseActor = { ...parsed };
        }
        if (posArgs.length > 1) {
            throw new BridgeUsageError("Unexpected positional arguments for `/actors set`; pass flags such as --handle and --name.");
        }
        const id = (posArgs[0] ?? (typeof baseActor.id === "string" ? baseActor.id : "")).trim();
        if (id.length === 0) {
            throw new BridgeUsageError("Usage: /actors set <id> [--handle <h>] [--name <n>] [options]");
        }
        /** @type {Record<string, unknown>} */
        const actor = {
            ...baseActor,
            id,
            ...(handle !== undefined ? { userName: handle } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
            ...(email !== undefined ? { emails: email.length > 0 ? [{ value: email, primary: true }] : [] } : {}),
            ...(photo !== undefined ? { photos: photo.length > 0 ? [{ value: photo, type: "photo", primary: true }] : [] } : {}),
            ...(roles.length > 0 ? { roles: roles.filter((r) => r.trim().length > 0).map((value) => ({ value: value.trim() })) } : {}),
            ...(timezone !== undefined ? { timezone } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(active !== undefined ? { active } : {}),
        };
        return { sub: "set", actionName: "workspace.actors.set", params: { actor, merge: !replace } };
    }
    throw new BridgeUsageError(`Unknown /actors subcommand '${sub}'. Expected: list, set, remove, or policy.`);
}

/** @param {Readonly<Record<string, unknown>>} actor */
function formatActorRowLocal(actor) {
    const id = typeof actor.id === "string" ? actor.id : "";
    const userName = typeof actor.userName === "string" && actor.userName.length > 0 ? actor.userName : id;
    const displayName = typeof actor.displayName === "string" && actor.displayName.length > 0 ? actor.displayName : "";
    const state = actor.active === false ? "inactive" : "active";
    const rolesRaw = Array.isArray(actor.roles) ? actor.roles : [];
    const roleValues = rolesRaw
        .map((r) => (typeof r === "string" ? r : isRecord(r) && typeof r.value === "string" ? r.value : ""))
        .filter((r) => r.length > 0);
    const emailsRaw = Array.isArray(actor.emails) ? actor.emails : [];
    const primaryEmailEntry = emailsRaw.find((e) => isRecord(e) && e.primary === true && typeof e.value === "string")
        ?? emailsRaw.find((e) => isRecord(e) && typeof e.value === "string");
    const email = isRecord(primaryEmailEntry) && typeof primaryEmailEntry.value === "string" ? primaryEmailEntry.value : "";
    const tz = typeof actor.timezone === "string" && actor.timezone.length > 0 ? actor.timezone : "";
    const title = typeof actor.title === "string" && actor.title.length > 0 ? actor.title : "";
    return [
        id,
        `@${userName}`,
        state,
        ...(displayName.length > 0 && displayName !== userName ? [displayName] : []),
        ...(title.length > 0 ? [`title=${title}`] : []),
        ...(roleValues.length > 0 ? [`roles=${roleValues.join(",")}`] : []),
        ...(email.length > 0 ? [`email=${email}`] : []),
        ...(tz.length > 0 ? [`tz=${tz}`] : []),
    ].join("  ");
}

/**
 * @param {ParsedActorsCommandCompat["sub"]} sub
 * @param {Readonly<Record<string, unknown>>} params
 * @param {unknown} result
 * @returns {string}
 */
export function formatActorsResultCompat(sub, params, result) {
    if (typeof kit.formatActorsResult === "function") {
        return /** @type {(s: ParsedActorsCommandCompat["sub"], p: Readonly<Record<string, unknown>>, r: unknown) => string} */ (
            kit.formatActorsResult
        )(sub, params, result);
    }
    if (sub === "policy.set") return `policy: ${typeof params.value === "string" ? params.value : "open"}`;
    if (sub === "policy.unset") return "policy: default";
    if (sub === "policy.get") {
        const policy = isRecord(result) && typeof result.policy === "string" ? result.policy : "open";
        return `policy: ${policy}`;
    }
    if (sub === "remove") {
        const id = isRecord(result) && typeof result.id === "string"
            ? result.id
            : typeof params.id === "string"
                ? params.id
                : "";
        return `${id}  ${isRecord(result) && result.removed === false ? "not found" : "removed"}`;
    }
    if (sub === "set") {
        return isRecord(result) && isRecord(result.actor) ? formatActorRowLocal(result.actor) : "Executed /actors set";
    }
    if (!isRecord(result)) return "actors: none";
    const policy = typeof result.policy === "string" ? result.policy : "open";
    const actors = Array.isArray(result.actors) ? result.actors.filter(isRecord) : [];
    return actors.length === 0
        ? `policy: ${policy}\nactors: none`
        : `policy: ${policy}\n${actors.map((a) => formatActorRowLocal(a)).join("\n")}`;
}

/**
 * @typedef {"session" | "workspace" | "service"} Stage2ConfigScopeCompat
 * @typedef {{
 *   readonly scope: Stage2ConfigScopeCompat,
 *   readonly sub: "list" | "set" | "unset",
 *   readonly actionName: string,
 *   readonly params: Record<string, unknown>,
 *   readonly query?: string,
 *   readonly exactKey?: string,
 *   readonly includeDefaults?: boolean,
 * }} ParsedStage2ConfigCommandCompat
 */

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * @param {readonly string[]} args
 * @param {{ readonly defaultScope?: Stage2ConfigScopeCompat }} [options]
 * @returns {ParsedStage2ConfigCommandCompat}
 */
export function parseStage2ConfigCommandCompat(args, options) {
    if (typeof kit.parseStage2ConfigCommand === "function") {
        return /** @type {(a: readonly string[], o?: { readonly defaultScope?: Stage2ConfigScopeCompat }) => ParsedStage2ConfigCommandCompat} */ (
            kit.parseStage2ConfigCommand
        )(args, options);
    }
    /** @type {Stage2ConfigScopeCompat} */
    let scope = options?.defaultScope ?? "workspace";
    let secret = false;
    let includeDefaults = false;
    /** @type {string[]} */
    const rest = [];
    /** @param {string} raw @returns {Stage2ConfigScopeCompat} */
    const parseScope = (raw) => {
        if (raw === "session" || raw === "workspace" || raw === "service") return raw;
        throw new BridgeUsageError(`Invalid config --scope '${raw}'; expected 'session', 'workspace', or 'service'.`);
    };
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--scope") {
            const next = args[++i];
            if (next === undefined) throw new BridgeUsageError("--scope requires 'session', 'workspace', or 'service'.");
            scope = parseScope(next);
        } else if (tok.startsWith("--scope=")) {
            scope = parseScope(tok.slice("--scope=".length));
        } else if (tok === "--secret") {
            secret = true;
        } else if (tok === "--all") {
            includeDefaults = true;
        } else if (tok.startsWith("--")) {
            throw new BridgeUsageError(`Unknown config option '${tok}'. Expected --scope, --secret, or --all.`);
        } else {
            rest.push(tok);
        }
    }
    const head = rest[0];
    if (head === undefined || head === "list") {
        if (secret) throw new BridgeUsageError("--secret is only valid with `config set`.");
        const query = head === "list" ? rest.slice(1).join(" ").trim() : "";
        return {
            scope,
            sub: "list",
            actionName: `${scope}.config.list`,
            params: {},
            ...(query.length > 0 ? { query } : {}),
            includeDefaults,
        };
    }
    if (head === "get") {
        if (secret) throw new BridgeUsageError("--secret is only valid with `config set`.");
        const key = (rest[1] ?? "").trim();
        if (key.length === 0 || rest.length > 2) {
            throw new BridgeUsageError("Usage: /config [--scope session|workspace|service] get <KEY>");
        }
        return { scope, sub: "list", actionName: `${scope}.config.list`, params: {}, exactKey: key, includeDefaults: true };
    }
    if (head === "unset") {
        if (secret) throw new BridgeUsageError("--secret is only valid with `config set`.");
        const key = (rest[1] ?? "").trim();
        if (!ENV_KEY_RE.test(key) || rest.length > 2) {
            throw new BridgeUsageError("Usage: /config [--scope session|workspace|service] unset <KEY>");
        }
        return { scope, sub: "unset", actionName: `${scope}.config.unset`, params: { key } };
    }
    const setTokens = head === "set" ? rest.slice(1) : rest;
    const first = setTokens[0] ?? "";
    const eqIdx = first.indexOf("=");
    if (head !== "set" && eqIdx < 0 && setTokens.length === 1 && ENV_KEY_RE.test(first)) {
        if (secret) throw new BridgeUsageError("--secret requires a value to set.");
        return { scope, sub: "list", actionName: `${scope}.config.list`, params: {}, exactKey: first, includeDefaults: true };
    }
    /** @type {string} */
    let key;
    /** @type {string} */
    let value;
    if (eqIdx > 0 && setTokens.length === 1) {
        key = first.slice(0, eqIdx);
        value = first.slice(eqIdx + 1);
    } else if (eqIdx > 0) {
        key = first.slice(0, eqIdx);
        value = [first.slice(eqIdx + 1), ...setTokens.slice(1)].join(" ");
    } else {
        key = first;
        if (setTokens.length < 2) {
            throw new BridgeUsageError("Usage: /config [--scope session|workspace|service] set [--secret] <KEY> <VALUE>");
        }
        value = setTokens.slice(1).join(" ");
    }
    if (!ENV_KEY_RE.test(key)) throw new BridgeUsageError(`Invalid configuration key '${key}'.`);
    if (secret && scope === "session") {
        throw new BridgeUsageError("Session configuration does not store secrets; use `--scope workspace` or `--scope service`.");
    }
    return {
        scope,
        sub: "set",
        actionName: `${scope}.config.set`,
        params: { key, value, ...(secret ? { secret: true } : {}) },
    };
}

/**
 * @param {string} value
 * @param {boolean} isSecret
 * @param {boolean} configured
 */
function formatConfigScalarLocal(value, isSecret, configured) {
    if (isSecret) return configured || value.length > 0 ? "<secret>" : "<unset>";
    if (value.length === 0) return '""';
    return /\s/u.test(value) ? JSON.stringify(value) : value;
}

/**
 * @param {ParsedStage2ConfigCommandCompat} parsed
 * @param {unknown} result
 * @returns {string}
 */
export function formatStage2ConfigResultCompat(parsed, result) {
    if (typeof kit.formatStage2ConfigResult === "function") {
        return /** @type {(p: ParsedStage2ConfigCommandCompat, r: unknown) => string} */ (kit.formatStage2ConfigResult)(parsed, result);
    }
    if (parsed.sub === "unset") {
        return `${typeof parsed.params.key === "string" ? parsed.params.key : ""}  unset (${parsed.scope})`;
    }
    if (parsed.sub === "set") {
        const key = typeof parsed.params.key === "string" ? parsed.params.key : "";
        const rawVal = typeof parsed.params.value === "string" ? parsed.params.value : "";
        const entry = isRecord(result) && isRecord(result.entry) ? result.entry : null;
        const isSecret = parsed.params.secret === true || entry?.secret === true;
        return `${key} = ${formatConfigScalarLocal(rawVal, isSecret, true)}  (${parsed.scope})`;
    }
    if (!isRecord(result) || !Array.isArray(result.entries)) return `config (${parsed.scope}): unavailable`;
    const filtered = result.entries.filter(isRecord).filter((entry) => {
        const key = typeof entry.key === "string" ? entry.key : "";
        if (key.length === 0) return false;
        if (parsed.exactKey !== undefined) return key === parsed.exactKey;
        if (parsed.query !== undefined && parsed.query.length > 0) {
            return key.toLowerCase().includes(parsed.query.toLowerCase());
        }
        if (parsed.includeDefaults === true) return true;
        return (typeof entry.origin === "string" ? entry.origin : "default") !== "default";
    });
    if (filtered.length === 0) {
        if (parsed.exactKey !== undefined) return `config (${parsed.scope}): ${parsed.exactKey} is unset`;
        if (parsed.query !== undefined && parsed.query.length > 0) return `config (${parsed.scope}): no keys matching '${parsed.query}'`;
        return `config (${parsed.scope}): no overrides (use --all to include defaults)`;
    }
    return filtered
        .map((entry) => {
            const key = typeof entry.key === "string" ? entry.key : "";
            const value = typeof entry.value === "string" ? entry.value : "";
            const isSecret = entry.secret === true;
            const configured = entry.configured === true || value.length > 0 || entry.origin !== "default";
            const origin = typeof entry.origin === "string" ? entry.origin : "default";
            const shadows = isRecord(entry.shadows) && typeof entry.shadows.origin === "string" ? ` · shadows ${entry.shadows.origin}` : "";
            const locked = entry.editable === false ? " · read-only" : "";
            return `${key} = ${formatConfigScalarLocal(value, isSecret, configured)}  [${origin}${shadows}${locked}]`;
        })
        .join("\n");
}

/**
 * @typedef {{
 *   readonly actionName: "entry.read",
 *   readonly target: string,
 *   readonly channel?: string,
 *   readonly offset?: number,
 *   readonly params: Record<string, unknown>,
 * }} ParsedEntryReadCommandCompat
 */

const LOG_COORD_RE = /^\d+\/\d+\/\d+(?:\/[^/?#]+)?$/u;
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u;

/**
 * @param {readonly string[]} args
 * @returns {ParsedEntryReadCommandCompat}
 */
export function parseReadCommandCompat(args) {
    if (typeof kit.parseReadCommand === "function") {
        return /** @type {(a: readonly string[]) => ParsedEntryReadCommandCompat} */ (kit.parseReadCommand)(args);
    }
    /** @type {string | undefined} */
    let explicitChannel;
    /** @type {number | undefined} */
    let offset;
    /** @type {string[]} */
    const posArgs = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--channel") {
            const next = args[++i];
            if (next === undefined || next.trim().length === 0) {
                throw new BridgeUsageError("--channel requires a channel name (e.g. body, stdout, json).");
            }
            explicitChannel = next.trim();
        } else if (tok.startsWith("--channel=")) {
            explicitChannel = tok.slice("--channel=".length).trim();
        } else if (tok === "--offset") {
            const next = args[++i];
            if (next === undefined || !/^\d+$/u.test(next)) throw new BridgeUsageError("--offset requires a non-negative integer.");
            offset = Number.parseInt(next, 10);
        } else if (tok.startsWith("--offset=")) {
            const rawOff = tok.slice("--offset=".length);
            if (!/^\d+$/u.test(rawOff)) throw new BridgeUsageError("--offset requires a non-negative integer.");
            offset = Number.parseInt(rawOff, 10);
        } else if (tok.startsWith("--")) {
            throw new BridgeUsageError(`Unknown read option '${tok}'. Expected --channel or --offset.`);
        } else {
            posArgs.push(tok);
        }
    }
    if (posArgs.length !== 1) {
        throw new BridgeUsageError("Usage: /read <uri|path|L/T/S> [--channel <name>] [--offset <n>]");
    }
    const trimmed = (posArgs[0] ?? "").trim();
    if (trimmed.length === 0) {
        throw new BridgeUsageError("Usage: /read <uri|path|L/T/S> [--channel <name>] [--offset <n>]");
    }
    const hashIdx = trimmed.indexOf("#");
    const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : "";
    const fragmentChannel = fragment.length > 0 ? fragment : undefined;
    const target = LOG_COORD_RE.test(base)
        ? `log:///${base}`
        : URI_SCHEME_RE.test(base)
            ? base
            : `file:///${base.replace(/^\/+/u, "")}`;
    const channel = explicitChannel ?? fragmentChannel ?? (offset !== undefined ? "body" : undefined);
    return {
        actionName: "entry.read",
        target,
        ...(channel !== undefined ? { channel } : {}),
        ...(offset !== undefined ? { offset } : {}),
        params: {
            target,
            ...(channel !== undefined ? { channel } : {}),
            ...(offset !== undefined ? { offset } : {}),
        },
    };
}

/**
 * @param {unknown} result
 * @param {string} [requestedChannel]
 * @returns {string}
 */
export function formatEntryReadResultCompat(result, requestedChannel) {
    if (typeof kit.formatEntryReadResult === "function") {
        return /** @type {(r: unknown, c?: string) => string} */ (kit.formatEntryReadResult)(result, requestedChannel);
    }
    if (!isRecord(result)) return typeof result === "string" ? result : "";
    if (isRecord(result.problem)) return formatProblemSummary(result.problem);
    const entry = isRecord(result.entry) ? result.entry : null;
    const channels = isRecord(entry?.channels) ? entry.channels : null;
    if (channels !== null) {
        /** @param {string} name */
        const pick = (name) => {
            const ch = channels[name];
            return isRecord(ch) && typeof ch.content === "string" ? ch.content : null;
        };
        if (requestedChannel !== undefined) {
            const exact = pick(requestedChannel);
            if (exact !== null) return exact;
        }
        const preferred = pick("body") ?? pick("stdout") ?? pick("json") ?? pick("stderr");
        if (preferred !== null) return preferred;
        for (const val of Object.values(channels)) {
            if (isRecord(val) && typeof val.content === "string") return val.content;
        }
    }
    return JSON.stringify(result, null, 2);
}

/**
 * @typedef {{
 *   readonly actionName: "entry.find" | "op.exec",
 *   readonly path: string,
 *   readonly pattern?: string,
 *   readonly limit?: number,
 *   readonly params: Record<string, unknown>,
 * }} ParsedEntryFindCommandCompat
 */

/**
 * @param {readonly string[]} args
 * @returns {ParsedEntryFindCommandCompat}
 */
export function parseFindCommandCompat(args) {
    if (typeof kit.parseFindCommand === "function") {
        return /** @type {(a: readonly string[]) => ParsedEntryFindCommandCompat} */ (kit.parseFindCommand)(args);
    }
    /** @type {string | undefined} */
    let explicitPattern;
    /** @type {number | undefined} */
    let limit;
    /** @type {string[]} */
    const posArgs = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok.length === 0) continue;
        if (tok === "--pattern") {
            const next = args[++i];
            if (next === undefined) throw new BridgeUsageError("--pattern requires a search pattern.");
            explicitPattern = next;
        } else if (tok.startsWith("--pattern=")) {
            explicitPattern = tok.slice("--pattern=".length);
        } else if (tok === "--limit") {
            const next = args[++i];
            if (next === undefined || !/^\d+$/u.test(next)) throw new BridgeUsageError("--limit requires an integer between 1 and 1000.");
            const parsed = Number.parseInt(next, 10);
            if (parsed < 1 || parsed > 1000) throw new BridgeUsageError("--limit must be between 1 and 1000.");
            limit = parsed;
        } else if (tok.startsWith("--limit=")) {
            const rawLim = tok.slice("--limit=".length);
            if (!/^\d+$/u.test(rawLim)) throw new BridgeUsageError("--limit requires an integer between 1 and 1000.");
            const parsed = Number.parseInt(rawLim, 10);
            if (parsed < 1 || parsed > 1000) throw new BridgeUsageError("--limit must be between 1 and 1000.");
            limit = parsed;
        } else if (tok.startsWith("--")) {
            throw new BridgeUsageError(`Unknown find option '${tok}'. Expected --pattern or --limit.`);
        } else {
            posArgs.push(tok);
        }
    }
    if (posArgs.length === 0 || posArgs.length > 2) {
        throw new BridgeUsageError("Usage: /find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]");
    }
    if (posArgs.length === 2 && explicitPattern !== undefined) {
        throw new BridgeUsageError("Specify a search pattern either positionally or via --pattern, not both.");
    }
    const rawPath = (posArgs[0] ?? "").trim();
    if (rawPath.length === 0) {
        throw new BridgeUsageError("Usage: /find <uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]");
    }
    const pattern = explicitPattern ?? posArgs[1];
    const schemeMatch = URI_SCHEME_RE.exec(rawPath);
    const scheme = schemeMatch !== null ? (schemeMatch[1] ?? "").toLowerCase() : null;
    if (scheme !== null && scheme !== "file") {
        return {
            actionName: "entry.find",
            path: rawPath,
            ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
            ...(limit !== undefined ? { limit } : {}),
            params: {
                path: rawPath,
                ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
                ...(limit !== undefined ? { limit } : {}),
            },
        };
    }
    /** @type {Record<string, unknown>} */
    const findArgs = {
        path: rawPath,
        ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
        ...(limit !== undefined ? { range: `1,${String(limit)}` } : {}),
    };
    return {
        actionName: "op.exec",
        path: rawPath,
        ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
        ...(limit !== undefined ? { limit } : {}),
        params: { text: `plurnk.find(${JSON.stringify(findArgs)})` },
    };
}

/**
 * @param {unknown} result
 * @returns {string}
 */
export function formatEntryFindResultCompat(result) {
    if (typeof kit.formatEntryFindResult === "function") {
        return /** @type {(r: unknown) => string} */ (kit.formatEntryFindResult)(result);
    }
    if (!isRecord(result)) return "find: none";
    if (isRecord(result.problem)) return formatProblemSummary(result.problem);
    if (Array.isArray(result.items)) {
        if (result.items.length === 0) return "find: none";
        const lines = result.items.map((item) => {
            if (!isRecord(item)) return String(item);
            const uri = typeof item.uri === "string" ? item.uri : "";
            const matchCount = typeof item.matchCount === "number" ? `matches=${String(item.matchCount)}` : "";
            const lineCount = typeof item.lines === "number" ? `lines=${String(item.lines)}` : "";
            const channels = Array.isArray(item.channels)
                ? item.channels.filter(/** @returns {c is string} */ (c) => typeof c === "string" && c.length > 0)
                : [];
            const channelTag = channels.length > 0 ? `#${channels.join(",#")}` : "";
            const aside = typeof item.aside === "string" && item.aside.length > 0 ? `— ${item.aside}` : "";
            return [uri, channelTag, matchCount, lineCount, aside].filter((p) => p.length > 0).join("  ");
        });
        if (result.truncated === true && typeof result.total === "number") {
            lines.push(`(showing ${String(result.items.length)} of ${String(result.total)})`);
        }
        return lines.join("\n");
    }
    if (Array.isArray(result.results)) {
        const first = result.results[0];
        if (!isRecord(first)) return "find: none";
        if (isRecord(first.problem)) return formatProblemSummary(first.problem);
        if (first.status === 204) return "find: none";
        const rawMatches = Array.isArray(first.results) ? first.results : [];
        if (rawMatches.length === 0) {
            return typeof first.body === "string" && first.body.trim().length > 0 ? first.body.trimEnd() : "find: none";
        }
        /** @type {string[]} */
        const lines = [];
        for (const entry of rawMatches) {
            if (Array.isArray(entry)) {
                const head = entry[0];
                if (isRecord(head) && typeof head.path === "string") {
                    const mc = typeof head.matchLocationCount === "number" ? `  matches=${String(head.matchLocationCount)}` : "";
                    const lc = typeof head.lines === "number" ? `  lines=${String(head.lines)}` : "";
                    lines.push(`${head.path}${mc}${lc}`);
                }
            } else if (isRecord(entry) && typeof entry.path === "string") {
                const loc = typeof entry.line === "number" ? `:${String(entry.line)}` : "";
                const snippet = typeof entry.text === "string" ? `  ${entry.text.trim()}` : "";
                lines.push(`${entry.path}${loc}${snippet}`);
            } else if (typeof entry === "string") {
                lines.push(entry);
            }
        }
        return lines.length > 0 ? lines.join("\n") : "find: none";
    }
    return "find: none";
}

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const SHELL_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MCP_ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

/**
 * Parse and validate Persona capability ceiling tokens (`""` / `"[]"` -> `[]` zero-I/O; comma-separated or JSON array -> normalized scopes).
 * @param {string} raw
 * @param {string} sub
 * @returns {readonly string[] | "none"}
 */
export function parsePersonaScopesCompat(raw, sub) {
    if (typeof kit.parsePersonaScopesInput === "function") {
        return /** @type {(r: string, s: string) => readonly string[] | "none"} */ (kit.parsePersonaScopesInput)(raw, sub);
    }
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") throw new BridgeUsageError("--scopes none is only valid on `personas replace`.");
        return "none";
    }
    if (trimmed.length === 0 || trimmed === "[]") return [];
    /** @type {string[]} */
    let rawTokens;
    if (trimmed.startsWith("[")) {
        /** @type {unknown} */
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            throw new BridgeUsageError(`Invalid --scopes JSON array: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
        if (!Array.isArray(parsed) || !parsed.every(/** @returns {item is string} */ (item) => typeof item === "string")) {
            throw new BridgeUsageError("--scopes JSON value must be an array of capability token strings.");
        }
        rawTokens = parsed.map((s) => s.trim()).filter((s) => s.length > 0);
    } else {
        rawTokens = trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    }
    if (rawTokens.length === 0) return [];
    const normalized = normalizeSessionCapabilityScope(rawTokens);
    if ("malformedScopes" in normalized) {
        throw new BridgeUsageError(`Invalid --scopes capability token(s): ${normalized.malformedScopes.join(", ")}.`);
    }
    return normalized.scope === null ? ["acp"] : [...normalized.scope];
}

export { SESSION_VISIBILITIES };

/**
 * @param {string} family
 * @param {readonly string[]} args
 * @returns {import("@plurnk/plurnk-client-kit").ParsedFamilyCommand}
 */
export function parseFamilyCommandCompat(family, args) {
    if (kit.MCP_ADD_FLAGS !== undefined && (family !== "personas" || KIT_SUPPORTS_PERSONA_TITLE_METADATA)) {
        return ClientKit.parseFamilyCommand(family, args);
    }
    if (family !== "mcp" && family !== "personas") {
        return ClientKit.parseFamilyCommand(family, args);
    }
    /** @type {"service" | "workspace"} */
    let scopePrefix = "workspace";
    /** @type {string[]} */
    const filteredArgs = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--scope" && args[i + 1] !== undefined) {
            scopePrefix = args[i + 1] === "service" ? "service" : "workspace";
            i += 1;
            continue;
        }
        if (tok.startsWith("--scope=")) {
            scopePrefix = tok.slice("--scope=".length) === "service" ? "service" : "workspace";
            continue;
        }
        filteredArgs.push(tok);
    }
    const headArg = filteredArgs[0];
    const isListOpt = headArg !== undefined && /^--(query|state|origin|offset|limit)(?:=|$)/u.test(headArg);
    const sub = isListOpt ? "list" : (headArg !== undefined && headArg.length > 0 ? headArg : "list");
    const rest = isListOpt ? filteredArgs : filteredArgs.slice(1);

    if (family === "personas") {
        if (sub !== "add" && sub !== "replace") {
            if (rest.some((tok) => /^--(title|scopes|visibility|output-schema|metadata)(?:=|$)/u.test(tok))) {
                throw new BridgeUsageError(
                    "`--title`, `--scopes`, `--visibility`, `--output-schema`, and `--metadata` are only supported on `personas add` and `personas replace`.",
                );
            }
            return ClientKit.parseFamilyCommand(family, args);
        }
        /** @type {string | undefined} */
        let rawTitle;
        /** @type {string | undefined} */
        let rawScopes;
        /** @type {string | undefined} */
        let rawVisibility;
        /** @type {string | undefined} */
        let rawOutputSchema;
        /** @type {string | undefined} */
        let rawMetadata;
        /** @type {string[]} */
        const baseRest = [];
        /** @param {string} flag @param {string | undefined} next */
        const takeOpt = (flag, next) => {
            if (next === undefined) throw new BridgeUsageError(`${flag} requires a value.`);
            return next;
        };
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--title") rawTitle = takeOpt(tok, rest[++i]);
            else if (tok.startsWith("--title=")) rawTitle = tok.slice("--title=".length);
            else if (tok === "--metadata") rawMetadata = takeOpt(tok, rest[++i]);
            else if (tok.startsWith("--metadata=")) rawMetadata = tok.slice("--metadata=".length);
            else if (!kit.MCP_ADD_FLAGS && tok === "--scopes") rawScopes = takeOpt(tok, rest[++i]);
            else if (!kit.MCP_ADD_FLAGS && tok.startsWith("--scopes=")) rawScopes = tok.slice("--scopes=".length);
            else if (!kit.MCP_ADD_FLAGS && tok === "--visibility") rawVisibility = takeOpt(tok, rest[++i]);
            else if (!kit.MCP_ADD_FLAGS && tok.startsWith("--visibility=")) rawVisibility = tok.slice("--visibility=".length);
            else if (!kit.MCP_ADD_FLAGS && tok === "--output-schema") rawOutputSchema = takeOpt(tok, rest[++i]);
            else if (!kit.MCP_ADD_FLAGS && tok.startsWith("--output-schema=")) rawOutputSchema = tok.slice("--output-schema=".length);
            else if (tok.startsWith("--") && !/^--(source|model|effort|description|body|scopes|visibility|output-schema)(?:=|$)/u.test(tok)) {
                throw new BridgeUsageError(`Unknown personas ${sub} option '${tok}'.`);
            } else {
                baseRest.push(tok);
            }
        }
        /** @type {string | undefined} */
        let parsedTitle;
        if (rawTitle !== undefined) {
            const trimmedTitle = rawTitle.trim();
            if (trimmedTitle === "none") {
                if (sub !== "replace") throw new BridgeUsageError("--title none is only valid on `personas replace`.");
            } else {
                if (trimmedTitle.length === 0) throw new BridgeUsageError("--title must be a non-empty string.");
                for (let idx = 0; idx < trimmedTitle.length; idx += 1) {
                    const c = trimmedTitle.charCodeAt(idx);
                    if (c <= 0x1f || c === 0x7f) {
                        throw new BridgeUsageError("--title must be a single line without control characters.");
                    }
                }
                if ([...trimmedTitle].length > 128) {
                    throw new BridgeUsageError("--title must be at most 128 characters.");
                }
                parsedTitle = trimmedTitle;
            }
        }
        const parsedScopes = rawScopes !== undefined ? parsePersonaScopesCompat(rawScopes, sub) : undefined;
        /** @type {import("@plurnk/plurnk-contracts").SessionVisibility | undefined} */
        let parsedVisibility;
        if (rawVisibility !== undefined) {
            const trimmedVis = rawVisibility.trim();
            if (trimmedVis === "none") {
                if (sub !== "replace") throw new BridgeUsageError("--visibility none is only valid on `personas replace`.");
            } else if (isSessionVisibility(trimmedVis)) {
                parsedVisibility = trimmedVis;
            } else {
                throw new BridgeUsageError(`Invalid --visibility '${rawVisibility}'; expected 'workspace' or 'actor'.`);
            }
        }
        /** @type {Record<string, unknown> | undefined} */
        let parsedOutputSchema;
        if (rawOutputSchema !== undefined) {
            const trimmedSchema = rawOutputSchema.trim();
            if (trimmedSchema === "none") {
                if (sub !== "replace") throw new BridgeUsageError("--output-schema none is only valid on `personas replace`.");
            } else {
                /** @type {unknown} */
                let parsedJson;
                try {
                    parsedJson = JSON.parse(trimmedSchema);
                } catch (err) {
                    throw new BridgeUsageError(`Invalid --output-schema JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
                }
                if (!isRecord(parsedJson)) throw new BridgeUsageError("--output-schema must be a JSON Schema object.");
                parsedOutputSchema = parsedJson;
            }
        }
        /** @type {Record<string, unknown> | undefined} */
        let parsedMetadata;
        if (rawMetadata !== undefined) {
            const trimmedMeta = rawMetadata.trim();
            if (trimmedMeta === "none") {
                if (sub !== "replace") throw new BridgeUsageError("--metadata none is only valid on `personas replace`.");
            } else {
                /** @type {unknown} */
                let parsedJson;
                try {
                    parsedJson = JSON.parse(trimmedMeta);
                } catch (err) {
                    throw new BridgeUsageError(`Invalid --metadata JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
                }
                if (!isRecord(parsedJson)) throw new BridgeUsageError("--metadata must be a JSON object.");
                parsedMetadata = parsedJson;
            }
        }
        const base = ClientKit.parseFamilyCommand("personas", [
            ...(scopePrefix === "service" ? ["--scope", "service"] : []),
            sub,
            ...baseRest,
        ]);
        return {
            ...base,
            rest,
            params: {
                ...base.params,
                ...(parsedTitle !== undefined ? { title: parsedTitle } : {}),
                ...(parsedScopes !== undefined && parsedScopes !== "none" ? { scopes: parsedScopes } : {}),
                ...(parsedVisibility !== undefined ? { visibility: parsedVisibility } : {}),
                ...(parsedOutputSchema !== undefined ? { outputSchema: parsedOutputSchema } : {}),
                ...(parsedMetadata !== undefined ? { metadata: parsedMetadata } : {}),
            },
        };
    }

    if (sub !== "add" && sub !== "replace") {
        return ClientKit.parseFamilyCommand(family, args);
    }

    /** @type {string | undefined} */
    let urlFlag;
    /** @type {string | undefined} */
    let commandFlag;
    /** @type {string | undefined} */
    let cwdFlag;
    /** @type {string | undefined} */
    let authModeFlag;
    /** @type {string | undefined} */
    let bearerFlag;
    /** @type {string | undefined} */
    let apiKeyFlag;
    /** @type {string | undefined} */
    let apiKeyHeaderFlag;
    let oauthFlag = false;
    let wagFlag = false;
    /** @type {string | undefined} */
    let issuerFlag;
    /** @type {string | undefined} */
    let oauthScopeFlag;
    /** @type {string | undefined} */
    let clientIdFlag;
    /** @type {string | undefined} */
    let clientSecretFlag;
    /** @type {string | undefined} */
    let clientMetadataUrlFlag;
    /** @type {string | undefined} */
    let redirectUrlFlag;
    /** @type {string | undefined} */
    let audienceFlag;
    /** @type {string | undefined} */
    let rawSkillsFlag;
    let noSkillsFlag = false;
    /** @type {string[]} */
    const argFlags = [];
    /** @type {Record<string, string>} */
    const envObj = {};
    /** @type {Record<string, string>} */
    const headersObj = {};
    /** @type {Record<string, string>} */
    const secretsObj = {};
    /** @type {string[]} */
    const secretNames = [];
    /** @type {string[]} */
    const skillFlags = [];
    /** @type {string[]} */
    const posArgs = [];

    /** @param {string} flag @param {string | undefined} next */
    const takeOpt = (flag, next) => {
        if (next === undefined) throw new BridgeUsageError(`${flag} requires a value.`);
        return next;
    };
    /** @param {string} raw @returns {readonly [string, string]} */
    const parseHeader = (raw) => {
        let sepIdx = -1;
        let sepChar = "";
        for (let i = 0; i < raw.length; i += 1) {
            if (raw[i] === ":" || raw[i] === "=") {
                sepIdx = i;
                sepChar = raw[i] ?? "";
                break;
            }
        }
        if (sepIdx <= 0) throw new BridgeUsageError(`Invalid --header '${raw}'; expected 'Header-Name: value' or 'Header-Name=value'.`);
        const name = raw.slice(0, sepIdx).trim();
        const rawVal = raw.slice(sepIdx + 1);
        const value = sepChar === ":" ? rawVal.replace(/^[ \t]+/u, "") : rawVal;
        if (!HTTP_HEADER_NAME_RE.test(name)) throw new BridgeUsageError(`'${name}' is not a valid HTTP header name.`);
        return [name, value];
    };
    /** @param {string} raw @returns {readonly [string, string]} */
    const parseSecret = (raw) => {
        const eq = raw.indexOf("=");
        if (eq <= 0) throw new BridgeUsageError(`Invalid --secret '${raw}'; expected 'KEY=VALUE'.`);
        const key = raw.slice(0, eq).trim();
        const value = raw.slice(eq + 1);
        if (!SHELL_VAR_NAME_RE.test(key)) throw new BridgeUsageError(`'${key}' is not a valid secret variable name.`);
        if (key.toUpperCase().startsWith("PLURNK_")) throw new BridgeUsageError(`Secret variable '${key}' cannot use the reserved prefix.`);
        if (value.length === 0) throw new BridgeUsageError(`Secret '${key}' requires a non-empty value.`);
        return [key, value];
    };

    for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i] ?? "";
        if (tok === "--url") urlFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--url=")) urlFlag = tok.slice("--url=".length);
        else if (tok === "--command") commandFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--command=")) commandFlag = tok.slice("--command=".length);
        else if (tok === "--cwd") cwdFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--cwd=")) cwdFlag = tok.slice("--cwd=".length);
        else if (tok === "--arg") argFlags.push(takeOpt(tok, rest[++i]));
        else if (tok.startsWith("--arg=")) argFlags.push(tok.slice("--arg=".length));
        else if (tok === "--env") {
            const pair = takeOpt(tok, rest[++i]);
            const eq = pair.indexOf("=");
            if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
        } else if (tok.startsWith("--env=")) {
            const pair = tok.slice("--env=".length);
            const eq = pair.indexOf("=");
            if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
        } else if (tok === "--header" || tok === "-H") {
            const [n, v] = parseHeader(takeOpt(tok, rest[++i]));
            headersObj[n] = v;
        } else if (tok.startsWith("--header=")) {
            const [n, v] = parseHeader(tok.slice("--header=".length));
            headersObj[n] = v;
        } else if (tok === "--secret") {
            const [k, v] = parseSecret(takeOpt(tok, rest[++i]));
            secretsObj[k] = v;
            if (!secretNames.includes(k)) secretNames.push(k);
        } else if (tok.startsWith("--secret=")) {
            const [k, v] = parseSecret(tok.slice("--secret=".length));
            secretsObj[k] = v;
            if (!secretNames.includes(k)) secretNames.push(k);
        } else if (tok === "--auth") authModeFlag = takeOpt(tok, rest[++i]).toLowerCase();
        else if (tok.startsWith("--auth=")) authModeFlag = tok.slice("--auth=".length).toLowerCase();
        else if (tok === "--bearer") bearerFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--bearer=")) bearerFlag = tok.slice("--bearer=".length);
        else if (tok === "--api-key") apiKeyFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--api-key=")) apiKeyFlag = tok.slice("--api-key=".length);
        else if (tok === "--api-key-header") apiKeyHeaderFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--api-key-header=")) apiKeyHeaderFlag = tok.slice("--api-key-header=".length);
        else if (tok === "--oauth") oauthFlag = true;
        else if (tok === "--wag") wagFlag = true;
        else if (tok === "--issuer") issuerFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--issuer=")) issuerFlag = tok.slice("--issuer=".length);
        else if (tok === "--oauth-scope") oauthScopeFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--oauth-scope=")) oauthScopeFlag = tok.slice("--oauth-scope=".length);
        else if (tok === "--client-id") clientIdFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--client-id=")) clientIdFlag = tok.slice("--client-id=".length);
        else if (tok === "--client-secret") clientSecretFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--client-secret=")) clientSecretFlag = tok.slice("--client-secret=".length);
        else if (tok === "--client-metadata-url") clientMetadataUrlFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--client-metadata-url=")) clientMetadataUrlFlag = tok.slice("--client-metadata-url=".length);
        else if (tok === "--redirect-url") redirectUrlFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--redirect-url=")) redirectUrlFlag = tok.slice("--redirect-url=".length);
        else if (tok === "--audience") audienceFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--audience=")) audienceFlag = tok.slice("--audience=".length);
        else if (tok === "--skill") skillFlags.push(takeOpt(tok, rest[++i]));
        else if (tok.startsWith("--skill=")) skillFlags.push(tok.slice("--skill=".length));
        else if (tok === "--skills") rawSkillsFlag = takeOpt(tok, rest[++i]);
        else if (tok.startsWith("--skills=")) rawSkillsFlag = tok.slice("--skills=".length);
        else if (tok === "--no-skills") noSkillsFlag = true;
        else if (tok.startsWith("--")) throw new BridgeUsageError(`Unknown mcp ${sub} option '${tok}'.`);
        else posArgs.push(tok);
    }

    /** @returns {readonly string[] | Readonly<Record<string, { readonly sha256?: string }>> | undefined} */
    const parseSkills = () => {
        if (noSkillsFlag) {
            if (skillFlags.length > 0 || rawSkillsFlag !== undefined) {
                throw new BridgeUsageError("Cannot combine --no-skills with --skill or --skills.");
            }
            return [];
        }
        const tokens = [...skillFlags];
        if (rawSkillsFlag !== undefined) {
            const trimmed = rawSkillsFlag.trim();
            if (trimmed === "" || trimmed === "[]") return [];
            if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
                /** @type {unknown} */
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed.map(String);
                if (isRecord(parsed)) return /** @type {Record<string, { readonly sha256?: string }>} */ (parsed);
            }
            tokens.push(...trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0));
        }
        if (tokens.length === 0) return undefined;
        let hasDigest = false;
        /** @type {Array<readonly [string, string | undefined]>} */
        const entries = [];
        for (const raw of tokens) {
            const atIdx = raw.indexOf("@");
            const name = atIdx >= 0 ? raw.slice(0, atIdx) : raw;
            const digest = atIdx >= 0 ? raw.slice(atIdx + 1) : undefined;
            if (!SKILL_NAME.test(name)) throw new BridgeUsageError(`Invalid --skill name '${name}'.`);
            if (digest !== undefined) {
                if (!SHA256_HEX_RE.test(digest)) throw new BridgeUsageError(`Invalid sha256 digest '${digest}' for skill '${name}'.`);
                hasDigest = true;
            }
            entries.push([name, digest]);
        }
        if (!hasDigest) return entries.map(([n]) => n);
        return Object.fromEntries(entries.map(([n, d]) => [n, d !== undefined ? { sha256: d } : {}]));
    };

    const alias = posArgs[0] ?? "";
    const target = urlFlag ?? commandFlag ?? posArgs[1] ?? "";
    const isHttp = urlFlag !== undefined || /^https?:\/\//iu.test(target);
    const plurnkSkills = parseSkills();

    if (isHttp) {
        const effectiveAuth = authModeFlag
            ?? (bearerFlag !== undefined
                ? "bearer"
                : apiKeyFlag !== undefined
                    ? "api-key"
                    : oauthFlag
                        ? "oauth"
                        : wagFlag
                            ? "wag"
                            : clientIdFlag !== undefined && clientSecretFlag !== undefined
                                ? "client-credentials"
                                : "none");
        if (!MCP_HTTP_AUTH_MODES.includes(effectiveAuth)) {
            throw new BridgeUsageError(`Invalid --auth '${effectiveAuth}'; expected none, bearer, api-key, oauth, wag, or client-credentials.`);
        }
        /** @param {string} rawVal @param {string} fallbackVar */
        const toEnvRef = (rawVal, fallbackVar) => {
            const trimmed = rawVal.trim();
            if (MCP_ENV_REF_RE.test(trimmed)) return trimmed;
            secretsObj[fallbackVar] = trimmed;
            if (!secretNames.includes(fallbackVar)) secretNames.push(fallbackVar);
            return `\${${fallbackVar}}`;
        };
        /** @type {Record<string, unknown> | undefined} */
        let authorization;
        if (effectiveAuth === "bearer") {
            const tokenRef = bearerFlag !== undefined && bearerFlag.trim().length > 0
                ? toEnvRef(bearerFlag, "MCP_BEARER_TOKEN")
                : secretNames.length === 1
                    ? `\${${secretNames[0] ?? ""}}`
                    : "";
            if (tokenRef.length === 0) throw new BridgeUsageError("Bearer authentication requires `--bearer <token|${ENV_VAR}>`.");
            authorization = { type: "bearer", token: tokenRef };
        } else if (effectiveAuth === "api-key") {
            const headerName = (apiKeyHeaderFlag ?? "X-API-Key").trim();
            if (!HTTP_HEADER_NAME_RE.test(headerName)) throw new BridgeUsageError(`'${headerName}' is not a valid HTTP header name.`);
            if (headerName.toLowerCase() === "authorization") throw new BridgeUsageError("Use `--bearer` instead of `--api-key-header Authorization`.");
            const keyRef = apiKeyFlag !== undefined && apiKeyFlag.trim().length > 0
                ? toEnvRef(apiKeyFlag, "MCP_API_KEY")
                : secretNames.length === 1
                    ? `\${${secretNames[0] ?? ""}}`
                    : "";
            if (keyRef.length === 0) throw new BridgeUsageError("API-key authentication requires `--api-key <key|${ENV_VAR}>`.");
            headersObj[headerName] = keyRef;
        } else if (effectiveAuth === "oauth") {
            /** @type {Record<string, unknown>} */
            const oauthObj = { type: "oauth" };
            if (redirectUrlFlag?.trim()) oauthObj.redirectUrl = redirectUrlFlag.trim();
            if (clientMetadataUrlFlag?.trim()) oauthObj.clientMetadataUrl = clientMetadataUrlFlag.trim();
            if (clientIdFlag?.trim()) {
                if (!clientSecretFlag?.trim()) throw new BridgeUsageError("OAuth `--client-id` requires `--client-secret`.");
                oauthObj.clientId = clientIdFlag.trim();
                oauthObj.clientSecret = toEnvRef(clientSecretFlag, "MCP_OAUTH_CLIENT_SECRET");
            }
            if (oauthScopeFlag?.trim()) oauthObj.scope = oauthScopeFlag.trim();
            if (issuerFlag?.trim()) oauthObj.issuer = issuerFlag.trim();
            authorization = oauthObj;
        } else if (effectiveAuth === "wag") {
            authorization = {
                type: "wag",
                ...(oauthScopeFlag?.trim() ? { scope: oauthScopeFlag.trim() } : {}),
                ...(issuerFlag?.trim() ? { issuer: issuerFlag.trim() } : {}),
                ...(audienceFlag?.trim() ? { audience: audienceFlag.trim() } : {}),
            };
        } else if (effectiveAuth === "client-credentials") {
            if (!clientIdFlag?.trim() || !clientSecretFlag?.trim()) {
                throw new BridgeUsageError("`--auth client-credentials` requires both `--client-id` and `--client-secret`.");
            }
            authorization = {
                type: "client-credentials",
                clientId: clientIdFlag.trim(),
                clientSecret: toEnvRef(clientSecretFlag, "MCP_CLIENT_SECRET"),
                ...(oauthScopeFlag?.trim() ? { scope: oauthScopeFlag.trim() } : {}),
                ...(issuerFlag?.trim() ? { issuer: issuerFlag.trim() } : {}),
            };
        }
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.mcp.${sub}`,
            params: {
                alias,
                type: "streamable-http",
                url: target,
                ...(Object.keys(headersObj).length > 0 ? { headers: headersObj } : {}),
                ...(authorization !== undefined ? { authorization } : {}),
                ...(plurnkSkills !== undefined ? { plurnkSkills } : {}),
                ...(Object.keys(secretsObj).length > 0 ? { secrets: secretsObj } : {}),
            },
        };
    }

    if (
        Object.keys(headersObj).length > 0
        || authModeFlag !== undefined
        || bearerFlag !== undefined
        || apiKeyFlag !== undefined
        || oauthFlag
        || wagFlag
    ) {
        throw new BridgeUsageError(
            "HTTP headers and authentication flags require an `http(s)://` Streamable HTTP MCP server URL.",
        );
    }
    const extraArgs = argFlags.length > 0 ? argFlags : posArgs.slice(2);
    return {
        scopePrefix,
        sub,
        rest,
        actionName: `${scopePrefix}.mcp.${sub}`,
        params: {
            alias,
            type: "stdio",
            command: target,
            ...(extraArgs.length > 0 ? { args: extraArgs } : {}),
            ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
            ...(cwdFlag?.trim() ? { cwd: cwdFlag.trim() } : {}),
            ...(plurnkSkills !== undefined ? { plurnkSkills } : {}),
            ...(Object.keys(secretsObj).length > 0 ? { secrets: secretsObj } : {}),
        },
    };
}

/**
 * {§web-session-input} Format a `!! <command>` shell execution outcome as a model turn prompt.
 * @param {string} command
 * @param {{ readonly status?: number, readonly exitCode?: number, readonly stdout?: string, readonly stderr?: string, readonly content?: string }} [outcome]
 * @returns {string}
 */
export function formatShellTurnPromptCompat(command, outcome = {}) {
    if (typeof kit.formatShellTurnPrompt === "function") {
        return /** @type {(cmd: string, out?: unknown) => string} */ (kit.formatShellTurnPrompt)(command, outcome);
    }
    const cleanCommand = command.trim();
    const exitCode = typeof outcome?.exitCode === "number" && Number.isFinite(outcome.exitCode)
        ? outcome.exitCode
        : (typeof outcome?.status === "number" && outcome.status >= 400 ? outcome.status : 0);
    const rawOutput = typeof outcome?.content === "string" && outcome.content.length > 0
        ? outcome.content
        : [outcome?.stdout ?? "", outcome?.stderr ?? ""]
            .filter((part) => part.length > 0)
            .join("\n");
    const trimmedOutput = rawOutput.replace(/\r?\n$/u, "");
    const header = `$ ${cleanCommand} (exit ${String(exitCode)})`;
    if (trimmedOutput.length === 0) {
        return `${header}\n(no output)`;
    }
    let fenceLen = 3;
    for (const match of trimmedOutput.matchAll(/`+/gu)) {
        if (match[0].length >= fenceLen) {
            fenceLen = match[0].length + 1;
        }
    }
    const fence = "`".repeat(fenceLen);
    return `${header}\n${fence}\n${trimmedOutput}\n${fence}`;
}
