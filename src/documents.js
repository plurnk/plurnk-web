import { readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import {
    BUG_REPORT_URL,
    BUILTIN_SETTINGS_SECTIONS,
    DEFAULT_APP_NAME,
    DEFAULT_APPLE_TOUCH_ICON_HREF,
    DEFAULT_BRAND,
    DEFAULT_ICON_HREF,
    DEFAULT_SETTINGS_TAB_GLYPH,
} from "./brand.js";
import {
    directoryPath,
    isServiceTreeSection,
    resolveSettingsScope,
    scopeTargetHref,
    settingsPath,
    subtabHref,
    subtabsForScope,
    workbenchPaneHref,
} from "./directory-addresses.js";
import { DEFAULT_ACP_URL, DEFAULT_AUTH_CONFIG, escapeHtml } from "./http.js";

const WEB_MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const WEB_VERSION = typeof WEB_MANIFEST.version === "string" && WEB_MANIFEST.version.length > 0 ? WEB_MANIFEST.version : "5.0.1";
export const WEB_LICENSE = typeof WEB_MANIFEST.license === "string" && WEB_MANIFEST.license.length > 0 ? WEB_MANIFEST.license : "MIT";
export { BUG_REPORT_URL };

/** @type {Readonly<Record<string, { readonly label: string, readonly glyph: string, readonly i18n: string }>>} */
export const BUILTIN_SECTION_META = Object.freeze({
    search: { label: "Search", glyph: "🔍", i18n: "search" },
    service: { label: "Service", glyph: "🐹", i18n: "ws-settings-tab-service" },
    workspaces: { label: "Workspace", glyph: "🗂️", i18n: "ws-settings-tab-workspace" },
    sessions: { label: "Session", glyph: "💬", i18n: "ws-settings-tab-session" },
    models: { label: "Models", glyph: "🎲", i18n: "ws-settings-tab-models" },
    mcp: { label: "MCP", glyph: "🔌", i18n: "ws-settings-tab-mcp" },
    skills: { label: "Skills", glyph: "📚", i18n: "ws-settings-tab-skills" },
    schedule: { label: "Schedule", glyph: "⏰", i18n: "ws-settings-tab-schedule" },
    personas: { label: "Personas", glyph: "🎭", i18n: "ws-settings-tab-personas" },
    members: { label: "Files", glyph: "📎", i18n: "ws-settings-tab-files" },
    env: { label: "Environment", glyph: "🔐", i18n: "ws-settings-tab-env" },
    help: { label: "Help", glyph: "❓", i18n: "ws-settings-tab-help" },
});

/** @typedef {"htmlAttrs" | "themeColor" | "appName" | "description" | "title" | "icon" | "appleTouchIcon" | "themeStylesheet" | "pageScripts" | "headerLead" | "main" | "afterMain"} DocumentSlotName */
/** @typedef {{ readonly literal: string } | { readonly slot: DocumentSlotName }} DocumentToken */

/**
 * @param {string} source
 * @param {RegExp} pattern
 */
function locateOptionalTag(source, pattern) {
    const matches = [...source.matchAll(pattern)];
    if (matches.length !== 1) return null;
    const [match] = matches;
    return { start: match.index, end: match.index + match[0].length };
}

/**
 * @param {string} source
 * @param {RegExp} openPattern
 * @param {RegExp} closePattern
 * @param {string} message
 */
function locatePairedElement(source, openPattern, closePattern, message) {
    const opens = [...source.matchAll(openPattern)];
    const closes = [...source.matchAll(closePattern)];
    if (opens.length !== 1 || closes.length !== 1) throw new Error(message);
    const [open] = opens;
    const [close] = closes;
    const openEnd = open.index + open[0].length;
    if (openEnd > close.index) throw new Error(message);
    return {
        start: open.index,
        end: close.index + close[0].length,
        inner: source.slice(openEnd, close.index),
    };
}

/** @param {string} document */
function compileDocumentSlots(document) {
    const outsideTemplates = document.replace(/<template\b[^>]*>[\s\S]*?<\/template>/gu, (match) => " ".repeat(match.length));
    const htmlMatches = [...outsideTemplates.matchAll(/<html\b[^>]*>/gu)];
    if (htmlMatches.length !== 1) {
        throw new Error("The web document must contain exactly one html root element.");
    }
    const htmlOpen = htmlMatches[0];
    const htmlAttrsIndex = htmlOpen.index + htmlOpen[0].length - 1;

    const main = locatePairedElement(
        outsideTemplates,
        /<main\b[^>]*>/gu,
        /<\/main>/gu,
        "The web document must contain exactly one main element.",
    );
    const mainInner = document.slice(
        main.start + (/<main\b[^>]*>/u.exec(document.slice(main.start))?.[0].length ?? 0),
        main.end - "</main>".length,
    );
    const beforeMain = outsideTemplates.slice(0, main.start);
    const title = locatePairedElement(
        beforeMain,
        /<title\b[^>]*>/gu,
        /<\/title>/gu,
        "The web document must contain exactly one title element before main.",
    );
    const header = locatePairedElement(
        beforeMain,
        /<header\b[^>]*>/gu,
        /<\/header>/gu,
        "The web document must contain exactly one header element before main.",
    );
    const headerOpenLen = /<header\b[^>]*>/u.exec(beforeMain.slice(header.start))?.[0].length ?? 0;
    const headerInner = beforeMain.slice(header.start + headerOpenLen, header.end - "</header>".length);
    const mainNavMatch = /<nav\b[^>]*>/u.exec(headerInner);
    const headerLeadIndex = mainNavMatch
        ? header.start + headerOpenLen + mainNavMatch.index
        : header.end - "</header>".length;

    const headCloseMatch = /<\/head>/u.exec(beforeMain);
    const headSection = headCloseMatch ? beforeMain.slice(0, headCloseMatch.index) : beforeMain;
    const themeColorSpan = locateOptionalTag(headSection, /<meta\b[^>]*\bname="theme-color"[^>]*>/gu);
    const appNameSpan = locateOptionalTag(headSection, /<meta\b[^>]*\bname="application-name"[^>]*>/gu);
    const descriptionSpan = locateOptionalTag(headSection, /<meta\b[^>]*\bname="description"[^>]*>/gu);
    const iconSpan = locateOptionalTag(headSection, /<link\b[^>]*\brel="icon"[^>]*>/gu);
    const appleTouchIconSpan = locateOptionalTag(headSection, /<link\b[^>]*\brel="apple-touch-icon"[^>]*>/gu);
    const stylesheetSpan = locateOptionalTag(headSection, /<link\b(?=[^>]*\brel="stylesheet")[^>]*>/gu);
    const themeStylesheetIndex = stylesheetSpan !== null
        ? stylesheetSpan.end
        : headCloseMatch !== null
            ? headCloseMatch.index
            : null;
    const pageScriptsIndex = headCloseMatch !== null ? headCloseMatch.index : null;

    /** @type {readonly { readonly name: DocumentSlotName, readonly start: number, readonly end: number }[]} */
    const spans = [
        { name: /** @type {const} */ ("htmlAttrs"), start: htmlAttrsIndex, end: htmlAttrsIndex },
        ...(themeColorSpan ? [{ name: /** @type {const} */ ("themeColor"), ...themeColorSpan }] : []),
        ...(appNameSpan ? [{ name: /** @type {const} */ ("appName"), ...appNameSpan }] : []),
        ...(descriptionSpan ? [{ name: /** @type {const} */ ("description"), ...descriptionSpan }] : []),
        { name: /** @type {const} */ ("title"), start: title.start, end: title.end },
        ...(iconSpan ? [{ name: /** @type {const} */ ("icon"), ...iconSpan }] : []),
        ...(appleTouchIconSpan ? [{ name: /** @type {const} */ ("appleTouchIcon"), ...appleTouchIconSpan }] : []),
        ...(themeStylesheetIndex !== null ? [{ name: /** @type {const} */ ("themeStylesheet"), start: themeStylesheetIndex, end: themeStylesheetIndex }] : []),
        ...(pageScriptsIndex !== null ? [{ name: /** @type {const} */ ("pageScripts"), start: pageScriptsIndex, end: pageScriptsIndex }] : []),
        { name: /** @type {const} */ ("headerLead"), start: headerLeadIndex, end: headerLeadIndex },
        { name: /** @type {const} */ ("main"), start: main.start, end: main.end },
        { name: /** @type {const} */ ("afterMain"), start: main.end, end: main.end },
    ].toSorted((a, b) => a.start - b.start || a.end - b.end);

    /** @type {DocumentToken[]} */
    const tokens = [];
    let cursor = 0;
    for (const span of spans) {
        if (span.start < cursor) throw new Error(`Document slot ${span.name} overlaps an earlier slot.`);
        if (span.start > cursor) tokens.push({ literal: document.slice(cursor, span.start) });
        tokens.push({ slot: span.name });
        cursor = span.end;
    }
    if (cursor < document.length) tokens.push({ literal: document.slice(cursor) });

    return Object.freeze({
        home: mainInner,
        /** @param {Readonly<Record<DocumentSlotName, string>>} values */
        render(values) {
            let html = "";
            for (const token of tokens) {
                html += "literal" in token ? token.literal : values[token.slot];
            }
            return html;
        },
    });
}

/**
 * @typedef {{
 *   readonly acpUrl?: string | null,
 *   readonly overviewSessions?: number | null,
 *   readonly overviewExcerptChars?: number | null,
 *   readonly brand?: import("./brand.js").BrandConfig,
 *   readonly settingsTabs?: readonly import("./brand.js").LoadedSettingsTab[],
 *   readonly auth?: import("./http.js").AuthConfig,
 * }} DocumentBootOptions
 */

/** {§web-document} {§web-directory-documents} {§web-page-shell} {§web-brand} {§web-settings-extensions} {§web-bff-auth} Static HTML shell compiler stamping boot data attributes without daemon seams or inline scripts. */
export default class Documents {
    #template;
    #acpUrl;
    #overviewSessions;
    #overviewExcerptChars;
    #brand;
    #settingsTabs;
    #settingsSections;
    #auth;

    /** {§web-assets} Read the stylesheet declaration from our compiled head, not unrelated lazy assets.
     * @param {string} document
     */
    static stylesheet(document) {
        const links = [...document.split("</head>")[0].matchAll(/<link\b(?=[^>]*\brel="stylesheet")[^>]*>/gu)];
        if (links.length !== 1) throw new Error("The web document must declare exactly one application stylesheet.");
        const path = /\bhref="(\/[^"]+)"/u.exec(links[0][0])?.[1];
        if (!path || path.startsWith("//")) throw new Error("The application stylesheet must have an origin-relative path.");
        return path;
    }

    /**
     * @param {string} document
     * @param {DocumentBootOptions} [options]
     */
    constructor(document, {
        acpUrl = DEFAULT_ACP_URL,
        overviewSessions = 200,
        overviewExcerptChars = 160,
        brand = DEFAULT_BRAND,
        settingsTabs = [],
        auth = DEFAULT_AUTH_CONFIG,
    } = {}) {
        this.#acpUrl = acpUrl;
        this.#overviewSessions = overviewSessions;
        this.#overviewExcerptChars = overviewExcerptChars;
        this.#brand = brand;
        this.#settingsTabs = settingsTabs;
        this.#settingsSections = new Set([...BUILTIN_SETTINGS_SECTIONS, ...settingsTabs.map(({ id }) => id)]);
        this.#auth = auth;
        this.#template = compileDocumentSlots(document);
    }

    /** @returns {ReadonlySet<string>} */
    get settingsSections() {
        return this.#settingsSections;
    }

    #htmlBootAttributes() {
        const acpAttr = this.#acpUrl === null ? "invalid" : this.#acpUrl;
        const sessionsAttr = this.#overviewSessions === null ? "invalid" : String(this.#overviewSessions);
        const excerptAttr = this.#overviewExcerptChars === null ? "invalid" : String(this.#overviewExcerptChars);
        return ` data-acp-url="${escapeHtml(acpAttr)}"`
            + ` data-app-name="${escapeHtml(this.#brand.appName)}"`
            + ` data-overview-sessions="${escapeHtml(sessionsAttr)}"`
            + ` data-overview-excerpt-chars="${escapeHtml(excerptAttr)}"`
            + ` data-web-version="${escapeHtml(WEB_VERSION)}"`
            + (this.#auth.loginUrl !== null ? ` data-auth-login-url="${escapeHtml(this.#auth.loginUrl)}"` : "")
            + (this.#auth.logoutUrl !== null
                ? ` data-auth-logout-url="${escapeHtml(this.#auth.logoutUrl)}" data-auth-logout-method="${escapeHtml(this.#auth.logoutMethod)}"`
                : "");
    }

    #iconLinkTag() {
        const href = this.#brand.icon?.href ?? DEFAULT_ICON_HREF;
        const mediaType = this.#brand.icon?.mediaType ?? "image/svg+xml";
        const sizesAttr = (this.#brand.icon ? this.#brand.icon.sizes : "any") === "any" ? ' sizes="any"' : "";
        return `<link rel="icon" href="${escapeHtml(href)}" type="${escapeHtml(mediaType)}"${sizesAttr}>`;
    }

    #appleTouchIconLinkTag() {
        if (this.#brand.icon === null) {
            return `<link rel="apple-touch-icon" sizes="180x180" href="${DEFAULT_APPLE_TOUCH_ICON_HREF}">`;
        }
        if (this.#brand.icon.mediaType === "image/png") {
            return `<link rel="apple-touch-icon" href="${escapeHtml(this.#brand.icon.href)}">`;
        }
        return "";
    }

    /**
     * @param {string} title
     * @param {string} body
     * @param {"home" | "session" | "settings" | "callback" | "error"} kind
     * @param {{ headerLead?: string, footer?: string, mainAttributes?: string, pageScripts?: string }} [slots]
     */
    #render(title, body, kind, { headerLead = "", footer = "", mainAttributes = "", pageScripts = "" } = {}) {
        const label = kind === "home" ? title : `${title} — ${this.#brand.appName}`;
        const themeStylesheet = this.#brand.themeCssHref !== null
            ? `<link rel="stylesheet" href="${escapeHtml(this.#brand.themeCssHref)}">`
            : "";
        return Buffer.from(this.#template.render({
            htmlAttrs: this.#htmlBootAttributes(),
            themeColor: `<meta name="theme-color" content="${escapeHtml(this.#brand.themeColor)}">`,
            appName: `<meta name="application-name" content="${escapeHtml(this.#brand.appName)}">`,
            description: `<meta name="description" content="${escapeHtml(this.#brand.appDescription)}">`,
            title: `<title data-text="page-title">${escapeHtml(label)}</title>`,
            icon: this.#iconLinkTag(),
            appleTouchIcon: this.#appleTouchIconLinkTag(),
            themeStylesheet,
            pageScripts,
            headerLead,
            main: `<main id="main" data-page="${kind}"${mainAttributes}>${body}</main>`,
            afterMain: footer,
        }));
    }

    /** {§web-arrival} Static arrival shell (`/` and `/index.html`). */
    home() {
        return this.#render(this.#brand.appName, this.#template.home, "home");
    }

    /** {§web-oidc} Static OIDC PKCE callback shell (`/auth/callback`). */
    callback() {
        const body = '<article id="auth-callback" aria-labelledby="auth-callback-title">'
            + '<header><h1 id="auth-callback-title" data-text="callback-title">Signing in…</h1></header>'
            + '<p role="status" data-text="callback-message">Completing sign-in…</p>'
            + '<footer data-callback-footer hidden><a href="/" data-i18n="home">Home</a></footer>'
            + "</article>";
        return this.#render("Sign in", body, "callback");
    }

    /**
     * {§web-directory-documents} {§web-workspace-tabs} {§web-page-shell} Static session workbench shell (`GET /~/<workspace>`).
     * @param {string} workspaceName
     */
    session(workspaceName) {
        const marker = '<span data-header-glyph role="img" aria-label="Folderless workspace" data-bind="aria-label:workspace-icon-label" data-text="workspace-icon">☁️</span>';
        const workspacesHref = settingsPath("workspaces", { workspace: workspaceName }) ?? "/settings/workspaces";
        const sessionsHref = settingsPath("sessions", { workspace: workspaceName }) ?? "/settings/sessions";
        const newSessionHref = settingsPath("sessions", { workspace: workspaceName, extra: { new: "1" } }) ?? "/settings/sessions?new=1";
        const modelsHref = settingsPath("models", { workspace: workspaceName }) ?? "/settings/models";
        const filesHref = settingsPath("members", { workspace: workspaceName }) ?? "/settings/members";

        const workspaceLink = `<a id="session-workspace" href="${escapeHtml(workspacesHref)}" data-bind="href:workspace-settings-path" aria-label="Workspaces" title="Workspaces">${marker} <span data-text="workspace-name">${escapeHtml(workspaceName)}</span></a>`;
        const sessionLink = `<a id="header-session" href="${escapeHtml(sessionsHref)}" data-bind="href:header-session-settings-path" aria-label="Sessions" title="Sessions" hidden><span data-header-glyph aria-hidden="true" data-text="header-session-icon">💬</span> <span data-header-session-label>#<span data-text="header-session-name"></span></span></a>`;
        const modelLink = `<a id="header-model" href="${escapeHtml(modelsHref)}" data-bind="href:header-models-settings-path title:header-model-label" aria-label="Models" title="Models" hidden><span data-header-glyph aria-hidden="true">🎲</span> <span data-text="header-model">No model</span> <span data-text="header-effort"></span></a>`;
        const filesLink = `<a id="header-files" href="${escapeHtml(filesHref)}" data-bind="href:header-files-settings-path" aria-label="Files" title="Files" hidden><span data-header-glyph aria-hidden="true">📎</span> <span data-header-label data-i18n="ws-settings-tab-files">Files</span></a>`;
        const headerLead = `<div id="header-place">${workspaceLink}${sessionLink}${modelLink}${filesLink}</div>`;
        const body = '<p id="session-folder" data-project-label=""><span role="img" aria-label="Project folder">🗂️</span> <span data-text="project-label"></span></p>';
        const tabs = `<nav id="workspace-tabs" aria-label="Workspace sessions" data-workspace-name="${escapeHtml(workspaceName)}" data-tab-count="0">`
            + `<a href="${escapeHtml(newSessionHref)}" data-tab-new data-bind="href:new-session-path" aria-label="New session" title="New session (Alt+N)">+</a>`
            + "<ul></ul></nav>";
        return this.#render(workspaceName, body, "session", {
            headerLead,
            footer: tabs,
            mainAttributes: ` data-requested-workspace="${escapeHtml(workspaceName)}"`,
        });
    }

    /**
     * {§web-search} Render the Search tab panel (`/settings/search`).
     * @param {{ readonly workspace: string, readonly session: string, readonly q?: string, readonly status?: string, readonly kind?: string, readonly filterWorkspace?: string }} query
     */
    #searchPanel({ workspace, session, q = "", status = "all", kind = "all", filterWorkspace = "" }) {
        const trimmedQ = q.trim();
        const trimmedFilterWs = filterWorkspace.trim();
        const statusFilter = ["all", "active", "gated", "failed", "archived"].includes(status) ? status : "all";
        const kindFilter = ["all", "root", "work"].includes(kind) ? kind : "all";
        const statusOption = (/** @type {string} */ val, /** @type {string} */ label) =>
            `<option value="${val}"${statusFilter === val ? " selected" : ""}>${label}</option>`;
        return '<section id="search" data-settings-panel="search" aria-label="Search">'
            + '<header data-panel-toolbar><h2 data-i18n="search">Search</h2></header>'
            + '<form id="search-controls" method="get" action="/settings/search" aria-label="Search workspaces and sessions">'
            + (workspace ? `<input type="hidden" name="workspace" value="${escapeHtml(workspace)}" data-bind="value:workspace-name">` : "")
            + (workspace && session ? `<input type="hidden" name="session" value="${escapeHtml(session)}" data-bind="value:active-session-name">` : "")
            + `<input type="search" name="q" list="search-suggestions" data-overview-search value="${escapeHtml(trimmedQ)}" placeholder="Search workspaces and sessions…" aria-label="Search workspaces and sessions" autocomplete="off">`
            + '<datalist id="search-suggestions"></datalist>'
            + (trimmedFilterWs ? `<input type="hidden" name="filterWorkspace" value="${escapeHtml(trimmedFilterWs)}" data-search-workspace>` : "")
            + (kindFilter !== "all" ? `<input type="hidden" name="kind" value="${escapeHtml(kindFilter)}" data-search-kind>` : "")
            + `<select name="status" data-overview-scope aria-label="Status filter">${statusOption("all", "All statuses")}${statusOption("active", "Active")}${statusOption("gated", "Needs input")}${statusOption("failed", "Failed")}${statusOption("archived", "Archived")}</select>`
            + '<button type="submit" data-search-submit data-i18n="filter">Filter</button>'
            + "</form>"
            + '<section id="search-workspaces" aria-label="Workspaces"></section>'
            + "</section>";
    }

    /**
     * {§web-workspace-settings} Render the `Service` panel (`/settings/service`).
     */
    #servicePanel() {
        return '<section id="service" data-settings-panel="service" aria-label="Service" data-collection-count="0">'
            + '<header data-panel-toolbar><h2 data-i18n="ws-settings-tab-service">Service</h2></header>'
            + '<section data-service-storage aria-label="Storage" hidden>'
            + '<header data-service-storage-header>'
            + '<h3 data-i18n="storage">Storage</h3>'
            + '<span data-badge="muted" data-bind="data-badge:storage-badge" data-text="storage-state">Unlimited</span>'
            + '<button type="button" data-storage-reclaim data-bind="disabled:ws-settings-busy" data-i18n="reclaim-free-space">Reclaim free space</button>'
            + "</header>"
            + '<p data-service-storage-usage data-mono data-text="storage-usage">0 B</p>'
            + '<p data-service-storage-breakdown data-mono data-text="storage-breakdown"></p>'
            + "</section>"
            + '<h3 data-i18n="workspaces">Workspaces</h3>'
            + '<div data-collection-bar-outlet></div>'
            + '<p data-workspaces-empty data-i18n="no-workspaces">No matching workspaces.</p>'
            + '<ul data-entity-list="flat" data-workspaces-rows></ul>'
            + "</section>";
    }

    /**
     * {§web-workspace-settings} {§web-workspace-creation} {§web-workspace-rename} {§web-workspace-archive} {§web-session-archive}
     * Render the `Workspace` panel (`/settings/workspaces`) or standalone `New workspace` view (`?new=1`).
     * @param {string} workspaceName
     * @param {string} sessionName
     * @param {boolean} openCreate
     */
    #workspacesPanel(workspaceName, sessionName, openCreate) {
        if (openCreate) {
            const projectControls = '<label data-project-folder-toggle><input type="checkbox" name="useProjectFolder" value="1" data-toggle-project-folder> <span data-i18n="project-folder">Project folder</span></label>'
                + '<input type="text" name="projectRoot" value="" placeholder="/path/to/project" aria-label="Project path" data-project-folder-input>'
                + '<small data-project-folder-note hidden></small>';
            return '<section id="workspaces" data-settings-panel="workspaces" data-standalone-create="workspace" aria-label="New workspace">'
                + '<header data-panel-toolbar><h2 data-i18n="ws-settings-add-workspace">New workspace</h2></header>'
                + '<form id="workspace-create" data-workspace-create-form>'
                + '<fieldset data-bind="disabled:ws-settings-busy">'
                + '<input type="text" name="name" value="" placeholder="Workspace name (optional)" aria-label="Workspace name" autocomplete="off" spellcheck="false">'
                + projectControls
                + '<footer><a href="/settings/service" data-create-cancel data-i18n="cancel">Cancel</a><button type="submit" data-i18n="create-workspace">Create workspace</button></footer>'
                + "</fieldset></form>"
                + "</section>";
        }
        const activeCard = `<section data-active-workspace-card aria-label="Current workspace"${workspaceName ? "" : " hidden"}>`
            + '<h3 data-i18n="current-workspace">Current workspace</h3>'
            + '<p data-settings-folder hidden><span role="img" aria-label="Project folder">🗂️</span> <code data-text="project-label"></code></p>'
            + '<form id="workspace-rename" data-workspace-rename-form>'
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + `<input type="hidden" name="session" value="${escapeHtml(sessionName)}" data-bind="value:active-session-name">`
            + `<input type="text" name="name" value="${escapeHtml(workspaceName)}" placeholder="Workspace name" aria-label="Rename workspace" required>`
            + '<footer><button type="submit" form="workspace-delete" data-workspace-delete-btn data-i18n="delete">Delete</button><button type="submit" form="workspace-archive" data-workspace-archive-btn data-i18n="archive">Archive</button><button type="submit" form="workspace-unarchive" data-workspace-unarchive-btn hidden data-i18n="unarchive">Unarchive</button><button type="submit" data-i18n="rename">Rename</button></footer>'
            + "</form>"
            + '<form id="workspace-archive" data-workspace-archive-form>'
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + "</form>"
            + '<form id="workspace-unarchive" data-workspace-unarchive-form>'
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + "</form>"
            + '<form id="workspace-delete" data-workspace-delete-form>'
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + "</form>"
            + "</section>";
        const sessionsCollection = `<div data-workspace-sessions-section${workspaceName ? "" : " hidden"}>`
            + '<h3 data-i18n="sessions">Sessions</h3>'
            + '<div data-collection-bar-outlet></div>'
            + '<p data-sessions-empty data-i18n="no-sessions">No matching sessions.</p>'
            + '<ul data-entity-list="flat" data-sessions-rows></ul>'
            + "</div>";
        const noWorkspaceNote = `<p data-no-active-workspace data-i18n="no-active-workspace"${workspaceName ? " hidden" : ""}>Select or create a workspace in <a href="/settings/service">Service</a> to manage workspace settings.</p>`;
        return '<section id="workspaces" data-settings-panel="workspaces" aria-label="Workspace" data-collection-count="0">'
            + '<header data-panel-toolbar><h2 data-i18n="ws-settings-tab-workspace">Workspace</h2></header>'
            + noWorkspaceNote
            + activeCard
            + sessionsCollection
            + "</section>";
    }

    /**
     * {§web-workspace-settings} {§web-session-creation} {§web-session-archive}
     * Render the `Session` panel (`/settings/sessions`) or standalone `New session` view (`?new=1`).
     * @param {string} workspaceName
     * @param {string} sessionName
     * @param {boolean} openCreate
     */
    #sessionsPanel(workspaceName, sessionName, openCreate) {
        if (openCreate) {
            const cancelHref = settingsPath("workspaces", { workspace: workspaceName || null }) ?? "/settings/service";
            return '<section id="sessions" data-settings-panel="sessions" data-standalone-create="session" aria-label="New session">'
                + '<header data-panel-toolbar><h2 data-i18n="ws-settings-add-session">New session</h2></header>'
                + '<form id="session-create" data-session-create-form>'
                + '<fieldset data-bind="disabled:ws-settings-busy">'
                + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
                + '<input type="text" name="name" value="" placeholder="Session name (optional)" aria-label="Session name" autocomplete="off" spellcheck="false">'
                + '<input type="text" name="title" value="" placeholder="Session title (optional)" aria-label="Session title" autocomplete="off">'
                + `<footer><a href="${escapeHtml(cancelHref)}" data-create-cancel data-i18n="cancel">Cancel</a><button type="submit" data-i18n="create-session">Create session</button></footer>`
                + "</fieldset></form>"
                + "</section>";
        }
        const activeCard = '<section data-active-session-card aria-label="Current session">'
            + `<h3 data-session-panel-heading><span data-i18n="current-session">Current session</span><span data-session-heading-handle${sessionName ? "" : " hidden"}> · <code data-text="session-heading-code">#${escapeHtml(sessionName)}</code></span></h3>`
            + '<p data-session-parent-line hidden><span data-i18n="parent-session">Parent:</span> <span data-session-parent-slot></span></p>'
            + `<form id="session-title" data-session-title-form${sessionName ? "" : " hidden"}>`
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + `<input type="hidden" name="session" value="${escapeHtml(sessionName)}" data-bind="value:active-session-name">`
            + '<input type="text" name="title" value="" placeholder="Session title" aria-label="Session title" autocomplete="off" required>'
            + '<footer><button type="submit" form="session-archive" data-session-archive-btn data-i18n="archive">Archive</button><button type="submit" form="session-unarchive" data-session-unarchive-btn hidden data-i18n="unarchive">Unarchive</button><button type="button" data-session-fork data-i18n="fork">Fork</button><button type="submit" data-i18n="save-title">Save title</button></footer>'
            + "</form>"
            + '<form id="session-archive" data-session-archive-form>'
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + `<input type="hidden" name="session" value="${escapeHtml(sessionName)}" data-bind="value:active-session-name">`
            + "</form>"
            + '<form id="session-unarchive" data-session-unarchive-form>'
            + `<input type="hidden" name="workspace" value="${escapeHtml(workspaceName)}" data-bind="value:workspace-name">`
            + `<input type="hidden" name="session" value="${escapeHtml(sessionName)}" data-bind="value:active-session-name">`
            + "</form>"
            + `<p data-no-active-session data-i18n="no-active-session"${sessionName ? " hidden" : ""}>Open or create a session to configure session settings.</p>`
            + "</section>";
        return '<section id="sessions" data-settings-panel="sessions" aria-label="Session">'
            + '<header data-panel-toolbar><h2 data-i18n="ws-settings-tab-session">Session</h2></header>'
            + activeCard
            + "</section>";
    }

    /** {§web-workspace-settings} {§web-brand} Render the embedded `#about` attribution section inside `/settings/help`. */
    #aboutSection() {
        const aboutLinksHtml = this.#brand.aboutLinks.map(({ label, url }) => {
            const i18nAttr = label === "Report an issue" && url === BUG_REPORT_URL ? ' data-i18n="report-issue"' : "";
            const display = url.replace(/^https?:\/\//iu, "");
            return `<dt${i18nAttr}>${escapeHtml(label)}</dt><dd><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(display)}</a></dd>`;
        }).join("");
        return '<section id="about" data-about-section aria-label="About">'
            + '<header data-panel-toolbar><h2 data-i18n="about">About</h2></header>'
            + '<dl data-about-facts>'
            + '<dt data-about-service-term hidden>@plurnk/plurnk-service</dt><dd data-about-service-value hidden><code data-text="about-service-version"></code></dd>'
            + `<dt>@plurnk/plurnk-web</dt><dd><code data-text="about-web-version">${escapeHtml(WEB_VERSION)}</code></dd>`
            + '<dt data-about-desktop-term hidden>plurnk-desktop</dt><dd data-about-desktop-value hidden><code data-text="about-desktop-version"></code></dd>'
            + `<dt data-i18n="license">License</dt><dd>${escapeHtml(WEB_LICENSE)}</dd>`
            + aboutLinksHtml
            + "</dl></section>";
    }

    /**
     * {§web-workspace-settings} Render the single-row containment scope bar and scope-accurate sub-tabs inside `Service`.
     * @param {string} section
     * @param {import("./directory-addresses.js").SettingsScope} activeScope
     * @param {string} workspaceName
     * @param {string} sessionName
     * @param {boolean} openCreate
     */
    #serviceScopeChrome(section, activeScope, workspaceName, sessionName, openCreate) {
        const creatingWorkspace = section === "workspaces" && openCreate;
        const creatingSession = section === "sessions" && openCreate;
        const standaloneCreate = creatingWorkspace || creatingSession;

        const hasRepresentableWs = !creatingWorkspace && activeScope !== "service"
            && workspaceName !== "" && directoryPath({ kind: "workspace", workspace: workspaceName }) !== null;
        const wsParam = hasRepresentableWs ? workspaceName : null;
        const sessParam = !creatingSession && activeScope === "session"
            && hasRepresentableWs && sessionName !== "" && sessionName.isWellFormed()
            ? sessionName
            : null;
        const ctx = { workspace: wsParam, session: sessParam };

        const serviceHref = scopeTargetHref("service", standaloneCreate ? "service" : section, ctx) ?? "/settings/service";
        const workspaceHref = (wsParam !== null ? scopeTargetHref("workspace", creatingSession ? "workspaces" : section, ctx) : null) ?? "/settings/workspaces";
        const sessionHref = (wsParam !== null && sessParam !== null ? scopeTargetHref("session", section, ctx) : null)
            ?? settingsPath("sessions", { workspace: wsParam })
            ?? "/settings/sessions";

        const serviceCurrent = activeScope === "service" && !standaloneCreate ? ' aria-current="true"' : "";
        const wsCurrent = activeScope === "workspace" && !standaloneCreate ? ' aria-current="true"' : "";
        const sessCurrent = activeScope === "session" && !standaloneCreate ? ' aria-current="true"' : "";

        const wsOptions = creatingWorkspace
            ? '<option value="" disabled data-i18n="ws-settings-select-workspace">Workspace…</option><option value="__new__" selected data-i18n="ws-settings-new-workspace-option">+ New workspace…</option>'
            : wsParam !== null
                ? `<option value="" selected hidden>▾</option><option value="${escapeHtml(wsParam)}">${escapeHtml(wsParam)}</option><option value="__new__" data-i18n="ws-settings-new-workspace-option">+ New workspace…</option>`
                : '<option value="" selected disabled data-i18n="ws-settings-select-workspace">Workspace…</option><option value="__new__" data-i18n="ws-settings-new-workspace-option">+ New workspace…</option>';
        const sessOptions = creatingSession
            ? '<option value="" disabled data-i18n="ws-settings-select-session">Session…</option><option value="__new__" selected data-i18n="ws-settings-new-session-option">+ New session…</option>'
            : sessParam !== null
                ? `<option value="" selected hidden>▾</option><option value="${escapeHtml(sessParam)}">#${escapeHtml(sessParam)}</option><option value="__new__" data-i18n="ws-settings-new-session-option">+ New session…</option>`
                : '<option value="" selected disabled data-i18n="ws-settings-select-session">Session…</option><option value="__new__" data-i18n="ws-settings-new-session-option">+ New session…</option>';

        const showSessionSegment = !creatingWorkspace && activeScope !== "service" && (wsParam !== null || section === "sessions");
        const wsSegmentActive = creatingWorkspace || (activeScope === "workspace" && !standaloneCreate);
        const sessSegmentActive = creatingSession || (activeScope === "session" && !standaloneCreate);

        const scopeBar = `<nav aria-label="Configuration scope" data-service-scope-bar data-active-scope="${activeScope}">`
            + `<a href="${escapeHtml(serviceHref)}" data-scope-link="service"${serviceCurrent} title="Service scope"><span data-i18n="ws-settings-scope-service">Service</span></a>`
            + '<span aria-hidden="true" data-scope-sep>›</span>'
            + `<div data-scope-segment="workspace" data-scope-active="${wsSegmentActive ? "true" : "false"}">`
            + `<a href="${escapeHtml(workspaceHref)}" data-scope-link="workspace"${wsCurrent}${wsParam !== null ? "" : " hidden"} title="Workspace scope"><span aria-hidden="true" data-text="scope-workspace-glyph">☁️</span> <span data-text="scope-workspace-label">${escapeHtml(wsParam ?? "")}</span></a>`
            + `<select data-scope-workspace-select aria-label="${wsParam !== null ? "Switch workspace" : "Select workspace"}">${wsOptions}</select>`
            + "</div>"
            + `<span aria-hidden="true" data-scope-sep data-scope-session-sep${showSessionSegment ? "" : " hidden"}>›</span>`
            + `<div data-scope-segment="session" data-scope-active="${sessSegmentActive ? "true" : "false"}"${showSessionSegment ? "" : " hidden"}>`
            + `<a href="${escapeHtml(sessionHref)}" data-scope-link="session"${sessCurrent}${sessParam !== null ? "" : " hidden"} title="Session scope"><span data-text="scope-session-label">${sessParam !== null ? `#${escapeHtml(sessParam)}` : ""}</span></a>`
            + `<select data-scope-session-select aria-label="${sessParam !== null ? "Switch session" : "Select session"}">${sessOptions}</select>`
            + "</div>"
            + "</nav>";

        if (standaloneCreate) {
            return `${scopeBar}<nav aria-label="Service sections" data-service-subnav-wrap hidden><ul data-service-subnav></ul></nav>`;
        }

        const subtabItems = subtabsForScope(activeScope).map((id) => {
            const meta = BUILTIN_SECTION_META[id];
            const label = meta.label;
            const i18nKey = meta.i18n;
            const href = subtabHref(id, activeScope, ctx) ?? `/settings/${id}`;
            const currentAttr = id === section ? ' aria-current="page"' : "";
            return `<li><a href="${escapeHtml(href)}" data-settings-section="${escapeHtml(id)}"${currentAttr} title="${escapeHtml(label)}"><span data-tab-label data-i18n="${i18nKey}">${escapeHtml(label)}</span></a></li>`;
        }).join("");

        return `${scopeBar}<nav aria-label="Service sections" data-service-subnav-wrap><ul data-service-subnav>${subtabItems}</ul></nav>`;
    }

    /**
     * {§web-workspace-settings} {§web-settings-extensions} {§web-search} {§web-workspace-files} {§web-companion-pane} Static progressive-disclosure hub shell (`GET /settings/<section>`).
     * @param {string} section
     * @param {{
     *   readonly workspace?: string,
     *   readonly session?: string | null,
     *   readonly file?: string,
     *   readonly q?: string,
     *   readonly status?: string,
     *   readonly kind?: string,
     *   readonly filterWorkspace?: string,
     *   readonly openCreate?: boolean,
     * }} [query]
     */
    settings(section, query = {}) {
        if (!this.#settingsSections.has(section)) {
            throw new Error(`Unknown settings section: ${section}`);
        }
        const workspaceName = query.workspace ?? "";
        const sessionName = query.session ?? "";
        const initialFile = typeof query.file === "string" && query.file.isWellFormed() ? query.file.trim() : "";
        const openCreate = query.openCreate === true;
        const marker = '<span data-header-glyph role="img" aria-label="Folderless workspace" data-bind="aria-label:workspace-icon-label" data-text="workspace-icon">☁️</span>';
        const backPath = workspaceName
            ? (sessionName
                ? directoryPath({ kind: "session", workspace: workspaceName, session: sessionName })
                : directoryPath({ kind: "workspace", workspace: workspaceName }))
            : "/";
        const backLabel = workspaceName || this.#brand.appName;
        const sessionTag = workspaceName && sessionName
            ? `<span data-settings-back-session>#<span data-text="active-session-name">${escapeHtml(sessionName)}</span></span>`
            : "";
        const backItem = backPath !== null
            ? `<a href="${escapeHtml(backPath)}" data-settings-back data-bind="href:workspace-back-path" aria-label="Back to workbench" title="Back to workbench">← ${marker} <span data-text="workspace-name">${escapeHtml(backLabel)}</span>${sessionTag}</a>`
            : `<span>${marker} <span data-text="workspace-name">${escapeHtml(backLabel)}</span></span>`;
        const headerLead = `<div id="header-place">${backItem}</div>`;

        const context = workspaceName && directoryPath({ kind: "workspace", workspace: workspaceName }) !== null
            ? { workspace: workspaceName, session: sessionName || null }
            : {};
        const inServiceTree = isServiceTreeSection(section);
        const effectiveScope = resolveSettingsScope(section, {
            workspace: workspaceName,
            session: sessionName,
        });

        /** @param {string} id @param {string} label @param {string | null} glyph @param {string | null} i18nKey @param {boolean} isExtension @param {boolean} isCurrent */
        const topTabItem = (id, label, glyph, i18nKey, isExtension, isCurrent) => {
            const href = id === "service"
                ? (context.workspace
                    ? (context.session ? settingsPath("sessions", context) : settingsPath("workspaces", context)) ?? "/settings/service"
                    : "/settings/service")
                : (settingsPath(id, context) ?? `/settings/${id}`);
            const currentAttr = isCurrent ? ' aria-current="page"' : "";
            const extAttr = isExtension ? ' data-settings-extension="true"' : "";
            const i18nAttr = i18nKey !== null ? ` data-i18n="${i18nKey}"` : "";
            const glyphHtml = glyph !== null ? `<span aria-hidden="true" data-tab-glyph>${escapeHtml(glyph)}</span> ` : "";
            return `<li><a href="${escapeHtml(href)}" data-settings-section="${escapeHtml(id)}"${extAttr}${currentAttr} title="${escapeHtml(label)}">${glyphHtml}<span data-tab-label${i18nAttr}>${escapeHtml(label)}</span></a></li>`;
        };

        const leadingTabs = [
            topTabItem("search", BUILTIN_SECTION_META.search.label, null, BUILTIN_SECTION_META.search.i18n, false, section === "search"),
            topTabItem("service", BUILTIN_SECTION_META.service.label, null, BUILTIN_SECTION_META.service.i18n, false, inServiceTree),
        ].join("");
        const extensionNavHtml = this.#settingsTabs
            .map(({ id, label, glyph }) => topTabItem(id, label, glyph ?? DEFAULT_SETTINGS_TAB_GLYPH, null, true, section === id))
            .join("");
        const trailingTabs = topTabItem("help", BUILTIN_SECTION_META.help.label, null, BUILTIN_SECTION_META.help.i18n, false, section === "help");
        const navHtml = `<nav aria-label="Settings sections"><ul data-settings-nav>${leadingTabs}${extensionNavHtml}${trailingTabs}</ul></nav>`;
        const secondLayerHtml = effectiveScope !== null
            ? this.#serviceScopeChrome(section, effectiveScope, workspaceName, sessionName, openCreate)
            : "";

        const activeExtension = this.#settingsTabs.find(({ id }) => id === section) ?? null;
        let panelHtml;
        if (section === "search") {
            panelHtml = this.#searchPanel({
                workspace: workspaceName,
                session: sessionName,
                q: query.q,
                status: query.status,
                kind: query.kind,
                filterWorkspace: query.filterWorkspace,
            });
        } else if (section === "service") {
            panelHtml = this.#servicePanel();
        } else if (section === "workspaces") {
            panelHtml = this.#workspacesPanel(workspaceName, sessionName, openCreate);
        } else if (section === "sessions") {
            panelHtml = this.#sessionsPanel(workspaceName, sessionName, openCreate);
        } else if (section === "help") {
            panelHtml = `<div data-settings-subsystems></div>${this.#aboutSection()}`;
        } else if (activeExtension !== null) {
            panelHtml = `<section id="${escapeHtml(activeExtension.id)}" data-settings-panel="${escapeHtml(activeExtension.id)}" data-settings-extension="true" aria-label="${escapeHtml(activeExtension.label)}">${activeExtension.html}</section>`;
        } else {
            panelHtml = '<div data-settings-subsystems></div>';
        }

        const pageScripts = activeExtension !== null && activeExtension.scriptHref !== null
            ? `<script type="module" src="${escapeHtml(activeExtension.scriptHref)}"></script>`
            : "";

        const sectionLabel = activeExtension?.label ?? BUILTIN_SECTION_META[section]?.label ?? section;
        const headingMark = this.#brand.icon !== null
            ? `<img src="${escapeHtml(this.#brand.icon.href)}" alt="" aria-hidden="true"> `
            : (this.#brand.appName === DEFAULT_APP_NAME ? '<span aria-hidden="true">🐹</span> ' : "");
        const feedbackBanner = '<aside data-settings-feedback data-feedback-level="idle" role="status" aria-live="polite" hidden>'
            + '<span data-feedback-glyph aria-hidden="true"></span>'
            + '<div data-feedback-body>'
            + '<p data-text="ws-settings-message"></p>'
            + '<p data-text="ws-settings-recovery"></p>'
            + "</div>"
            + '<button type="button" data-feedback-dismiss aria-label="Dismiss message" title="Dismiss">✕</button>'
            + "</aside>";
        const closeHref = backPath ?? "/";
        const dockHref = !openCreate && workspaceName && activeExtension === null && section !== "service"
            ? workbenchPaneHref({
                workspace: workspaceName,
                session: sessionName || null,
                pane: section,
                file: section === "members" && initialFile ? initialFile : null,
            })
            : null;
        const dockLink = dockHref !== null
            ? `<a href="${escapeHtml(dockHref)}" data-settings-dock data-bind="href:workspace-dock-path" aria-label="Dock beside chat" title="Dock beside chat">◫</a>`
            : "";
        const closeLink = `<a href="${escapeHtml(closeHref)}" data-settings-close data-bind="href:workspace-back-path" aria-label="Close settings" title="Close settings (Esc)">✕</a>`;
        const initialBusy = !(section === "search" && !workspaceName) ? ' aria-busy="true"' : "";
        const scopeAttr = effectiveScope !== null ? ` data-active-scope="${effectiveScope}"` : "";
        const body = `<section id="workspace-settings" data-active-section="${escapeHtml(section)}" data-section-label="${escapeHtml(sectionLabel)}"${scopeAttr} aria-labelledby="workspace-settings-title"${initialBusy} data-bind="aria-busy:ws-settings-loading">`
            + `<header data-settings-chrome><h1 id="workspace-settings-title">${headingMark}<span>${escapeHtml(this.#brand.appName)}</span></h1>${navHtml}${dockLink}${closeLink}</header>`
            + secondLayerHtml
            + feedbackBanner
            + panelHtml
            + "</section>";

        const mainAttributes = ` data-settings-section="${escapeHtml(section)}"`
            + (workspaceName ? ` data-workspace-name="${escapeHtml(workspaceName)}"` : "")
            + (sessionName ? ` data-session-name="${escapeHtml(sessionName)}"` : "")
            + (section === "members" && initialFile ? ` data-initial-file="${escapeHtml(initialFile)}"` : "")
            + (openCreate ? ' data-open-create="true"' : "")
            + (section === "search" ? ' data-connection="initial"' : "");
        const title = workspaceName ? `${workspaceName} · ${sectionLabel}` : sectionLabel;
        return this.#render(title, body, "settings", {
            headerLead,
            mainAttributes,
            pageScripts,
        });
    }

    /** {§web-page-shell} HTTP failures keep native navigation without disclosing request data.
     * @param {number} status @param {string} message
     * @param {{ recovery?: string }} [next]
     */
    error(status, message, { recovery } = {}) {
        const reason = STATUS_CODES[status];
        if (reason === undefined) throw new Error(`Unknown HTTP status: ${status}`);
        const title = `${status} ${reason}`;
        return this.#render(title, '<article aria-labelledby="error-title"><header><h1 id="error-title">'
            + `<span aria-hidden="true">⚠️</span> <span data-text="error-title">${escapeHtml(title)}</span></h1></header>`
            + `<p data-text="error-message">${escapeHtml(message)}</p>`
            + (recovery === undefined ? "" : `<p data-text="error-recovery">${escapeHtml(recovery)}</p>`)
            + '<footer><a href="/" data-i18n="home">Home</a></footer></article>', "error");
    }
}
