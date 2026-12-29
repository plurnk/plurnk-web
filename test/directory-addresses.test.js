import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import { createDevServer, createPreviewServer } from "../scripts/dev-server.mjs";
import {
    DEFAULT_SESSION_NAME,
    directoryPath,
    filesPath,
    nextSequentialName,
    parseDirectory,
    parseFilesDirectory,
    parseSessionHash,
    parseSettingsSection,
    projectScopeBarState,
    resolveSettingsScope,
    scopeTargetHref,
    searchPath,
    settingsPath,
    settingsReturnHref,
    subtabHref,
    subtabsForScope,
} from "../src/directory-addresses.js";
import createModule from "../src/module.js";
import browserDiagnostics from "./browser-diagnostics.js";

/** @type {[import("../src/directory-addresses.js").Directory, string][]} */
const directories = [
    [{ kind: "daemon" }, "/~/"],
    ...[
        ["~/ptl/project", "~/ptl/project"],
        ["/home/user/project", "/home/user/project"],
        ["plain", "plain"],
        ["Plain", "Plain"],
        ["a@b", "a%40b"],
        ["a%40b", "a%2540b"],
        ["%", "%25"],
        ["%2E%2E", "%252E%252E"],
        ["a%2Fb", "a%252Fb"],
        ["a/b", "a/b"],
        ["a//b/", "a//b/"],
        ["/", "/"],
        ["//", "//"],
        [" ", "%20"],
        [" space ", "%20space%20"],
        ["a?b#c", "a%3Fb%23c"],
        ["a\\b", "a%5Cb"],
        ["café", "caf%C3%A9"],
        ["cafe\u0301", "cafe%CC%81"],
        ["分析/🐹", "%E5%88%86%E6%9E%90/%F0%9F%90%B9"],
        ["~", "~"],
        ["a~b", "a~b"],
        [".config/.../file.txt", ".config/.../file.txt"],
        ["index.html", "index.html"],
        ["a/index.html/", "a/index.html/"],
        ["a\u0000\t\n\rb", "a%00%09%0A%0Db"],
        ['<a href="x">&</a>', "%3Ca%20href%3D%22x%22%3E%26%3C/a%3E"],
    ].flatMap(([workspace, encoded]) => /** @type {[import("../src/directory-addresses.js").Directory, string][]} */ ([
        [{ kind: "workspace", workspace }, `/~/${encoded}`],
        [{ kind: "session", workspace, session: "user_1" }, `/~/${encoded}#user_1`],
    ])),
];

