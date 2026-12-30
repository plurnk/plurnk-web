import { isLoopbackHost } from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import Negotiator from "negotiator";

/**
 * @param {string | readonly string[] | undefined} raw
 * @returns {string | undefined}
 */
function firstHeader(raw) {
    return typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined;
}

/**
 * {§web-diagram-service} {§web-browser-security} Resolve the effective target `Host` for a request,
 * honoring the first hop of `X-Forwarded-Host` when delivered over a loopback reverse proxy
 * (matching `@plurnk/plurnk-contracts` `HttpOrigin`), and falling back to `Host` otherwise.
 * @param {import("@plurnk/plurnk-contracts").RequestHeaders | undefined} req
 * @returns {string}
 */
function resolveEffectiveRequestHost(req) {
    const rawHost = firstHeader(req?.headers?.host)?.trim() ?? "";
    const remoteAddress = req?.socket?.remoteAddress;
    const onLoopbackSocket = remoteAddress !== undefined
        ? isLoopbackHost(remoteAddress)
        : (() => {
            if (rawHost === "") return false;
            try { return isLoopbackHost(new URL(`http://${rawHost}`).hostname); }
            catch { return false; }
        })();
    if (onLoopbackSocket) {
        const forwardedHost = firstHeader(req?.headers?.["x-forwarded-host"])?.split(",", 1)[0]?.trim();
        if (forwardedHost) return forwardedHost;
    }
    return rawHost;
}

/**
 * Normalize a `Host` or `X-Forwarded-Host` authority under `protocol`, rejecting credentials, paths,
 * queries, or fragments.
 * @param {string} protocol
 * @param {string} rawAuthority
 * @returns {string | null}
 */
function normalizeAuthorityHost(protocol, rawAuthority) {
    if (rawAuthority === "") return null;
    try {
        const parsed = new URL(`${protocol}//${rawAuthority}`);
        if (
            parsed.username !== ""
            || parsed.password !== ""
            || parsed.pathname !== "/"
            || parsed.search !== ""
            || parsed.hash !== ""
        ) {
            return null;
        }
        return parsed.host.toLowerCase();
    } catch {
        return null;
    }
}

/** @param {string} value */
export const escapeHtml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export class RequestError extends Error {
    /** @param {number} status @param {string} message @param {ErrorOptions} [options] */
    constructor(status, message, options = {}) {
        super(message, options);
        this.status = status;
    }
}

export const DEFAULT_ACP_URL = "/acp";

const MAX_OAUTH_CLIENT_ID_CHARS = 512;
const ERROR_MEDIA_TYPES = Object.freeze([
    "text/html; charset=utf-8",
    "text/html",
    "application/problem+json; charset=utf-8",
    "application/problem+json",
]);

/**
 * {§web-directory-documents} {§web-page-shell} True when the request `Accept` header explicitly names
 * `application/problem+json` and negotiates it ahead of `text/html`.
 * @param {import("@plurnk/plurnk-contracts").RequestHeaders} req
 * @returns {boolean}
 */
export function prefersProblemJson(req) {
    const raw = req.headers.accept;
    const accept = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.join(", ") : "";
    if (!/\bapplication\/problem\+json\b/iu.test(accept)) return false;
    const selected = new Negotiator(req).mediaType(ERROR_MEDIA_TYPES);
    return typeof selected === "string" && selected.startsWith("application/problem+json");
}

/**
 * @typedef {{
 *   readonly loginUrl: string | null,
 *   readonly logoutUrl: string | null,
 *   readonly logoutMethod: "POST" | "GET",
 *   readonly oauthClientId?: string | null,
 * }} AuthConfig
 */

/** @type {AuthConfig} */
export const DEFAULT_AUTH_CONFIG = Object.freeze({
    loginUrl: null,
    logoutUrl: null,
    logoutMethod: "POST",
    oauthClientId: null,
});

/**
 * @param {string | undefined} raw
 * @param {string} key
 * @returns {string | null}
 */
