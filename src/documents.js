import { existsSync, readdirSync, readFileSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import {
    BUG_REPORT_URL,
    BUILTIN_SETTINGS_SECTIONS,
    DEFAULT_ABOUT_LINKS,
    DEFAULT_APPLE_TOUCH_ICON_HREF,
    DEFAULT_BRAND,
    DEFAULT_ICON_HREF,
    DEFAULT_SETTINGS_TAB_GLYPH,
} from "./brand.js";
import {
    directoryPath,
    filesPath,
    projectScopeBarState,
    resolveSettingsScope,
    settingsPath,
    subtabHref,
    subtabsForScope,
} from "./directory-addresses.js";
import { DEFAULT_ACP_URL, DEFAULT_AUTH_CONFIG, escapeHtml } from "./http.js";

const WEB_MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (typeof WEB_MANIFEST.version !== "string" || WEB_MANIFEST.version.length === 0) {
    throw new Error("package.json must declare a non-empty version.");
}
export const WEB_VERSION = WEB_MANIFEST.version;
export const WEB_LICENSE = typeof WEB_MANIFEST.license === "string" && WEB_MANIFEST.license.length > 0 ? WEB_MANIFEST.license : "MIT";
export { BUG_REPORT_URL };

export const DEFAULT_SHELLS_DIR = new URL("./shells/", import.meta.url);
export const DEFAULT_TEMPLATES_DIR = new URL("../web/templates/", import.meta.url);
const PACKED_TEMPLATES_FILE = new URL("../dist/templates.html", import.meta.url);

export const TEMPLATE_BANK_ORDER = Object.freeze([
    "shell.html",
    "overview.html",
    "workbench.html",
    "files.html",
    "settings.html",
    "schedule.html",
    "session.html",
    "conversation.html",
]);

/** @type {Readonly<Record<string, { readonly label: string, readonly glyph: string, readonly i18n: string }>>} */
export const BUILTIN_SECTION_META = Object.freeze({
    service: { label: "Service", glyph: "🐹", i18n: "ws-settings-tab-service" },
    workspaces: { label: "Workspace", glyph: "🗂️", i18n: "ws-settings-tab-workspace" },
    actors: { label: "Actors", glyph: "👥", i18n: "ws-settings-tab-actors" },
    sessions: { label: "Session", glyph: "💬", i18n: "ws-settings-tab-session" },
    models: { label: "Models", glyph: "🎲", i18n: "ws-settings-tab-models" },
    mcp: { label: "MCP", glyph: "🔌", i18n: "ws-settings-tab-mcp" },
    skills: { label: "Skills", glyph: "📚", i18n: "ws-settings-tab-skills" },
    schedule: { label: "Schedule", glyph: "⏰", i18n: "ws-settings-tab-schedule" },
    personas: { label: "Personas", glyph: "🎭", i18n: "ws-settings-tab-personas" },
    members: { label: "File rules", glyph: "📎", i18n: "ws-settings-tab-file-rules" },
    env: { label: "Environment", glyph: "🔐", i18n: "ws-settings-tab-env" },
    help: { label: "Help", glyph: "❓", i18n: "ws-settings-tab-help" },
});

/**
 * Assemble all client `<template>` partial files in deterministic order.
 * @param {URL} [templatesDir]
 * @returns {string}
 */
export function assembleTemplatesHtml(templatesDir = DEFAULT_TEMPLATES_DIR) {
    const entries = readdirSync(templatesDir).filter((name) => name.endsWith(".html"));
    const known = new Set(entries);
    const ordered = [
        ...TEMPLATE_BANK_ORDER.filter((name) => known.has(name)),
        ...entries.filter((name) => !TEMPLATE_BANK_ORDER.includes(name)).toSorted(),
    ];
    return ordered
        .map((name) => readFileSync(new URL(name, templatesDir), "utf8").trim())
        .filter(Boolean)
        .join("\n");
}

/**
 * Single-pass placeholder interpolation over plain `.html` shell templates.
 * @param {string} template
 * @param {Readonly<Record<string, string>>} values
 * @returns {string}
 */
function fill(template, values) {
    return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/gu, (_match, key) => {
        if (!Object.hasOwn(values, key)) {
            throw new Error(`Missing shell placeholder value: {{${key}}}`);
        }
        return values[key];
    });
}

/**
 * @param {URL} shellsDir
 */
