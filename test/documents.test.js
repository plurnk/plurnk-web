import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Documents, { BUG_REPORT_URL, WEB_LICENSE, WEB_VERSION } from "../src/documents.js";

const MINIMAL_DOC_OPTS = Object.freeze({ templatesHtml: "" });

test("{§web-assets} the compiled head names one origin-relative application stylesheet", () => {
    assert.equal(
        Documents.stylesheet('<head><link rel="modulepreload" href="/session.js"><link crossorigin href="/assets/app.css" rel="stylesheet"></head><template><link rel="stylesheet" href="/other.css"></template>'),
        "/assets/app.css",
    );
    for (const head of ["", '<link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="/b.css">']) {
        assert.throws(
            () => Documents.stylesheet(`<head>${head}</head>`),
            { message: "The web document must declare exactly one application stylesheet." },
        );
    }
    for (const path of ["https://elsewhere.invalid/style.css", "//elsewhere.invalid/style.css", "style.css"]) {
        assert.throws(
            () => Documents.stylesheet(`<head><link rel="stylesheet" href="${path}"></head>`),
            { message: "The application stylesheet must have an origin-relative path." },
        );
    }
});

test("{§web-document} {§web-configuration} {§web-arrival} {§web-oidc} home and callback shells stamp boot data-* attributes without inline scripts or env dumps", () => {
    const documents = new Documents({
        ...MINIMAL_DOC_OPTS,
        acpUrl: "https://acp.example/acp",
        overviewSessions: 150,
        overviewExcerptChars: 120,
    });
    const home = documents.home().toString();
    assert.match(home, /<html lang="en" data-acp-url="https:\/\/acp\.example\/acp" data-app-name="Plurnk" data-overview-sessions="150" data-overview-excerpt-chars="120" data-web-version="\d+\.\d+\.\d+">/u);
    assert.match(home, /<title data-text="page-title">Plurnk<\/title>/u);
    assert.match(home, /<main id="main" data-page="home"><\/main>/u);
    assert.doesNotMatch(home, /<script|PLURNK_|process\.env/iu);

    const callback = documents.callback().toString();
    assert.match(callback, /<title data-text="page-title">Sign in — Plurnk<\/title>/u);
    assert.match(callback, /<main id="main" data-page="callback"><article id="auth-callback"[\s\S]*Signing in…[\s\S]*Completing sign-in…/u);
    assert.doesNotMatch(callback, /<script/iu);
});

test("{§web-directory-documents} {§web-page-shell} {§web-workspace-tabs} {§web-session-creation} {§web-workspace-folder} session shell escapes workspace identities, renders Regular top bar, and includes mobile session select", () => {
    const documents = new Documents(MINIMAL_DOC_OPTS);
    for (const name of ["~/project", 'research<&>"', "42#alice"]) {
        const html = documents.session(name).toString();
        const escaped = name
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
            .replaceAll('"', "&quot;");
        const workspacesHref = `/settings/workspaces?${new URLSearchParams({ workspace: name })}`.replaceAll("&", "&amp;");
        const newSessionHref = `/settings/sessions?${new URLSearchParams({ workspace: name, new: "1" })}`.replaceAll("&", "&amp;");
        assert.ok(html.includes(`<title data-text="page-title">${escaped} — Plurnk</title>`));
        assert.ok(html.includes('href="/search" data-nav="search"'));
        assert.ok(html.includes(`<select data-header-workspace-select aria-label="Switch workspace"><option value="${escaped}" selected>☁️ ${escaped}</option>`));
        assert.ok(html.includes('data-nav="chat" data-bind="href:chat-path" aria-label="Chat" title="Chat" aria-current="page"'));
        assert.ok(html.includes('<li data-header-files hidden>'));
        assert.ok(html.includes(`href="${workspacesHref}" data-nav="settings" data-bind="href:settings-path"`));
        assert.ok(html.includes(`<main id="main" data-page="session" data-requested-workspace="${escaped}"><p id="session-folder" data-project-label=""><span role="img" aria-label="Project folder">🗂️</span> <span data-text="project-label"></span></p></main>`));
        assert.ok(html.includes(`<nav id="workspace-tabs" aria-label="Workspace sessions" data-workspace-name="${escaped}" data-tab-count="0"><a href="${newSessionHref}" data-tab-new data-bind="href:new-session-path" aria-label="New session" title="New session (Alt+N)">+</a><ul></ul><select data-mobile-session-select aria-label="Switch session" hidden></select></nav>`));
        assert.doesNotMatch(html, /<dialog\b|<h1\b|<script>/u);
    }

    const filesHtml = documents.files("alpha", { file: "docs/bylaws.md" }).toString();
    assert.match(filesHtml, /<title data-text="page-title">alpha · Files — Plurnk<\/title>/u);
    assert.match(filesHtml, /<li data-header-chat><a href="\/~\/alpha" data-nav="chat"/u);
    assert.match(filesHtml, /<li data-header-files><a href="\/files\/alpha" data-nav="files"[^>]*aria-current="page"/u);
    assert.match(filesHtml, /<li data-header-settings><a href="\/settings\/workspaces\?workspace=alpha" data-nav="settings"/u);
    assert.match(filesHtml, /<main id="main" data-page="files" data-requested-workspace="alpha" data-initial-file="docs\/bylaws\.md">/u);
    assert.match(filesHtml, /<section id="workspace-files" aria-labelledby="workspace-files-title" aria-busy="true"/u);
});