function parseOptionalOauthClientId(raw, key) {
    const trimmed = (raw ?? "").trim();
    if (trimmed === "") return null;
    if (trimmed.length > MAX_OAUTH_CLIENT_ID_CHARS) {
        throw new ConfigurationError(key, `must be at most ${MAX_OAUTH_CLIENT_ID_CHARS} characters`);
    }
    if (/\p{Cc}|\s/u.test(trimmed)) {
        throw new ConfigurationError(key, "must not contain whitespace or control characters");
    }
    return trimmed;
}

/**
 * @param {string | undefined} raw
 * @param {string} key
 * @param {{ readonly allowReturnToPlaceholder?: boolean }} [options]
 * @returns {string | null}
 */
function parseOptionalOriginRelativeAuthPath(raw, key, { allowReturnToPlaceholder = false } = {}) {
    const trimmed = (raw ?? "").trim();
    if (trimmed === "") return null;
    if (/\p{Cc}|\s/u.test(trimmed)) {
        throw new ConfigurationError(key, "must not contain whitespace or control characters");
    }
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.includes("#")) {
        throw new ConfigurationError(key, "must be an origin-relative path starting with '/' without fragments");
    }
    const probe = allowReturnToPlaceholder ? trimmed.replaceAll("{returnTo}", "RETURN_TO") : trimmed;
    let parsed;
    try { parsed = new URL(probe, "http://plurnk.local"); }
    catch {
        throw new ConfigurationError(key, "must be a valid origin-relative path");
    }
    if (parsed.origin !== "http://plurnk.local" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
        throw new ConfigurationError(key, "must be an origin-relative path without embedded credentials or fragments");
    }
    if (allowReturnToPlaceholder && parsed.pathname === "/auth/callback") {
        throw new ConfigurationError(key, "must not target /auth/callback");
    }
    return trimmed;
}

/**
 * {§web-configuration} {§web-oidc} {§web-bff-auth} Validate optional OAuth 2.1 PKCE `client_id` and Backend-for-Frontend (BFF) login/logout handoff knobs fail-hard.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {AuthConfig}
 */
export function parseAuthConfig(env = process.env) {
    const oauthClientId = parseOptionalOauthClientId(
        env.PLURNK_WEB_OAUTH_CLIENT_ID,
        "PLURNK_WEB_OAUTH_CLIENT_ID",
    );
    const loginUrl = parseOptionalOriginRelativeAuthPath(
        env.PLURNK_WEB_AUTH_LOGIN_URL,
        "PLURNK_WEB_AUTH_LOGIN_URL",
        { allowReturnToPlaceholder: true },
    );
    const logoutUrl = parseOptionalOriginRelativeAuthPath(
        env.PLURNK_WEB_AUTH_LOGOUT_URL,
        "PLURNK_WEB_AUTH_LOGOUT_URL",
    );
    const rawMethod = Knob.text("PLURNK_WEB_AUTH_LOGOUT_METHOD", env);
    const logoutMethod = rawMethod.trim().toUpperCase();
    if (logoutMethod !== "POST" && logoutMethod !== "GET") {
        throw new ConfigurationError("PLURNK_WEB_AUTH_LOGOUT_METHOD", "must be POST or GET");
    }
    return Object.freeze({
        loginUrl,
        logoutUrl,
        logoutMethod: /** @type {"POST" | "GET"} */ (logoutMethod),
        oauthClientId,
    });
}