test("{§web-directory-addresses} generated paths preserve exact identities through URL parsing", () => {
    const seen = new Set();
    for (const [directory, expected] of directories) {
        const path = directoryPath(directory);
        assert.equal(path, expected, JSON.stringify(directory));
        assert.ok(!seen.has(path), `distinct identities must not share ${path}`);
        seen.add(path);
        const queryVariants = directory.kind === "session"
            ? [path, path.replace("#", "?q=%2F%23other#")]
            : [path, `${path}?q=%2F%23other`];
        for (const variant of queryVariants) {
            const url = new URL(variant, "https://example.test");
            assert.equal(url.origin, "https://example.test");
            assert.deepEqual(parseDirectory(url.pathname + url.search + url.hash), directory, url.href);
        }
        if (directory.kind === "workspace") {
            const expectedFiles = expected.replace(/^\/~\//u, "/files/");
            assert.equal(filesPath(directory.workspace), expectedFiles);
            assert.deepEqual(parseFilesDirectory(expectedFiles), { kind: "workspace", workspace: directory.workspace });
            const withFile = filesPath(directory.workspace, { file: "docs/bylaws.md" });
            assert.equal(withFile, `${expectedFiles}?file=docs%2Fbylaws.md`);
            assert.deepEqual(parseFilesDirectory(withFile ?? ""), { kind: "workspace", workspace: directory.workspace });
        }
    }
    assert.deepEqual(parseFilesDirectory("/files"), { kind: "root" });
    assert.deepEqual(parseFilesDirectory("/files/"), { kind: "root" });
    assert.equal(filesPath("../bad"), null);
    assert.equal(parseFilesDirectory("/files/a/.."), null);
    assert.equal(parseFilesDirectory("/~/work"), null);
});

test("{§web-directory-addresses} delimiters precede one decoding pass and parseSessionHash ignores footnote fragments", () => {
    for (const path of ["/%7E/a%2fb", "/%7e/a/b", "/~/a/b"]) {
        assert.deepEqual(parseDirectory(path), { kind: "workspace", workspace: "a/b" }, path);
    }
    assert.deepEqual(parseDirectory("/~/a%40b#user_1"), { kind: "session", workspace: "a@b", session: "user_1" });
    assert.deepEqual(parseDirectory("/~/a%2540b"), { kind: "workspace", workspace: "a%40b" });
    assert.deepEqual(parseDirectory("/~/a/%252e%252e"), { kind: "workspace", workspace: "a/%2e%2e" });
    assert.deepEqual(parseDirectory("/~/a#%75ser_1"), { kind: "session", workspace: "a", session: "user_1" });
    assert.equal(directoryPath({ kind: "session", workspace: "a", session: "_plurnk" }), "/~/a#_plurnk");

    assert.equal(parseSessionHash("#user_1"), "user_1");
    assert.equal(parseSessionHash("user_1"), "user_1");
    assert.equal(parseSessionHash("#%75ser_1"), "user_1");
    assert.equal(parseSessionHash(""), null);
    assert.equal(parseSessionHash("#"), null);
    assert.equal(parseSessionHash("#footnote-Igx1c2VyIjE-ref-1-0"), null);
    assert.equal(parseSessionHash("#%GG"), null);
});

test("{§web-directory-addresses} unrepresentable legacy names are not repaired or aliased", () => {
    for (const workspace of ["", ".", "..", "a/./b", "../a", "a/..", "a//../", "\ud800", "a\udfff"]) {
        for (const directory of /** @type {const} */ ([{ kind: "workspace", workspace }, { kind: "session", workspace, session: "session1" }])) {
            assert.equal(directoryPath(directory), null, JSON.stringify(directory));
        }
    }
    for (const session of ["", "\ud800"]) {
        assert.equal(directoryPath({ kind: "session", workspace: "a", session }), null);
    }
    for (const path of [
        "/", "/index.html", "/~", "/@/a/", "/~myHome/a/", "https://example.test/~/a",
        "/~/#session1", "/~/a#", "/~/./", "/~/a/..", "/~/a/%2E", "/~/a%2F..%2fb",
        "/~/%/", "/~/%GG", "/~/%c0%af", "/~/%ED%A0%80", "/~/a#%GG",
    ]) {
        assert.equal(parseDirectory(path), null, path);
    }
});

test("{§web-workspace-creation} {§web-session-creation} {§web-workspace-settings} sequential workspaceX/sessionX allocation and settingsPath/parseSettingsSection preserve representable names", () => {
    assert.equal(DEFAULT_SESSION_NAME, "session1");
    assert.equal(nextSequentialName("workspace", []), "workspace1");
    assert.equal(nextSequentialName("workspace", ["workspace1", "workspace3"]), "workspace4");
    assert.equal(nextSequentialName("session", ["session1", "session2", "session0", "session01", "session-1", "custom"]), "session3");

    assert.equal(searchPath(), "/search");
    assert.equal(searchPath({ workspace: "work", session: "s1" }), "/search?workspace=work&session=s1");
    assert.equal(settingsPath("workspaces", { workspace: "workspace1" }), "/settings/workspaces?workspace=workspace1");
    assert.equal(settingsPath("workspaces", { workspace: "~/ptl/project", session: "session1" }), "/settings/workspaces?workspace=%7E%2Fptl%2Fproject&session=session1");
    assert.equal(settingsPath("personas", { workspace: "work", session: "session1" }), "/settings/personas?workspace=work&session=session1");
    assert.equal(settingsPath("models", { workspace: "work", session: "session1", extra: { q: "gpt" } }), "/settings/models?workspace=work&session=session1&q=gpt");
    assert.equal(settingsPath("help", { workspace: "work", session: "session1", extra: { cmd: "model" } }), "/settings/help?workspace=work&session=session1&cmd=model");
    assert.equal(settingsPath("sessions", { workspace: "work", extra: { new: "1" } }), "/settings/sessions?workspace=work&new=1");
    assert.equal(settingsPath("workspaces", { workspace: "../legacy" }), null);
    assert.equal(settingsPath("BadSlug"), null);

    assert.equal(settingsReturnHref({ workspace: "work", session: "s1" }), "/~/work#s1");
    assert.equal(settingsReturnHref({ workspace: "work" }), "/~/work");
    assert.equal(settingsReturnHref({ workspace: "work", chatAllowed: false, filesAllowed: true }), "/files/work");
    assert.equal(settingsReturnHref({ workspace: "work", chatAllowed: false, filesAllowed: false }), "/");
    assert.equal(settingsReturnHref({ from: "search" }), "/search");
    assert.equal(settingsReturnHref({ from: "search", searchAllowed: false }), "/");
    assert.equal(settingsReturnHref({}), "/");

    const allowed = new Set(["service", "workspaces", "sessions", "help", "account"]);
    assert.equal(parseSettingsSection("/settings/service", allowed), "service");
    assert.equal(parseSettingsSection("/settings/service/", allowed), "service");
    assert.equal(parseSettingsSection("/settings/account", allowed), "account");
    assert.equal(parseSettingsSection("/settings/help", allowed), "help");
    assert.equal(parseSettingsSection("/settings/bogus", allowed), null);
    assert.equal(parseSettingsSection("/settings/", allowed), null);
    assert.equal(parseSettingsSection("/settings/service/extra", allowed), null);

    // Containment scope resolution & href projection
    assert.equal(resolveSettingsScope("help", { workspace: "work", session: "s1" }), "service");
    assert.equal(resolveSettingsScope("account", { workspace: "work", session: "s1" }), "service");
    assert.equal(resolveSettingsScope("service", { workspace: "work", session: "s1" }), "service");
    assert.equal(resolveSettingsScope("models", {}), "service");
    assert.equal(resolveSettingsScope("models", { workspace: "work" }), "workspace");
    assert.equal(resolveSettingsScope("models", { workspace: "work", session: "s1" }), "session");
    assert.equal(resolveSettingsScope("personas", {}), "service");
    assert.equal(resolveSettingsScope("personas", { workspace: "work" }), "workspace");
    assert.equal(resolveSettingsScope("personas", { workspace: "work", session: "s1" }), "session");
    assert.equal(resolveSettingsScope("workspaces", { workspace: "work", session: "s1" }), "workspace");
    assert.equal(resolveSettingsScope("actors", { workspace: "work", session: "s1" }), "workspace");
    assert.equal(resolveSettingsScope("schedule", { workspace: "work", session: "s1" }), "workspace");
    assert.equal(resolveSettingsScope("members", { workspace: "work", session: "s1" }), "workspace");
    assert.equal(resolveSettingsScope("sessions", { workspace: "work", session: "s1" }), "session");
    assert.equal(resolveSettingsScope("mcp", {}), "service");
    assert.equal(resolveSettingsScope("mcp", { workspace: "work" }), "workspace");
    assert.equal(resolveSettingsScope("mcp", { workspace: "work", session: "s1" }), "session");
    assert.equal(resolveSettingsScope("skills", {}), "service");
    assert.equal(resolveSettingsScope("skills", { workspace: "work" }), "workspace");
    assert.equal(resolveSettingsScope("skills", { workspace: "work", session: "s1" }), "session");
    assert.equal(resolveSettingsScope("env", {}), "service");
    assert.equal(resolveSettingsScope("env", { workspace: "work" }), "workspace");
    assert.equal(resolveSettingsScope("env", { workspace: "work", session: "s1" }), "session");

    assert.deepEqual(subtabsForScope("service"), ["service", "models", "personas", "skills", "mcp", "env", "help"]);
    assert.deepEqual(subtabsForScope("service", ["account", "billing"]), ["service", "models", "personas", "skills", "mcp", "env", "account", "billing", "help"]);
    assert.deepEqual(subtabsForScope("workspace"), ["workspaces", "actors", "models", "personas", "skills", "mcp", "env", "schedule", "members"]);
    assert.deepEqual(subtabsForScope("session"), ["sessions", "models", "personas", "skills", "mcp", "env"]);

    assert.equal(subtabHref("models", "service", { workspace: "work", session: "s1" }), "/settings/models");
    assert.equal(subtabHref("models", "service", { workspace: "work", session: "s1", extra: { from: "search" } }), "/settings/models?from=search");
    assert.equal(subtabHref("models", "workspace", { workspace: "work", session: "s1" }), "/settings/models?workspace=work");
    assert.equal(subtabHref("models", "workspace", { workspace: "work" }), "/settings/models?workspace=work");
    assert.equal(subtabHref("models", "session", { workspace: "work", session: "s1" }), "/settings/models?workspace=work&session=s1");
    assert.equal(subtabHref("personas", "session", { workspace: "work", session: "s1" }), "/settings/personas?workspace=work&session=s1");
    assert.equal(subtabHref("mcp", "service", { workspace: "work", session: "s1" }), "/settings/mcp");
    assert.equal(subtabHref("mcp", "workspace", { workspace: "work", session: "s1" }), "/settings/mcp?workspace=work");
    assert.equal(subtabHref("mcp", "session", { workspace: "work", session: "s1" }), "/settings/mcp?workspace=work&session=s1");
    assert.equal(subtabHref("skills", "session", { workspace: "work", session: "s1" }), "/settings/skills?workspace=work&session=s1");
    assert.equal(subtabHref("env", "session", { workspace: "work", session: "s1" }), "/settings/env?workspace=work&session=s1");

    assert.equal(scopeTargetHref("service", "mcp", { workspace: "work", session: "s1" }), "/settings/mcp");
    assert.equal(scopeTargetHref("service", "models", { workspace: "work", session: "s1" }), "/settings/models");
    assert.equal(scopeTargetHref("service", "help", { workspace: "work", session: "s1" }), "/settings/help");
    assert.equal(scopeTargetHref("service", "schedule", { workspace: "work", session: "s1" }), "/settings/service");
    assert.equal(scopeTargetHref("service", "actors", { workspace: "work", session: "s1" }), "/settings/service");
    assert.equal(scopeTargetHref("workspace", "actors", { workspace: "work", session: "s1" }), "/settings/actors?workspace=work");
    assert.equal(scopeTargetHref("session", "actors", { workspace: "work", session: "s1" }), "/settings/sessions?workspace=work&session=s1");
    assert.equal(scopeTargetHref("workspace", "mcp", { workspace: "work", session: "s1" }), "/settings/mcp?workspace=work");
    assert.equal(scopeTargetHref("workspace", "models", { workspace: "work", session: "s1" }), "/settings/models?workspace=work");
    assert.equal(scopeTargetHref("workspace", "personas", { workspace: "work", session: "s1" }), "/settings/personas?workspace=work");
    assert.equal(scopeTargetHref("workspace", "sessions", { workspace: "work", session: "s1" }), "/settings/workspaces?workspace=work");
    // {§web-workspace-settings} Downward workspace travel lands on Workspace (`workspaces`) when the current section has no workspace contract, and preserves workspace-capable sections.
    for (const unconstrained of ["service", "sessions", "help"]) {
        assert.equal(scopeTargetHref("workspace", unconstrained, { workspace: "work" }), `/settings/workspaces?workspace=work`, unconstrained);
    }
    assert.equal(scopeTargetHref("workspace", "models", { workspace: "work", session: "s1" }), "/settings/models?workspace=work");
    assert.equal(scopeTargetHref("workspace", "members", { workspace: "work" }), "/settings/members?workspace=work");
    assert.equal(scopeTargetHref("session", "mcp", { workspace: "work", session: "s1" }), "/settings/mcp?workspace=work&session=s1");
    assert.equal(scopeTargetHref("session", "skills", { workspace: "work", session: "s1" }), "/settings/skills?workspace=work&session=s1");
    assert.equal(scopeTargetHref("session", "schedule", { workspace: "work", session: "s1" }), "/settings/sessions?workspace=work&session=s1");
    assert.equal(scopeTargetHref("session", "models", { workspace: "work", session: "s1" }), "/settings/models?workspace=work&session=s1");
    assert.equal(scopeTargetHref("session", "personas", { workspace: "work", session: "s1" }), "/settings/personas?workspace=work&session=s1");
    assert.equal(scopeTargetHref("session", "env", { workspace: "work", session: "s1" }), "/settings/env?workspace=work&session=s1");

    const fromSession = projectScopeBarState("sessions", "session", {
        workspace: "work",
        session: "s1",
    });
    assert.equal(fromSession.workspaceHref, "/settings/workspaces?workspace=work");
});

test("{§web-directory-addresses} native links round-trip through production, loopback dev and preview fixtures", { timeout: 90_000 }, async (t) => {
    const source = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
    const compiled = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
    const browserCases = [
        directories[0],
        ...["~/ptl/project", "a%40b", "%2E%2E", "分析/🐹", "a/index.html/", '<a href="x">&</a>'].flatMap((name) =>
            directories.filter(([entry]) => "workspace" in entry && entry.workspace === name)),
    ];
    // Test documents only: no workspace enumeration, authentication or product route is simulated.
    const render = (template, directory) => template.replace("</main>", `<pre id="address" data-text="address">${
        JSON.stringify(directory).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    }</pre><ul>${browserCases.map(([entry], index) => `<li><a href="${directoryPath(entry)}" data-i18n="case-${index}">Case ${index}</a></li>`).join("")}</ul>
        <a href="?query=%2F%40#user_2" data-i18n="query">Query and fragment</a></main>`);
    const respond = (res, html) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
    };
    let assets;
    await createModule().start(/** @type {any} */ ({ registerHttpRoute(_prefix, handler) { assets = handler; } }));
    const production = createHttpServer((req, res) => {
        const directory = parseDirectory(req.url);
        if (directory) respond(res, render(compiled, directory));
        else assets(req, res);
    });
    t.after(() => new Promise((resolve, reject) => {
        production.close((error) => error ? reject(error) : resolve());
        production.closeAllConnections();
    }));
    production.listen(0, "127.0.0.1");
    await once(production, "listening");

    const development = await createDevServer({
        port: 0,
        middleware: (req, res, { transformHtml }) => {
            const directory = parseDirectory(req.url ?? "/");
            if (!directory) return false;
            respond(res, transformHtml(render(source, directory)));
            return true;
        },
    });
    t.after(() => development.close());
    const built = await createPreviewServer({
        port: 0,
        middleware: (req, res) => {
            const directory = parseDirectory(req.url ?? "/");
            if (!directory) return false;
            respond(res, render(compiled, directory));
            return true;
        },
    });
    t.after(() => built.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());

    for (const server of [production, development.httpServer, built.httpServer]) {
        const address = /** @type {import("node:net").AddressInfo} */ (server.address());
        const base = `http://127.0.0.1:${address.port}`;
        const context = await browser.newContext();
        const checkBrowser = browserDiagnostics(context);
        try {
            const page = await context.newPage();
            const navigations = [];
            page.on("request", (request) => { if (request.isNavigationRequest()) navigations.push(request.url()); });
            await page.goto(`${base}/~/`);
            for (const [index, [directory, path]] of browserCases.entries()) {
                const previousPathname = new URL(page.url()).pathname;
                const expectedUrl = new URL(base + path);
                if (previousPathname !== expectedUrl.pathname) {
                    await page.evaluate(() => import(/** @type {HTMLScriptElement} */ (document.querySelector('script[type="module"]')).src));
                }
                const before = navigations.length;
                await page.getByRole("link", { name: `Case ${index}`, exact: true }).click();
                assert.equal(page.url(), base + path);
                if (previousPathname === expectedUrl.pathname && expectedUrl.hash !== "") {
                    assert.equal(navigations.length, before, "same-workspace #session transition stays in-document");
                } else {
                    assert.equal(navigations.length, before + 1, "changing workspace path issues a real document request");
                }
                const serverSeen = directory.kind === "session"
                    ? { kind: "workspace", workspace: directory.workspace }
                    : directory;
                assert.deepEqual(JSON.parse(await page.locator("#address").innerText()), serverSeen);
                assert.deepEqual(parseDirectory(expectedUrl.pathname + expectedUrl.search + expectedUrl.hash), directory);
            }
            const [directory, path] = browserCases.at(-1);
            const serverSeen = directory.kind === "session"
                ? { kind: "workspace", workspace: directory.workspace }
                : directory;
            await page.reload();
            assert.equal(page.url(), base + path);
            assert.deepEqual(JSON.parse(await page.locator("#address").innerText()), serverSeen);
            const wsOnlyPath = path.split("#", 1)[0];
            await page.getByRole("link", { name: "Query and fragment", exact: true }).click();
            assert.equal(page.url(), `${base}${wsOnlyPath}?query=%2F%40#user_2`);
            assert.deepEqual(JSON.parse(await page.locator("#address").innerText()), serverSeen);
            await page.goBack();
            assert.equal(page.url(), base + path);
            await page.goForward();
            assert.equal(page.url(), `${base}${wsOnlyPath}?query=%2F%40#user_2`);
            checkBrowser();
        } finally {
            await context.close();
        }
    }
});
