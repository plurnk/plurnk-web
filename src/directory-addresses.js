/** @typedef {{ kind: "daemon" } | { kind: "workspace", workspace: string } | { kind: "session", workspace: string, session: string }} Directory */

/**
 * {§web-directory-addresses} Map canonical workspace and session identities to `/~/<workspace>` and `/~/<workspace>#<session>`.
 * No normalization or substitute identity for legacy names.
 * @param {Directory} directory
 * @returns {string | null}
 */
export function directoryPath(directory) {
    if (directory.kind === "daemon") return "/~/";
    const { workspace } = directory;
    if (!workspace || !workspace.isWellFormed() || workspace.split("/").some((part) => part === "." || part === "..")) return null;
    const path = `/~/${workspace.split("/").map(encodeURIComponent).join("/")}`;
    if (directory.kind === "workspace") return path;
    if (!directory.session || !directory.session.isWellFormed()) return null;
    return `${path}#${encodeURIComponent(directory.session)}`;
}

/**
 * {§web-directory-addresses} Decode an origin-relative `/~/<workspace>[#<session>]` target without database lookups.
 * @param {string} target Origin-relative request target or href.
 * @returns {Directory | null}
 */
export function parseDirectory(target) {
    const hashIndex = target.indexOf("#");
    const beforeHash = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
    const rawSession = hashIndex >= 0 ? target.slice(hashIndex + 1) : undefined;
    const pathname = beforeHash.split("?", 1)[0];
    const match = /^\/(?:~|%7[eE])\/(?<workspace>.*)$/u.exec(pathname);
    if (!match) return null;
    const rawWorkspace = match.groups?.workspace ?? "";
    if (rawWorkspace === "") {
        return rawSession === undefined ? { kind: "daemon" } : null;
    }
    if (rawSession === "") return null;
    try {
        const workspace = decodeURIComponent(rawWorkspace);
        if (rawSession === undefined) {
            /** @type {Directory} */
            const directory = { kind: "workspace", workspace };
            return directoryPath(directory) === null ? null : directory;
        }
        const session = decodeURIComponent(rawSession);
        /** @type {Directory} */
        const directory = { kind: "session", workspace, session };
        return directoryPath(directory) === null ? null : directory;
    } catch (error) {
        if (error instanceof URIError) return null;
        throw error;
    }
}

export const DEFAULT_SESSION_NAME = "session1";

/**
 * {§web-workspace-creation} {§web-session-creation} Allocate the next `<prefix><N>` (`N >= 1`) across active and archived names.
 * @param {"workspace" | "session"} prefix
 * @param {Iterable<string>} existingNames
 * @returns {string}
 */
export function nextSequentialName(prefix, existingNames) {
    const pattern = new RegExp(`^${prefix}([1-9]\\d*)$`, "u");
    let max = 0;
    for (const name of existingNames) {
        const match = pattern.exec(name);
        if (!match) continue;
        const n = Number(match[1]);
        if (Number.isSafeInteger(n) && n > max) max = n;
    }
    return `${prefix}${max + 1}`;
}

const SETTINGS_SECTION_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;

/** @typedef {"service" | "workspace" | "session"} SettingsScope */

export const SERVICE_TREE_SECTIONS = Object.freeze([
    "service",
    "workspaces",
    "sessions",
    "models",
    "mcp",
    "skills",
    "schedule",
    "personas",
    "members",
    "env",
]);
const SERVICE_TREE_SECTION_SET = new Set(SERVICE_TREE_SECTIONS);
export const SERVICE_SCOPE_SECTIONS = Object.freeze(["service", "models", "personas", "skills", "mcp", "env"]);
export const WORKSPACE_SCOPE_SECTIONS = Object.freeze(["workspaces", "models", "personas", "skills", "mcp", "env", "schedule", "members"]);
export const SESSION_SCOPE_SECTIONS = Object.freeze(["sessions", "models", "personas", "env"]);
const MULTI_SCOPE_SECTION_SET = new Set(["models", "personas", "skills", "mcp", "env"]);