/**
 * {§web-configuration} {§web-oidc} Resolve the public OAuth 2.1 PKCE `client_id` to stamp as `data-oauth-client-id` on `<html>`:
 * 1. Explicit `auth.oauthClientId` (`PLURNK_WEB_OAUTH_CLIENT_ID`),
 * 2. Active credential authority `face.clientId` when published (and BFF `loginUrl` is not active),
 * 3. Daemon `PLURNK_AUTH_CLIENT_ID` when a credential authority face or `PLURNK_AUTH_ISSUER` is active (and BFF `loginUrl` is not active).
 * @param {AuthConfig} auth
 * @param {unknown} face
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveOauthClientId(auth, face, env = process.env) {
    if (typeof auth.oauthClientId === "string" && auth.oauthClientId !== "") {
        return auth.oauthClientId;
    }
    if (auth.loginUrl !== null) return null;
    if (face !== null && typeof face === "object" && "clientId" in face) {
        const rawFaceId = /** @type {{ clientId?: unknown }} */ (face).clientId;
        if (typeof rawFaceId === "string") {
            const trimmed = rawFaceId.trim();
            if (trimmed !== "" && trimmed.length <= MAX_OAUTH_CLIENT_ID_CHARS && !/\p{Cc}|\s/u.test(trimmed)) {
                return trimmed;
            }
        }
    }
    const authActive = face !== null || (env.PLURNK_AUTH_ISSUER ?? "").trim() !== "";
    if (authActive) {
        const trimmed = (env.PLURNK_AUTH_CLIENT_ID ?? "").trim();
        if (trimmed !== "" && trimmed.length <= MAX_OAUTH_CLIENT_ID_CHARS && !/\p{Cc}|\s/u.test(trimmed)) {
            return trimmed;
        }
    }
    return null;
}

/**
 * {§web-configuration} {§web-browser-security} Validate `PLURNK_ACP_URL` as either a same-origin path (empty -> `/acp`)
 * or an `http(s):` endpoint URL without credentials or fragments, deriving its HTTP and WebSocket origins for CSP.
 * @param {string | undefined} raw
 * @returns {{ readonly acpUrl: string, readonly httpOrigin: string | null, readonly wsOrigin: string | null }}
 */
export function parseAcpEndpoint(raw = process.env.PLURNK_ACP_URL) {
    const trimmed = (raw ?? "").trim();
    if (trimmed === "") {
        return { acpUrl: DEFAULT_ACP_URL, httpOrigin: null, wsOrigin: null };
    }
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
        let parsed;
        try { parsed = new URL(trimmed, "http://plurnk.local"); }
        catch { throw new ConfigurationError("PLURNK_ACP_URL", "must be a valid http(s) URL or origin-relative path"); }
        if (parsed.origin !== "http://plurnk.local" || parsed.hash !== "") {
            throw new ConfigurationError("PLURNK_ACP_URL", "must not include fragments or protocol-relative authorities");
        }
        return { acpUrl: `${parsed.pathname}${parsed.search}`, httpOrigin: null, wsOrigin: null };
    }
    let parsed;
    try { parsed = new URL(trimmed); }
    catch { throw new ConfigurationError("PLURNK_ACP_URL", "must be a valid http(s) URL or origin-relative path"); }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
        throw new ConfigurationError("PLURNK_ACP_URL", "must use http: or https: without embedded credentials or fragments");
    }
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return {
        acpUrl: parsed.href,
        httpOrigin: parsed.origin,
        wsOrigin: `${wsProtocol}//${parsed.host}`,
    };
}

/**
 * {§web-browser-security} Extract an external `http(s):` OIDC issuer origin from the credential authority face.
 * @param {unknown} face
 * @param {import("@plurnk/plurnk-contracts").RequestHeaders} [req]
 * @returns {string | null}
 */