test("{§web-search} {§web-session-directory} /search escapes filter parameters and preserves active context without server-side session scraping", () => {
    const documents = new Documents(MINIMAL_DOC_OPTS);
    const html = documents.search({
        workspace: "alpha",
        session: "session1",
        q: 'wal_sender & <script>"x"',
        filterWorkspace: '~/team&"ws"',
        status: "archived",
        kind: "work",
    }).toString();
    assert.match(html, /<title data-text="page-title">Search — Plurnk<\/title>/u);
    assert.match(html, /href="\/search" data-nav="search"[^>]*aria-current="page"/u);
    assert.match(html, /<select data-header-workspace-select aria-label="Open workspace">/u);
    assert.match(html, /href="\/settings\/service\?from=search" data-nav="settings"/u);
    assert.match(html, /<main id="main" data-page="search" data-workspace-name="alpha" data-session-name="session1" data-connection="initial">/u);
    assert.match(html, /<section id="search" aria-labelledby="search-title">/u);
    assert.match(html, /<h1 id="search-title" data-i18n="search">Search<\/h1>/u);
    assert.match(html, /<form id="search-controls" method="get" action="\/search"/u);
    assert.ok(html.includes('value="wal_sender &amp; &lt;script&gt;&quot;x&quot;"'));
    assert.ok(html.includes('<input type="hidden" name="filterWorkspace" value="~/team&amp;&quot;ws&quot;" data-search-workspace>'));
    assert.ok(html.includes('<input type="hidden" name="kind" value="work" data-search-kind>'));
    assert.ok(html.includes('<option value="archived" selected>Archived</option>'));
    assert.ok(html.includes('<section id="search-workspaces" aria-label="Workspaces"></section>'));
    assert.doesNotMatch(html, /workspace-settings|data-service-scope-bar|<script>/u);
});

