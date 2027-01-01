import assert from "node:assert/strict";
import { test } from "node:test";
import accessHeaders from "../web/access-headers.js";
import {
    acpOrigin,
    acpUrl,
    appName,
    authLoginUrl,
    authLogoutMethod,
    authLogoutUrl,
    canAccessServiceSettings,
    canManageWorkspaceMembers,
    daemonPolicy,
    daemonSurfaces,
    formatPageTitle,
    hasAnyChatPolicy,
    hasAnySearchPolicy,
    hasGlobalAcp,
    isFilesOnlyPolicy,
    isModuleDocument,
    mermaidUrl,
    notificationsUrl,
    oauthClientId,
    onDaemonPolicy,
    onDaemonSurfaces,
    onServiceVersion,
    overviewExcerptCharsLimit,
    overviewSessionsLimit,
    parseDaemonPolicy,
    parseDaemonSurfaces,
    policyFilesCeiling,
    recordDaemonPolicy,
    recordDaemonSurfaces,
    recordServiceVersion,
    resolveSurfaceHref,
    resolveWorkspaceAcp,
    resolveWorkspaceChatAccess,
    resolveWorkspaceFileAccess,
    resolveWorkspaceScheduleAccess,
    resolveWorkspaceSessionAccess,
    resolveWorkspaceSettingsHref,
    serviceVersion,
    webVersion,
} from "../web/endpoints.js";
import {
    ASSUME_SCOPE_KEY,
    HEADER_ASSUME_SCOPE,
    applyUrlViewPreview,
    buildRolePreviewChoices,
    clearAssumedScope,
    formatWorkspaceScopeQualifier,
    isSymbolicScopeQualifier,
    parseViewRoleParam,
    readAssumedScope,
    setAssumedScope,
} from "../web/role-preview.js";
import {
    OIDC_GRANT_KEY,
    OIDC_PKCE_KEY,
    buildBffLoginUrl,
    canSignOut,
    clearOidcState,
    completeOidcCallback,
    computePkceChallenge,
    ensureValidAccessToken,
    hasActiveOidcGrant,
    normalizeReturnTo,
    onOidcGrantChange,
    readOidcGrant,
    recoverFromUnauthorized,
    refreshOidcGrant,
    selectOidcBearerToken,
    signOut,
    buildWebSocketProtocols,
    withAssumeScopeQuery,
    writeOidcGrant,
} from "../web/oidc.js";
import { matchSnippet, orderByReply, truncateSingleLine } from "../web/session-selection.js";
import { downloadAuthenticatedBlob } from "../web/share-download.js";

function createMemoryStorage() {
    /** @type {Map<string, string>} */
    const entries = new Map();
    return /** @type {Storage} */ ({
        get length() { return entries.size; },
        clear() { entries.clear(); },
        getItem(key) { return entries.get(String(key)) ?? null; },
        key(index) { return [...entries.keys()][index] ?? null; },
        removeItem(key) { entries.delete(String(key)); },
        setItem(key, value) { entries.set(String(key), String(value)); },
    });
}

/**
 * @param {import("node:test").TestContext} t
 * @param {{
 *   origin?: string,
 *   pathname?: string,
 *   search?: string,
 *   hash?: string,
 *   dataset?: Record<string, string>,
 * }} [options]
 */