/**
 * {§web-workspace-settings} Return whether a settings section belongs to the drillable `Service` hierarchy.
 * @param {string} section
 * @returns {boolean}
 */
export function isServiceTreeSection(section) {
    return SERVICE_TREE_SECTION_SET.has(section);
}

/**
 * {§web-workspace-settings} Return the ordered sub-tab section ids valid for a containment scope.
 * @param {SettingsScope} scope
 * @returns {readonly string[]}
 */
export function subtabsForScope(scope) {
    if (scope === "service") return SERVICE_SCOPE_SECTIONS;
    if (scope === "session") return SESSION_SCOPE_SECTIONS;
    return WORKSPACE_SCOPE_SECTIONS;
}

/**
 * {§web-workspace-settings} Resolve the active containment scope for a `Service` tree section (`null` for top-level single-layer tabs).
 * @param {string} section
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly scope?: string | null,
 * }} [context]
 * @returns {SettingsScope | null}
 */
export function resolveSettingsScope(section, { workspace = null, session = null, scope = null } = {}) {
    if (!SERVICE_TREE_SECTION_SET.has(section)) return null;
    if (section === "service") return "service";
    if (section === "workspaces" || section === "schedule" || section === "members") return "workspace";
    if (section === "sessions") return "session";
    const hasWorkspace = workspace !== null && workspace !== "" && directoryPath({ kind: "workspace", workspace }) !== null;
    const hasSession = hasWorkspace && session !== null && session !== "" && session.isWellFormed();
    if (scope === "service") return "service";
    if (section === "models") {
        if (scope === "workspace" && hasWorkspace) return "workspace";
        if (scope === "session" && hasSession) return "session";
        return hasSession ? "session" : hasWorkspace ? "workspace" : "service";
    }
    if ((section === "personas" || section === "env") && scope === "session" && hasSession) {
        return "session";
    }
    return hasWorkspace ? "workspace" : "service";
}

/**
 * {§web-workspace-settings} Build `/settings/<section>[?workspace=<workspace>[&session=<session>][&...]]`.
 * Returns `null` when `section` is invalid or a non-empty `workspace` has no representable directory address.
 * @param {string} section
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly extra?: Readonly<Record<string, string | null | undefined>>,
 * }} [options]
 * @returns {string | null}
 */
export function settingsPath(section, { workspace = null, session = null, extra = undefined } = {}) {
    if (!SETTINGS_SECTION_PATTERN.test(section)) return null;
    const params = new URLSearchParams();
    if (workspace !== null && workspace !== "") {
        if (directoryPath({ kind: "workspace", workspace }) === null) return null;
        params.set("workspace", workspace);
        if (session !== null && session !== "" && session.isWellFormed()) {
            params.set("session", session);
        }
    }
    if (extra) {
        for (const [key, value] of Object.entries(extra)) {
            if (typeof value === "string" && value !== "" && value.isWellFormed()) {
                params.set(key, value);
            }
        }
    }
    const query = params.toString();
    return query ? `/settings/${section}?${query}` : `/settings/${section}`;
}

/**
 * @param {string} section
 * @param {SettingsScope} desiredScope
 * @param {{ readonly workspace?: string | null, readonly session?: string | null }} context
 * @returns {SettingsScope | undefined}
 */
function scopeQueryOverride(section, desiredScope, context) {
    if (!MULTI_SCOPE_SECTION_SET.has(section)) return undefined;
    const defaultScope = resolveSettingsScope(section, {
        workspace: context.workspace ?? null,
        session: context.session ?? null,
        scope: null,
    });
    return defaultScope === desiredScope ? undefined : desiredScope;
}

/**
 * @param {Readonly<Record<string, string | null | undefined>> | undefined} extra
 * @param {SettingsScope | undefined} scopeOverride
 * @returns {Readonly<Record<string, string | null | undefined>> | undefined}
 */
function mergeScopeExtra(extra, scopeOverride) {
    if (!extra && scopeOverride === undefined) return undefined;
    const { scope: _prev, ...rest } = extra ?? {};
    return scopeOverride !== undefined ? { ...rest, scope: scopeOverride } : rest;
}