function loadShells(shellsDir) {
    /** @param {string} file */
    const read = (file) => readFileSync(new URL(file, shellsDir), "utf8").trim();
    return Object.freeze({
        document: `${read("document.html")}\n`,
        headAppleTouchIcon: read("head-apple-touch-icon.html"),
        headStylesheet: read("head-stylesheet.html"),
        headPreload: read("head-preload.html"),
        headScript: read("head-script.html"),
        headerSearch: read("header-search.html"),
        headerSearchSelect: read("header-search-select.html"),
        headerSessionSelect: read("header-session-select.html"),
        headerModeItems: read("header-mode-items.html"),
        scopeBar: read("scope-bar.html"),
        scopeOption: read("scope-option.html"),
        callback: read("callback.html"),
        error: read("error.html"),
        errorRecovery: read("error-recovery.html"),
        search: read("search.html"),
        searchHiddenInput: read("search-hidden-input.html"),
        session: read("session.html"),
        files: read("files.html"),
        workspaceTabs: read("workspace-tabs.html"),
        settings: read("settings.html"),
        settingsSubtabBuiltin: read("settings-subtab-builtin.html"),
        settingsSubtabExtension: read("settings-subtab-extension.html"),
        settingsExtensionPanel: read("settings-extension-panel.html"),
        settingsSubsystemsOutlet: read("settings-subsystems-outlet.html"),
        settingsService: read("settings-service.html"),
        settingsWorkspaceCreate: read("settings-workspace-create.html"),
        settingsSessionCreate: read("settings-session-create.html"),
        settingsAbout: read("settings-about.html"),
        settingsAboutLink: read("settings-about-link.html"),
    });
}

const DEFAULT_SHELLS = loadShells(DEFAULT_SHELLS_DIR);
const DEFAULT_TEMPLATES_HTML = existsSync(DEFAULT_TEMPLATES_DIR)
    ? assembleTemplatesHtml(DEFAULT_TEMPLATES_DIR)
    : readFileSync(PACKED_TEMPLATES_FILE, "utf8").trim();

/**
 * @typedef {{
 *   readonly stylesheetHref?: string | null,
 *   readonly scriptHrefs?: readonly string[],
 *   readonly preloadHrefs?: readonly string[],
 *   readonly templatesHtml?: string,
 *   readonly templatesDir?: URL,
 *   readonly shellsDir?: URL,
 *   readonly includeBootAttributes?: boolean,
 *   readonly acpUrl?: string | null,
 *   readonly overviewSessions?: number | null,
 *   readonly overviewExcerptChars?: number | null,
 *   readonly brand?: import("./brand.js").BrandConfig,
 *   readonly settingsTabs?: readonly import("./brand.js").LoadedSettingsTab[],
 *   readonly auth?: import("./http.js").AuthConfig,
 *   readonly oauthClientId?: string | null,
 * }} DocumentBootOptions
 */

/** {§web-document} {§web-directory-documents} {§web-page-shell} {§web-brand} {§web-settings-extensions} {§web-oidc} {§web-bff-auth} Deterministic HTML shell assembler reading real `.html` files without regex surgery or inline scripts. */
export default class Documents {
    #shells;
    #templatesHtml;
    #stylesheetHref;
    #scriptHrefs;
    #preloadHrefs;
    #includeBootAttributes;
    #acpUrl;
    #overviewSessions;
    #overviewExcerptChars;
    #brand;
    #settingsTabs;
    #settingsSections;
    #auth;