function installBrowserEnv(t, {
    origin = "http://127.0.0.1:4100",
    pathname = "/",
    search = "",
    hash = "",
    dataset = {},
} = {}) {
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    /** @type {string[]} */
    const assigned = [];
    /** @type {string[]} */
    const replaced = [];
    let reloaded = 0;

    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
    const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const prevSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

    const attrs = new Map(Object.entries(dataset).map(([k, v]) => [
        `data-${k.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`)}`,
        v,
    ]));

    Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
            documentElement: {
                dataset: { ...dataset },
                hasAttribute(name) { return attrs.has(name); },
                getAttribute(name) { return attrs.get(name) ?? null; },
            },
        },
    });
    Object.defineProperty(globalThis, "location", {
        configurable: true,
        writable: true,
        value: {
            origin,
            pathname,
            search,
            hash,
            href: `${origin}${pathname}${search}${hash}`,
            assign(url) { assigned.push(String(url)); },
            replace(url) { replaced.push(String(url)); },
            reload() { reloaded += 1; },
        },
    });
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: localStorage,
    });
    Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        writable: true,
        value: sessionStorage,
    });

    t.after(() => {
        for (const [key, desc] of /** @type {const} */ ([
            ["document", prevDoc],
            ["location", prevLoc],
            ["localStorage", prevLocal],
            ["sessionStorage", prevSession],
        ])) {
            if (desc) Object.defineProperty(globalThis, key, desc);
            else Reflect.deleteProperty(globalThis, key);
        }
    });

    return { localStorage, sessionStorage, assigned, replaced, getReloaded: () => reloaded };
}

test("{§web-configuration} {§web-workspace-settings} endpoints resolve data-acp-url, notificationsUrl, mermaidUrl, limits, versions, and daemon policy", (t) => {
    installBrowserEnv(t, {
        origin: "http://127.0.0.1:4100",
        dataset: {
            acpUrl: "https://acp.example:8443/acp",
            appName: "Acme Bot",
            overviewSessions: "75",
            overviewExcerptChars: "120",
            webVersion: "4.0.0",
        },
    });
    assert.equal(isModuleDocument(), true);
    assert.equal(acpUrl(), "https://acp.example:8443/acp");
    assert.equal(acpOrigin(), "https://acp.example:8443");
    assert.equal(notificationsUrl(), "https://acp.example:8443/notifications");
    assert.equal(notificationsUrl("/42"), "https://acp.example:8443/notifications/42");
    assert.equal(mermaidUrl(), "http://127.0.0.1:4100/render/mermaid");
    assert.equal(appName(), "Acme Bot");
    assert.equal(formatPageTitle("Search"), "Search — Acme Bot");
    assert.equal(overviewSessionsLimit(), 75);
    assert.equal(overviewExcerptCharsLimit(), 120);
    assert.equal(webVersion(), "4.0.0");

    /** @type {string[]} */
    const observed = [];
    const unsubscribe = onServiceVersion((v) => observed.push(v));
    recordServiceVersion("9.1.0");
    assert.equal(serviceVersion(), "9.1.0");
    assert.equal(observed.at(-1), "9.1.0");
    unsubscribe();

    assert.equal(parseDaemonPolicy(null), null);
    assert.equal(parseDaemonPolicy({}), null);
    assert.deepEqual(
        parseDaemonPolicy({
            projectRoot: "confined",
            families: ["env", "mcp", "mcp", 42],
            mcp: { workspaceTransports: ["streamable-http", "bogus"], publicOnly: true },
            skills: { workspaceSources: ["mcp", "local", "bad"], publicOnly: false },
        }),
        {
            projectRoot: "confined",
            families: ["env", "mcp"],
            mcp: { workspaceTransports: ["streamable-http"], publicOnly: true },
            skills: { workspaceSources: ["mcp", "local"], publicOnly: false },
        },
    );
    assert.deepEqual(
        parseDaemonPolicy({
            projectRoot: "confined",
            providers: { publicOnly: true, httpsOnly: true, hosts: ["llm.acme.example", " *.acme.example ", "", "llm.acme.example", 99] },
            mcp: { workspaceTransports: ["streamable-http"], publicOnly: false, httpsOnly: true, hosts: ["mcp.acme.example"] },
            skills: { workspaceSources: ["git"], publicOnly: false, httpsOnly: true, hosts: [] },
        }),
        {
            projectRoot: "confined",
            providers: { publicOnly: true, httpsOnly: true, hosts: ["llm.acme.example", "*.acme.example"] },
            mcp: { workspaceTransports: ["streamable-http"], publicOnly: false, httpsOnly: true, hosts: ["mcp.acme.example"] },
            skills: { workspaceSources: ["git"], publicOnly: false, httpsOnly: true, hosts: [] },
        },
    );
    assert.deepEqual(
        parseDaemonPolicy({
            providers: { publicOnly: false, httpsOnly: true, hosts: null },
            mcp: { workspaceTransports: ["stdio"], publicOnly: false, hosts: null },
            skills: { workspaceSources: ["local"], publicOnly: false, hosts: null },
        }),
        {
            providers: { publicOnly: false, httpsOnly: true },
            mcp: { workspaceTransports: ["stdio"], publicOnly: false },
            skills: { workspaceSources: ["local"], publicOnly: false },
        },
    );
    /** @type {import("../web/endpoints.js").DaemonPolicy[]} */
    const policies = [];
    const unsubPolicy = onDaemonPolicy((p) => policies.push(p));
    recordDaemonPolicy({ projectRoot: "none", families: ["env", "personas"] });
    recordDaemonPolicy({ projectRoot: "none", families: ["env", "personas"] });
    assert.deepEqual(daemonPolicy(), { projectRoot: "none", families: ["env", "personas"] });
    assert.equal(policies.length, 1, "identical policy handshakes deduplicate listener delivery");
    unsubPolicy();

    // {§web-configuration} {§web-workspace-files} Optional capabilities parsing and workspace file access intersection.
    const filesOnlyRwPolicy = parseDaemonPolicy({
        projectRoot: "confined",
        capabilities: { acp: false, files: "write" },
        families: [],
        familyScopes: {},
    });
    assert.deepEqual(filesOnlyRwPolicy, {
        projectRoot: "confined",
        capabilities: { acp: false, files: "write" },
        families: [],
    });
    assert.equal(isFilesOnlyPolicy(filesOnlyRwPolicy), true);
    assert.equal(policyFilesCeiling(filesOnlyRwPolicy), "write");
    assert.equal(resolveWorkspaceFileAccess({ capabilities: ["files:read", "files:write"] }, filesOnlyRwPolicy), "write");
    assert.equal(resolveWorkspaceFileAccess({ capabilities: ["files:read"] }, filesOnlyRwPolicy), "read");
    assert.equal(resolveWorkspaceFileAccess({ capabilities: [] }, filesOnlyRwPolicy), "none");

    const filesOnlyRoPolicy = parseDaemonPolicy({
        projectRoot: "confined",
        capabilities: { acp: false, files: "read" },
        families: [],
    });
    assert.equal(policyFilesCeiling(filesOnlyRoPolicy), "read");
    assert.equal(resolveWorkspaceFileAccess({ capabilities: ["files:read", "files:write"] }, filesOnlyRoPolicy), "read");
    assert.equal(resolveWorkspaceFileAccess({}, filesOnlyRoPolicy), "read");

    const filesNonePolicy = parseDaemonPolicy({
        projectRoot: "none",
        capabilities: { acp: false, files: "none" },
        families: [],
    });
    assert.equal(resolveWorkspaceFileAccess({ capabilities: ["files:read", "files:write"] }, filesNonePolicy), "none");

    const fullAuthPolicy = parseDaemonPolicy({ projectRoot: "unrestricted", families: ["members", "env"] });
    assert.equal(isFilesOnlyPolicy(fullAuthPolicy), false);
    assert.equal(policyFilesCeiling(fullAuthPolicy), null);
    assert.equal(resolveWorkspaceFileAccess({}, fullAuthPolicy), "write");
    assert.equal(resolveWorkspaceFileAccess(null, null), "write");

    // Multi-role capability projection across acp:<ws>, session:<ws>, actor:<ws>, schedule:*:<ws>, and files:*:<ws>.
    const sessionPolicy = parseDaemonPolicy({
        projectRoot: "confined",
        capabilities: { acp: false, session: true, actor: true, schedule: "read", files: "read" },
        families: ["env", "personas", "schedule"],
        familyScopes: { env: ["session"], personas: ["session"], schedule: ["workspace"] },
    });
    assert.equal(hasGlobalAcp(sessionPolicy), false);
    assert.equal(canAccessServiceSettings(sessionPolicy), false);
    assert.equal(hasAnyChatPolicy(sessionPolicy), true);
    assert.equal(hasAnySearchPolicy(sessionPolicy), true);
    assert.equal(isFilesOnlyPolicy(sessionPolicy), false);

    const wsAdmin = { name: "ws-admin", capabilities: /** @type {const} */ (["acp", "session", "actor", "schedule:read", "schedule:write", "files:read", "files:write"]) };
    const wsSession = { name: "ws-sess", capabilities: /** @type {const} */ (["session", "actor", "files:read"]) };
    const wsActor = { name: "ws-actor", capabilities: /** @type {const} */ (["actor"]) };
    const wsSchedRo = { name: "ws-sched", capabilities: /** @type {const} */ (["schedule:read"]) };
    const wsFilesOnly = { name: "ws-files", capabilities: /** @type {const} */ (["files:read"]) };

    assert.equal(resolveWorkspaceAcp(wsAdmin, sessionPolicy), true);
    assert.equal(canManageWorkspaceMembers(wsAdmin, sessionPolicy), false, "families filter without members blocks members management");
    assert.equal(canManageWorkspaceMembers(wsAdmin, fullAuthPolicy), true);
    assert.equal(resolveWorkspaceSettingsHref(wsAdmin, "s1", sessionPolicy), "/settings/workspaces?workspace=ws-admin&session=s1");
    assert.equal(resolveWorkspaceAcp(wsSession, sessionPolicy), false);
    assert.equal(resolveWorkspaceSessionAccess(wsSession, sessionPolicy), true);
    assert.equal(resolveWorkspaceChatAccess(wsSession, sessionPolicy), true);
    assert.equal(resolveWorkspaceSettingsHref(wsSession, "s1", sessionPolicy), "/settings/sessions?workspace=ws-sess&session=s1");
    assert.equal(resolveWorkspaceSessionAccess(wsActor, sessionPolicy), false);
    assert.equal(resolveWorkspaceChatAccess(wsActor, sessionPolicy), true);
    assert.equal(resolveWorkspaceSettingsHref(wsActor, "s1", sessionPolicy), null);
    assert.equal(resolveWorkspaceScheduleAccess(wsSchedRo, sessionPolicy), "read");
    assert.equal(resolveWorkspaceSettingsHref(wsSchedRo, null, sessionPolicy), "/settings/schedule?workspace=ws-sched");
    assert.equal(resolveWorkspaceChatAccess(wsFilesOnly, sessionPolicy), false);
    assert.equal(resolveWorkspaceSettingsHref(wsFilesOnly, null, sessionPolicy), null);
});

test("{§web-configuration} {§web-page-shell} {§web-oidc} View-as monotonic request attenuation formats safe scope tokens, attaches Plurnk-Assume-Scope and assume_scope, and clears on sign-out", async (t) => {
    const env = installBrowserEnv(t, { dataset: { acpUrl: "/acp" } });
    assert.equal(isSymbolicScopeQualifier("alpha"), true);
    assert.equal(isSymbolicScopeQualifier("team/alpha"), true);
    assert.equal(isSymbolicScopeQualifier("bad:colon"), false);
    assert.equal(isSymbolicScopeQualifier("has space"), false);
    assert.equal(isSymbolicScopeQualifier("../escape"), false);
    assert.equal(formatWorkspaceScopeQualifier("alpha", 7), "alpha");
    assert.equal(formatWorkspaceScopeQualifier("review:ws", 7), "7");

    const rootedChoices = buildRolePreviewChoices({ workspaceName: "alpha", workspaceId: 7, hasProjectRoot: true });
    assert.deepEqual(
        rootedChoices.map((c) => [c.role, c.scope, c.landing]),
        [
            ["workspace-admin", "acp:alpha", "chat"],
            ["session-user", "session:alpha files:read:alpha", "chat"],
            ["files-write", "files:write:alpha", "files"],
            ["files-read", "files:read:alpha", "files"],
        ],
    );
    const folderlessChoices = buildRolePreviewChoices({ workspaceName: "review ws", workspaceId: 9, hasProjectRoot: false });
    assert.deepEqual(
        folderlessChoices.map((c) => [c.role, c.scope, c.landing]),
        [
            ["workspace-admin", "acp:9", "chat"],
            ["session-user", "session:9", "chat"],
        ],
    );

    assert.equal(parseViewRoleParam("read"), "files-read");
    assert.equal(parseViewRoleParam("WRITE"), "files-write");
    assert.equal(parseViewRoleParam("session"), "session-user");
    assert.equal(parseViewRoleParam("admin"), "workspace-admin");
    assert.equal(parseViewRoleParam("off"), "off");
    assert.equal(parseViewRoleParam("bogus"), null);

    let replacedUrl = "";
    const fakeHist = { replaceState(_d, _u, url) { replacedUrl = url; } };
    assert.equal(
        applyUrlViewPreview({ pathname: "/~/alpha", search: "?view=read", hash: "#session1" }, fakeHist),
        "/files/alpha",
    );
    assert.equal(readAssumedScope()?.scope, "files:read:alpha");
    assert.equal(
        applyUrlViewPreview({ pathname: "/files/alpha", search: "?file=docs%2Fnotes.md&view=write", hash: "" }, fakeHist),
        null,
    );
    assert.equal(replacedUrl, "/files/alpha?file=docs%2Fnotes.md");
    assert.equal(readAssumedScope()?.scope, "files:write:alpha");
    assert.equal(
        applyUrlViewPreview({ pathname: "/~/alpha", search: "?view=session", hash: "#session1" }, fakeHist),
        null,
    );
    assert.equal(replacedUrl, "/~/alpha", "entering ?view=session strips admin session fragment");
    assert.equal(readAssumedScope()?.scope, "session:alpha files:read:alpha");
    assert.equal(
        applyUrlViewPreview({ pathname: "/files/alpha", search: "?view=off", hash: "" }, fakeHist),
        null,
    );
    assert.equal(replacedUrl, "/files/alpha");
    assert.equal(readAssumedScope(), null);

    setAssumedScope({
        role: "files-read",
        label: "File reader (files:read)",
        scope: "files:read:alpha",
        workspaceName: "alpha",
        workspaceId: 7,
    });
    assert.equal(readAssumedScope()?.scope, "files:read:alpha");
    assert.deepEqual(await accessHeaders(), { [HEADER_ASSUME_SCOPE]: "files:read:alpha" });
    assert.equal(
        withAssumeScopeQuery("ws://127.0.0.1:4100/acp"),
        "ws://127.0.0.1:4100/acp?assume_scope=files%3Aread%3Aalpha",
    );
    assert.equal(
        withAssumeScopeQuery("ws://127.0.0.1:4100/acp/7/files/live?path=notes.md"),
        "ws://127.0.0.1:4100/acp/7/files/live?path=notes.md&assume_scope=files%3Aread%3Aalpha",
    );
    assert.deepEqual(
        buildWebSocketProtocols(["plurnk-live"], "jwt-tok"),
        ["plurnk-live", "bearer.jwt-tok"],
    );
    assert.ok(env.sessionStorage.getItem(ASSUME_SCOPE_KEY));

    clearOidcState();
    assert.equal(readAssumedScope(), null, "clearOidcState clears tab-ephemeral Plurnk-Assume-Scope");
    clearAssumedScope();
});

test("{§web-oidc} loopback unauthenticated fast path returns empty accessHeaders with zero network preflight", async (t) => {
    installBrowserEnv(t, { dataset: { acpUrl: "/acp" } });
    let fetchCalls = 0;
    t.mock.method(globalThis, "fetch", async () => {
        fetchCalls += 1;
        throw new Error("unexpected network preflight on unauthenticated fast path");
    });
    assert.equal(hasActiveOidcGrant(), false);
    assert.equal(await ensureValidAccessToken(), null);
    assert.deepEqual(await accessHeaders(), {});
    assert.equal(withAssumeScopeQuery("ws://127.0.0.1:4100/acp"), "ws://127.0.0.1:4100/acp");
    assert.deepEqual(buildWebSocketProtocols(["acp"], null), ["acp"]);
    assert.equal(fetchCalls, 0);
});

test("{§web-oidc} PKCE S256 challenge, protected-resource discovery, callback code exchange, token selection, refresh, and signOut", async (t) => {
    // RFC 7636 Appendix B S256 test vector
    assert.equal(
        await computePkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    assert.equal(normalizeReturnTo("/~/work#session1"), "/~/work#session1");
    assert.equal(normalizeReturnTo("https://evil.example/phish"), "/");
    assert.equal(normalizeReturnTo("//evil.example/phish"), "/");
    assert.equal(normalizeReturnTo("/auth/callback?code=1"), "/");

    // Token selection prefers 3-part JWT access_token, falls back to id_token when access_token is opaque
    assert.equal(
        selectOidcBearerToken({ access_token: "hdr.payload.sig", id_token: "id.payload.sig" }),
        "hdr.payload.sig",
    );
    assert.equal(
        selectOidcBearerToken({ access_token: "opaque-token", id_token: "id.payload.sig" }),
        "id.payload.sig",
    );
    assert.equal(
        selectOidcBearerToken({ access_token: "opaque-only" }),
        "opaque-only",
    );

    const env = installBrowserEnv(t, {
        origin: "http://127.0.0.1:4100",
        pathname: "/~/alpha",
        hash: "#session1",
        dataset: { acpUrl: "http://127.0.0.1:4200/acp", oauthClientId: "web-pkce-client" },
    });

    /** @type {string[]} */
    const seenUrls = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        if (url === "http://127.0.0.1:4200/.well-known/oauth-protected-resource") {
            return Response.json({
                authorization_servers: ["http://127.0.0.1:4300"],
                scopes_supported: ["openid", "profile"],
            });
        }
        if (url === "http://127.0.0.1:4300/.well-known/openid-configuration") {
            return new Response("Not found", { status: 404 });
        }
        if (url === "http://127.0.0.1:4300/.well-known/oauth-authorization-server") {
            return Response.json({
                issuer: "http://127.0.0.1:4300",
                authorization_endpoint: "http://127.0.0.1:4300/authorize",
                token_endpoint: "http://127.0.0.1:4300/token",
            });
        }
        if (url === "http://127.0.0.1:4300/token") {
            const params = new URLSearchParams(String(init?.body ?? ""));
            const grantType = params.get("grant_type");
            if (grantType === "authorization_code") {
                assert.equal(params.get("client_id"), "web-pkce-client");
                assert.equal(params.get("code"), "auth-code-123");
                assert.equal(params.get("redirect_uri"), "http://127.0.0.1:4100/auth/callback");
                assert.ok((params.get("code_verifier") ?? "").length >= 40);
                return Response.json({
                    access_token: "header.initial-jwt.sig",
                    refresh_token: "refresh-1",
                    expires_in: 300,
                    token_type: "Bearer",
                });
            }
            if (grantType === "refresh_token") {
                assert.equal(params.get("refresh_token"), "refresh-1");
                return Response.json({
                    access_token: "header.refreshed-jwt.sig",
                    refresh_token: "refresh-2",
                    expires_in: 300,
                    token_type: "Bearer",
                });
            }
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
    });

    // 1. 401 triggers protected-resource + AS metadata discovery (with oauth-authorization-server fallback) and stores PKCE state in sessionStorage
    const recovery = await recoverFromUnauthorized({ redirectOnDiscovery: true });
    assert.equal(recovery.status, "redirecting");
    assert.equal(env.assigned.length, 1);
    const authUrl = new URL(env.assigned[0]);
    assert.equal(authUrl.origin + authUrl.pathname, "http://127.0.0.1:4300/authorize");
    assert.equal(authUrl.searchParams.get("response_type"), "code");
    assert.equal(authUrl.searchParams.get("client_id"), "web-pkce-client");
    assert.equal(authUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:4100/auth/callback");
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("scope"), "openid profile");
    const state = authUrl.searchParams.get("state") ?? "";
    assert.ok(state.length > 10);

    const savedPkce = JSON.parse(env.sessionStorage.getItem(OIDC_PKCE_KEY) ?? "null");
    assert.equal(savedPkce.state, state);
    assert.equal(savedPkce.returnTo, "/~/alpha#session1");
    assert.equal(await computePkceChallenge(savedPkce.verifier), authUrl.searchParams.get("code_challenge"));

    // 2. Callback removes plurnk_oidc_pkce immediately, exchanges code + verifier, saves plurnk_oidc_grant in localStorage, and location.replace(returnTo)
    globalThis.location.pathname = "/auth/callback";
    globalThis.location.search = `?code=auth-code-123&state=${encodeURIComponent(state)}`;
    globalThis.location.hash = "";
    const callbackOutcome = await completeOidcCallback();
    assert.deepEqual(callbackOutcome, { ok: true, returnTo: "/~/alpha#session1" });
    assert.equal(env.sessionStorage.getItem(OIDC_PKCE_KEY), null, "callback consumes PKCE transaction immediately");
    assert.deepEqual(env.replaced, ["/~/alpha#session1"]);
    assert.equal(hasActiveOidcGrant(), true);
    assert.deepEqual(await accessHeaders(), { Authorization: "Bearer header.initial-jwt.sig" });
    assert.deepEqual(
        buildWebSocketProtocols(["acp"], "header.initial-jwt.sig"),
        ["acp", "bearer.header.initial-jwt.sig"],
    );

    // 3. Proactive / single-flight refresh rotates grant in localStorage
    const grant = readOidcGrant();
    assert.ok(grant);
    writeOidcGrant({ ...grant, expiresAt: Date.now() + 1_000 });
    const [r1, r2] = await Promise.all([refreshOidcGrant(), refreshOidcGrant()]);
    assert.equal(r1?.accessToken, "header.refreshed-jwt.sig");
    assert.equal(r2?.accessToken, "header.refreshed-jwt.sig");
    assert.equal(seenUrls.filter((u) => u.endsWith("/token")).length, 2, "concurrent refreshes share a single token request");
    assert.deepEqual(await accessHeaders(), { Authorization: "Bearer header.refreshed-jwt.sig" });

    // 4. Mismatched callback state is rejected cleanly without touching localStorage grant or reflecting spoofed error_description
    clearOidcState();
    env.sessionStorage.setItem(OIDC_PKCE_KEY, JSON.stringify({ ...savedPkce, state: "expected-state" }));
    globalThis.location.search = "?error=access_denied&error_description=Spoofed+attacker+text&state=wrong-state";
    const spoofedError = await completeOidcCallback();
    assert.equal(spoofedError.ok, false);
    assert.match(spoofedError.message, /Sign-in state did not match/u);
    assert.equal(env.sessionStorage.getItem(OIDC_PKCE_KEY), null);
    assert.equal(env.localStorage.getItem(OIDC_GRANT_KEY), null);

    // State-verified IdP error surfaces error_description cleanly
    env.sessionStorage.setItem(OIDC_PKCE_KEY, JSON.stringify({ ...savedPkce, state: "expected-state" }));
    globalThis.location.search = "?error=access_denied&error_description=User+cancelled+consent&state=expected-state";
    const verifiedError = await completeOidcCallback();
    assert.deepEqual(verifiedError, { ok: false, message: "User cancelled consent" });

    // Discovery rejects mismatched meta.issuer, javascript: endpoints, and cross-origin redirect_uri
    assert.deepEqual(await recoverFromUnauthorized({
        redirectOnDiscovery: true,
        fetchImpl: async (url) => String(url).endsWith("/oauth-protected-resource")
            ? Response.json({ authorization_servers: ["http://127.0.0.1:4300"] })
            : Response.json({
                issuer: "https://spoofed.example",
                authorization_endpoint: "http://127.0.0.1:4300/authorize",
                token_endpoint: "http://127.0.0.1:4300/token",
            }),
    }), { status: "unavailable" });
    assert.deepEqual(await recoverFromUnauthorized({
        redirectOnDiscovery: true,
        fetchImpl: async (url) => String(url).endsWith("/oauth-protected-resource")
            ? Response.json({ authorization_servers: ["http://127.0.0.1:4300"] })
            : Response.json({
                issuer: "http://127.0.0.1:4300",
                authorization_endpoint: "javascript:alert(1)",
                token_endpoint: "http://127.0.0.1:4300/token",
            }),
    }), { status: "unavailable" });

    // 5. signOut clears grant + PKCE state and navigates to "/"
    writeOidcGrant({
        acpOrigin: "http://127.0.0.1:4200",
        issuer: "http://127.0.0.1:4300",
        clientId: "web-pkce-client",
        tokenEndpoint: "http://127.0.0.1:4300/token",
        accessToken: "header.refreshed-jwt.sig",
    });
    const beforeSignOutAssigned = env.assigned.length;
    signOut();
    assert.equal(hasActiveOidcGrant(), false);
    assert.equal(env.localStorage.getItem(OIDC_GRANT_KEY), null);
    assert.equal(env.assigned.length, beforeSignOutAssigned + 1);
    assert.equal(env.assigned.at(-1), "/");
});

test("{§web-bff-auth} BFF login URLs, {returnTo} substitution, 401 redirect without OIDC discovery, and POST/GET signOut", async (t) => {
    assert.equal(buildBffLoginUrl("/auth/login", "/~/alpha#session1"), "/auth/login?returnTo=%2F%7E%2Falpha%23session1");
    assert.equal(
        buildBffLoginUrl("/auth/login?prompt=select_account", "/search?q=test"),
        "/auth/login?prompt=select_account&returnTo=%2Fsearch%3Fq%3Dtest",
    );
    assert.equal(
        buildBffLoginUrl("/oauth2/start?rd={returnTo}", "/~/alpha#session1"),
        "/oauth2/start?rd=%2F~%2Falpha%23session1",
    );
    assert.equal(buildBffLoginUrl("/auth/login", "https://evil.example/phish"), "/auth/login?returnTo=%2F");
    assert.equal(buildBffLoginUrl("/auth/login", "/auth/callback?code=1"), "/auth/login?returnTo=%2F");

    const env = installBrowserEnv(t, {
        origin: "https://app.example",
        pathname: "/~/alpha",
        hash: "#session1",
        dataset: {
            acpUrl: "/acp",
            authLoginUrl: "/oauth2/start?rd={returnTo}",
            authLogoutUrl: "/auth/logout",
            authLogoutMethod: "POST",
        },
    });
    assert.equal(authLoginUrl(), "/oauth2/start?rd={returnTo}");
    assert.equal(authLogoutUrl(), "/auth/logout");
    assert.equal(authLogoutMethod(), "POST");
    assert.equal(hasActiveOidcGrant(), false);
    assert.equal(canSignOut(), true);

    let fetchCalls = 0;
    t.mock.method(globalThis, "fetch", async () => {
        fetchCalls += 1;
        throw new Error("BFF mode must not perform OIDC well-known discovery fetches");
    });

    // Stale browser grant is cleared and 401 with redirectOnDiscovery=false stays signed-out without navigating.
    writeOidcGrant({
        acpOrigin: "https://app.example",
        issuer: "https://idp.example",
        clientId: "plurnk-web",
        tokenEndpoint: "https://idp.example/token",
        accessToken: "stale.jwt.token",
    });
    const passive = await recoverFromUnauthorized({ redirectOnDiscovery: false });
    assert.deepEqual(passive, { status: "signed-out" });
    assert.equal(hasActiveOidcGrant(), false);
    assert.equal(env.assigned.length, 0);
    assert.equal(fetchCalls, 0);

    // 401 with redirectOnDiscovery=true routes straight to the BFF login URL with normalized returnTo.
    const active = await recoverFromUnauthorized({ redirectOnDiscovery: true });
    assert.deepEqual(active, {
        status: "redirecting",
        authorizationUrl: "/oauth2/start?rd=%2F~%2Falpha%23session1",
    });
    assert.deepEqual(env.assigned, ["/oauth2/start?rd=%2F~%2Falpha%23session1"]);
    assert.equal(fetchCalls, 0);

    // POST logout uses submitPost (not location.assign) and clears any OIDC storage.
    /** @type {string[]} */
    const posted = [];
    signOut({ submitPost: (action) => { posted.push(action); } });
    assert.deepEqual(posted, ["/auth/logout"]);
    assert.equal(env.assigned.length, 1);

    // GET logout navigates directly via location.assign.
    globalThis.document.documentElement.dataset.authLogoutMethod = "GET";
    assert.equal(authLogoutMethod(), "GET");
    signOut({ submitPost: () => { throw new Error("GET logout must not POST"); } });
    assert.deepEqual(env.assigned, ["/oauth2/start?rd=%2F~%2Falpha%23session1", "/auth/logout"]);
});

test("{§web-arrival} {§web-search} session selection orders replies newest-first and extracts bounded snippets", () => {
    const ordered = [
        { id: 1, reply: null },
        { id: 2, reply: { id: 10 } },
        { id: 3, reply: { id: 25 } },
        { id: 4, reply: null },
    ].toSorted(orderByReply);
    assert.deepEqual(ordered.map(({ id }) => id), [3, 2, 1, 4]);

    assert.equal(truncateSingleLine("  first   line\nsecond line  ", 12), "first line…");
    assert.equal(matchSnippet("alpha beta gamma delta epsilon zeta", "delta", 18), "…gamma delta epsilo…");
});

test("{§web-page-shell} {§web-oidc} daemon HTTP module surfaces normalize cleanly and refreshOidcGrant adopts rotated grants under Web Locks", async (t) => {
    const env = installBrowserEnv(t, {
        origin: "http://127.0.0.1:4100",
        dataset: { acpUrl: "/acp" },
    });

    assert.deepEqual(parseDaemonSurfaces(null), []);
    assert.deepEqual(
        parseDaemonSurfaces([
            { id: "status", path: "/status/", label: "Status board", glyph: "◉" },
            { id: "status", path: "/duplicate", label: "Duplicate" },
            { id: "INVALID", path: "/bad", label: "Bad" },
            { id: "ext", path: "//evil.example/status", label: "Evil" },
            { id: "ops", path: "/ops", label: "Ops" },
        ]),
        [
            { id: "status", path: "/status/", label: "Status board", glyph: "◉" },
            { id: "ops", path: "/ops", label: "Ops" },
        ],
    );
    assert.equal(resolveSurfaceHref("/status/"), "/status/");
    globalThis.document.documentElement.dataset.acpUrl = "https://acp.example/acp";
    assert.equal(resolveSurfaceHref("/status/"), "https://acp.example/status/");
    globalThis.document.documentElement.dataset.acpUrl = "/acp";

    /** @type {Array<readonly import("../web/endpoints.js").DaemonHttpSurface[]>} */
    const seenSurfaces = [];
    const unsub = onDaemonSurfaces((s) => seenSurfaces.push(s));
    recordDaemonSurfaces([{ id: "status", path: "/status/", label: "Status board", glyph: "◉" }]);
    recordDaemonSurfaces([{ id: "status", path: "/status/", label: "Status board", glyph: "◉" }]);
    assert.equal(seenSurfaces.length, 1);
    assert.equal(daemonSurfaces()[0]?.id, "status");
    recordDaemonSurfaces([]);
    unsub();

    // Simulate a sibling tab rotating `localStorage["plurnk_oidc_grant"]` while this tab waits on `navigator.locks`:
    const staleGrant = {
        acpOrigin: "http://127.0.0.1:4100",
        issuer: "https://idp.example",
        clientId: "plurnk-web",
        tokenEndpoint: "https://idp.example/token",
        accessToken: "hdr.stale.sig",
        refreshToken: "rt-stale",
        expiresAt: Date.now() - 5_000,
    };
    writeOidcGrant(staleGrant);

    let lockAcquired = 0;
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            locks: {
                /**
                 * @template T
                 * @param {string} name
                 * @param {() => Promise<T>} cb
                 */
                async request(name, cb) {
                    assert.equal(name, "plurnk:oauth:refresh:http://127.0.0.1:4100");
                    lockAcquired += 1;
                    // Sibling tab rotated the token just before our lock callback ran:
                    env.localStorage.setItem(OIDC_GRANT_KEY, JSON.stringify({
                        ...staleGrant,
                        accessToken: "hdr.rotated-by-peer.sig",
                        refreshToken: "rt-new",
                        expiresAt: Date.now() + 120_000,
                    }));
                    return await cb();
                },
            },
        },
    });
    t.after(() => {
        if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    });

    let tokenNetworkHits = 0;
    const adopted = await refreshOidcGrant(staleGrant, undefined, async () => {
        tokenNetworkHits += 1;
        return new Response("unexpected", { status: 400 });
    });
    assert.equal(lockAcquired, 1);
    assert.equal(tokenNetworkHits, 0, "tab adopts sibling-rotated grant inside Web Lock with zero duplicate token calls");
    assert.equal(adopted?.accessToken, "hdr.rotated-by-peer.sig");

    // Verify BroadcastChannel notifies sibling surfaces without echoing a second async notification to the sender tab:
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: new EventTarget() });
    const siblingChannel = new BroadcastChannel(OIDC_GRANT_KEY);
    t.after(() => {
        siblingChannel.close();
        if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
        else Reflect.deleteProperty(globalThis, "window");
    });
    let localGrantChanges = 0;
    let siblingMessages = 0;
    const offGrant = onOidcGrantChange(() => { localGrantChanges += 1; });
    t.after(offGrant);
    const siblingDelivered = new Promise((resolve) => {
        siblingChannel.addEventListener("message", () => {
            siblingMessages += 1;
            resolve(undefined);
        }, { once: true });
    });
    clearOidcState();
    await siblingDelivered;
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(siblingMessages, 1, "sibling BroadcastChannel receives grant change");
    assert.equal(localGrantChanges, 1, "sender tab fires onOidcGrantChange once synchronously without BroadcastChannel self-echo");
});

test("{§web-oidc} {§web-configuration} {§web-workspace-files} data-oauth-client-id resolves PKCE client_id without non-RFC 9728 metadata extensions and downloadAuthenticatedBlob attaches Bearer headers with object-URL cleanup (#281)", async (t) => {
    const env = installBrowserEnv(t, {
        origin: "http://127.0.0.1:4100",
        pathname: "/files/alpha",
        dataset: {
            acpUrl: "http://127.0.0.1:4200/acp",
            oauthClientId: "boot-pkce-client",
        },
    });
    assert.equal(oauthClientId(), "boot-pkce-client");

    // 1. Pure RFC 9728 Protected Resource Metadata (omitting client_id) resolves client_id from <html data-oauth-client-id>,
    //    and <html data-oauth-client-id> also overrides any legacy metadata client_id when both are present.
    const discoveryFetch = async (/** @type {RequestInfo | URL} */ input) => {
        const url = String(input);
        if (url === "http://127.0.0.1:4200/.well-known/oauth-protected-resource") {
            return Response.json({
                resource: "http://127.0.0.1:4200",
                authorization_servers: ["http://127.0.0.1:4300"],
                scopes_supported: ["openid", "files:read"],
            });
        }
        if (url === "http://127.0.0.1:4300/.well-known/openid-configuration") {
            return Response.json({
                issuer: "http://127.0.0.1:4300",
                authorization_endpoint: "http://127.0.0.1:4300/authorize",
                token_endpoint: "http://127.0.0.1:4300/token",
            });
        }
        throw new Error(`Unexpected discovery URL: ${url}`);
    };

    const redirected = await recoverFromUnauthorized({ redirectOnDiscovery: true, fetchImpl: discoveryFetch });
    assert.equal(redirected.status, "redirecting");
    assert.equal(new URL(env.assigned[0]).searchParams.get("client_id"), "boot-pkce-client");
    const savedTx = JSON.parse(env.sessionStorage.getItem(OIDC_PKCE_KEY) ?? "null");
    assert.equal(savedTx?.clientId, "boot-pkce-client");

    // Precedence over legacy metadata client_id when both exist:
    env.assigned.length = 0;
    const overrideRes = await recoverFromUnauthorized({
        redirectOnDiscovery: true,
        fetchImpl: async (input) => String(input).endsWith("/oauth-protected-resource")
            ? Response.json({
                resource: "http://127.0.0.1:4200",
                authorization_servers: ["http://127.0.0.1:4300"],
                client_id: "legacy-prm-client",
            })
            : discoveryFetch(input),
    });
    assert.equal(overrideRes.status, "redirecting");
    assert.equal(new URL(env.assigned[0]).searchParams.get("client_id"), "boot-pkce-client");

    // Default fallback to "plurnk-web" when both data-oauth-client-id and metadata client_id are absent:
    delete globalThis.document.documentElement.dataset.oauthClientId;
    assert.equal(oauthClientId(), null);
    env.assigned.length = 0;
    const fallbackRes = await recoverFromUnauthorized({ redirectOnDiscovery: true, fetchImpl: discoveryFetch });
    assert.equal(fallbackRes.status, "redirecting");
    assert.equal(new URL(env.assigned[0]).searchParams.get("client_id"), "plurnk-web");

    // 2. downloadAuthenticatedBlob attaches Authorization: Bearer + Plurnk-Assume-Scope with zero ?access_token= query leakage
    //    and revokes its ephemeral blob: URL after trigger.
    writeOidcGrant({
        acpOrigin: "http://127.0.0.1:4200",
        issuer: "http://127.0.0.1:4300",
        clientId: "boot-pkce-client",
        tokenEndpoint: "http://127.0.0.1:4300/token",
        accessToken: "hdr.download-jwt.sig",
    });
    setAssumedScope({
        role: "files-read",
        label: "File reader",
        scope: "files:read:alpha",
        workspaceName: "alpha",
        workspaceId: 7,
    });
    t.after(() => {
        clearAssumedScope();
        clearOidcState();
    });

    /** @type {Array<{ url: string, auth: string | null, assume: string | null }>} */
    const downloadHits = [];
    const ac = new AbortController();
    const saved = await downloadAuthenticatedBlob(
        "http://127.0.0.1:4200/acp/7/files?path=docs%2Freport.pdf&download=1",
        "report.pdf",
        ac.signal,
        {
            revokeDelayMs: 5,
            fetchImpl: async (input, init) => {
                const reqUrl = String(input);
                const hdrs = new Headers(init?.headers);
                downloadHits.push({
                    url: reqUrl,
                    auth: hdrs.get("authorization"),
                    assume: hdrs.get("plurnk-assume-scope"),
                });
                return new Response(new Uint8Array([1, 2, 3, 4, 5]), {
                    status: 200,
                    headers: {
                        "content-type": "application/pdf",
                        "content-disposition": 'attachment; filename="quarterly-report.pdf"',
                    },
                });
            },
        },
    );
    assert.deepEqual(saved, { filename: "quarterly-report.pdf", sizeBytes: 5 });
    assert.deepEqual(downloadHits, [{
        url: "http://127.0.0.1:4200/acp/7/files?path=docs%2Freport.pdf&download=1",
        auth: "Bearer hdr.download-jwt.sig",
        assume: "files:read:alpha",
    }]);
    assert.equal(downloadHits[0].url.includes("access_token"), false);
    assert.equal(downloadHits[0].url.includes("assume_scope"), false);
});