export function resolveIssuerOrigin(face, req) {
    /** @type {unknown} */
    let candidate = null;
    if (face !== null && typeof face === "object" && "authorizationServer" in face) {
        const authServer = /** @type {{ authorizationServer?: unknown }} */ (face).authorizationServer;
        if (typeof authServer === "string" && authServer.trim() !== "") candidate = authServer;
    }
    if (typeof candidate !== "string" || candidate.trim() === "") {
        if (face !== null && typeof face === "object" && "issuer" in face) {
            const rawIssuer = /** @type {{ issuer?: unknown }} */ (face).issuer;
            if (typeof rawIssuer === "function") {
                try { candidate = rawIssuer(req); }
                catch { candidate = null; }
            } else if (typeof rawIssuer === "string") {
                candidate = rawIssuer;
            }
        }
    }
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (trimmed === "") return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        const reqHost = normalizeAuthorityHost(parsed.protocol, resolveEffectiveRequestHost(req));
        if (reqHost !== null && parsed.host.toLowerCase() === reqHost) return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

/**
 * {§web-browser-security} Compose the strict `Content-Security-Policy` header (`script-src 'self'`), stamping an
 * optional per-response cryptographic `styleNonce` onto `style-src-elem` while allowing `style-src-attr` geometry
 * attributes and expanding `connect-src` / `img-src` only for configured external ACP or OIDC origins.
 * @param {{
 *   readonly acpHttpOrigin?: string | null,
 *   readonly acpWsOrigin?: string | null,
 *   readonly issuerOrigin?: string | null,
 *   readonly extraConnectOrigins?: readonly string[],
 *   readonly styleNonce?: string | null,
 * }} [options]
 */
export function contentSecurityPolicy({
    acpHttpOrigin = null,
    acpWsOrigin = null,
    issuerOrigin = null,
    extraConnectOrigins = [],
    styleNonce = null,
} = {}) {
    /** @type {string[]} */
    const connectSources = ["'self'"];
    for (const source of [acpHttpOrigin, acpWsOrigin, issuerOrigin, ...extraConnectOrigins]) {
        if (typeof source === "string" && source !== "" && !connectSources.includes(source)) {
            connectSources.push(source);
        }
    }
    const imgSources = [
        "'self'",
        ...(typeof acpHttpOrigin === "string" && acpHttpOrigin !== "" ? [acpHttpOrigin] : []),
        "data:",
        "blob:",
    ];
    const styleElemSources = typeof styleNonce === "string" && styleNonce !== ""
        ? `'self' 'nonce-${styleNonce}'`
        : "'self'";
    return [
        "default-src 'self'",
        "script-src 'self'",
        `style-src-elem ${styleElemSources}`,
        "style-src-attr 'unsafe-inline'",
        `connect-src ${connectSources.join(" ")}`,
        `img-src ${imgSources.join(" ")}`,
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ].join("; ");
}

/**
 * {§web-directory-documents} {§web-browser-security} Dynamic shell and service replies carry `Cache-Control: no-store` and strict security headers.
 * @param {{ readonly acpHttpOrigin?: string | null, readonly acpWsOrigin?: string | null, readonly issuerOrigin?: string | null, readonly styleNonce?: string | null }} [options]
 */
export function privateHeadersFor(options = {}) {
    return {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": contentSecurityPolicy(options),
        "x-frame-options": "DENY",
    };
}

export const privateHeaders = privateHeadersFor();

/**
 * {§web-diagram-service} Enforce same-origin browser requests (`Origin` host matches effective target host,
 * honoring loopback `X-Forwarded-Host` before `Host`, and `Sec-Fetch-Site` is `same-origin` or `none`).
 * @param {import("@plurnk/plurnk-contracts").RequestHeaders} req
 */
export function sameOriginRequest(req) {
    const origin = firstHeader(req.headers.origin)?.trim();
    const targetHost = resolveEffectiveRequestHost(req);
    if (origin === undefined || origin === "" || origin === "null" || targetHost === "") {
        throw new RequestError(403, "Same-origin request required.");
    }
    let originUrl;
    try { originUrl = new URL(origin); }
    catch (cause) { throw new RequestError(403, "Same-origin request required.", { cause }); }
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
        throw new RequestError(403, "Same-origin request required.");
    }
    const expectedHost = normalizeAuthorityHost(originUrl.protocol, targetHost);
    if (expectedHost === null || originUrl.host.toLowerCase() !== expectedHost) {
        throw new RequestError(403, "Same-origin request required.");
    }
    const site = firstHeader(req.headers["sec-fetch-site"])?.trim().toLowerCase();
    if (site !== undefined && site !== "same-origin" && site !== "none") {
        throw new RequestError(403, "Same-origin request required.");
    }
}

/** @typedef {{ setHeader(name: string, value: string | readonly string[]): unknown, writeHead(statusCode: number, headers?: import("node:http").OutgoingHttpHeaders): unknown, end(chunk?: unknown): unknown }} HttpResponse */

/**
 * @param {Pick<HttpResponse, "writeHead" | "end">} res
 * @param {string} location
 * @param {import("node:http").OutgoingHttpHeaders} [headers]
 */
export function redirect(res, location, headers = privateHeaders) {
    res.writeHead(303, {
        ...headers,
        "content-length": "0",
        location,
    });
    res.end();
}
