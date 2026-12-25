/** @typedef {{ kind: "daemon" } | { kind: "workspace", workspace: string } | { kind: "session", workspace: string, session: string }} Directory */
/** @typedef {{ kind: "root" } | { kind: "workspace", workspace: string }} FilesDirectory */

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

/**
 * {§web-directory-addresses} {§web-workspace-files} Map a canonical workspace identity (and optional project-relative file) to `/files/<workspace>[?file=<rel>]`.
 * @param {string} workspace
 * @param {{ readonly file?: string | null }} [options]
 * @returns {string | null}
 */
export function filesPath(workspace, { file = null } = {}) {
    if (!workspace || !workspace.isWellFormed() || workspace.split("/").some((part) => part === "." || part === "..")) return null;
    const base = `/files/${workspace.split("/").map(encodeURIComponent).join("/")}`;
    const trimmedFile = typeof file === "string" && file.isWellFormed() ? file.trim().replace(/^\/+/u, "") : "";
    if (!trimmedFile) return base;
    const params = new URLSearchParams({ file: trimmedFile });
    return `${base}?${params.toString()}`;
}

/**
 * {§web-directory-addresses} {§web-workspace-files} Decode an origin-relative `/files[/<workspace>]` target without database lookups.
 * @param {string} target Origin-relative request target or href.
 * @returns {FilesDirectory | null}
 */