    /** {§web-assets} Read the stylesheet declaration from a compiled head, not unrelated lazy assets.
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
     * Extract origin-relative module script entry paths from a compiled `<head>`.
     * @param {string} document
     * @returns {readonly string[]}
     */
    static scripts(document) {
        const head = document.split("</head>")[0] ?? "";
        const paths = [];
        for (const match of head.matchAll(/<script\b(?=[^>]*\btype="module")[^>]*\bsrc="(\/[^"]+)"[^>]*>/gu)) {
            if (match[1] && !match[1].startsWith("//")) {
                paths.push(match[1]);
            }
        }
        return paths;
    }

    /**
     * @param {DocumentBootOptions} [options]
     */
    constructor({
        stylesheetHref = null,
        scriptHrefs = [],
        preloadHrefs = [],
        templatesHtml,
        templatesDir,
        shellsDir,
        includeBootAttributes = true,
        acpUrl = DEFAULT_ACP_URL,
        overviewSessions = 200,
        overviewExcerptChars = 160,
        brand = DEFAULT_BRAND,
        settingsTabs = [],
        auth = DEFAULT_AUTH_CONFIG,
        oauthClientId,
    } = {}) {
        this.#shells = shellsDir ? loadShells(shellsDir) : DEFAULT_SHELLS;
        this.#templatesHtml = templatesHtml !== undefined
            ? templatesHtml
            : (templatesDir ? assembleTemplatesHtml(templatesDir) : DEFAULT_TEMPLATES_HTML);
        this.#stylesheetHref = stylesheetHref;
        this.#scriptHrefs = [...scriptHrefs];
        this.#preloadHrefs = [...preloadHrefs];
        this.#includeBootAttributes = includeBootAttributes;
        this.#acpUrl = acpUrl;
        this.#overviewSessions = overviewSessions;
        this.#overviewExcerptChars = overviewExcerptChars;
        this.#brand = brand;
        this.#settingsTabs = settingsTabs;
        this.#settingsSections = new Set([...BUILTIN_SETTINGS_SECTIONS, ...settingsTabs.map(({ id }) => id)]);
        this.#auth = oauthClientId !== undefined ? Object.freeze({ ...auth, oauthClientId }) : auth;
    }

    /** @returns {ReadonlySet<string>} */
    get settingsSections() {
        return this.#settingsSections;
    }

    /** @returns {string} */
    get themeColor() {
        return this.#brand.themeColor;
    }

    /** @returns {string | null} */
    get themeCssHref() {
        return this.#brand.themeCssHref;
    }

    /** @param {string | null} [styleNonce] */
    #htmlBootAttributes(styleNonce = null) {
        if (!this.#includeBootAttributes) return "";
        const acpAttr = this.#acpUrl === null ? "invalid" : this.#acpUrl;
        const sessionsAttr = this.#overviewSessions === null ? "invalid" : String(this.#overviewSessions);
        const excerptAttr = this.#overviewExcerptChars === null ? "invalid" : String(this.#overviewExcerptChars);
        const customAboutLinks = this.#brand.aboutLinks.length !== DEFAULT_ABOUT_LINKS.length
            || this.#brand.aboutLinks.some((item, i) => item.label !== DEFAULT_ABOUT_LINKS[i]?.label || item.url !== DEFAULT_ABOUT_LINKS[i]?.url);
        return ` data-acp-url="${escapeHtml(acpAttr)}"`
            + ` data-app-name="${escapeHtml(this.#brand.appName)}"`
            + ` data-overview-sessions="${escapeHtml(sessionsAttr)}"`
            + ` data-overview-excerpt-chars="${escapeHtml(excerptAttr)}"`
            + ` data-web-version="${escapeHtml(WEB_VERSION)}"`
            + (typeof styleNonce === "string" && styleNonce !== "" ? ` data-style-nonce="${escapeHtml(styleNonce)}"` : "")
            + (customAboutLinks ? ` data-about-links="${escapeHtml(JSON.stringify(this.#brand.aboutLinks))}"` : "")
            + (typeof this.#auth.oauthClientId === "string" && this.#auth.oauthClientId !== ""
                ? ` data-oauth-client-id="${escapeHtml(this.#auth.oauthClientId)}"`
                : "")
            + (this.#auth.loginUrl !== null ? ` data-auth-login-url="${escapeHtml(this.#auth.loginUrl)}"` : "")
            + (this.#auth.logoutUrl !== null
                ? ` data-auth-logout-url="${escapeHtml(this.#auth.logoutUrl)}" data-auth-logout-method="${escapeHtml(this.#auth.logoutMethod)}"`
                : "");
    }

    #appleTouchIconTag() {
        if (this.#brand.icon === null) {
            return fill(this.#shells.headAppleTouchIcon, {
                sizesAttr: ' sizes="180x180"',
                href: DEFAULT_APPLE_TOUCH_ICON_HREF,
            });
        }
        if (this.#brand.icon.mediaType === "image/png") {
            return fill(this.#shells.headAppleTouchIcon, {
                sizesAttr: "",
                href: escapeHtml(this.#brand.icon.href),
            });
        }
        return "";
    }

    /** @param {readonly string[]} [pageScriptHrefs] */
    #headExtraTags(pageScriptHrefs = []) {
        const parts = [];
        const appleTouch = this.#appleTouchIconTag();
        if (appleTouch) parts.push(appleTouch);
        if (this.#stylesheetHref !== null) {
            parts.push(fill(this.#shells.headStylesheet, { href: escapeHtml(this.#stylesheetHref) }));
        }
        if (this.#brand.themeCssHref !== null) {
            parts.push(fill(this.#shells.headStylesheet, { href: escapeHtml(this.#brand.themeCssHref) }));
        }
        for (const href of this.#preloadHrefs) {
            parts.push(fill(this.#shells.headPreload, { href: escapeHtml(href) }));
        }
        for (const src of [...this.#scriptHrefs, ...pageScriptHrefs]) {
            parts.push(fill(this.#shells.headScript, { src: escapeHtml(src) }));
        }
        return parts.join("");
    }

    /**
     * @param {{ readonly current?: boolean }} [options]
     */
    #regularSearchLink({ current = false } = {}) {
        return fill(this.#shells.headerSearch, {
            currentAttr: current ? ' aria-current="page"' : "",
        });
    }

    /**
     * @param {{
     *   readonly chatHref: string,
     *   readonly filesHref: string,
     *   readonly settingsHref: string,
     *   readonly current?: "chat" | "files" | "settings" | null,
     *   readonly chatHidden?: boolean,
     *   readonly filesHidden?: boolean,
     *   readonly settingsHidden?: boolean,
     * }} options
     */
    #headerModeItems({
        chatHref,
        filesHref,
        settingsHref,
        current = null,
        chatHidden = false,
        filesHidden = false,
        settingsHidden = false,
    }) {
        return fill(this.#shells.headerModeItems, {
            chatHref: escapeHtml(chatHref),
            filesHref: escapeHtml(filesHref),
            settingsHref: escapeHtml(settingsHref),
            chatCurrentAttr: current === "chat" ? ' aria-current="page"' : "",
            filesCurrentAttr: current === "files" ? ' aria-current="page"' : "",
            settingsCurrentAttr: current === "settings" ? ' aria-current="page"' : "",
            chatHiddenAttr: chatHidden ? " hidden" : "",
            filesHiddenAttr: filesHidden ? " hidden" : "",
            settingsHiddenAttr: settingsHidden ? " hidden" : "",
        });
    }

    /**
     * @param {string} title
     * @param {string} body
     * @param {"home" | "search" | "session" | "files" | "settings" | "callback" | "error"} kind
     * @param {{ headerLead?: string, headerNavTail?: string, footer?: string, mainAttributes?: string, pageScriptHrefs?: readonly string[], styleNonce?: string | null }} [slots]
     */
    #render(title, body, kind, {
        headerLead = this.#regularSearchLink(),
        headerNavTail = "",
        footer = "",
        mainAttributes = "",
        pageScriptHrefs = [],
        styleNonce = null,
    } = {}) {
        const label = kind === "home" ? title : `${title} — ${this.#brand.appName}`;
        const iconHref = this.#brand.icon?.href ?? DEFAULT_ICON_HREF;
        const iconType = this.#brand.icon?.mediaType ?? "image/svg+xml";
        const iconSizesAttr = (this.#brand.icon ? this.#brand.icon.sizes : "any") === "any" ? ' sizes="any"' : "";
        const headExtra = this.#headExtraTags(pageScriptHrefs);
        const docShell = headExtra
            ? this.#shells.document.replace("</head>", () => `${headExtra}</head>`)
            : this.#shells.document;
        const html = fill(docShell, {
            htmlAttrs: this.#htmlBootAttributes(styleNonce),
            themeColor: escapeHtml(this.#brand.themeColor),
            appName: escapeHtml(this.#brand.appName),
            appDescription: escapeHtml(this.#brand.appDescription),
            title: escapeHtml(label),
            iconHref: escapeHtml(iconHref),
            iconType: escapeHtml(iconType),
            iconSizesAttr,
            headerLead,
            headerNavTail,
            pageKind: kind,
            mainAttrs: mainAttributes,
            mainBody: body,
            afterMain: footer,
            templates: this.#templatesHtml,
        });
        return Buffer.from(html);
    }

    /**
     * {§web-arrival} Static arrival shell (`/` and `/index.html`).
     * @param {{ readonly styleNonce?: string | null }} [options]
     */
    home({ styleNonce = null } = {}) {
        return this.#render(this.#brand.appName, "", "home", { styleNonce });
    }

    /**
     * {§web-oidc} Static OIDC PKCE callback shell (`/auth/callback`).
     * @param {{ readonly styleNonce?: string | null }} [options]
     */
    callback({ styleNonce = null } = {}) {
        return this.#render("Sign in", this.#shells.callback, "callback", { styleNonce });
    }

    /**
     * {§web-search} {§web-directory-documents} {§web-page-shell} Static Search & Directory shell (`GET /search`).
     * @param {{
     *   readonly workspace?: string,
     *   readonly session?: string | null,
     *   readonly q?: string,
     *   readonly status?: string,
     *   readonly kind?: string,
     *   readonly filterWorkspace?: string,
     *   readonly styleNonce?: string | null,
     * }} [query]
     */
    search(query = {}) {
        const workspace = query.workspace ?? "";
        const session = query.session ?? "";
        const trimmedQ = (query.q ?? "").trim();
        const trimmedFilterWs = (query.filterWorkspace ?? "").trim();
        const statusFilter = ["all", "active", "gated", "failed", "archived"].includes(query.status ?? "") ? (query.status ?? "all") : "all";
        const kindFilter = ["all", "root", "work"].includes(query.kind ?? "") ? (query.kind ?? "all") : "all";

        const headerLead = `${this.#regularSearchLink({ current: true })}${this.#shells.headerSearchSelect}`;
        const chatHref = (workspace
            ? ((session ? directoryPath({ kind: "session", workspace, session }) : null)
                ?? directoryPath({ kind: "workspace", workspace }))
            : null) ?? "/";
        const filesHref = (workspace ? filesPath(workspace) : null) ?? "/";
        const headerNavTail = this.#headerModeItems({
            chatHref,
            filesHref,
            settingsHref: "/settings/service?from=search",
            filesHidden: true,
        });

        const contextInputs = [];
        if (workspace) {
            contextInputs.push(fill(this.#shells.searchHiddenInput, {
                name: "workspace",
                value: escapeHtml(workspace),
                extraAttrs: ' data-bind="value:workspace-name"',
            }));
            if (session) {
                contextInputs.push(fill(this.#shells.searchHiddenInput, {
                    name: "session",
                    value: escapeHtml(session),
                    extraAttrs: ' data-bind="value:active-session-name"',
                }));
            }
        }
        const filterInputs = [];
        if (trimmedFilterWs) {
            filterInputs.push(fill(this.#shells.searchHiddenInput, {
                name: "filterWorkspace",
                value: escapeHtml(trimmedFilterWs),
                extraAttrs: " data-search-workspace",
            }));
        }
        if (kindFilter !== "all") {
            filterInputs.push(fill(this.#shells.searchHiddenInput, {
                name: "kind",
                value: escapeHtml(kindFilter),
                extraAttrs: " data-search-kind",
            }));
        }

        const body = fill(this.#shells.search, {
            contextFields: contextInputs.join(""),
            query: escapeHtml(trimmedQ),
            filterFields: filterInputs.join(""),
            statusAllSelected: statusFilter === "all" ? " selected" : "",
            statusActiveSelected: statusFilter === "active" ? " selected" : "",
            statusGatedSelected: statusFilter === "gated" ? " selected" : "",
            statusFailedSelected: statusFilter === "failed" ? " selected" : "",
            statusArchivedSelected: statusFilter === "archived" ? " selected" : "",
        });

        const mainAttributes = (workspace ? ` data-workspace-name="${escapeHtml(workspace)}"` : "")
            + (workspace && session ? ` data-session-name="${escapeHtml(session)}"` : "")
            + ' data-connection="initial"';

        return this.#render("Search", body, "search", {
            headerLead,
            headerNavTail,
            mainAttributes,
            styleNonce: query.styleNonce ?? null,
        });
    }

    /**
     * {§web-directory-documents} {§web-workspace-tabs} {§web-page-shell} Static session workbench shell (`GET /~/<workspace>`).
     * @param {string} workspaceName
     * @param {{ readonly styleNonce?: string | null }} [options]
     */
    session(workspaceName, { styleNonce = null } = {}) {
        const chatHref = directoryPath({ kind: "workspace", workspace: workspaceName }) ?? "/";
        const wsFilesHref = filesPath(workspaceName) ?? "/";
        const workspacesHref = settingsPath("workspaces", { workspace: workspaceName }) ?? "/settings/workspaces";
        const newSessionHref = settingsPath("sessions", { workspace: workspaceName, extra: { new: "1" } }) ?? "/settings/sessions?new=1";
        const escapedWorkspace = escapeHtml(workspaceName);

        const headerLead = `${this.#regularSearchLink()}${fill(this.#shells.headerSessionSelect, { workspaceName: escapedWorkspace })}`;
        const headerNavTail = this.#headerModeItems({
            chatHref,
            filesHref: wsFilesHref,
            settingsHref: workspacesHref,
            current: "chat",
            filesHidden: true,
        });
        const tabs = fill(this.#shells.workspaceTabs, {
            workspaceName: escapedWorkspace,
            newSessionHref: escapeHtml(newSessionHref),
        });
        return this.#render(workspaceName, this.#shells.session, "session", {
            headerLead,
            headerNavTail,
            footer: tabs,
            mainAttributes: ` data-requested-workspace="${escapedWorkspace}"`,
            styleNonce,
        });
    }

    /**
     * {§web-directory-documents} {§web-workspace-files} {§web-page-shell} Static collaborative workspace Files shell (`GET /files/<workspace>`).
     * @param {string} workspaceName
     * @param {{ readonly file?: string, readonly styleNonce?: string | null }} [options]
     */
    files(workspaceName, { file = "", styleNonce = null } = {}) {
        const chatHref = directoryPath({ kind: "workspace", workspace: workspaceName }) ?? "/";
        const wsFilesHref = filesPath(workspaceName) ?? "/";
        const workspacesHref = settingsPath("workspaces", { workspace: workspaceName }) ?? "/settings/workspaces";
        const escapedWorkspace = escapeHtml(workspaceName);
        const initialFile = typeof file === "string" && file.isWellFormed() ? file.trim().replace(/^\/+/u, "") : "";

        const headerLead = `${this.#regularSearchLink()}${fill(this.#shells.headerSessionSelect, { workspaceName: escapedWorkspace })}`;
        const headerNavTail = this.#headerModeItems({
            chatHref,
            filesHref: wsFilesHref,
            settingsHref: workspacesHref,
            current: "files",
        });
        const body = fill(this.#shells.files, {
            workspaceName: escapedWorkspace,
        });
        const mainAttributes = ` data-requested-workspace="${escapedWorkspace}"`
            + (initialFile ? ` data-initial-file="${escapeHtml(initialFile)}"` : "");
        return this.#render(`${workspaceName} · Files`, body, "files", {
            headerLead,
            headerNavTail,
            mainAttributes,
            styleNonce,
        });
    }

    /**
     * @param {string} value
     * @param {string} label
     * @param {string} [attrs]
     */
    #scopeOption(value, label, attrs = "") {
        return fill(this.#shells.scopeOption, {
            value: escapeHtml(value),
            attrs,
            label: escapeHtml(label),
        });
    }

    /**
     * {§web-workspace-settings} {§web-brand} Render the embedded `#about` attribution section inside `/settings/help`.
     */
    #aboutSection() {
        const aboutLinksHtml = this.#brand.aboutLinks.map(({ label, url }) => {
            const i18nAttr = label === "Report an issue" && url === BUG_REPORT_URL ? ' data-i18n="report-issue"' : "";
            const isExternalHttp = /^https?:\/\//iu.test(url);
            const display = isExternalHttp
                ? url.replace(/^https?:\/\//iu, "")
                : url.replace(/^mailto:/iu, "");
            const externalAttrs = isExternalHttp ? ' target="_blank" rel="noopener noreferrer"' : "";
            return fill(this.#shells.settingsAboutLink, {
                i18nAttr,
                label: escapeHtml(label),
                url: escapeHtml(url),
                externalAttrs,
                display: escapeHtml(display),
            });
        }).join("");
        return fill(this.#shells.settingsAbout, {
            webVersion: escapeHtml(WEB_VERSION),
            webLicense: escapeHtml(WEB_LICENSE),
            aboutLinks: aboutLinksHtml,
        });
    }

    /**
     * {§web-workspace-settings} Render the top-row containment scope bar `[ Service ] [ Workspace ▾ ] [ Session ▾ ]`.
     * @param {string} section
     * @param {import("./directory-addresses.js").SettingsScope} activeScope
     * @param {string} workspaceName
     * @param {string} sessionName
     * @param {boolean} openCreate
     * @param {string | null} from
     */
    #settingsScopeHeader(section, activeScope, workspaceName, sessionName, openCreate, from) {
        const {
            creatingWorkspace,
            creatingSession,
            wsParam,
            sessParam,
            serviceHref,
            workspaceHref,
            sessionHref,
            serviceCurrent: isServiceCurrent,
            wsCurrent: isWsCurrent,
            sessCurrent: isSessCurrent,
            showSessionSegment,
            wsSegmentActive,
            sessSegmentActive,
        } = projectScopeBarState(section, activeScope, {
            workspace: workspaceName,
            session: sessionName,
            openCreate,
            from,
        });

        const wsOptions = creatingWorkspace
            ? [
                this.#scopeOption("", "Workspace…", ' disabled data-i18n="ws-settings-select-workspace"'),
                this.#scopeOption("__new__", "+ New workspace…", ' selected data-i18n="ws-settings-new-workspace-option"'),
            ].join("")
            : wsParam !== null
                ? [
                    this.#scopeOption("", "", " selected hidden"),
                    this.#scopeOption(wsParam, wsParam),
                    this.#scopeOption("__new__", "+ New workspace…", ' data-i18n="ws-settings-new-workspace-option"'),
                ].join("")
                : [
                    this.#scopeOption("", "Workspace…", ' selected disabled data-i18n="ws-settings-select-workspace"'),
                    this.#scopeOption("__new__", "+ New workspace…", ' data-i18n="ws-settings-new-workspace-option"'),
                ].join("");

        const sessOptions = creatingSession
            ? [
                this.#scopeOption("", "Session…", ' disabled data-i18n="ws-settings-select-session"'),
                this.#scopeOption("__new__", "+ New session…", ' selected data-i18n="ws-settings-new-session-option"'),
            ].join("")
            : sessParam !== null
                ? [
                    this.#scopeOption("", "", " selected hidden"),
                    this.#scopeOption(sessParam, sessParam),
                    this.#scopeOption("__new__", "+ New session…", ' data-i18n="ws-settings-new-session-option"'),
                ].join("")
                : [
                    this.#scopeOption("", "Session…", ' selected disabled data-i18n="ws-settings-select-session"'),
                    this.#scopeOption("__new__", "+ New session…", ' data-i18n="ws-settings-new-session-option"'),
                ].join("");

        return fill(this.#shells.scopeBar, {
            activeScope,
            serviceHref: escapeHtml(serviceHref),
            serviceCurrent: isServiceCurrent ? ' aria-current="true"' : "",
            wsSegmentActive: wsSegmentActive ? "true" : "false",
            workspaceHref: escapeHtml(workspaceHref),
            wsCurrent: isWsCurrent ? ' aria-current="true"' : "",
            wsHidden: wsParam !== null ? "" : " hidden",
            workspaceLabel: escapeHtml(wsParam ?? ""),
            wsSelectLabel: wsParam !== null ? "Switch workspace" : "Select workspace",
            wsOptions,
            sessionHidden: showSessionSegment ? "" : " hidden",
            sessSegmentActive: sessSegmentActive ? "true" : "false",
            sessionHref: escapeHtml(sessionHref),
            sessCurrent: isSessCurrent ? ' aria-current="true"' : "",
            sessLinkHidden: sessParam !== null ? "" : " hidden",
            sessionLabel: sessParam !== null ? escapeHtml(sessParam) : "",
            sessSelectLabel: sessParam !== null ? "Switch session" : "Select session",
            sessOptions,
        });
    }

    /**
     * {§web-workspace-settings} {§web-settings-extensions} Static single-row-header Settings shell (`GET /settings/<section>`).
     * @param {string} section
     * @param {{
     *   readonly workspace?: string,
     *   readonly session?: string | null,
     *   readonly openCreate?: boolean,
     *   readonly from?: string | null,
     *   readonly styleNonce?: string | null,
     * }} [query]
     */
    settings(section, query = {}) {
        if (!this.#settingsSections.has(section)) {
            throw new Error(`Unknown settings section: ${section}`);
        }
        const workspaceName = query.workspace ?? "";
        const sessionName = query.session ?? "";
        const openCreate = query.openCreate === true;
        const from = query.from === "search" ? "search" : null;

        const effectiveScope = resolveSettingsScope(section, {
            workspace: workspaceName,
            session: sessionName,
        }) ?? "service";
        const { standaloneCreate, scopeCtx, serviceExtra } = projectScopeBarState(section, effectiveScope, {
            workspace: workspaceName,
            session: sessionName,
            openCreate,
            from,
        });

        const headerLead = this.#settingsScopeHeader(section, effectiveScope, workspaceName, sessionName, openCreate, from);
        const chatHref = (workspaceName
            ? ((sessionName ? directoryPath({ kind: "session", workspace: workspaceName, session: sessionName }) : null)
                ?? directoryPath({ kind: "workspace", workspace: workspaceName }))
            : null) ?? "/";
        const wsFilesHref = (workspaceName ? filesPath(workspaceName) : null) ?? "/";
        const selfSettingsHref = settingsPath(section, {
            workspace: workspaceName || null,
            session: sessionName || null,
            extra: from === "search" ? { from: "search" } : undefined,
        }) ?? `/settings/${section}`;
        const headerNavTail = this.#headerModeItems({
            chatHref,
            filesHref: wsFilesHref,
            settingsHref: selfSettingsHref,
            current: "settings",
            filesHidden: true,
        });

        const extensionById = new Map(this.#settingsTabs.map((tab) => [tab.id, tab]));
        const extensionIds = this.#settingsTabs.map(({ id }) => id);
        const subtabItems = standaloneCreate
            ? ""
            : subtabsForScope(effectiveScope, extensionIds).map((id) => {
                const ext = extensionById.get(id);
                const meta = ext === undefined ? BUILTIN_SECTION_META[id] : undefined;
                const label = ext?.label ?? meta?.label ?? id;
                const href = subtabHref(id, effectiveScope, {
                    ...scopeCtx,
                    extra: effectiveScope === "service" ? serviceExtra : undefined,
                }) ?? `/settings/${id}`;
                const currentAttr = id === section ? ' aria-current="page"' : "";
                if (ext !== undefined) {
                    const glyph = ext.glyph ?? DEFAULT_SETTINGS_TAB_GLYPH;
                    return fill(this.#shells.settingsSubtabExtension, {
                        href: escapeHtml(href),
                        id: escapeHtml(id),
                        currentAttr,
                        label: escapeHtml(label),
                        glyph: escapeHtml(glyph),
                    });
                }
                const i18nAttr = meta !== undefined ? ` data-i18n="${meta.i18n}"` : "";
                return fill(this.#shells.settingsSubtabBuiltin, {
                    href: escapeHtml(href),
                    id: escapeHtml(id),
                    currentAttr,
                    label: escapeHtml(label),
                    i18nAttr,
                });
            }).join("");

        const activeExtension = extensionById.get(section) ?? null;
        let panelHtml;
        if (section === "service") {
            panelHtml = this.#shells.settingsService;
        } else if (section === "workspaces") {
            panelHtml = openCreate
                ? this.#shells.settingsWorkspaceCreate
                : this.#shells.settingsSubsystemsOutlet;
        } else if (section === "sessions") {
            if (openCreate) {
                const cancelHref = settingsPath("workspaces", { workspace: workspaceName || null }) ?? "/settings/service";
                panelHtml = fill(this.#shells.settingsSessionCreate, {
                    workspaceName: escapeHtml(workspaceName),
                    cancelHref: escapeHtml(cancelHref),
                });
            } else {
                panelHtml = this.#shells.settingsSubsystemsOutlet;
            }
        } else if (section === "help") {
            panelHtml = `${this.#shells.settingsSubsystemsOutlet}${this.#aboutSection()}`;
        } else if (activeExtension !== null) {
            panelHtml = fill(this.#shells.settingsExtensionPanel, {
                id: escapeHtml(activeExtension.id),
                label: escapeHtml(activeExtension.label),
                html: activeExtension.html,
            });
        } else {
            panelHtml = this.#shells.settingsSubsystemsOutlet;
        }

        const pageScriptHrefs = activeExtension !== null && activeExtension.scriptHref !== null
            ? [activeExtension.scriptHref]
            : [];

        const sectionLabel = activeExtension?.label ?? BUILTIN_SECTION_META[section]?.label ?? section;
        const body = fill(this.#shells.settings, {
            section: escapeHtml(section),
            sectionLabel: escapeHtml(sectionLabel),
            effectiveScope,
            subnavHidden: standaloneCreate ? " hidden" : "",
            subtabItems,
            panel: panelHtml,
        });

        const mainAttributes = ` data-settings-section="${escapeHtml(section)}"`
            + (workspaceName ? ` data-workspace-name="${escapeHtml(workspaceName)}"` : "")
            + (sessionName ? ` data-session-name="${escapeHtml(sessionName)}"` : "")
            + (openCreate ? ' data-open-create="true"' : "")
            + (from !== null ? ` data-settings-from="${from}"` : "");
        const title = workspaceName ? `${workspaceName} · ${sectionLabel}` : sectionLabel;
        return this.#render(title, body, "settings", {
            headerLead,
            headerNavTail,
            mainAttributes,
            pageScriptHrefs,
            styleNonce: query.styleNonce ?? null,
        });
    }

    /** {§web-page-shell} HTTP failures keep native navigation without disclosing request data.
     * @param {number} status @param {string} message
     * @param {{ recovery?: string, styleNonce?: string | null }} [next]
     */
    error(status, message, { recovery, styleNonce = null } = {}) {
        const reason = STATUS_CODES[status];
        if (reason === undefined) throw new Error(`Unknown HTTP status: ${status}`);
        const title = `${status} ${reason}`;
        const recoveryBlock = recovery === undefined
            ? ""
            : fill(this.#shells.errorRecovery, { recovery: escapeHtml(recovery) });
        const body = fill(this.#shells.error, {
            title: escapeHtml(title),
            message: escapeHtml(message),
            recoveryBlock,
        });
        return this.#render(title, body, "error", { styleNonce });
    }
}