/**
 * {§web-workspace-settings} Build a sub-tab href preserving the active containment scope and workspace/session context.
 * @param {string} subtabSection
 * @param {SettingsScope} activeScope
 * @param {{ readonly workspace?: string | null, readonly session?: string | null }} [context]
 * @returns {string | null}
 */
export function subtabHref(subtabSection, activeScope, { workspace = null, session = null } = {}) {
    const hasWorkspace = workspace !== null && workspace !== "" && directoryPath({ kind: "workspace", workspace }) !== null;
    const normalizedWs = hasWorkspace ? workspace : null;
    const normalizedSess = hasWorkspace ? session : null;
    const neededScope = scopeQueryOverride(subtabSection, activeScope, {
        workspace: normalizedWs,
        session: normalizedSess,
    });
    return settingsPath(subtabSection, {
        workspace: normalizedWs,
        session: normalizedSess,
        extra: neededScope !== undefined ? { scope: neededScope } : undefined,
    });
}

/**
 * {§web-workspace-settings} Build the destination href when focusing `service`, `workspace`, or `session` in the containment scope bar.
 * @param {SettingsScope} targetScope
 * @param {string} currentSection
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly extra?: Readonly<Record<string, string | null | undefined>>,
 * }} [context]
 * @returns {string | null}
 */
export function scopeTargetHref(targetScope, currentSection, { workspace = null, session = null, extra = undefined } = {}) {
    if (targetScope === "service") {
        const dest = /** @type {readonly string[]} */ (SERVICE_SCOPE_SECTIONS).includes(currentSection) ? currentSection : "service";
        const hasWorkspace = workspace !== null && workspace !== "" && directoryPath({ kind: "workspace", workspace }) !== null;
        const normalizedWs = hasWorkspace ? workspace : null;
        const normalizedSess = hasWorkspace ? session : null;
        const neededScope = scopeQueryOverride(dest, "service", { workspace: normalizedWs, session: normalizedSess });
        return settingsPath(dest, {
            workspace: normalizedWs,
            session: normalizedSess,
            extra: mergeScopeExtra(extra, neededScope),
        });
    }
    if (targetScope === "workspace") {
        const dest = /** @type {readonly string[]} */ (WORKSPACE_SCOPE_SECTIONS).includes(currentSection) ? currentSection : "workspaces";
        const neededScope = scopeQueryOverride(dest, "workspace", { workspace, session });
        return settingsPath(dest, { workspace, session, extra: mergeScopeExtra(extra, neededScope) });
    }
    const dest = /** @type {readonly string[]} */ (SESSION_SCOPE_SECTIONS).includes(currentSection) ? currentSection : "sessions";
    const neededScope = scopeQueryOverride(dest, "session", { workspace, session });
    return settingsPath(dest, { workspace, session, extra: mergeScopeExtra(extra, neededScope) });
}

/**
 * {§web-workspace-settings} Decode `/settings/<section>` against the admitted built-in and extension sections.
 * @param {string} pathname
 * @param {ReadonlySet<string>} allowedSections
 * @returns {string | null}
 */
export function parseSettingsSection(pathname, allowedSections) {
    const match = /^\/settings\/([a-z0-9][a-z0-9-]{0,31})\/?$/u.exec(pathname);
    if (!match) return null;
    return allowedSections.has(match[1]) ? match[1] : null;
}

/**
 * {§web-directory-addresses} Extract a session name from a URL hash fragment, ignoring empty fragments and in-message footnote anchors.
 * @param {string} hash `location.hash` or `#<session>` string.
 * @returns {string | null}
 */
export function parseSessionHash(hash) {
    const raw = hash.startsWith("#") ? hash.slice(1) : hash;
    if (!raw || raw.startsWith("footnote-")) return null;
    try {
        const decoded = decodeURIComponent(raw);
        return decoded && decoded.isWellFormed() ? decoded : null;
    } catch {
        return null;
    }
}