export function parseFilesDirectory(target) {
    const beforeHash = target.split("#", 1)[0] ?? "";
    const pathname = beforeHash.split("?", 1)[0] ?? "";
    if (pathname === "/files" || pathname === "/files/") return { kind: "root" };
    const match = /^\/files\/(?<workspace>.*)$/u.exec(pathname);
    if (!match) return null;
    const rawWorkspace = match.groups?.workspace ?? "";
    if (rawWorkspace === "") return { kind: "root" };
    try {
        const workspace = decodeURIComponent(rawWorkspace);
        return filesPath(workspace) === null ? null : { kind: "workspace", workspace };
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

export const SERVICE_SCOPE_SECTIONS = Object.freeze(["service", "models", "personas", "skills", "mcp", "env", "help"]);
export const WORKSPACE_SCOPE_SECTIONS = Object.freeze(["workspaces", "actors", "models", "personas", "skills", "mcp", "env", "schedule", "members"]);
export const SESSION_SCOPE_SECTIONS = Object.freeze(["sessions", "models", "personas", "env"]);
const SERVICE_SCOPE_SECTION_SET = new Set(SERVICE_SCOPE_SECTIONS);
const WORKSPACE_SCOPE_SECTION_SET = new Set(WORKSPACE_SCOPE_SECTIONS);
const SESSION_SCOPE_SECTION_SET = new Set(SESSION_SCOPE_SECTIONS);
const WORKSPACE_ONLY_SECTION_SET = new Set(["workspaces", "actors", "schedule", "members"]);
const THREE_SCOPE_SECTION_SET = new Set(["models", "personas", "env"]);
const TWO_SCOPE_SECTION_SET = new Set(["mcp", "skills"]);

/**
 * {§web-workspace-settings} {§web-settings-extensions} Return the ordered tab section ids valid for a containment scope.
 * Extension tabs sit at Service scope immediately before `help`.
 * @param {SettingsScope} scope
 * @param {readonly string[]} [extensionIds]
 * @returns {readonly string[]}
 */
export function subtabsForScope(scope, extensionIds = []) {
    if (scope === "service") {
        if (extensionIds.length === 0) return SERVICE_SCOPE_SECTIONS;
        return ["service", "models", "personas", "skills", "mcp", "env", ...extensionIds, "help"];
    }
    if (scope === "session") return SESSION_SCOPE_SECTIONS;
    return WORKSPACE_SCOPE_SECTIONS;
}

/**
 * {§web-workspace-settings} {§web-settings-extensions} Resolve the active containment scope from URL path and query depth.
 * `service`, `help`, and host extension tabs always resolve to `"service"`.
 * @param {string} section
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 * }} [context]
 * @returns {SettingsScope | null}
 */
export function resolveSettingsScope(section, { workspace = null, session = null } = {}) {
    if (!SETTINGS_SECTION_PATTERN.test(section)) return null;
    if (WORKSPACE_ONLY_SECTION_SET.has(section)) return "workspace";
    if (section === "sessions") return "session";
    const hasWorkspace = workspace !== null && workspace !== "" && directoryPath({ kind: "workspace", workspace }) !== null;
    const hasSession = hasWorkspace && session !== null && session !== "" && session.isWellFormed();
    if (THREE_SCOPE_SECTION_SET.has(section)) {
        return hasSession ? "session" : hasWorkspace ? "workspace" : "service";
    }
    if (TWO_SCOPE_SECTION_SET.has(section)) {
        return hasWorkspace ? "workspace" : "service";
    }
    return "service";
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
 * {§web-search} Build `/search[?workspace=<workspace>[&session=<session>][&...]]`.
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly extra?: Readonly<Record<string, string | null | undefined>>,
 * }} [options]
 * @returns {string}
 */
export function searchPath({ workspace = null, session = null, extra = undefined } = {}) {
    const params = new URLSearchParams();
    if (workspace !== null && workspace !== "" && directoryPath({ kind: "workspace", workspace }) !== null) {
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
    return query ? `/search?${query}` : "/search";
}

/**
 * {§web-workspace-settings} Derive the unfocused `Escape` return target from Settings URL context without `sessionStorage`.
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly from?: string | null,
 *   readonly chatAllowed?: boolean,
 *   readonly filesAllowed?: boolean,
 *   readonly searchAllowed?: boolean,
 * }} [context]
 * @returns {string}
 */
export function settingsReturnHref({
    workspace = null,
    session = null,
    from = null,
    chatAllowed = true,
    filesAllowed = false,
    searchAllowed = true,
} = {}) {
    if (workspace !== null && workspace !== "") {
        if (chatAllowed) {
            if (session !== null && session !== "" && session.isWellFormed()) {
                const sessionTarget = directoryPath({ kind: "session", workspace, session });
                if (sessionTarget !== null) return sessionTarget;
            }
            const workspaceTarget = directoryPath({ kind: "workspace", workspace });
            if (workspaceTarget !== null) return workspaceTarget;
        }
        if (filesAllowed) {
            const filesTarget = filesPath(workspace);
            if (filesTarget !== null) return filesTarget;
        }
    }
    if (from === "search" && searchAllowed) return "/search";
    return "/";
}

/**
 * {§web-workspace-settings} Build a sub-tab href preserving the active containment scope depth.
 * @param {string} subtabSection
 * @param {SettingsScope} activeScope
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly extra?: Readonly<Record<string, string | null | undefined>>,
 * }} [context]
 * @returns {string | null}
 */
export function subtabHref(subtabSection, activeScope, { workspace = null, session = null, extra = undefined } = {}) {
    if (activeScope === "service") return settingsPath(subtabSection, { extra });
    const hasWorkspace = workspace !== null && workspace !== "" && directoryPath({ kind: "workspace", workspace }) !== null;
    const normalizedWs = hasWorkspace ? workspace : null;
    if (activeScope === "workspace") {
        return settingsPath(subtabSection, { workspace: normalizedWs, extra });
    }
    return settingsPath(subtabSection, {
        workspace: normalizedWs,
        session: hasWorkspace ? session : null,
        extra,
    });
}

/**
 * {§web-workspace-settings} Build the destination href when traveling to `service`, `workspace`, or `session` in the containment scope bar.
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
        const keepSection = SERVICE_SCOPE_SECTION_SET.has(currentSection)
            || (!WORKSPACE_ONLY_SECTION_SET.has(currentSection) && currentSection !== "sessions");
        const dest = keepSection ? currentSection : "service";
        return settingsPath(dest, { extra });
    }
    if (targetScope === "workspace") {
        const dest = WORKSPACE_SCOPE_SECTION_SET.has(currentSection) ? currentSection : "workspaces";
        return settingsPath(dest, { workspace, extra });
    }
    const dest = SESSION_SCOPE_SECTION_SET.has(currentSection) ? currentSection : "sessions";
    return settingsPath(dest, { workspace, session, extra });
}

/**
 * {§web-workspace-settings} Project the exact state and URLs for the containment scope bar (`[ Service ] [ Workspace ▾ ] [ Session ▾ ]`)
 * shared identically by server-rendered HTML (`Documents`) and browser navigation (`workspace-settings-page.js`).
 * @param {string} section
 * @param {SettingsScope} activeScope
 * @param {{
 *   readonly workspace?: string | null,
 *   readonly session?: string | null,
 *   readonly openCreate?: boolean,
 *   readonly from?: string | null,
 * }} [options]
 */
export function projectScopeBarState(section, activeScope, {
    workspace = null,
    session = null,
    openCreate = false,
    from = null,
} = {}) {
    const creatingWorkspace = section === "workspaces" && openCreate;
    const creatingSession = section === "sessions" && openCreate;
    const standaloneCreate = creatingWorkspace || creatingSession;

    const wsTrimmed = workspace ?? "";
    const hasRepresentableWs = !creatingWorkspace
        && activeScope !== "service"
        && wsTrimmed !== ""
        && directoryPath({ kind: "workspace", workspace: wsTrimmed }) !== null;
    const wsParam = hasRepresentableWs ? wsTrimmed : null;
    const sessTrimmed = session ?? "";
    const sessParam = !creatingSession
        && activeScope === "session"
        && hasRepresentableWs
        && sessTrimmed !== ""
        && sessTrimmed.isWellFormed()
        ? sessTrimmed
        : null;
    const scopeCtx = { workspace: wsParam, session: sessParam };
    const serviceExtra = from === "search" ? { from: "search" } : undefined;

    const serviceHref = scopeTargetHref("service", standaloneCreate ? "service" : section, { ...scopeCtx, extra: serviceExtra }) ?? "/settings/service";
    const workspaceHref = (wsParam !== null
        ? scopeTargetHref("workspace", creatingSession ? "workspaces" : section, scopeCtx)
        : null)
        ?? "/settings/workspaces";
    const sessionHref = (wsParam !== null && sessParam !== null ? scopeTargetHref("session", section, scopeCtx) : null)
        ?? settingsPath("sessions", { workspace: wsParam })
        ?? "/settings/sessions";

    return {
        creatingWorkspace,
        creatingSession,
        standaloneCreate,
        wsParam,
        sessParam,
        scopeCtx,
        serviceExtra,
        serviceHref,
        workspaceHref,
        sessionHref,
        serviceCurrent: activeScope === "service" && !standaloneCreate,
        wsCurrent: activeScope === "workspace" && !standaloneCreate,
        sessCurrent: activeScope === "session" && !standaloneCreate,
        showSessionSegment: !creatingWorkspace && activeScope !== "service" && (wsParam !== null || section === "sessions"),
        wsSegmentActive: creatingWorkspace || (activeScope === "workspace" && !standaloneCreate),
        sessSegmentActive: creatingSession || (activeScope === "session" && !standaloneCreate),
    };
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