test("{§web-workspace-settings} {§web-workspace-files} {§web-workspace-creation} {§web-workspace-rename} {§web-workspace-archive} {§web-session-creation} {§web-session-archive} single-row scope bar and scope-matched tab strip render cleanly across all scopes", () => {
    const documents = new Documents(MINIMAL_DOC_OPTS);
    const wsHtml = documents.settings("workspaces", { workspace: "alpha", session: "session1" }).toString();
    assert.match(wsHtml, /<title data-text="page-title">alpha · Workspace — Plurnk<\/title>/u);
    assert.doesNotMatch(wsHtml, /data-nav="search"/u);
    assert.match(wsHtml, /<li data-header-chat><a href="\/~\/alpha#session1" data-nav="chat" data-bind="href:chat-path"/u);
    assert.match(wsHtml, /<li data-header-settings><a href="\/settings\/workspaces\?workspace=alpha&amp;session=session1" data-nav="settings" data-bind="href:settings-path" aria-label="Settings" title="Settings" aria-current="page"/u);
    assert.match(wsHtml, /<aside data-settings-feedback data-feedback-level="idle" role="status" aria-live="polite" hidden>/u);
    assert.match(wsHtml, /<main id="main" data-page="settings" data-settings-section="workspaces" data-workspace-name="alpha" data-session-name="session1">/u);
    assert.match(wsHtml, /<section id="workspace-settings" data-active-section="workspaces" data-section-label="Workspace" data-active-scope="workspace" aria-labelledby="workspace-settings-title" aria-busy="true"/u);
    assert.match(wsHtml, /<h1 id="workspace-settings-title" data-sr-only>Workspace<\/h1>/u);

    // Top-row containment scope bar & Workspace scope tab strip
    assert.match(wsHtml, /<nav aria-label="Configuration scope" data-service-scope-bar data-active-scope="workspace">/u);
    assert.match(wsHtml, /<a href="\/settings\/service" data-scope-link="service" data-bind="href:scope-service-href" title="Service scope">/u);
    assert.match(wsHtml, /<a href="\/settings\/workspaces\?workspace=alpha" data-scope-link="workspace" data-bind="href:scope-workspace-href" aria-current="true" title="Workspace scope">/u);
    assert.match(wsHtml, /<a href="\/settings\/sessions\?workspace=alpha" data-scope-link="session" data-bind="href:scope-session-href" hidden title="Session scope">/u);
    const wsSubnavMatch = /<ul data-service-subnav>([\s\S]*?)<\/ul>/u.exec(wsHtml);
    assert.ok(wsSubnavMatch, "workspace tab strip rendered");
    const wsSubtabs = [...wsSubnavMatch[1].matchAll(/data-settings-section="([^"]+)"/gu)].map((m) => m[1]);
    assert.deepEqual(wsSubtabs, ["workspaces", "actors", "models", "personas", "skills", "mcp", "env", "schedule", "members"]);
    assert.match(wsSubnavMatch[1], /data-settings-section="workspaces" aria-current="page" title="Workspace"/u);
    assert.match(wsSubnavMatch[1], /data-settings-section="models" title="Models"/u);
    assert.match(wsSubnavMatch[1], /data-settings-section="members" title="File rules"><span data-tab-label data-i18n="ws-settings-tab-file-rules">File rules<\/span>/u);

    assert.ok(wsHtml.includes('<div data-settings-subsystems></div>'), "Workspace mounts from the shared settings panel template");
    assert.doesNotMatch(wsHtml, /id="session-create"|data-workspaces-rows|data-about-section/u);
    assert.doesNotMatch(wsHtml, /method="post"/iu);

    // Service scope (`service` entity tab) hides session segment, unselects workspace, orders Workspaces -> Storage -> Export without Reclaim free space, and includes Help
    const svcHtml = documents.settings("service", { from: "search" }).toString();
    assert.match(svcHtml, /<title data-text="page-title">Service — Plurnk<\/title>/u);
    assert.match(svcHtml, /<li data-header-chat><a href="\/" data-nav="chat"/u);
    assert.match(svcHtml, /<li data-header-settings><a href="\/settings\/service\?from=search" data-nav="settings"[^>]*aria-current="page"/u);
    assert.match(svcHtml, /<section id="service" data-settings-panel="service" aria-label="Service"/u);
    assert.match(svcHtml, /<section data-service-storage aria-label="Storage" hidden>/u);
    assert.doesNotMatch(svcHtml, /data-storage-reclaim/u);
    assert.match(svcHtml, /<section data-service-export aria-label="Export">/u);
    assert.match(svcHtml, /data-export-service="sqlite"/u);
    assert.match(svcHtml, /data-export-service="digest-tar"/u);
    assert.match(svcHtml, /unredacted prompts and outputs/u);
    assert.match(svcHtml, /<ul data-entity-list="flat" data-workspaces-rows data-bind="hidden:collection-empty" hidden><\/ul>/u);
    const wsRowsPos = svcHtml.indexOf("data-workspaces-rows");
    const storagePos = svcHtml.indexOf("data-service-storage");
    const exportPos = svcHtml.indexOf("data-service-export");
    assert.ok(wsRowsPos > 0 && storagePos > wsRowsPos && exportPos > storagePos, "Service panel orders Workspaces before Storage before Export");
    assert.match(svcHtml, /data-scope-segment="session" data-scope-active="false" hidden/u);
    assert.doesNotMatch(svcHtml, /<dl\b|id="workspace-create"|data-active-workspace-card/u);
    const svcSubnavMatch = /<ul data-service-subnav>([\s\S]*?)<\/ul>/u.exec(svcHtml);
    assert.ok(svcSubnavMatch);
    assert.deepEqual(
        [...svcSubnavMatch[1].matchAll(/data-settings-section="([^"]+)"/gu)].map((m) => m[1]),
        ["service", "models", "personas", "skills", "mcp", "env", "help"],
    );

    // Standalone New workspace (`workspaces` + `openCreate: true`) and New session (`sessions` + `openCreate: true`) hide sub-tabs
    const newWsHtml = documents.settings("workspaces", { openCreate: true }).toString();
    assert.match(newWsHtml, /data-standalone-create="workspace"/u);
    assert.match(newWsHtml, /<form id="workspace-create" data-workspace-create-form>/u);
    assert.match(newWsHtml, /data-service-subnav-wrap hidden/u);

    const newSessHtml = documents.settings("sessions", { workspace: "alpha", openCreate: true }).toString();
    assert.match(newSessHtml, /data-standalone-create="session"/u);
    assert.match(newSessHtml, /<form id="session-create" data-session-create-form>/u);
    assert.match(newSessHtml, /data-service-subnav-wrap hidden/u);

    // Session scope (`sessions` entity tab) projects Session, Models, Personas, and Environment sub-tabs and omits leading # on session labels
    const sessHtml = documents.settings("sessions", { workspace: "alpha", session: "session1" }).toString();
    assert.match(sessHtml, /<title data-text="page-title">alpha · Session — Plurnk<\/title>/u);
    assert.match(sessHtml, /<span data-text="scope-session-label">session1<\/span>/u);
    assert.match(sessHtml, /<select data-scope-session-select[^>]*>[\s\S]*?<option value="session1">session1<\/option>/u);
    assert.doesNotMatch(sessHtml, /#session1<\/option>|#session1<\/span>/u);
    assert.match(sessHtml, /<a href="\/~\/alpha#session1" data-nav="chat"/u);
    const sessSubnavMatch = /<ul data-service-subnav>([\s\S]*?)<\/ul>/u.exec(sessHtml);
    assert.ok(sessSubnavMatch);
    assert.deepEqual(
        [...sessSubnavMatch[1].matchAll(/data-settings-section="([^"]+)"/gu)].map((m) => m[1]),
        ["sessions", "models", "personas", "skills", "mcp", "env"],
    );
    assert.ok(sessHtml.includes('<div data-settings-subsystems></div>'), "Session mounts from the shared settings panel template");
    assert.doesNotMatch(sessHtml, /id="session-create"/u);

    // Pure depth upward travel links on multi-scope Models, Personas, Skills, & MCP
    const modelsSessHtml = documents.settings("models", { workspace: "alpha", session: "session1" }).toString();
    assert.match(modelsSessHtml, /<nav aria-label="Configuration scope" data-service-scope-bar data-active-scope="session">/u);
    assert.match(modelsSessHtml, /<a href="\/settings\/models" data-scope-link="service" data-bind="href:scope-service-href"/u);
    assert.match(modelsSessHtml, /<a href="\/settings\/models\?workspace=alpha" data-scope-link="workspace" data-bind="href:scope-workspace-href"/u);
    assert.match(modelsSessHtml, /<a href="\/settings\/models\?workspace=alpha&amp;session=session1" data-scope-link="session" data-bind="href:scope-session-href" aria-current="true"/u);

    const skillsSessHtml = documents.settings("skills", { workspace: "alpha", session: "session1" }).toString();
    assert.match(skillsSessHtml, /<nav aria-label="Configuration scope" data-service-scope-bar data-active-scope="session">/u);
    assert.match(skillsSessHtml, /<a href="\/settings\/skills" data-scope-link="service" data-bind="href:scope-service-href"/u);
    assert.match(skillsSessHtml, /<a href="\/settings\/skills\?workspace=alpha" data-scope-link="workspace" data-bind="href:scope-workspace-href"/u);
    assert.match(skillsSessHtml, /<a href="\/settings\/skills\?workspace=alpha&amp;session=session1" data-scope-link="session" data-bind="href:scope-session-href" aria-current="true"/u);

    const mcpSessHtml = documents.settings("mcp", { workspace: "alpha", session: "session1" }).toString();
    assert.match(mcpSessHtml, /<nav aria-label="Configuration scope" data-service-scope-bar data-active-scope="session">/u);
    assert.match(mcpSessHtml, /<a href="\/settings\/mcp" data-scope-link="service" data-bind="href:scope-service-href"/u);
    assert.match(mcpSessHtml, /<a href="\/settings\/mcp\?workspace=alpha" data-scope-link="workspace" data-bind="href:scope-workspace-href"/u);
    assert.match(mcpSessHtml, /<a href="\/settings\/mcp\?workspace=alpha&amp;session=session1" data-scope-link="session" data-bind="href:scope-session-href" aria-current="true"/u);

    // Help sits in Service scope while retaining optional ?workspace=&session= for Chat return
    const helpHtml = documents.settings("help", { workspace: "alpha", session: "session1" }).toString();
    assert.match(helpHtml, /data-service-scope-bar data-active-scope="service"/u);
    assert.match(helpHtml, /<a href="\/~\/alpha#session1" data-nav="chat"/u);
    const helpSubnavMatch = /<ul data-service-subnav>([\s\S]*?)<\/ul>/u.exec(helpHtml);
    assert.ok(helpSubnavMatch);
    assert.match(helpSubnavMatch[1], /href="\/settings\/models" data-settings-section="models"/u, "Service-tier subtabs do not propagate workspace/session");
    assert.ok(helpHtml.includes('<section id="about" data-about-section aria-label="About">'));
    assert.ok(helpHtml.includes(`<dt>@plurnk/plurnk-web</dt><dd><code data-text="about-web-version">${WEB_VERSION}</code></dd>`));
    assert.ok(helpHtml.includes('<dt data-about-service-term hidden>@plurnk/plurnk-service</dt>'));
    assert.ok(helpHtml.includes(`<dt data-i18n="license">License</dt><dd>${WEB_LICENSE}</dd>`));
    assert.ok(helpHtml.includes(`href="${BUG_REPORT_URL}"`));

    assert.throws(() => documents.settings("files"), /Unknown settings section/u);
    assert.throws(() => documents.settings("search"), /Unknown settings section/u);
    assert.throws(() => documents.settings("about"), /Unknown settings section/u);
    assert.throws(() => documents.settings("unknown"), /Unknown settings section/u);
});

test("{§web-page-shell} {§web-build} {§web-document} error shell escapes untrusted failure text and default shells assemble all partial templates without include directives", async () => {
    const documents = new Documents(MINIMAL_DOC_OPTS);
    const error = documents.error(403, 'Rejected <script> & "details"', { recovery: "Use same-origin." }).toString();
    assert.match(error, /<title data-text="page-title">403 Forbidden — Plurnk<\/title>/u);
    assert.match(error, /<main id="main" data-page="error"><article aria-labelledby="error-title"><header><h1 id="error-title"><span aria-hidden="true">⚠️<\/span> <span data-text="error-title">403 Forbidden<\/span><\/h1><\/header><p data-text="error-message">Rejected &lt;script&gt; &amp; &quot;details&quot;<\/p><p data-text="error-recovery">Use same-origin\.<\/p><footer><a href="\/" data-i18n="home">Home<\/a><\/footer><\/article><\/main>/u);
    assert.doesNotMatch(error, /<form|<script>/u);
    assert.throws(() => documents.error(999, "Invalid"), /Unknown HTTP status: 999/u);

    const fullRendered = new Documents({
        stylesheetHref: "/assets/index.css",
        scriptHrefs: ["/assets/app.js"],
        preloadHrefs: ["/assets/chunk.js"],
    }).home().toString();
    assert.ok(fullRendered.includes('<link rel="stylesheet" href="/assets/index.css">'));
    assert.ok(fullRendered.includes('<link rel="modulepreload" crossorigin href="/assets/chunk.js">'));
    assert.ok(fullRendered.includes('<script type="module" src="/assets/app.js"></script>'));
    for (const id of [
        "storage-indicator-item",
        "workspace-card",
        "workspace-tab-item",
        "settings-panel-actors",
        "workspace-actor-row",
        "settings-panel-models",
        "workspace-settings-schedule",
        "session-controls",
        "conversation-diagram",
    ]) {
        assert.match(fullRendered, new RegExp(`<template id="${id}"(?:\\s|>)`, "u"), `default Documents embeds template #${id}`);
    }
    const documentsSource = (await readFile(new URL("../src/documents.js", import.meta.url), "utf8"))
        .replace(/\/\*[\s\S]*?\*\/|\/\/.*/gu, "");
    assert.doesNotMatch(
        documentsSource,
        /["'`]<(?:!doctype|html|meta|title|link|script|template|header|nav|main|footer|section|article|aside|form|fieldset|div|p|h[1-6]|ul|ol|li|dl|dt|dd|a|button|select|option|input|textarea|span)\b/iu,
        "src/documents.js holds zero raw HTML element literals",
    );
});

test("{§web-brand} {§web-document} Documents stamps custom brand identity, theme stylesheet, icon, and About links with strict escaping", () => {
    const brand = {
        appName: 'Acme & "Co"',
        appDescription: "Acme <AI> workbench.",
        themeColor: "#0055aa",
        aboutLinks: [
            { label: "Support & Help", url: "https://support.acme.example/help?a=1&b=2" },
            { label: "Terms", url: "https://acme.example/terms" },
        ],
        themeCssFile: "/etc/acme/theme.css",
        themeCssHref: "/brand/theme.css",
        icon: { filePath: "/etc/acme/logo.png", href: "/brand/icon.png", mediaType: /** @type {const} */ ("image/png"), sizes: null },
        maskableIcon: null,
        settingsTabs: [],
    };
    const docs = new Documents({ ...MINIMAL_DOC_OPTS, stylesheetHref: "/assets/app.css", brand });
    const home = docs.home().toString();
    assert.ok(home.includes('data-app-name="Acme &amp; &quot;Co&quot;"'));
    assert.ok(home.includes('<meta name="theme-color" content="#0055aa">'));
    assert.ok(home.includes('<meta name="application-name" content="Acme &amp; &quot;Co&quot;">'));
    assert.ok(home.includes('<meta name="description" content="Acme &lt;AI&gt; workbench.">'));
    assert.ok(home.includes('<title data-text="page-title">Acme &amp; &quot;Co&quot;</title>'));
    assert.ok(home.includes('<link rel="icon" href="/brand/icon.png" type="image/png">'));
    assert.ok(home.includes('<link rel="apple-touch-icon" href="/brand/icon.png">'));
    assert.ok(!home.includes("/icons/apple-touch-icon.png"));
    assert.ok(home.includes('<link rel="stylesheet" href="/assets/app.css"><link rel="stylesheet" href="/brand/theme.css">'));

    const svgBrandedHome = new Documents({
        ...MINIMAL_DOC_OPTS,
        stylesheetHref: "/assets/app.css",
        brand: {
            ...brand,
            icon: { filePath: "/etc/acme/logo.svg", href: "/brand/icon.svg", mediaType: /** @type {const} */ ("image/svg+xml"), sizes: "any" },
        },
    }).home().toString();
    assert.ok(svgBrandedHome.includes('<link rel="icon" href="/brand/icon.svg" type="image/svg+xml" sizes="any">'));
    assert.doesNotMatch(svgBrandedHome, /apple-touch-icon/u, "custom SVG icon omits default Plurnk apple-touch-icon");

    const settings = docs.settings("help").toString();
    assert.ok(settings.includes('<title data-text="page-title">Help — Acme &amp; &quot;Co&quot;</title>'));
    assert.ok(settings.includes('<h1 id="workspace-settings-title" data-sr-only>Help</h1>'));
    assert.ok(settings.includes('<dl data-about-facts data-links-hydrated="true">'));
    assert.ok(settings.includes('<dt data-about-link-term>Support &amp; Help</dt><dd data-about-link-value><a href="https://support.acme.example/help?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">support.acme.example/help?a=1&amp;b=2</a></dd>'));
    assert.ok(settings.includes('<dt data-about-link-term>Terms</dt><dd data-about-link-value><a href="https://acme.example/terms" target="_blank" rel="noopener noreferrer">acme.example/terms</a></dd>'));
    assert.doesNotMatch(settings, /github\.com\/plurnk\/plurnk\/issues/u);
    assert.ok(settings.includes(`<dt data-i18n="license">License</dt><dd>${WEB_LICENSE}</dd>`));

    const relativeAndMailto = new Documents({
        ...MINIMAL_DOC_OPTS,
        stylesheetHref: "/assets/app.css",
        brand: {
            ...brand,
            aboutLinks: [
                { label: "Privacy", url: "/privacy" },
                { label: "Contact", url: "mailto:support@acme.example" },
            ],
        },
    }).settings("help").toString();
    assert.ok(relativeAndMailto.includes('<dt data-about-link-term>Privacy</dt><dd data-about-link-value><a href="/privacy">/privacy</a></dd>'));
    assert.ok(relativeAndMailto.includes('<dt data-about-link-term>Contact</dt><dd data-about-link-value><a href="mailto:support@acme.example">support@acme.example</a></dd>'));
    assert.doesNotMatch(relativeAndMailto, /target="_blank"/u);

    const noLinks = new Documents({
        ...MINIMAL_DOC_OPTS,
        stylesheetHref: "/assets/app.css",
        brand: { ...brand, aboutLinks: [] },
    }).settings("help").toString();
    assert.doesNotMatch(noLinks, /Support &amp; Help|github\.com\/plurnk/u);
});

test("{§web-settings-extensions} {§web-workspace-settings} {§web-document} Documents inserts host Settings tabs between Environment and Help in Service scope and loads each extension script only on its own /settings/<id> page", () => {
    const docs = new Documents({
        ...MINIMAL_DOC_OPTS,
        settingsTabs: [
            {
                id: "account",
                label: 'Account & "Keys"',
                html: '<header data-panel-toolbar><h2>Account</h2></header><p data-account-status>Ready</p>',
                scriptHref: "/brand/tabs/account.js",
            },
            {
                id: "billing",
                label: "Billing",
                glyph: "💳",
                html: "<p>Free tier.</p>",
                scriptHref: null,
            },
        ],
    });

    const accountHtml = docs.settings("account", { workspace: "alpha" }).toString();
    const navMatch = /<ul data-service-subnav>[\s\S]*?<\/ul>/u.exec(accountHtml);
    assert.ok(navMatch, "service subnav list is rendered");
    const navHtml = navMatch[0];
    const servicePos = navHtml.indexOf('data-settings-section="service"');
    const envPos = navHtml.indexOf('data-settings-section="env"');
    const accountPos = navHtml.indexOf('data-settings-section="account"');
    const billingPos = navHtml.indexOf('data-settings-section="billing"');
    const helpPos = navHtml.indexOf('data-settings-section="help"');
    assert.ok(servicePos > 0 && envPos > servicePos && accountPos > envPos && billingPos > accountPos && helpPos > billingPos,
        "extension nav links appear in declaration order between Environment and Help");
    assert.match(accountHtml, /data-service-scope-bar data-active-scope="service"/u);
    assert.ok(accountHtml.includes('<li><a href="/settings/account" data-settings-section="account" data-settings-extension="true" aria-current="page" title="Account &amp; &quot;Keys&quot;"><span aria-hidden="true" data-tab-glyph>🧩</span> <span data-tab-label>Account &amp; &quot;Keys&quot;</span></a></li>'));
    assert.ok(accountHtml.includes('<li><a href="/settings/billing" data-settings-section="billing" data-settings-extension="true" title="Billing"><span aria-hidden="true" data-tab-glyph>💳</span> <span data-tab-label>Billing</span></a></li>'));
    assert.ok(accountHtml.includes('<section id="account" data-settings-panel="account" data-settings-extension="true" aria-label="Account &amp; &quot;Keys&quot;"><header data-panel-toolbar><h2>Account</h2></header><p data-account-status>Ready</p></section>'));
    assert.ok(accountHtml.includes('<script type="module" src="/brand/tabs/account.js"></script></head>'));
    assert.doesNotMatch(accountHtml, /data-settings-panel="billing"|\/brand\/tabs\/billing\.js/u);

    const billingHtml = docs.settings("billing", { workspace: "alpha" }).toString();
    assert.ok(billingHtml.includes('<section id="billing" data-settings-panel="billing" data-settings-extension="true" aria-label="Billing"><p>Free tier.</p></section>'));
    assert.doesNotMatch(billingHtml, /\/brand\/tabs\/account\.js/u);

    const searchHtml = docs.search().toString();
    assert.doesNotMatch(searchHtml, /\/brand\/tabs\/account\.js/u, "search page does not load extension scripts");

    for (const nonSettings of [
        docs.home().toString(),
        docs.search().toString(),
        docs.session("alpha").toString(),
        docs.files("alpha").toString(),
        docs.callback().toString(),
        docs.error(404, "Missing").toString(),
    ]) {
        assert.doesNotMatch(nonSettings, /\/brand\/tabs\/|data-settings-extension/u, "extension markup and scripts are emitted only on /settings/<section>");
    }
});

test("{§web-oidc} {§web-bff-auth} {§web-document} Documents stamps optional OAuth client ID and BFF auth data-* attributes only when configured", () => {
    const defaultHtml = new Documents(MINIMAL_DOC_OPTS).home().toString();
    assert.doesNotMatch(defaultHtml, /data-oauth-client-id|data-auth-login-url|data-auth-logout-url|data-auth-logout-method/u);

    const oauthDocs = new Documents({
        ...MINIMAL_DOC_OPTS,
        oauthClientId: 'spa-client&"pkce"',
    });
    const oauthHtml = oauthDocs.home().toString();
    assert.ok(oauthHtml.includes('data-oauth-client-id="spa-client&amp;&quot;pkce&quot;"'));
    assert.doesNotMatch(oauthHtml, /data-auth-login-url|data-auth-logout-url/u);

    const bffDocs = new Documents({
        ...MINIMAL_DOC_OPTS,
        auth: {
            loginUrl: "/oauth2/start?rd={returnTo}&prompt=login",
            logoutUrl: "/auth/logout",
            logoutMethod: "POST",
            oauthClientId: "explicit-client",
        },
    });
    const html = bffDocs.home().toString();
    assert.ok(html.includes('data-oauth-client-id="explicit-client"'));
    assert.ok(html.includes('data-auth-login-url="/oauth2/start?rd={returnTo}&amp;prompt=login"'));
    assert.ok(html.includes('data-auth-logout-url="/auth/logout"'));
    assert.ok(html.includes('data-auth-logout-method="POST"'));

    const getLogoutHtml = new Documents({
        ...MINIMAL_DOC_OPTS,
        auth: {
            loginUrl: null,
            logoutUrl: "/oauth2/sign_out",
            logoutMethod: "GET",
        },
    }).search().toString();
    assert.doesNotMatch(getLogoutHtml, /data-oauth-client-id|data-auth-login-url/u);
    assert.ok(getLogoutHtml.includes('data-auth-logout-url="/oauth2/sign_out"'));
    assert.ok(getLogoutHtml.includes('data-auth-logout-method="GET"'));
});
