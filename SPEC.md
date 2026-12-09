# Web module

## §web-host Hosting

`@plurnk/plurnk-web` ships as an `optionalDependencies` leaf of
`@plurnk/plurnk-service`, and `@plurnk/plurnk-web/module` exports one native
Plurnk module composed by the service when installed. It uses the public module
lifecycle and HTTP registration seam, never a separate listener or process. The
daemon owns composition, routing precedence, startup readiness and shutdown.

| Installation | Behavior |
|---|---|
| `@plurnk/plurnk-web` installed (default) | Claim and register `/` on the daemon's existing listener. |
| Omitted (`npm install --omit=optional` or `npm uninstall @plurnk/plurnk-web`) | Absent from the daemon's module composition; `/` remains unclaimed. |

More-specific mounts retain their ownership.

## §web-route-settlement Shutdown admission and settlement

| Boundary | Contract |
|---|---|
| Stop | Refuse every new request to the module's mount with a private 503 `service-stopping` Problem, before accessing credential verification or asset/diagram resources. HEAD omits the body. Already admitted requests remain owned until their handlers settle, even if the browser disconnects. |
| Close | Stop admission, cancel diagram compilation, join all admitted handlers, then release development asset resources. Close also works without a preceding stop or completed startup. |
| Failure | Unexpected handler errors still reject to the HTTP host; joining them does not turn them into success. A cleanup failure does not skip request settlement or subsequent resource cleanup. |
| Host | The daemon owns transport teardown and the overall shutdown deadline. Web adds neither a request-body deadline nor a separate shutdown timeout. No web request may reach host resources after close returns. |

## §web-configuration Configuration boundary

| Boundary | Contract |
|---|---|
| Module choices | `.env.defaults` declares brand identity, theme, and About links (`PLURNK_WEB_APP_NAME`, `PLURNK_WEB_APP_DESCRIPTION`, `PLURNK_WEB_THEME_COLOR`, `PLURNK_WEB_ABOUT_LINKS`, and optional `PLURNK_WEB_THEME_CSS_FILE`, `PLURNK_WEB_ICON_FILE`, `PLURNK_WEB_MASKABLE_ICON_FILE` under {§web-brand}), declarative host Settings extension tabs (`PLURNK_WEB_SETTINGS_TABS` under {§web-settings-extensions}), optional Backend-for-Frontend (BFF) auth handoff endpoints (`PLURNK_WEB_AUTH_LOGIN_URL`, `PLURNK_WEB_AUTH_LOGOUT_URL`, `PLURNK_WEB_AUTH_LOGOUT_METHOD` under {§web-bff-auth}), search/overview session and reply-excerpt bounds (`PLURNK_WEB_OVERVIEW_SESSIONS`, `PLURNK_WEB_OVERVIEW_EXCERPT_CHARS`), and diagram compilation limits (`PLURNK_WEB_DIAGRAM_*`). Optional `PLURNK_ACP_URL` selects an external `http(s):` `/acp` endpoint (trimmed; empty or omitted uses same-origin `/acp`). Boot values (`data-acp-url`, `data-app-name`, `data-overview-sessions`, `data-overview-excerpt-chars`, `data-web-version`, plus optional `data-auth-login-url`, `data-auth-logout-url`, `data-auth-logout-method`) are stamped as `data-*` attributes on `<html>` with no inline `<script>`. Workspace confinement and available subsystem families come from the daemon's `/acp` `initialize` `_meta.plurnk.policy`, never a web-only mirror flag. |
| Invalid input | Invalid non-brand web settings (including malformed `PLURNK_ACP_URL`) are reported in `module.contained` and withhold only the part each configures (503 when requested), leaving the rest of the module operational. Invalid brand/theme, Settings extension tab, or BFF auth settings fail fast with `ConfigurationError` at module creation, and unreadable or unsafe startup-loaded brand or extension files fail module startup without falling back to an unbranded shell. Missing floor values remain an internal deployment error; neither condition silently selects a replacement value. |
| Pure ACP seam | The Node module registers only `/` static shell/assets (`registerHttpRoute`) and optional bearer token verification (`credentials.face()` + `credentials.verify(token)`) for `POST /render/mermaid`. It never calls daemon workspace or session backdoor methods on `ApplicationPort`. |
| Browser | Connects directly to `/acp` and `/notifications` on the configured ACP origin (`web/endpoints.js`). Vite compiles assets independently of operator configuration. |

## §web-brand Brand identity, theme, and About links

| Boundary | Contract |
|---|---|
| Identity & manifest | `PLURNK_WEB_APP_NAME` (default `Plurnk`, trimmed non-empty, <= 100 chars, no control chars), `PLURNK_WEB_APP_DESCRIPTION` (default `Plurnk agent workspace.`, <= 300 chars, no control chars), and `PLURNK_WEB_THEME_COLOR` (default `#148800`, strict `#RGB`/`#RRGGBB`) govern `<meta name="application-name">`, `<meta name="description">`, `<meta name="theme-color">`, `data-app-name` on `<html>`, server/browser `<title>` suffixes (`<page> — <name>`), `/settings/` fallback breadcrumb, and `/manifest.webmanifest` (synthesized and pre-compressed at startup whenever customized; byte-identical to `dist/manifest.webmanifest` at defaults). |
| Theme CSS, live reload & icons | Optional absolute file paths `PLURNK_WEB_THEME_CSS_FILE` (`.css`, valid UTF-8), `PLURNK_WEB_ICON_FILE` (`.svg` or `.png`), and `PLURNK_WEB_MASKABLE_ICON_FILE` (`.svg` or `.png`) are validated at `start()` (regular files, non-empty, <= 1 MiB, strict UTF-8 for CSS/SVG and PNG magic bytes for PNG), pre-compressed under {§web-asset-encoding}, and mounted at fixed static inventory paths (`/brand/theme.css`, `/brand/icon.<ext>`, `/brand/maskable.<ext>`). When `PLURNK_WEB_THEME_CSS_FILE` is unset or empty, `$XDG_CONFIG_HOME/plurnk/theme.css` (falling back to `~/.config/plurnk/theme.css`) is discovered automatically when present on disk and treated as uncustomized when absent. When a theme stylesheet is active, HTML shells emit `<link rel="stylesheet" href="/brand/theme.css?v=<sha256-12>">` immediately after the compiled application stylesheet (`Cache-Control: no-cache` on `/brand/theme.css` plus `X-Plurnk-Theme-Color` and `X-Plurnk-Theme-Stylesheet` on HTML responses), preserving strict `default-src 'self'` CSP and OTM's 5-S cascade; stadium/pill radii across `web/styles/*.css` derive from `calc(var(--otm-border-radius) * 999)` so `--otm-border-radius: 0px` collapses every surface, control, and pill radius to `0px` without `!important`. On `DaemonModule.reload()` (`SIGHUP` / `plurnk-service reload`) or theme file `mtime`/`ino` change, `PLURNK_WEB_THEME_COLOR` and the resolved theme CSS file refresh non-disruptively (retaining the last-known-good snapshot on transient mid-flight errors and clearing `/brand/theme.css` if an optional XDG `theme.css` is deleted), and open browser pages receiving daemon-wide `config/changed` (`workspaceId: null`) on `GET /notifications` update `<link rel="stylesheet">` and `<meta name="theme-color">` in `<head>` in place without losing scroll position, active streams, or unsent drafts. When `PLURNK_WEB_ICON_FILE` is set, `/manifest.webmanifest` omits all default Plurnk icons (including raster PNGs and the default maskable icon unless `PLURNK_WEB_MASKABLE_ICON_FILE` is also set), and HTML shells replace `<link rel="apple-touch-icon">` with `/brand/icon.png` for PNG icons or omit it for SVG icons so default Plurnk artwork never leaks onto branded deployments. |
| About links | `PLURNK_WEB_ABOUT_LINKS` is a JSON array (up to 20 entries, default `[{"label":"Report an issue","url":"https://github.com/plurnk/plurnk/issues"}]`) of `{ label, url }` objects admitting `http:`/`https:` URLs (without embedded credentials), `mailto:` URIs (with a recipient address), and origin-relative `/...` paths (rejecting `//` and backslashes), rendered inside `#about` on `/settings/help` alongside `@plurnk/plurnk-service`, `@plurnk/plurnk-web`, and `MIT` license attribution (`target="_blank" rel="noopener noreferrer"` on external `http(s):` links only). |
| Fail-hard posture | Any invalid knob throws `ConfigurationError` during `createModule()`; any missing, non-regular, empty, oversized, or malformed file throws during `start()`. Neither path silently falls back to an unbranded default shell. |

## §web-settings-extensions Declarative host Settings extension tabs

Hosts deploying `@plurnk/plurnk-web` can append host-managed Settings tabs (such as Account, Billing, or Quotas) natively inside `/settings/<id>` without forking the package, weakening CSP, or introducing iframes.

| Boundary | Contract |
|---|---|
| Declaration | `PLURNK_WEB_SETTINGS_TABS` (`.env.defaults` default `'[]'`) is a JSON array (up to 20 entries) of `{ id, label, glyph?, htmlFile, scriptFile? }` objects validated strictly in `createModule()` (`ConfigurationError` on invalid shape, unknown keys, duplicate `id`, invalid lowercase slug `/^[a-z0-9][a-z0-9-]{0,31}$/`, collision with any built-in or reserved Settings slug including `service` and `about`, invalid label or glyph, relative path, or wrong extension). `htmlFile` is a required absolute `.html` path; optional `glyph` (omitted or `null` defaults to `"🧩"`) is a non-empty string (`<= 16` UTF-16 code units, no control chars); optional `scriptFile` (omitted or `null` when unused) is a non-empty absolute `.js` path. |
| Startup loading & CSP hygiene | At `start()`, every declared `htmlFile` (regular file, non-empty, <= 1 MiB, strict UTF-8) is read once and fail-hard rejected if it contains `<script>`, `<style>`, inline `style=`, inline `on*=` event handlers, `javascript:` URLs, or forbidden wrapper/embedded tags (`<iframe>`, `<object>`, `<embed>`, `<base>`, `<meta>`, `<link>`, `<html>`, `<head>`, `<body>`). Every declared `scriptFile` (regular file, non-empty, <= 1 MiB, strict UTF-8) is read once, pre-compressed under {§web-asset-encoding}, and mounted at `/brand/tabs/<id>.js` (`text/javascript; charset=utf-8`). Strict `default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'` and `X-Frame-Options: DENY` remain unchanged. |
| Document placement | On `GET/HEAD /settings/<section>` only, `Documents#settings(section, query)` inserts each extension tab link (`<a href="/settings/<id>[?workspace=…]" data-settings-section="<id>" data-settings-extension="true" title="<label>"><span aria-hidden="true" data-tab-glyph><glyph></span> <span data-tab-label><label></span></a>`) as a first-class top-level tab between `Service` and `Help` in `<ul data-settings-nav>` with zero second-layer scope or sub-tab chrome. Only when `section === id` does it render `<section id="<id>" data-settings-panel="<id>" data-settings-extension="true" aria-label="<label>">` inside `#workspace-settings` and emit `<script type="module" src="/brand/tabs/<id>.js"></script>` in `<head>` (when `scriptFile` is set). Non-settings routes (`/`, `/~/<workspace>`, `/auth/callback`, error documents) emit zero extension markup or scripts. |
| Client lifecycle & zero-workspace access | `web/workspace-settings.js` recognizes declared extension tabs without dispatching daemon ACP family calls for them, keeps them visible regardless of `policy.families`, allows `/settings/<id>` to render cleanly even when zero workspaces exist (matching `search`, `service`, `workspaces`, and `help`), stamps `data-active-section="<section>"` on `<section id="workspace-settings">`, and dispatches `CustomEvent("plurnk:settings-section", { detail: { section, workspaceName, sessionName } })` on `#workspace-settings` upon mount so extension scripts can hydrate cleanly regardless of module load order. |

## §web-arrival Client arrival

| Request | Resolution |
|---|---|
| `GET /` (`data-page="home"`) | Serves the static arrival shell; on `/`, browser JavaScript queries `session/list` (`archived: "exclude"`) on `/acp`, selects the most recently active non-draft unarchived root model session (falling back to any non-draft unarchived model session, then any unarchived model session), and replaces the location (`location.replace`) with `/~/<workspace>#<session>`. |
| Zero unarchived model sessions on `/acp` | Reuses an existing unarchived workspace (`workspace.list` + `workspace.sessions`) or allocates one sequential folderless workspace (`workspace.create` `{ name: "workspace1", projectRoot: null }`, retrying on `409`), creates its starter `session1` (`session/new`), and calls `location.replace("/~/<workspace>#session1")`. |
| `GET /index.html` or standalone Vite dev | Serves the static root shell without issuing `/acp` arrival mutations or touching browser storage. |

## §web-assets Static resources

| Request | Response |
|---|---|
| GET `/` | Home document rendered from the packaged HTML; authenticated header controls follow {§web-page-shell}. |
| GET `/index.html` | Same root document. |
| GET `/assets/<build-generated-name>` | Compiled browser JavaScript and CSS. |
| GET `/manifest.webmanifest` | Web app manifest (`application/manifest+json`). |
| GET `/icons/plurnk.svg`, `/icons/plurnk-192.png`, `/icons/plurnk-512.png` | Scalable and raster (`192x192`, `512x512`) app icons. |
| GET `/icons/plurnk-maskable.svg`, `/icons/plurnk-maskable-512.png` | Scalable and raster (`512x512`) maskable app icons. |
| GET `/icons/apple-touch-icon.png` | Opaque padded `180x180` touch icon for iOS/macOS home-screen and dock installation. |
| GET `/icons/NOTO-NOTICE.txt`, `/icons/APACHE-2.0.txt` | Artwork attribution and license. |
| GET `/vendor/OTM-LICENSE.txt`, `/vendor/DEPENDENCIES-LICENSE.txt` | Packaged substrate and bundled JavaScript dependency licenses. |
| GET `/vendor/<PACKAGE>-LICENSE.txt` | The license text of a bundled package whose npm artifact omits it, retained from the package's published git revision and named for the package (`@scope/name` as `SCOPE-NAME`, uppercase); its `DEPENDENCIES-LICENSE.txt` entry is a heading only. |
| HEAD on any served path | Same status and headers as GET, without a body. |
| Other asset path | 404 error document, never a home-page fallback or filesystem listing. |
| Asset method other than GET/HEAD | 405 with `Allow: GET, HEAD`. |

Query strings do not select assets. Paths select the build-generated asset inventory, never
filesystem paths derived from the request. Only packaged public assets are served;
configuration, source, credentials and workspace files are not public resources.
Assets are verified during module startup: missing or unreadable package bytes fail startup rather
than leaving a partially functioning page; packaged `dist/` representations are served on demand
from the OS page cache rather than pinned in per-daemon private heap buffers. Responses declare
their media type, byte length and `X-Content-Type-Options: nosniff`.

## §web-asset-encoding Static content encoding

| Boundary | Contract |
|---|---|
| Build | Retain each original asset. For non-HTML assets, package Brotli and gzip representations only when smaller than the original. The inventory names those representations; compression runs at build time, not startup or per request. |
| Address | All representations share the original URL and media type. Encoded files are inventory implementation details, not additional public URLs. Every declared representation must be verified readable and sized before route registration. |
| Negotiation | Use standard `Accept-Encoding` negotiation, honoring quality weights, explicit exclusions, wildcards and identity. Among equally acceptable representations prefer the smallest. An absent or empty header selects identity; no acceptable representation yields 406. |
| Headers | Add `Accept-Encoding` to `Vary`, preserving existing fields; `Content-Encoding` only for encoded representations; `Content-Length` is the selected representation's byte length. HEAD selects the same representation and headers as GET but sends no body. No new cache lifetime is introduced. |
| Scope | Dynamic/private documents, authentication responses and other daemon mounts, including ACP streams, are not compressed by this handler. Their existing security, caching and streaming contracts remain unchanged. |

Reference: [HTTP content negotiation](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.3).

## §web-index-documents Directory documents

| Request | Resolution |
|---|---|
| `/folder/` | The admitted `/folder/index.html` resource. |
| `/folder/index.html` | That same resource, with the same relative-link base. |
| `/` and `/index.html` | The root index document. |
| `/folder` | No implicit directory alias; links to directories include the final slash. |
| Missing index or child asset | 404, not an ancestor's index or the root document. |

Resolution uses the exact resource inventory, not a filesystem search or path
normalization. Query strings do not change the selected bytes. Production GET and
HEAD have the same status and headers; HEAD has no body. No redirect or history rewrite is
needed for the two index spellings. Native links, relative children, refresh and
back/forward work with JavaScript enabled or disabled. Outside intra-workspace
workbench switching under {§web-workspace-tabs}, OTM does not intercept document
navigation; the server remains responsible for every document.

Production, Vite development and compiled preview share the same index-path
projection, applied before resource serving. Vite still owns HTML transformation,
compilation and HMR; Vite development registers no client-only route table. Its development-only modules and
source serving are not production resources. Currently only the root document
is shipped by Vite. The daemon additionally renders the protected directories
below; unlisted assets remain unserved.

## §web-directory-addresses Named directory addresses

The directory codec maps names to origin-relative `/~/<workspace>` paths and `#<session>` URL fragments, never database IDs or filesystem locations. It does not serve documents or authorize access.

| Directory | Generated address |
|---|---|
| Current unnamed daemon | `/~/` (redirects `303` to `/settings/search` under {§web-search}) |
| Workspace `~/ptl/project` | `/~/~/ptl/project` |
| Its session `reviewer` | `/~/~/ptl/project#reviewer` |
| Workspace `workspace1`, session `session1` | `/~/workspace1#session1` |
| Workspace `index.html` | `/~/index.html` |

Workspace names are opaque, case-sensitive text. Encode each slash-separated
component with `encodeURIComponent`, preserving every slash, including leading,
repeated and trailing slashes. Encode the session name as one URI fragment component
after `#`. Literal `%2F` therefore becomes `%252F`, not a slash. Do not trim,
normalize Unicode, resolve names as paths, or interpret `~` as a home directory.

`parseDirectory` decodes `/~/<workspace>[#<session>]` targets (accepting `%7E` as equivalent to
the fixed `~` namespace marker and ignoring query strings). Malformed UTF-8/percent escapes,
dot segments (`.` or `..`), empty workspace names with a fragment, and empty `#` fragments
are rejected (`null`). `parseSessionHash` extracts a decoded session name from `location.hash`
while ignoring empty fragments and `#footnote-*` in-message anchors under {§web-footnote-content}.
Parsing performs no database lookups.

The daemon's [workspace name contract](https://github.com/plurnk/plurnk-service/blob/main/plurnk-core/SPEC.md)
admits nonempty well-formed Unicode without literal slash-delimited `.` or `..`
segments and reserves ASCII digit-only names for IDs. Admission does not rename existing
records: representable legacy names, including numeric names, retain their URLs.
The codec returns no path for an unrepresentable legacy name rather
than repairing it or substituting an ID; decoding an address to such a name is
also refused. Renaming changes its generated URL, not its identity or project
folder. No old-name redirect or filesystem exposure is implied.

This codec is verified using isolated native-document fixtures in production,
Vite development and preview. Live directory publication uses the daemon's
authentication contract.

## §web-oidc Browser OIDC PKCE credentials

`@plurnk/plurnk-web` is a public OIDC Authorization Code + PKCE (`S256`) browser client against the daemon's OAuth 2.0 Protected Resource Metadata (`/.well-known/oauth-protected-resource`); the Node web module holds zero session cookies, confidential client secrets, or server-side token stores.

| Boundary | Contract |
|---|---|
| Loopback / unauthenticated fast path | When `localStorage` holds no grant for `acpOrigin()`, `accessHeaders()` returns `{}` immediately with zero network preflight so loopback and proxy-authenticated daemons connect directly to `/acp` and `/notifications`. |
| Storage | Active OIDC grants live in `localStorage` under `plurnk_oidc_grant` (`{ acpOrigin, issuer, clientId, tokenEndpoint, accessToken, refreshToken?, expiresAt? }`). Ephemeral in-flight PKCE transactions live in `sessionStorage` under `plurnk_oidc_pkce` (`{ state, verifier, returnTo, acpOrigin, issuer, clientId, tokenEndpoint, redirectUri, createdAt }`). Zero transcripts, messages, or workspace inventories enter `localStorage` or `sessionStorage`. |
| `401` challenge & PKCE discovery | On `401` from HTTP `/acp` or WebSocket upgrade failure: if a stored grant carries `refreshToken`, attempt a single-flight `grant_type=refresh_token` exchange at `tokenEndpoint` first (serialized across same-origin browser tabs via `navigator.locks` under `plurnk:oauth:refresh:<origin>` and `BroadcastChannel("plurnk_oidc_grant")`, re-reading `localStorage["plurnk_oidc_grant"]` inside the lock so sibling tabs adopt rotated grants without re-submitting consumed refresh tokens) and retry on success. Otherwise clear stale `plurnk_oidc_grant`, fetch `${acpOrigin}/.well-known/oauth-protected-resource` (`{ authorization_servers: [issuer], client_id?, redirect_uri?, scopes_supported? }`), fetch `${issuer}/.well-known/openid-configuration` (falling back to `${issuer}/.well-known/oauth-authorization-server`), generate random `state` and PKCE `S256` `verifier` + `code_challenge`, store `plurnk_oidc_pkce` in `sessionStorage`, and redirect `location.assign(...)` to `authorization_endpoint` (`response_type=code`, `client_id`, `redirect_uri`, `code_challenge`, `code_challenge_method=S256`, `state`, `scope`). |
| Callback (`GET /auth/callback`, `data-page="callback"`) | Immediately read and remove `plurnk_oidc_pkce` from `sessionStorage`, verify URL `?state=` matches `state` (rendering an in-page error card on mismatch or `?error=`), `POST` `application/x-www-form-urlencoded` (`grant_type=authorization_code`, `client_id`, `code`, `redirect_uri`, `code_verifier`) to `tokenEndpoint`, select the bearer JWT (`access_token` when a 3-part JWT or `id_token` is absent, else `id_token`), compute `expiresAt` from `expires_in`, write `plurnk_oidc_grant` to `localStorage`, and `location.replace(returnTo || "/")`. |
| Token attachment | HTTP `/acp`, `/notifications`, `/acp/.../messages`, `/acp/.../entry`, and same-origin `POST /render/mermaid` attach `Authorization: Bearer <accessToken>`. WebSocket `/acp` and `<img src="/acp/.../entry">` URLs append `?access_token=<encodeURIComponent(accessToken)>` when `accessToken` is non-empty. |
| Conditional `Sign out` | When `localStorage` holds an active OIDC grant for `acpOrigin()`, the shared header reveals a `Sign out` button (`[data-action="sign-out"]`) that clears `plurnk_oidc_grant` and `plurnk_oidc_pkce`, closes live streams, and returns to `/`. Unauthenticated loopback sessions render neither `Sign out` nor an `Account` link; BFF reverse-proxy deployments follow {§web-bff-auth}. |

## §web-bff-auth Backend-for-Frontend (BFF) reverse-proxy cookie authentication

When `@plurnk/plurnk-web` runs behind an IETF OAuth 2.1 Backend-for-Frontend (BFF) reverse proxy (where the browser holds an `HttpOnly` same-origin session cookie and the proxy authenticates upstream daemon requests), the Node web module remains completely stateless (zero cookies or session stores) while coordinating same-origin cookie transport, `401` login redirects, and host-owned Sign out.

| Boundary | Contract |
|---|---|
| Same-origin cookie transport | Every browser transport targeting the daemon — HTTP `/acp` (`web/management-action.js`, `web/session-transport.js`), WebSocket `/acp`, `/notifications` SSE, `/acp/.../entry` and `/messages` body reads (`web/daemon-read.js`), WebSocket `401` probes (`web/session-rpc.js`), and same-origin `POST /render/mermaid` (`web/mermaid.js`) — sends `credentials: "same-origin"` (keeping ACP SDK cookie-jar emulation disabled via `cookies: "omit"` so cross-origin requests never leak cookies or break CORS). |
| Configuration | Optional `PLURNK_WEB_AUTH_LOGIN_URL` and `PLURNK_WEB_AUTH_LOGOUT_URL` (default empty) accept strictly validated origin-relative paths starting with `/` (rejecting `//`, `/\`, whitespace, control characters, credentials, `#` fragments, and `/auth/callback` on login). `PLURNK_WEB_AUTH_LOGOUT_METHOD` (default `POST`) accepts `POST` or `GET`. Any invalid value throws `ConfigurationError` fail-hard in `createModule()`. Non-empty settings are stamped onto `<html>` as `data-auth-login-url`, `data-auth-logout-url`, and `data-auth-logout-method` (omitted when unconfigured). |
| `401` login handoff | When `PLURNK_WEB_AUTH_LOGIN_URL` is configured, `recoverFromUnauthorized` bypasses browser-side OIDC PKCE discovery and `/.well-known/oauth-protected-resource` probes. On initial-load `401` or clicking `[data-action="sign-in"]`, it normalizes the current origin-relative path (never external URLs or `/auth/callback`), substitutes `{returnTo}` if present in `PLURNK_WEB_AUTH_LOGIN_URL` (e.g. `/oauth2/start?rd={returnTo}`) or appends `?returnTo=<path>` otherwise, and navigates via `location.assign(...)`. Mid-session `401` failures preserve unsaved drafts, transition the session to `signed-out`, and expose the `Sign in` trigger without hijacking navigation. |
| Sign out & `/logout` | When `PLURNK_WEB_AUTH_LOGOUT_URL` is configured, active application views (`/`, `/~/<workspace>`, `/settings/<section>`) display the header `Sign out` control (`[data-oidc-sign-out]`) without requiring a `localStorage` grant, and both header `Sign out` and `/logout` clear any stale browser OIDC storage and execute the configured handoff: by default (`POST`), submitting a top-level `<form method="post" action="<logoutUrl>">` cloned from `#auth-logout-form` (CSRF-resistant and compatible with `302`/`303` redirects under `form-action 'self'`); when `GET`, navigating via `location.assign(logoutUrl)`. |

## §web-directory-documents Static shell and `/acp` directory views

| Document | Content / lookup |
|---|---|
| `GET /` and `GET /index.html` | Static arrival shell (`data-page="home"`); `GET /` resolves over `/acp` under {§web-arrival}. |
| `GET /~/` | `303`-redirect to `/settings/search` under {§web-search}. |
| `GET /~/<workspace>` | Serves the static `200` workbench shell (`data-page="session"`) for any syntactically valid `parseDirectory` workspace path. Client JavaScript queries `workspace.list` and single-pass `session/list` (`workspaceName`, `archived: "include"`) on `/acp`, selecting an explicit `#<session>` fragment or the most recently active unarchived model session (`#workspace-tabs` under {§web-workspace-tabs}, folder label under {§web-workspace-folder}, passive status under {§web-session-observer}, and conversation under {§web-session-conversation}). When zero unarchived model sessions exist in an unarchived workspace (and no explicit archived `#<session>` was requested), renders `#workspace-empty` with a `New session` link to `/settings/sessions?workspace=<workspace>&new=1`. |
| `GET /settings/` (`/settings/index.html`) | `303`-redirect to `/settings/search` (preserving query parameters) under {§web-workspace-settings}. |
| `GET /settings/about` (`/settings/about/`) | `303`-redirect to `/settings/help#about` (preserving query parameters) under {§web-workspace-settings}. |
| `GET /settings/<section>` | Serves the static `200` tabbed Settings hub shell (`data-page="settings"`) for every admitted built-in section (`search`, `service`, `workspaces`, `sessions`, `models`, `mcp`, `skills`, `schedule`, `personas`, `members`, `env`, `help`) and declared host extension id under {§web-workspace-settings} and {§web-settings-extensions}, rendering only the requested section's panel. |
| `GET /auth/callback` | Serves the static `200` OIDC callback shell (`data-page="callback"`) under {§web-oidc}. |
| Missing workspace/session or unknown path | Invalid directory paths (`/~/a/..`, `/~/%GG`), unknown settings slugs (`/settings/unknown`), and unknown server paths (`/missing`, `/unknown/`) return `404` HTML error pages; a syntactically valid `/~/<workspace>[#<session>]` or `/settings/<section>?workspace=<name>` whose workspace or session does not exist on `/acp` renders the `404 Not Found` error state in-page without creating, claiming, or mutating daemon state. |

GET and HEAD have matching status/headers; HEAD has no body. Shell and error responses carry `Cache-Control: no-store`, strict `Content-Security-Policy` (`script-src 'self'`), `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `X-Frame-Options: DENY`.

## §web-search Search and directory

| Surface | Contract |
|---|---|
| `GET /settings/search` | First tab of the universal Settings hub (`data-page="settings"`, `data-settings-section="search"`), reachable from the far-left header `Search` link and `Cmd/Ctrl+K` from any view (carrying `?workspace=<ws>&session=<sess>` context when invoked from a workbench or bound Settings tab; pressing `Cmd/Ctrl+K` while already on `/settings/search` focuses `input[data-overview-search]`). |
| Controls (`#search-controls`) | Native `method="get" action="/settings/search"` form containing `q` (`<input type="search" placeholder="Search workspaces and sessions…">` with `<datalist id="search-suggestions">` populated from workspace names, session names, and session titles), optional hidden `workspace`/`session` return-context fields, optional hidden `filterWorkspace` and `kind` (`root`, `work`) query fields, and `status` (`all`, `active`, `gated`, `failed`, `archived`). Typing or changing filters updates the URL query string (preserving `workspace` and `session` context) and queries single-pass `session/list` (plus `session.loops` when `q` is non-empty, or `workspace.list` + `workspace.sessions` when `status=archived`) over `/acp` using `AbortController` cancellation. |
| Workspace-grouped directory (`#search-workspaces`) | `#search-workspaces` renders workspace cards (`☁️` folderless, `🗂️` project-backed, ordered by most recent session reply, then workspaces with sessions, then daemon order) linking to `/~/<workspace>` and nesting each workspace's model session hierarchy under {§web-session-directory} directly inside its card, bounded on unfiltered loads by `PLURNK_WEB_OVERVIEW_SESSIONS` and `PLURNK_WEB_OVERVIEW_EXCERPT_CHARS` (expanded past `PLURNK_WEB_OVERVIEW_SESSIONS` when narrowing) and hydrated/kept live via `GET /notifications` Watch snapshots (`notifications/snapshot`) and compact Watch transitions (`session/replied`, `loop/started`, `loop/proposal`, `loop/interaction`, `loop/gate-settled`). |
| Unarchive | When `status=archived`, archived workspaces and sessions offer inline `[data-inline-unarchive]` forms submitting `_plurnk/action` `workspace.archive` `{ archived: false }` and `session/unarchive` over `/acp`, then navigating to `/~/<workspace>` or `/~/<workspace>#<session>`. |

## §web-workspace-folder Workspace and folder labels

Compare the workspace name with the daemon's `projectLabel` by exact equality.
Render that label as escaped text, never a filesystem link. Do not derive a label
from `projectRoot`, the browser's location, the client's home or the workspace name.
The daemon owns home abbreviation; names remain opaque and unchanged.

| Workspace page | Breadcrumb | Separate folder line before the session list |
|---|---|---|
| Folderless (`projectLabel: null`) | ☁️ name | None. |
| Name equals folder label | 🗂️ name | None; the breadcrumb already identifies the folder. |
| Name differs from folder label | 🗂️ name | 🗂️ followed by the supplied label. |

Every surface (`#header-place`, `/settings/workspaces`, and `#search-workspaces` under {§web-directory-documents}) marks `projectRoot !== null` (`projectLabel !== null`) with `🗂️` (`Project workspace`) and `projectRoot === null` (`projectLabel === null`) with `☁️` (`Folderless workspace`).

## §web-workspace-creation Workspace creation

Selecting `+ New workspace…` (`__new__`) in `<select data-scope-workspace-select>` navigates to `/settings/workspaces?new=1` under {§web-workspace-settings}, rendering a standalone `New workspace` view (`data-standalone-create="workspace"`, sub-tab strip hidden, `Cancel` link to `/settings/service`) housing `form#workspace-create` and focusing `input[name="name"]`.

| Boundary | Contract |
|---|---|
| Form & `/acp` delivery | `form#workspace-create` (offering an optional `name` input, an unchecked `Project folder` checkbox `input[name="useProjectFolder"][value="1"][data-toggle-project-folder]` that reveals `input[name="projectRoot"][data-project-folder-input]` and optional `[data-project-folder-note]`, a `Cancel` link `[data-create-cancel]`, and a `Create workspace` submit button) submits `_plurnk/action` `workspace.create` over `/acp` followed by `session/new` (`session1`) and navigates to `/~/<workspace>#session1`. An empty `name` on a folderless creation allocates sequential `workspace1`, `workspace2`, … across active and archived workspaces (retrying on `409`); an empty `name` with `projectRoot` omits `name` so the daemon derives the folder basename; any explicit `name` is requested verbatim. Checking `Project folder` with a blank `projectRoot` reports `Enter a project folder path.` inline while preserving inputs. |
| Project-folder policy | Driven by `/acp` `initialize` `_meta.plurnk.policy.projectRoot`: `"unrestricted"` (or absent) presents the `Project folder` toggle and `projectRoot` input normally; `"confined"` presents them with a concise confined-directory hint without disclosing any host base path; `"none"` hides the project-folder controls and refuses folder submission while existing workspaces remain browsable. |
| Failure | Daemon Problem refusals (`409`, `400`, `422`, etc.) display their `detail` and `recovery` inline inside `#workspace-settings` (`[data-text="ws-settings-message"]` / `[data-text="ws-settings-recovery"]`) while preserving the user's `name` and `projectRoot` drafts. |

## §web-workspace-rename Workspace rename

The `Workspace` tab (`/settings/workspaces?workspace=<name>` under {§web-workspace-settings}) includes `#workspace-rename` inside its current-workspace card (`[data-active-workspace-card]`).

| Boundary | Contract |
|---|---|
| Form & `/acp` delivery | `#workspace-rename` carries a required `name` input pre-populated with the current workspace name and a `Rename` submit button (paired inline in its footer with `Archive` or `Unarchive`), submitting `_plurnk/action` `workspace.rename` `{ workspaceId, name }` over `/acp`. Success navigates to `/~/<new-workspace>#<session>` (or `/~/<new-workspace>` when no session is bound); refusals surface Problem `detail` and `recovery` inline while preserving the draft. |

## §web-session-creation Session creation

Unarchived `#workspace-tabs` bars carry a leading `+` link (`a[data-tab-new]`), `#workspace-empty` carries a `New session` link (`a[data-workspace-empty-new]`) when zero sessions exist, `<select data-scope-session-select>` offers `+ New session…` (`__new__`), and `Alt+N` on an unarchived workbench navigates to `/settings/sessions?workspace=<workspace>&new=1`, rendering a standalone `New session` view (`data-standalone-create="session"`, sub-tab strip hidden, `Cancel` link to `/settings/workspaces?workspace=<workspace>`) housing `form#session-create` and focusing `input[name="name"]`.

| Boundary | Contract |
|---|---|
| Form & `/acp` delivery | `form#session-create` (offering optional `name` and optional `title` text inputs, a `Cancel` link `[data-create-cancel]`, and a `Create session` submit button) refuses an explicit `name` already present in `workspace.sessions` (`includeArchived: true`) and submits `session/new` over `/acp` (`_meta.plurnk: { workspace, sessionName }`, allocating sequential `session1`, `session2`, … across workspace sessions when `name` is blank and retrying on `409`), followed by `session/set_title` when `title` is non-blank, then navigates to `/~/<workspace>#<session>`. Refusals display inline in `#workspace-settings` while preserving `name` and `title` drafts. |

## §web-workspace-archive Workspace archive and deletion

The `Workspace` tab (`/settings/workspaces` under {§web-workspace-settings}) includes `#workspace-archive`, `#workspace-unarchive`, and `#workspace-delete` on the current workspace card, and the `Service` tab (`/settings/service`) includes inline `Archive` / `Unarchive` and `Delete` row forms (`form[data-workspace-row-form]`) on every workspace in the standardized workspaces collection table.

| Boundary | Contract |
|---|---|
| Form & `/acp` delivery | `#workspace-archive`, `#workspace-unarchive`, and row archive/unarchive controls submit `_plurnk/action` `workspace.archive` `{ workspaceId, archived: true | false }` over `/acp`. Archiving the current workspace card navigates to `/`; unarchiving it navigates to `/~/<workspace>`; row actions update the collection table in place. `#workspace-delete` and row `Delete` controls require explicit browser confirmation (stating whether confined project files will be removed or external project files kept) before submitting `_plurnk/action` `workspace.delete` `{ workspaceId }` over `/acp`, navigating to `/settings/service` when deleting the active workspace or refreshing the workspaces list and storage summary in place otherwise. Refusals (such as active work) surface Problem `detail` and `recovery` inline. |

## §web-session-archive Session archive and title management

The `Session` tab (`/settings/sessions?workspace=<name>&session=<session>` under {§web-workspace-settings}) provides `#session-title` (`Save title`), `Fork` (`[data-session-fork]`), and `#session-archive` (`Archive`) / `#session-unarchive` (`Unarchive`) for the active session, while the `Workspace` tab (`/settings/workspaces?workspace=<name>`) provides inline `Archive` / `Unarchive` row forms (`form[data-session-row-form]`) in the workspace's standardized sessions collection table (`Active` / `Archived` / `All`).

| Boundary | Contract |
|---|---|
| Forms & `/acp` delivery | `#session-title` submits `session/set_title` `{ sessionId, title }` over `/acp`; `#session-archive` submits `session/archive` `{ sessionId }` and navigates to `/~/<workspace>#<next>` for a remaining unarchived session or `/~/<workspace>` (`#workspace-empty`) when none remain (never silently fabricating a replacement session); `#session-unarchive` and inline row forms submit `session/unarchive` `{ sessionId }` (also unarchiving an archived parent workspace via `workspace.archive` `{ archived: false }`). |

## §web-session-directory Model-session navigation
| Boundary | Representation |
|---|---|
| Membership | Every `origin: model` session matching the active/archived posture (`archived_at IS NULL` vs `archived_at IS NOT NULL`) appears once inside its owning workspace card in `#search-workspaces`, regardless of owner, lifecycle, reply count, title, or name spelling. On unfiltered loads, `/acp` `session/list` bounds sessions to `PLURNK_WEB_OVERVIEW_SESSIONS` (plus any gated sessions) with `PLURNK_WEB_OVERVIEW_EXCERPT_CHARS` excerpts and renders a `<p data-overview-omitted>` note when `omitted > 0`. Non-model bookkeeping sessions have no directory row or session page; their direct page URL renders a `404` error state. |
| Roots | Shown model sessions with `parentSessionId: null` (or whose model parent is outside the shown posture) form the workspace card's primary `<ul data-workspace-sessions>` list, ordered by most recent delivered reply (`reply.id` descending) with no-reply sessions following in daemon order. |
| Children | Immediate model children nest beneath their shown model parent inside an initially closed `<details>` disclosure, ordered by most recent delivered reply (`reply.id` descending) with no-reply siblings following in daemon order. |
| Card identity | Phrasing rows on `<header>` (for leaves) or `<summary>` (when `descendants.length > 0`): `<span data-session-identity>` carrying the lifecycle glyph (`[data-lifecycle]`), optional parent lineage (`<parent> >`), `<a data-session-link>` pointing to `/~/<workspace>#<session>` whose glyph reflects `data-session-kind` (`💬` `root`, `🐜` `work`, `🔱` `fork`) and whose `[data-session-headline]` displays `title` when set, else the opening loop `opening` excerpt from `notifications/snapshot`, `session/list`, or `loop/started`, else `#<name>` (accompanied by `<small data-session-handle>#<name></small>` whenever titled or prompt-headed), optional pending gate count (`[data-session-gates]`), optional child count (`[data-session-children]`), and right-aligned `[data-session-meta]` (`time[data-session-time]` formatted as relative age, plus an inline `Unarchive` form when archived), followed by a single-line preview (`[data-session-excerpt]`) showing a matched loop-prompt snippet when narrowing by `q` or the latest reply excerpt otherwise. Model parents are links; bookkeeping parents are escaped text, never fabricated session destinations. |
| Lifecycle and filtering | Project the supplied lifecycle with the same glyph vocabulary as the session statusline; the icon has a literal accessible name/title. `#search-controls` provides instant in-place filtering across workspace cards and session rows, and the `GET /notifications` Watch SSE stream (`notifications/snapshot`, `Last-Event-ID` replay, `session/replied`, `loop/started`, `loop/proposal`, `loop/interaction`, `loop/gate-settled`, `session/titled`) keeps workspace order, lifecycle, titles, opening prompts, reply excerpts, gates, and membership live in place. |
| Background | Model sessions with an immediate non-model parent begin branches in one collapsed `<details data-workspace-background>` (“Background work”) section inside their workspace card, ordered by most recent delivered reply. Omit it when empty. No A2A-specific classification or reparenting. |
| Disclosure | Leaves (`descendants.length === 0`) render `<article><header>…</header></article>` with no empty or inline-fetch disclosure; parents with shown children render `<article><details><summary>…</summary><ul>…</ul></details></article>`. Activating a session, parent or workspace link navigates directly; activating the summary elsewhere toggles child sessions. |
| Parent on session page | `/settings/sessions` shows the bound session's actual parent (`Parent: <name>`): a `/~/<workspace>#<parent>` link for a model parent, escaped text for a bookkeeping parent, omitted for roots. |
| Placement | Session trees belong to workspace cards on `/settings/search`. Workspace session pages use `#workspace-tabs` under {§web-workspace-tabs} and `#session-descendants` under {§web-session-descendants} for live descendant navigation; no duplicated page-load tree. |
| Integrity | Duplicate identities, absent referenced parents and cyclic model parentage are internal contract failures; never silently omit unarchived sessions or invent sessions. |

Rendering and expansion perform no attachment, inference, ownership change or
daemon mutation. Live `GET /notifications` updates reconcile workspace cards and
session rows in place while preserving open child disclosures and focus. Opening
a session page may observe it under {§web-session-observer}, never control it.

## §web-workspace-tabs Workspace session workbench

| Boundary | Contract |
|---|---|
| Placement & Google Sheets-style bottom bar | Workspace session documents (`GET /~/<workspace>`) render `<nav id="workspace-tabs" aria-label="Workspace sessions" data-tab-count="N">` at the bottom edge of the viewport after `<footer id="session-status">`. On `>= 768px` (`48rem`, or `<noscript>`), `#workspace-tabs` displays a Google Sheets-style bottom bar: leading `+` link (`a[data-tab-new]` to `/settings/sessions?workspace=<workspace>&new=1`) and a horizontally scrollable `<ul>` of tabs in stable creation order (`id ASC`, children grouped immediately after their parent; `data-tab-count="0"` hides `#workspace-tabs`). Below `768px` with JavaScript enabled, `#workspace-tabs` hides while the collapsed top bar (`WSLabel#SessionLabel`) links directly to `/settings/workspaces?workspace=<workspace>` and `/settings/sessions?workspace=<workspace>&session=<session>`. Every tab renders `<a data-tab-session="<session>">` (`aria-current="true"` on the selected session, with no `▾` caret) displaying `title` when set or `#<name>` otherwise, followed on unarchived tabs (in unarchived workspaces) by a sibling `<button type="button" data-tab-archive aria-label="Archive #<session>" title="Archive">×</button>`. |
| Database-driven membership & inline archive | Membership is strictly database-driven (`archived_at IS NULL`) with zero client-side hiding heuristics or browser-persisted pin lists: every unarchived `origin: model` session in the workspace (`💬` `root`, `🔱` `fork`, `🐜` `work`) appears in `#workspace-tabs`, ordered by creation (`id ASC`) with child sessions grouped immediately after their parent; an explicitly visited archived `#<session>` appears only while selected (with `data-archived="true"` and its `×` button hidden). Clicking `×` (`button[data-tab-archive]`) submits `session/archive` over `/acp` for that tab: archiving an inactive tab removes it immediately without disturbing the active WebSocket; archiving the active tab switches to a remaining unarchived tab or renders `#workspace-empty` when zero unarchived sessions remain; daemon refusals (such as active work) surface inline diagnostics without mutating tabs. |
| Active-tab settings & `0ms` switching | Clicking an inactive tab switches `#<session>` in `0ms`; clicking the already-active tab (`aria-current="true"`) opens `Session` settings (docked in `#companion-pane` on `>= 64rem` under {§web-companion-pane}, or full-page `/settings/sessions?workspace=<workspace>&session=<session>` under {§web-workspace-settings}). Selecting `#<session>` (via `#workspace-tabs`, `#session-descendants`, actor links, slash commands, or browser Back/Forward `hashchange`, ignoring `#footnote-*` anchors) swaps detached `<main>` and `<footer id="session-status">` panes in place before `#workspace-tabs` from `#workspace-session-main` and `#workspace-session-footer` templates. Each mounted session pane connects its `SessionAgent` over WebSocket (`ws(s)://<acp-host>/acp` via `createWebSocketStream`). |
| Live updates & keyboard | One browser-shared daemon-wide `GET /notifications` Watch SSE hub (`BroadcastChannel` + Web Locks leadership with `localStorage` lease fallback on plain HTTP, `notifications/snapshot` + `Last-Event-ID` replay + `session/replied`) feeds `#workspace-tabs` across all open tabs on the origin without exhausting HTTP/1.1 connection pools, materializing newly created sessions, removing archived or deleted sessions, updating `data-tab-count`, titles (`session/titled`), lifecycle and gate badges (`🚦`), and refreshing `/~/<workspace>#<session>` in the address bar on `workspace/renamed` without polling or raw `log/entry` scraping. `Cmd/Ctrl+K` opens `/settings/search` (carrying active workspace/session context), and `Alt+1`…`Alt+9`, `Alt+[`, `Alt+]`, and `Alt+N` (`/settings/sessions?workspace=<workspace>&new=1`) switch or create workspace sessions without horizontal page overflow at `320px`. |

## §web-workspace-settings Settings, subsystem management, and About

```mermaid
flowchart TD
    Top["Top-level Settings nav: Search · Service · Host tabs… · Help"]
    Top --> Search["/settings/search: single-layer live directory"]
    Top --> Svc["Service tree: containment scope bar + scope-accurate sub-tabs"]
    Top --> Ext["/settings/<id>: top-level PLURNK_WEB_SETTINGS_TABS (no second layer)"]
    Top --> Help["/settings/help: Keyboard shortcuts + Slash commands + #about"]

    Svc --> ScopeSvc["Scope Service: Service (/settings/service) · Models · Personas · Skills · MCP · Environment"]
    Svc --> ScopeWs["Scope Workspace: Files (/settings/members) · Workspace (/settings/workspaces) · Models · Personas · Skills · MCP · Environment · Schedule"]
    Svc --> ScopeSess["Scope Session: Session (/settings/sessions) · Models · Personas · Environment"]
```

| Boundary | Contract |
|---|---|
| Progressive-disclosure hub & containment scope bar | `GET/HEAD /settings/<section>[?workspace=<name>[&session=<session>]]` serves a dedicated full-bleed Settings document (`data-page="settings"`, `data-settings-section="<section>"`, mounted directly as `<section id="workspace-settings">` inside `main` with no modal card chrome), featuring a consolidated single-row `<header data-settings-chrome>` containing the brand identity (`🐹 Plurnk` by default or branded via {§web-brand}, visually clipped on mobile `<= 48rem` to give tabs room while retaining its accessible `<h1>`), `<nav aria-label="Settings sections"><ul data-settings-nav>` with 3 built-in top-level tabs (`search`, `service`, and right-aligned `help` via `margin-inline-start: auto`) plus any host extension tabs under {§web-settings-extensions} between `Service` and `Help`, a `[✕]` close control (`[data-settings-close]`, alongside `Escape` when unfocused/without an open dialog or combobox), a dedicated semantic feedback callout (`[data-settings-feedback]` with `data-feedback-level="idle\|info\|success\|warning\|error"`, dynamic `role="alert"`/`role="status"`, and dismiss control), and only the active section's panel (`aria-current="page"` on the active top-level tab, with `#workspace-settings` carrying `aria-busy="true"` positioned in the header without shifting content vertically until active-section mounting and hydration settle). `search`, host extension tabs, and `help` render zero second-layer chrome. Every section inside `Service` (`service`, `workspaces`, `sessions`, `models`, `mcp`, `skills`, `schedule`, `personas`, `members`, `env`) derives its containment scope strictly from URL depth (`!workspace` → `"service"`, `workspace && !session` → `"workspace"`, `workspace && session` → `"session"`, bounded to the section's supported scopes) and renders a single-row horizontally scrollable containment scope bar (`<nav aria-label="Configuration scope" data-service-scope-bar data-active-scope="service\|workspace\|session">`: `[Service] › [Workspace ▾] › [Session ▾]`, with start-aligned `<select>` controls and compact `2.25rem` bound carets) above `<nav aria-label="Service sections"><ul data-service-subnav>` containing only the horizontally scrollable labeled sub-tabs with a contract at that scope (`Service`: `Service · Models · Personas · Skills · MCP · Environment`; `Workspace`: `Files · Workspace · Models · Personas · Skills · MCP · Environment · Schedule`; `Session`: `Session · Models · Personas · Environment`; hidden on standalone `?new=1` creation views; retaining readable text labels and `>= 40px` touch targets across desktop and mobile viewports). Clicking `Service` travels upward to `Service` scope (`/settings/<dest>`, unselecting `<select data-scope-workspace-select>` and hiding the session segment); clicking `<Workspace>` travels upward to `Workspace` scope (`/settings/<dest>?workspace=<name>`, unselecting `<select data-scope-session-select>`); selecting a workspace or session in the scope `<select>` travels downward into that scope (preserving the active sub-tab across multi-scope sections `Models`, `Personas`, `Environment`, `Skills`, and `MCP`, or falling back to `Service` `/settings/service`, `Workspace` `/settings/members` (`Files`) when the chosen workspace has a bound project folder or `/settings/workspaces` (`Workspace`) when folderless, or `Session` `/settings/sessions` when the active sub-tab has no contract at the target scope). `GET /settings/` redirects `303` to `/settings/search` and `GET /settings/about` redirects `303` to `/settings/help#about` (both preserving query parameters); unknown `/settings/<slug>` returns `404`. Workbench header links (`Search`, `WSLabel` → `/settings/workspaces?workspace=<name>` at `Workspace` scope, `#SessionLabel` → `/settings/sessions?workspace=<name>&session=<session>` at `Session` scope), active `#workspace-tabs` tabs, composer-adjacent `#session-model`/`#session-effort` → `/settings/models?workspace=<name>&session=<session>` at `Session` scope, and bare inspection/`list` slash commands under {§web-session-commands} deep-link directly to their owning `/settings/<section>` page (or dock directly in `#companion-pane` on `>= 64rem` under {§web-companion-pane}), exposing both `← WSLabel[#SessionLabel]` (`[data-settings-back]`) and `[data-settings-close]`. Loading an explicit missing or unrepresentable `workspace` renders an in-page `404`; non-search pages subscribe to the shared daemon-wide `GET /notifications` SSE hub (`config/changed`, `workspace/*`, `session/*`, `functionality/changed`, `session/policy`) filtered to their bound workspace for live updates. |
| Transport and scope | Concurrent management requests (`_plurnk/action`, `providers/list`, `session/options`, `session/fork`, `session/archive`, `session/unarchive`, `session/set_title`, or `session/set_config_option`) sharing an endpoint and auth header multiplex over one ref-counted official HTTP ACP client (`DELETE /acp` once in-flight work settles), carrying `workspaceId` alongside optional `sessionId` (`<workspace ID>#<session name>` when a session is bound) and OIDC bearer credentials under {§web-oidc}; daemon-scoped actions (`models.list`, `models.providers`, `service.*`, `workspace.list/create/attach`) omit workspace/session context. Passive tab hydration reads options via side-effect-free `session/options`, never `session/resume`, and never swallows rejected daemon calls. |
| Search (`/settings/search`) | Mounts the single-layer live Search & Directory view under {§web-search} and {§web-session-directory}. |
| Service (`/settings/service`) | Scope `service` default entity tab (`Service`): renders an optional `<section data-service-storage>` card populated from `service.storage.status` (`{ refresh: true }`, hidden cleanly when unsupported by older daemons) showing storage quota state badge (`Unlimited` / `Normal` / `Low space` / `Full`), byte usage / quota readout, physical breakdown (`DB`, `WAL`, `State`, `Files`, and `Reclaimable`), and a `Reclaim free space` button (`[data-storage-reclaim]` invoking `service.storage.reclaim`), a `<section data-service-export>` card offering authenticated `GET /share` browser downloads (`[data-export-service="sqlite"]` whole-database `.db` snapshot and `[data-export-service="digest-tar"]` whole-database `.tar.gz` digest) alongside the unredacted-data notice (`[data-export-notice]`), followed by the shared collection bar (`Active` / `Archived` / `All` + search filter + smart single-page-aware 10-per-page pagination) above the responsive workspaces list (`ul[data-entity-list="flat"][data-workspaces-rows]`, projecting name, folder, status badge, and `Archive`/`Unarchive`/`Delete` actions), kept live via `/notifications` (`workspace/*`, `storage/changed`). |
| Workspace (`/settings/workspaces`) | Scope `workspace` default entity tab (`Workspace`), or standalone `New workspace` creation view on `?new=1` under {§web-workspace-creation}: renders the active-workspace card (`[data-active-workspace-card]` with optional bound project-folder path `🗂️ <code>…</code>`, `#workspace-rename` / `#workspace-archive` / `#workspace-unarchive` / `#workspace-delete` under {§web-workspace-rename} and {§web-workspace-archive}, and `[data-workspace-export]` with `[data-export-workspace="digest-tar"]` downloading `GET /share?format=digest-tar&workspaceId=<id>` alongside `[data-export-notice]`) and the shared collection bar (`Active` / `Archived` / `All` + search filter + smart 10-per-page pagination) above the workspace's responsive model sessions list (`ul[data-entity-list="flat"][data-sessions-rows]`, projecting `#<session>`, lineage/title details, status badge, and `Archive`/`Unarchive` actions). |
| Session (`/settings/sessions`) | Scope `session` default entity tab (`Session`), or standalone `New session` creation view on `?new=1` under {§web-session-creation}: renders the active-session card (`[data-active-session-card]` with `#<session>` heading, optional `Parent:` lineage link, and `#session-title` / `#session-archive` / `#session-unarchive` / `Fork` under {§web-session-archive}). |
| Models (`/settings/models`) | Contextual perspective over model configuration across all 3 scopes (`data-panel-scope="service\|workspace\|session"`, derived from URL depth): at `service` scope (`/settings/models`), renders service model defaults (`form[data-models-defaults-form]` for `PLURNK_MODEL`, `PLURNK_PROVIDERS_EFFORT`, and `PLURNK_MODEL_CHILD` via `service.config.{list,set,unset}`), `Providers & API keys` (`details[data-providers-disclosure]`, showing `(<N> ready)`, auto-opened when no models are configured, default-filtered to ready/configured providers with live search across all catalog providers & env keys, opt-in `Show unconfigured`, responsive disclosure list `ul[data-entity-list="disclosure"][data-providers-rows]` preserving open state and auto-expanding on narrow search `<= 3` matches or active key edit, parsed `ModelReadiness.causes` status badges, inline `Set` / `Override` / `Edit` / `Reset` key editors gating `Reset` strictly to `origin === "service"` and hiding untouched default `BASE_URL` knobs) backed by `models.providers` and `service.config.{set,unset}`, `Model aliases` heading + `+ Add alias` (`PLURNK_MODEL_<alias>`), responsive `PLURNK_MODEL_<alias>` list (`ul[data-entity-list="flat"][data-models-alias-rows]` with `Set default`, `Set as child`, `Remove`), and `Model catalog` (`Set default` / `Set as child`); at `workspace` scope (`/settings/models?workspace=<name>`), renders workspace model defaults (`form[data-models-defaults-form]` for `PLURNK_MODEL`, `PLURNK_PROVIDERS_EFFORT`, and `PLURNK_MODEL_CHILD` via `workspace.config.{list,set,unset}` with inherited provenance and `Reset to inherited`), `PLURNK_MODEL_<alias>` list (`Use for workspace` / `Use as child`), and `Model catalog` (`Use for workspace` / `Use as child`); at `session` scope (`/settings/models?workspace=<name>&session=<session>`), renders the active-session model form (`form[data-models-session-form]` with growing live-search `model` combobox, shrinking dynamically synced `effort` select defaulting to the selected model's default on switch, `childModel` combobox with `inherit`, and `Apply` button), `PLURNK_MODEL_<alias>` list (`Use in session` / `Use as child`), and `Model catalog` (`Use in session` / `Use as child`). Across all 3 scopes, the configured (`availability: "configured"`), debounced, searchable, provider-filterable, `Min $/1M` / `Max $/1M` input-price-filterable, sortable (`selector`, `cost-asc`, `cost-desc`, `context-desc`), paginated `models.list` (`limit: 10`) catalog renders as a semantic comparative `<table>` on wide settings containers (`@container settings (inline-size > 54rem)`) and transforms into stacked responsive cards at `<= 54rem` (including inside the docked Companion Pane), displaying `Selector`, `Name` with `capabilities.inputModalities` badges (`🖼️` `Image input` / `🎵` `Audio input` / `📄` `PDF input`, omitted on text-only models), comma-formatted `Context`, `Price (/1M)` with detail tooltip, human-readable `Showing X–Y of Z` pagination, and scope-matched 1-click actions (plus `Edit` pre-fill with route combobox on editable service aliases) while keeping controls above the search bar stationary. |
| Environment & Subsystem families (`/settings/env`, `mcp`, `skills`, `schedule`, `personas`, `members`) | One table-driven controller backs `env`, `mcp`, `skills`, `personas`, and `members` (`Files`) alongside a dedicated Schedule & Macro Control Panel (`schedule`, `web/schedule-panel.js`) without stacked `<dialog>` modals. Every collection panel leads directly with its inline `<details data-family-disclosure>` (`+ Set variable`, `+ Add server`, `+ Add skill`, `+ Add schedule`, `+ Add persona`, `+ Add rules`). `env` (`Environment`) renders scope-editable configuration entries (`{service,workspace,session}.config.{list,set,unset}` composed with `{service,workspace,session}.env.{list,discover,replace,enable,disable,remove}`) as responsive flat lists (`ul[data-entity-list="flat"]`) grouped by effective origin in precedence order (`Session`, `Workspace`, `Service`, `Host environment`, `Defaults`, omitting empty groups) beneath `+ Set variable` (`Discover` + `[data-env-set-form]`) and live `[data-env-controls]` (`input[data-env-filter]` + unchecked-by-default `input[data-env-show-readonly]` `Show read-only` toggle): checking `Show read-only` lazily fetches broader tiers (`service.config.list`, `workspace.config.list`) when absent and appends non-editable / inherited read-only entries faded (`data-env-readonly="true"`) with truthful provenance (`inherited (host · service-only)`, `inherited (workspace)`, `default (service-only)`, or `locked (host)`). Non-secret configuration entries show their effective value while secrets and subprocess entries show `••••••••`; entries inherited from a broader tier that are editable at the active scope expose `Override` (`[data-env-override]`) opening an inline editor (`[data-env-inline-form]`, using `<select>` for enumerated policy/effort keys and `<input>` otherwise); entries owned by the active scope expose `Edit` (`[data-env-edit]`) plus `Reset` (`[data-env-reset]`, calling `${scope}.config.unset`) on configuration entries or `Enable`/`Disable`/`Unset` (`[data-env-unset]`, calling `${scope}.env.remove`) on subprocess entries. Multi-scope Functionality families (`mcp`, `skills` at `service` and `workspace`; `personas` at `service`, `workspace`, and `session`, bounded by `policy.familyScopes` for definition scopes) render responsive `<details data-entity-disclosure>` disclosure lists (`ul[data-entity-list="disclosure"][data-family-rows]`, preserving expanded state across refreshes, showing scannable primary/subtitle/status summaries that expand to full untruncated facts, inline instructions previews `<pre data-family-body-preview>` for personas, and tiered actions including 1-click `Edit` pre-fill on editable scopes), follow the active URL scope, dispatch `${scope}.${family}.${verb}` on definition scopes, and enable `Remove` strictly for entries owned by the active scope (`origin === scope`). At `service` and `workspace` scopes, `personas` renders `form[data-default-persona-form]` (`PLURNK_PERSONA` default persona for new root sessions with origin provenance and `Reset` override control, displaying honest `default` / `available` / `disabled` / `unavailable` status pills); at `session` scope, `personas` hides definition-creation/removal controls and renders `form[data-session-persona-form]` (`Active session persona` `none` or `<alias>` via `session/options` and `session/set_config_option` `persona`) above the merged available personas list (`workspace.personas.list` with `selected` / `available` badges and 1-click `Use in session`). `mcp`, `skills`, `personas`, `schedule`, and `members` mount the shared collection filter/pagination bar (`query` debounced live search, family-appropriate `state` selector, `Showing X–Y of Z`, and 10-per-page `Previous`/`Next` controls bound to `*.list` `offset`/`limit` that hide redundant disabled pagers when `data-single-page="true"`, hide unfiltered empty-collection bars when `defaultState === ""`, and clamp offset after removals). In `mcp`, both `Service` and `Workspace` scopes support repeatable multi-key per-server encrypted secrets (`+ Add secret key` in `+ Add server`, passed inline on `{service,workspace}.mcp.replace` for atomic initial admission, plus an inline `[data-mcp-secrets-box]` `Keys` drawer on existing server rows showing write-only key names, inherited service key names, per-key `Remove`, and multi-key `+ Add secret key` / `Save keys`, falling back to `env` when unset) and optional repeatable HTTP `headers` rows (`+ Add header`, rejecting explicit `Authorization` when Bearer or OAuth mode is active, and pre-filling on `Edit`) on `streamable-http` servers. `members` (`Files`) leads with `+ Add rules` containing a debounced inline live preview (`workspace.members.discover` `{ query, limit: 10 }`) showing `x matches` and up to 10 matching paths as you type. `schedule` provides a guided Schedule & Macro Control Panel: a timing builder (`Manual`, `Run once`, `In…` relative timer, `At date & time`, `Repeating` frequency/time/day presets, and `Custom cron / RRULE`) with debounced `workspace.schedule.discover` live occurrence preview and optional `catchup` control; dual `Prompt session` (session combobox + optional workspace `persona` selector + prompt) and `Run steps (macro)` (ordered step builder with reorder/duplicate/remove, live Server + Tool ARIA comboboxes backed by built-in `plurnk` tools, `workspace.mcp.list`, and `entry.read` `mcp:///<server>.json` schemas filtering turn-only verbs, schema-aware guided argument inputs synced bidirectionally with raw JSON, and optional `aside`) modes; full-sized `Reset` and `Save schedule` footer buttons; responsive disclosure rows (`ul[data-entity-list="disclosure"]` with `Macro`/`Prompt` badge, human rule summary & next occurrence, action/step chain summary, `open`/`done`/`fail` obligation badge, and `Run now`, `Edit`, `Done`/`Reopen`, `Enable`/`Retry`/`Disable`, `Remove` controls inside each disclosure body); and an inline execution receipt drawer (`[data-schedule-receipt]`) showing per-step `results` (`status`, `uri`, `preview`, `problem`) and `409 already-done` (`Reopen`) / `409 already-running` recovery cues. Successful saves collapse `[data-family-disclosure]`; refusals keep it open with inline Problem `detail` and `recovery`. |
| Help & About (`/settings/help`) | Single-layer view rendering platform-aware `Keyboard shortcuts` (`<dl aria-label="Keyboard shortcuts">`), a live-filterable `Slash commands` reference (`<ul aria-label="Supported commands">`, pre-filtered when `cmd=<name>` is present in the query string), and `<section id="about" data-about-section aria-label="About">` (`<dl data-about-facts>` displaying `@plurnk/plurnk-service` version from `/acp` `initialize` `response.info.version`, `@plurnk/plurnk-web` version from `data-web-version`, `MIT` license, and configured `PLURNK_WEB_ABOUT_LINKS`). `GET /settings/about` redirects `303` to `/settings/help#about` preserving query parameters. |
| Daemon policy reflection | Every `/acp` `initialize` handshake records `_meta.plurnk.policy` (`projectRoot`, `families`, `familyScopes`, `mcp`, `skills`) in `web/endpoints.js`. `/settings/<section>` hides family sub-tabs absent from `policy.families` or `policy.familyScopes` at the active scope (reporting unavailability if deep-linked), hides `members` (`Files`) when `policy.projectRoot === "none"` or the active workspace is folderless (`projectRoot === null`), limits `mcp` workspace server creation to `policy.mcp.workspaceTransports` (hiding `+ Add server` when empty while keeping operator servers visible, and noting `publicOnly`), adapts `skills` source controls to `policy.skills.workspaceSources` intersected with local usability under `policy.projectRoot` and the active workspace folder (hiding `+ Add skill` when empty and hiding Git-only `ref` when `git` is disallowed), and keeps `personas` local file-path controls available when `policy.projectRoot === "unrestricted"` or when `"confined"` on a rooted workspace (restricting to inline creation when `"none"` or `"confined"` without a workspace folder). |
| Diagnostics and reflow | `/settings/<section>` uses the `72rem` directory measure (`--plurnk-search-measure`) and `@container settings` / `@container entity-list` inline-size queries so full-page and docked layouts adapt to actual container width rather than viewport width. Daemon refusals (including `409` active-work restrictions and validation Problems) render inline with their `detail` and `recovery` while preserving unsaved form inputs. Every entity list (`ul[data-entity-list="flat"\|"disclosure"]`), table, and `Model catalog` card view adapts natively from `1280px` down to `320px` and inside docked Companion Panes without horizontal page overflow. |

## §web-session-observer Read-only session status

Each session pane mounts `<footer id="session-status">` with the daemon's qualified session identity (`<workspace ID>#<session name>`). URLs and breadcrumbs retain readable names; renaming a workspace does not redirect an already-open observation to another session. No credential appears in the document.

```mermaid
stateDiagram-v2
    [*] --> Connecting
    Connecting --> Connected: authoritative status
    Connected --> Connecting: session terminal
    Connecting --> Disconnected: refusal / transport or intake failure
    Connected --> Disconnected: shutdown / transport or intake failure
    Connected --> Interrupted: input required, observation stays live
    Interrupted --> Connecting: another client settles input
    Interrupted --> Connecting: explicit review / reconnect / Stop
    Disconnected --> Connecting: explicit reconnect
    Disconnected --> Connected: passive backoff / online / visible recovery
    Disconnected --> SignedOut: recovery sign-in refused
    Connecting --> SignedOut: sign-in refused
    Connected --> SignedOut: credential revoked
    Connecting --> Closed: page departure
    Connected --> Closed: page departure
    Closed --> Connecting: browser restores page
```

| Boundary | Contract |
|---|---|
| Transport | A fresh official ACP client using `/acp` (`initialize` advertising `capabilities.session.commands.skill`, then `session/resume` with `replayFrom: { type: "start" }`) and the qualified `sessionId` supplied by the pane. No forwarded workspace, action or control claim. `replay_complete` ends historical replay buffering immediately so subsequent live thought chunks and error Problem notices on the resume stream are observed as live, while snapshot and initial state projection settle with `ResumeSessionResponse` (falling back to settlement if `replay_complete` is omitted). A pending review keeps its current client instance and open ACP connection until its held `session/request_permission` or `elicitation/create` requests settle. The SDK and `SessionTranslator` own notification parsing, replay and state updates; a fresh attachment rediscovers current conversation and interrupt continuations. |
| Credentials | Before each connection, attach credentials under {§web-oidc}; unauthenticated loopback/proxy sessions send no Authorization header and issue zero preflight requests. |
| Continuity | Standard successful/cancelled turn responses (`stopReason: end_turn | cancelled`), or a `state_update` / JSON-RPC error carrying a session terminal in `data.plurnk.terminal`, ends the delivery; reconnect passively to watch subsequent work. A held observation may finish when its gate settles, before the session concludes: only daemon status/terminal evidence establishes the session outcome. A protocol/credential failure stops observation. An interrupt applies {§web-session-input} and {§web-session-approval}. Never retry work or infer completion from transport closure. |
| Disconnection | Transport/protocol failure, admission refusal, or daemon shutdown immediately enters `disconnected`, shows a semantic error `article` card with the initial failure's diagnostic, retains clearly stale last-observed values with frozen clocks, and offers a native Reconnect form inline in the card header beside the connection label. Credential-response failures describe the status or invalid format, never response bytes or headers. Its enhanced submission cancels any pending backoff and reattaches immediately without navigation, preserving the draft; it never resubmits input. When no mutating prompt or gate decision is in flight or unconfirmed, transient passive-observation losses (stream closure, network failure, `408`, `429`, or `5xx`) schedule bounded jittered exponential-backoff recovery (`1.5s` base up to `30s`, keeping `disconnected` and the initial diagnostic steady without flicker until reattachment succeeds) and retry immediately on `window` `online` or `document` `visibilitychange` to `visible`. Deterministic client/authority/contract refusals (`401`, `403`, `404`, `409`, `422` and malformed protocol or credential payloads) and failed mutating submissions never auto-retry. A revoked/expired browser session (`401`) transitions to `signed-out` and offers native sign-in instead. |
| Intake | A notification the page cannot take in (an invalid Problem, notice, stream outcome, activity row or history page) ends the observation as a protocol failure, with that failure's diagnostic. |
| Page lifetime | `pagehide` closes the observation and stops local timers without cancelling the session. A restored page opens a fresh observation. Hidden tabs do not claim or cancel work. |
| Projection | Public state supplies identity under {§web-session-identity}, status under {§web-session-status}, the complete descendant census under {§web-session-descendants}, and standard ACPv2 `state_update.background` and `cursor_update` entries (`state.background` and `state.cursors`; `session/fork` forwards optional `cursorId`). The browser keeps no accounting ledger, inferred topology or transcript cache. |
| Elapsed | Measure the latest loop from daemon `claimedAt` to `terminatedAt`, or the current clock while connected. Update seconds locally; freeze on disconnect. No claim time means unknown. Local clock arithmetic never changes daemon lifecycle or accounting. |
| Presentation | The compact footer under {§web-session-status} uses native HTML and OTM text/state projection, ordinary light/dark substrate styling, no application classes or imperative styling. Connection changes and errors are announced separately; ticking gauges are not live announcements. A healthy connection needs no persistent “Connected” label. |

Opening the page submits no message, resolves no gate, and cancels no work. Message
submission and explicit cancellation belong to {§web-session-input}.

## §web-session-identity Current names, fixed observation

| Boundary | Contract |
|---|---|
| Binding | The document's qualified session ID is immutable for its lifetime. Workspace state must identify that same workspace; a different ID is a contract failure, not permission to retarget observation. |
| Names and navigation | Each supplied workspace state refreshes the workspace breadcrumb, document title, project-folder label and workspace-relative navigation destinations using the shared directory codec. Session and parent names remain document facts. An idle connection does not discover a rename until the daemon supplies updated state or a new attachment snapshot. No polling or browser name registry. |
| Folder | Apply {§web-workspace-folder} on session pages too: compare the supplied name and folder label exactly, never abbreviate or resolve filesystem paths in the browser. |
| Location | The session pane never mutates `location` directly; on `/~/<workspace>`, the enclosing workbench updates `/~/<new-workspace>#<session>` via `history.replaceState` on `workspace/renamed` under {§web-workspace-tabs}. Current breadcrumb and parent links use the latest supplied workspace name; sign-in and reconnect destinations follow it too. An old URL still returns 404 after a rename, rather than becoming an identity alias. |

## §web-session-status Live session and workspace facts

| Surface | Projection |
|---|---|
| Document | A body-level footer contains the control and right-aligned telemetry strip (`[data-status-line]`, `justify-content: space-between`) directly above the composer across all viewports: model (`#session-model`, `🎲 <model>`) and effort (`#session-effort`) links to `/settings/models?workspace=<name>&session=<session>` (docking **Models** in `#companion-pane` on `>= 64rem` under {§web-companion-pane}), active session activity (`lifecycle`, optional lane `queue` position `Queued #<pos>/<depth>` from `_plurnk_telemetry` `turn_queued`, `elapsed`, `descendants`, `gated`, `wait`, `inbox`, `preparation`, `activity`), and a compact `<details id="session-usage">` (`ⓘ`) disclosure for cumulative input/output tokens, context occupancy, and USD cost. Each field has an accessible name independent of CSS-generated glyphs and separators. |
| Visibility | Before initial ACP state arrives (`:not([data-lifecycle])`), `[data-status-line]` stays hidden so unknown state never invents zeros; once `lifecycle` is supplied, `[data-status-line]` remains steadily visible regardless of composer focus, and `<p role="status">Connecting…</p>` stays suppressed across routine `connecting` reattachments so it never flashes between turns. Transient `preparation`, `activity`, and `inbox` indicators use a sub-quarter-second CSS reveal threshold so sub-frame packet-weighing/dequeue blips never strobe above `#session-message`. `#session-usage` keeps token/cost counters tucked inside `ⓘ` by default while surfacing `[data-usage-context]` (`context-high`) inline on the summary when context occupancy reaches `75%` or higher. |
| Session | `plurnk.status` supplies lifecycle and durable model/effort, falling back before a session's first loop to the active `PLURNK_MODEL` default in `plurnk.providers` and `configOptions`. Show the alias, otherwise provider/model, with supplied effort; retain the full route and effort source in its description. Only when neither a durable session model nor an active default is selected does it say “No model”; `#session-effort` hides when `[data-text="effort"]` is empty while `#session-model` remains reachable across desktop and mobile viewports. Completed lifecycle has no visible indicator; other supplied states retain theirs. Durable session approval mode (`configOptions` `configId: "mode"`, projected onto `#session-status[data-approval-mode]`) governs `button[form="session-compose"]`: 🔥 when `#session-status[data-approval-mode="accept"]` and 🐹 otherwise (`review` or `reject`), toggled via `Shift+Tab` or `/yolo` under {§web-session-commands} or configured as `PLURNK_SERVICE_PROPOSALS` in `/settings/env`. Descendant counts and pending gates follow {§web-session-descendants}. |
| Clocks | Elapsed follows {§web-session-observer}, not the browser session, and is omitted without a claim timestamp. `wait` shows whole seconds remaining, rounded up and clamped to zero, with the supplied deadline on its native time element. A null deadline clears it. Expiry neither changes lifecycle nor claims completion or resumption. Both clocks repaint only while connected or awaiting input, and freeze when delivery is unavailable. |
| Context | Root `budget` supplies context occupancy/capacity. Show percentage/capacity (for example, `11%/650k`) inside `#session-usage` when both values are known and capacity is positive (and inline on `context-high` at `>= 75%`); descriptions retain exact supplied values. Unknown input clears the field. |
| Accounting | Show daemon cumulative session-and-descendant input/output tokens and USD cost inside `#session-usage`, never a page-local ledger. Cost is the last list item in document order. Tokens use compact notation; cost uses four fractional digits, with a nonzero amount below display precision shown as less than that precision, never zero. Missing totals show `?`; a supplied known subtotal may precede `+ ?` but never becomes a total. |
| Workspace activity | Show current preparation phase and family/alias, and indexing phase with the supplied percentage when present. Retain the indexing message as a description. Empty preparation and null activity clear their fields. |
| Inbox | Show a count only when accepted-unobserved messages exist. It describes observation, not execution or a promise that a terminated loop will consume them. |
| Continuity and admission | Project the SDK's complete state after snapshots and deltas. Native disclosures remain open across updates; names, messages and other supplied strings are literal text. Disconnected values remain visibly stale under {§web-session-observer}. |

## §web-session-descendants Live descendant navigation

| Boundary | Contract |
|---|---|
| Authority | `status.descendants` is the daemon's complete census beneath the bound session. Render every supplied session once, nested by `parentSessionId`, preserving sibling order; do not infer sessions or activity from transcripts, query the directory, or merge successive censuses. This live subtree is distinct from the workspace navigation snapshot under {§web-session-directory}. |
| Counts | Alive direct children are roots of that census whose lifecycle is queued, running or parked. “Descendants awaiting input” counts sessions at any depth with `gates > 0`, not the number of gates. Show each session's exact gate count beside its kind and lifecycle; a pending gate does not change its lifecycle locally. |
| Document | A native disclosure in the footer shows the descendant count, describing active direct children in its accessible name. It is initially closed and absent from presentation when the census is empty, with no placeholder. Opening it reveals nested `ul/li` lists, real named session links and separate child disclosures; leaves have no child disclosure. Names and facts are literal text. Destinations use the current supplied workspace name and shared directory codec. |
| Continuity | A replacement census updates membership, facts and counts. Every surviving session keeps its row's node, and with it focus and an open child disclosure, whether or not its facts changed; only a row out of place moves, and new branches start collapsed. Workspace renames update links without retargeting the bound session or changing browser history. Disconnection leaves visibly stale evidence, not an invented empty tree. |
| Integrity | Duplicate identities, cycles, or roots pointing to different absent parents are contract failures. A census may reference only its one excluded bound session as the roots' parent. No silent reparenting, dropped sessions, hierarchy inferred from names or client-owned lifecycle. |

## §web-session-diagnostics Observed notices and Problems

| Boundary | Contract |
|---|---|
| Intake | The current ACP client's `onSessionUpdate` receives `notice` updates carrying `_meta.plurnk.notice` or `_meta.plurnk.problem`. Validate each through its public contracts validator. Routine loop and turn progress notices (`engine:lifecycle`, `engine:turn`, non-failed `engine:derivation` search progress) are owned by session status and conversation, not diagnostics. Unknown sessionUpdate variants are not interpreted as diagnostics. These nonterminal updates never change lifecycle, end observation, resume an interrupt or enter the conversation. |
| Document | A separate native `#session-diagnostics` list uses {§web-card-disclosure} with no visible section heading or disclaimer paragraph. Its header contains the literal Notice message (otherwise source/kind) or Problem title beside its severity glyph. Distinct Problem detail, diagnostic and recovery form an initially collapsed literal body, without duplicating the title. Accessible naming conveys severity, source/kind or title and supplied subagent attribution. Entry attributes carry relevant semantic facts; no glyph markup or full-payload disclosure. Hide the section when it has no entries. |
| Retention | The page retains distinct observed diagnostics across delivery changes and reconnects. An exact repeat of the update kind, payload serialization and subagent attribution reuses its existing entry. Deduplication evidence stays in JavaScript, not DOM storage. This is neither an occurrence count nor a durable diagnostic history: reload starts from what the daemon supplies again. No browser storage, transcript reconstruction or inferred error resolution. |
| Authority | Notice severity is producer-supplied; an error-level Notice or nonterminal Problem is not a failed session. Connection errors and operation results keep their existing owners. |

## §web-session-input Message composer and explicit Stop

| Boundary | Contract |
|---|---|
| Document | A document-owned OTM template places ⏹️ Stop, capability-gated 📎 Attach image (`[data-attach-image]`), `/` Commands and skills (`[data-insert-command]`), a native textarea named Message (`placeholder="Message…"`), and 🐹/🔥 Send (🔥 when `#session-status[data-approval-mode="accept"]`, 🐹 otherwise) in one row below status, preceded inside `#session-compose` by `<ul data-compose-suggestions>` (offering live-narrowing `/` command pills, multi-token command-argument pills, `$<skill>` pills, or idle `prompt_suggestions_update` chips when blank), `<ul data-compose-attachments>`, and a hidden `<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple>`. Stop and Send submit independent native forms: Stop neither validates nor resets the message field or queued attachments. |
| Keyboard | On fine-pointer hardware keyboards (`!matchMedia("(pointer: coarse)").matches`), unmodified `Enter` in the message field requests native Send-form submission; on coarse-pointer touch viewports (`(pointer: coarse)`), unmodified `Enter` remains a native newline. `Shift+Enter` and `Ctrl+J` insert a newline across all pointer types. `Ctrl+Enter` and `Cmd+Enter` (`Meta+Enter`) request native Send-form submission across all pointer types. `ArrowUp` on the first logical line (at column `0`, when empty, or while already browsing history) stashes the current draft and recalls chronological session user prompts and page-local commands; `ArrowDown` on the last logical line steps forward and restores the stashed draft. `Tab` or clicking any `[data-accept-suggestion]` chip completes that token in `[data-compose-suggestions]` into the message field (advancing with a trailing space when further argument tokens exist) and focuses `#session-message`; clicking `[data-insert-command]` toggles `/` in the composer to browse commands and skills. `Shift+Tab` toggles durable session `mode` (`review` ↔ `accept` via `session/set_config_option` `configId: "mode"`) under {§web-session-commands}. `Escape` leaves the message field without clearing the draft, or outside text-entry controls and open `<dialog>` modals clears settled `#session-feedback` status/error text first and then requests Stop when live work is cancellable. Outside text-entry controls and open `<dialog>` modals, `/` focuses the message field, `?` navigates to `/settings/help?workspace=<name>&session=<session>`, and while interrupted with an answerable review form, `y`/`a` selects Accept, `n`/`r` selects Reject, and `e` selects Edit. |
| Focus | The textarea retains a visible inward focus ring, keeping its visual boundary aligned with adjacent buttons as its content grows. Focus does not change the controls' geometry. |
| Send | Except for client slash commands and local `! <command>` / `plurnk.<tool>(...)` execution under {§web-session-commands}, submit exact nonblank text and/or verified raster image attachments under {§web-inline-images} as one standard `session/prompt` request to `/acp`, on the document's qualified session. Leading `: ` escapes a literal prompt without triggering `/` or `!` / `plurnk.` client dispatch; leading `? <message>` narrows that loop to manual proposal review (`_meta.plurnk.proposalPolicy: "review"`) even when session `mode` is `accept`; leading `... <message>` strips the `...` prefix and submits as a follow-up prompt; relative workspace `@<path>` tokens (containing `/` or a file extension, without `..` traversal) populate `_meta.plurnk.openPaths` on project workspaces. When `initialize` negotiates `capabilities.session.prompt.skill.inline`, split inline `$<name>` tokens matching advertised `type: "skill"` entries in `availableCommands` into `{ type: "skill", name }` content blocks alongside `{ type: "text", text }` blocks. New text or a changed attachment set gets a new ID; a deliberate retry of the same unconfirmed draft and attachment set retains its ID for daemon idempotency. Client commands refuse submission while attachments are queued, preserving the queue until removed. Message identity generation works on ordinary HTTP as well as secure contexts; it does not change transport security or authentication policy. A prompt or resolution request declares an attended client and no unimplemented tools; passive connection alone never attaches control. Server permissions remain unchanged. |
| Handoff | One current ACP client owns the displayed messages. Close and await the preceding delivery before starting a prompt or resolution request. Held observation preserves the current interrupt set and the unsent review form; after settlement or explicit reconnection, passive reattachment starts fresh under {§web-session-observer}. Follow-ups during live work use the same ordinary message admission; no parallel transcript, injection endpoint, automatic retry or offline queue. |
| Admission | The daemon's `status.inbox`, user-message snapshot or user-message arrival confirms acceptance by message ID; local insertion never does. Acceptance precedes model observation: queued follow-ups remain discoverable during inference, after reconnect and after cancellation before observation. A prompt heads the turn that observes it; accepted-unobserved follow-ups remain at the tail of their loop ahead of later loops. Their eventual arrival retains the same ID and does not repeat text. |
| Draft | Prevent another submission until acceptance or explicit rediscovery after a failed delivery. Clear the submitted text only if the textarea still contains it, preserving newer typing. A refusal or uncertain connection failure retains the draft, explains uncertainty and requires explicit reconnection before another submission. Reattachment may confirm acceptance; absence is not proof of refusal, so a deliberate unchanged retry retains its idempotency key. Preserve nonblank unsent prompt text in tab-ephemeral `sessionStorage` keyed by the bound session's immutable qualified identity (`plurnk:draft:${sessionId}`), restoring it when the blank composer initializes or returns from history and removing the entry immediately when the field is emptied, replaced by a client command or confirmed accepted; degrade cleanly to in-memory editing when Web Storage is disabled. Never store credentials, transcripts, approval posture, client management commands or review answers in browser storage, and never resend automatically. |
| Stop | Explicit submission sends a standard `session/cancel` notification for the same session through an independent ACP connection, with no conversation messages. Its acknowledgement requests cancellation; only session status/terminal events establish the outcome. Stop preserves unsent text and targets no unrelated session. Show it only for known queued, running or parked work; unavailable delivery or an in-flight cancellation disables it without hiding known live work. A pending follow-up does not prevent stopping already-running work. |
| Interrupt | Retain the client's pending interrupts and call evidence. Proposals use manual review under {§web-session-approval}; questions and MCP input use {§web-session-questions}. Input-required is not disconnection: keep observing authoritative work and pending-input changes through the public adapter contract. Unsupported interactions remain pending with an explicit notice. Send is unavailable until settlement; explicit Stop remains available for live work on this session. From the moment an interrupt arrives until it is presented, Send is unavailable: a message cannot overtake the review it would leave unanswered. |
| Failure and departure | Request failure is visible, never a successful send or cancellation. A session's own failure is its status; only a page that submitted the failed work also reports it as its request's. A Stop the page left before its answer says so on return. Refresh, navigation, page close and delivery handoff only release browser resources: they cannot cancel admitted work. No message or cancellation is automatically resubmitted after reconnect. |

## §web-session-commands Session-page slash commands and progressive autocomplete

The first non-whitespace `/` selects a client command unless its name is advertised as a non-skill command (`type !== "skill"`) in `availableCommands` (from `session/resume` or `available_commands_update`), in which case it submits as an ordinary `session/prompt` under {§web-session-input}.
For client commands, `[data-compose-suggestions]` projects live-narrowing candidate controls across command names and subsequent argument tokens from structured runtime sources without DOM scraping (a keyboard-navigable autocomplete menu combining `providers/list` aliases and live server-filtered `models.list` catalog entries plus `<selector>`-scoped supported efforts on `/model` and `/child`, supported efforts on `/effort`, personas on `/persona`, modes on `/mode`, workspaces on `/workspace`, sessions on `/session`, subcommands and configured aliases on `/mcp`, `/skills`, `/schedule`, `/personas`, `/members`, and `/env`, pending `@<id>` gates on `/accept`/`/approve`/`/reject`/`/cancel`/`/edit`/`/answer`, loop numbers on `/loop`, folder-aware `--scope` values on `/learn`, and command names on `/help`), and the browser translates submitted commands to existing daemon actions or canonical UI routes without waking inference.

| Input | Effect |
|---|---|
| `/help [command]` | Navigate to `/settings/help?workspace=<name>&session=<session>[&cmd=<command>]` under {§web-workspace-settings}. Unfocused `?` navigates to `/settings/help`. |
| `/models [search]` | Navigate to `/settings/models?workspace=<name>&session=<session>[&q=<search>]` under {§web-workspace-settings}. |
| `/model [selector] [effort]` | Bare `/model` navigates to `/settings/models?workspace=<name>&session=<session>`. With `<selector>`, `session/set_config_option` (`configId: "model"`) selects it, optionally setting effort (`configId: "thought_level"`), and confirms the resolved route in `#session-feedback`. |
| `/effort [policy]` | Bare `/effort` navigates to `/settings/models?workspace=<name>&session=<session>`. With `<policy>`, `session/set_config_option` (`configId: "thought_level"`) sets it and confirms the resolved effort in `#session-feedback`. |
| `/persona [name\|none]` | Bare `/persona` navigates to `/settings/personas?workspace=<name>&session=<session>`. With `<name\|none>`, `session/set_config_option` (`configId: "persona"`) selects the bound session's persona. |
| `/child [selector\|inherit]` | Bare `/child` navigates to `/settings/models?workspace=<name>&session=<session>`. With `<selector\|inherit>`, `session/set_config_option` (`configId: "child"`) selects the bound session's child-session model. |
| `/mode [review\|accept\|reject]`, `/yolo` | Bare `/mode` navigates to `/settings/env?workspace=<name>&session=<session>`. `/mode <policy>` sets durable session approval policy via `session/set_config_option` (`configId: "mode"`), and `/yolo` (like `Shift+Tab`) toggles durable session `mode` between `review` and `accept` (`accept` → `review`, otherwise `accept`), confirming `Approval policy: <mode>.` in `#session-feedback`, projecting onto `#session-status[data-approval-mode]`, and settling any pending proposal gate on the daemon when switched to `accept`. |
| `/workspaces`, `/workspace [name]`, `/rename <name>` | Bare `/workspaces` navigates to `/settings/service`; bare `/workspace` navigates to `/settings/workspaces?workspace=<name>`; `/workspace <name>` navigates to `/~/<name>`; `/rename <name>` renames the current workspace (`workspace.rename`) and updates the location. |
| `/sessions`, `/session [name]`, `/fork [name]`, `/parent`, `/enter`, `/older`, `/newer` | Bare `/sessions` navigates to `/settings/workspaces?workspace=<name>`; bare `/session` navigates to `/settings/sessions?workspace=<name>&session=<session>`; `/session <name>` switches directly to `#<name>` when an unarchived or known session of that name already exists in the workspace, and calls `session/new` only when creating a new session; `/fork [name]` forks the bound session (`session/fork`); `/parent`, `/enter`, `/older`, `/newer` navigate session topology. |
| `/loops`, `/loop [n]`, `/rollback <loop>/<turn>/<item>`, `/share [folder]`, `/storage [status\|reclaim]`, `/update` | `/loops`, `/loop [n]` (`session.loops`), `/storage [status]` (`service.storage.status`), and `/update` (`service.update`) present literal output in `<dialog id="dialog-command-output">`; `/rollback` (`session.rollback`), `/share` (`GET /share?format=digest-tar` browser download when `<folder>` is omitted, or `workspace.share` when `<folder>` is supplied), and `/storage reclaim` (`service.storage.reclaim`) report their single-line confirmation in `#session-feedback`. |
| `! <command>`, `plurnk.<tool>(...)` | Execute client-authored MCP statements or shell commands through `op.exec` without waking inference, presenting literal output in `<dialog id="dialog-command-output">` (or 1-line completion in `#session-feedback` when output is empty). |
| `/review`, `/accept [@id]`, `/approve [@id]`, `/reject [@id]`, `/cancel [@id]`, `/edit [@id] <body…>`, `/answer [@id] <json>` | Present pending gate summaries in `<dialog id="dialog-command-output">` on `/review` (or report `review: none` in `#session-feedback`) and resolve pending `session/request_permission` and `elicitation/create` gates on `/accept`, `/approve`, `/reject`, `/cancel`, `/edit`, and `/answer`. |
| `/mcp …`, `/skills …`, `/schedule …`, `/personas …`, `/members …`, `/env …` | Bare `/<family>` and `/<family> [--scope service\|workspace\|session] [list]` navigate directly to `/settings/<family>` (`service`), `/settings/<family>?workspace=<name>` (`workspace`), or `/settings/<family>?workspace=<name>&session=<session>` (`session`) under {§web-workspace-settings}; explicit subcommands (`discover`, `add`, `replace`, `set`, `unset`, `enable`, `disable`, `remove`, `oauth`, `skills`, `complete`, `run`, `done`, `reopen`) execute through `parseFamilyCommand`, reporting 1-line confirmations in `#session-feedback` and multi-line discovery/skill/completion listings in `<dialog id="dialog-command-output">`. |
| `/learn [--scope project\|plurnk] [instructions]` | Listed in `Help`; submits through {§web-session-input} as an expanded `session/prompt` instructing the session to author or update a reusable Agent Skill (`SKILL.md` under `.agents/skills/` for `project`, default when the workspace has a project folder, or `$XDG_CONFIG_HOME/plurnk/skills/` for `plurnk`, default on folderless workspaces), reading `mcp:///plurnk/skills.json` first and verifying via the `skills` tool. |
| `/stop` | The same explicit cancellation path as the Stop form under {§web-session-input}; an idle session is not an error. |
| `/logout` | Clear stored browser OIDC credentials under {§web-oidc}, navigating to `/` when an active grant existed or confirming in `#session-feedback` otherwise. |

| Boundary | Contract |
|---|---|
| Scope | Only the listed client commands; non-skill slash commands (`type !== "skill"`) advertised in `availableCommands` pass through to `session/prompt`, while skill entries (`type === "skill"`) are invoked inline as `$<name>` under {§web-session-input}. Unknown unadvertised names and invalid argument shapes report a local diagnostic in `#session-feedback` without inference or a substitute command. No waterfall command-result cards are injected into `<main>`. |
| Delivery | Each daemon action uses an independent official ACP client request on the document's immutable session, fresh credentials, empty messages and no tools or control claim. Preserve exact Problem details without silent fallback swallowing. Action results never replace the observer's client state or messages. |
| Presentation | `<main>` holds only conversation, connection/diagnostic banners, `#session-feedback` (single replaceable status or error alert), and active review gates. Multi-line CLI output (`!`, `plurnk.<tool>(...)`, `/loops`, `/loop`, `/update`, `/review`, and family `discover`/`skills`/`complete` listings) opens in a single reusable `<dialog id="dialog-command-output">` modal dismissed via Close or `Escape`; single-line mutation confirmations and Problem refusals (with recovery) appear in `#session-feedback`. |
| Admission | Command intake is independent of model-message admission: pending reviews do not block commands. One ordinary command is pending at a time; the separate Stop form remains reachable. A successful command clears only its unchanged draft; failure retains it, and newer typing is never cleared. No automatic retries. |
| Lifetime | Leaving the page aborts browser delivery, not an admitted mutation or agent work. An interrupted response is shown as unconfirmed, not left running if the browser restores the page. Commands and their results are never uploaded on later model messages. Command errors cannot end observation or fabricate successful model/effort changes. |

## §web-session-approval Operation review

| Boundary | Contract |
|---|---|
| Send posture | `button[form="session-compose"]` reflects durable session approval policy in CSS: 🔥 when `#session-status[data-approval-mode="accept"]` and 🐹 otherwise (`review` or `reject`), while keeping its stable accessible name “Send”. Browser assets hold zero client-ephemeral approval toggle or startup policy floor; the daemon's narrowing cascade (`PLURNK_SERVICE_PROPOSALS` → workspace → session `mode` → per-loop `? <message>` `review` override) owns automatic proposal settlement (`policy_accept` / `policy_reject`) and withdraws pending proposal gates (`$/cancel_request`) across all connected clients when session `mode` switches to `accept`. |
| Authority | The current ACP client's `pendingGates` supplies the complete presented set. `_meta.plurnk.proposal` supplies daemon-owned review facts. No client approval registry, permission rules, inferred ownership, or reconstruction from conversation calls. A delegated proposal need not have a `toolCallId` on its owner's session. |
| Document | Manual review uses one document-owned native form, a fieldset per operation, and required Accept/Reject/Edit radio choices with none selected initially (Accept first, Reject second, Edit third; Edit is offered whenever the proposal carries a string `body`). Selecting Edit reveals a native `<textarea data-proposal-edit-body>` pre-populated with `proposal.body`. Show the requesting session, operation, human-readable target path, URI or command working directory (never a raw wire target-object JSON dump), and either the daemon-supplied unified diff (`_meta.plurnk.proposal.subject.diff.patch` with semantic `<ins>`/`<del>` line structure) when present or the exact operation body otherwise, without duplicating replacement text beside its diff or dumping the full proposal envelope. Review facts are literal text, never Markdown, executable controls or application bindings. |
| Decision | Submit the complete presented set by resolving the held `session/request_permission` and `elicitation/create` requests on `/acp`, retaining their opaque interrupt IDs and current session. Each proposal response carries `outcome: "selected"` with `optionId: "allow_once" | "reject_once"`, plus `_meta.plurnk.body` when Edit is selected. Questions and MCP input require explicit answers under {§web-session-questions}; mixed sets combine those answers with the selected proposal decisions, never a partial submission. No new message, approval tool or synthetic tool result. The daemon owns validation, settlement and the operation's actual result. |
| Handoff | Disable review during submission, then follow the ordinary client conversation and outcomes. Subsequent gates start with manual choices unselected; otherwise return to passive observation. Keep unsent message text. Stop remains explicit cancellation of the page's session, not rejection of a proposal or cancellation of another requesting session. |
| Refresh and concurrency | Several authorized clients are ordinary views of one pending decision. The daemon settles once; all views withdraw obsolete controls and follow the resulting work without another answer or manual reconnection. Reconnection rediscovers current gates and fresh continuations. Never replay unsubmitted choices after refresh or retry a decision automatically. A stale, refused or uncertain submission is not acceptance; retain its diagnostic without obscuring independently confirmed progress. Actual delivery/credential failures follow {§web-session-observer}. |
| Deadline | A proposal whose interrupt carries `expiresAt` shows it as a native `<time>`; one that waits indefinitely shows none. The daemon cancels a proposal at its deadline, needing no client. Past that time by this page's clock, the page answers nothing: the set is presented with a notice that the daemon cancels it, its controls unavailable, and the held observation follows the daemon's settlement. |
| Settled response | A resolution overtaken by another client's settlement or cancellation shows that the request is no longer pending, then refreshes current state without resending the answer. Other failures remain failures; a refusal does not acknowledge this client's decision. |
| Departure | Refresh, navigation, page close and lost delivery cannot reject a proposal, cancel work or undo an accepted decision. They release browser delivery only. |
| Unsupported sets | Every presented interrupt must be a review proposal or a question supported by {§web-session-questions}. Otherwise do not submit a partial set or guess a missing response contract. Explain that the interaction is unsupported and leave it pending. |

## §web-session-questions Schema-shaped answers

| Boundary | Contract |
|---|---|
| Authority | Questions and MCP input use the same standard gate resolution path as {§web-session-approval}. The client supplies the pending `elicitation/create` gate, its `requestedSchema` and `_meta.plurnk.interaction`; the browser invents no question endpoint, MCP continuation or interaction identity. |
| Attribution | When supplied, `_meta.plurnk.interaction.sessionId` identifies the requesting session in the question heading, including delegated questions and rediscovery. Never infer that identity from a tool-call or interrupt ID. Generic questions remain answerable without this metadata. |
| Document | Show the request message, tool name and exact call arguments as literal text. Keep the full response schema inspectable. Straightforward object properties with independent string, number, integer, boolean or enumerated values use native controls in document-owned templates. Other schemas remain whole in an explicitly labelled JSON editor; references, nesting and conditional rules are never flattened or partly discarded. |
| Values | Preserve strings verbatim and retain numeric, boolean, single-select (`enum` / titled `oneOf` with option descriptions), and multi-select (`type: "array"` with `items.enum` / titled `items.anyOf`) types. Optional fields have an explicit inclusion choice, so omission differs from an empty string, false or zero. Schema defaults may prefill an answer but cannot submit it. A required string may be empty unless the schema prohibits it. |
| Validation | Native controls enforce their own input constraints. The existing public contracts validator checks the complete proposed answer against the exact schema before sending; validation failure preserves editable input and shows the error. Invalid or unresolvable schemas remain visible and cancellable. Daemon validation and settlement remain authoritative. No schema reference initiates a browser network request. |
| Resolution | Explicit submission answers (`action: "accept"`, `content`) or cancels (`action: "cancel"`) every presented `elicitation/create` request, retaining opaque interrupt IDs. Cancellation of a question is not Stop and does not cancel unrelated work. Mixed proposal/question sets use the same complete-set rule. |
| Lifetime | Reuse {§web-session-approval}'s rediscovery, concurrent-client, uncertainty and departure rules. A failed or uncertain submission is not acceptance and is never retried automatically. Refresh does not preserve unsubmitted answers; correcting local validation does. |
| Security | No request, schema title, field name or answer becomes HTML, an application binding, a navigation instruction or executable code. Keep user data in memory/controls only, not browser storage. External URLs in requests are text, never automatically opened. |

## §web-session-conversation Conversation projection

| Boundary | Contract |
|---|---|
| Authority | The session ACP client's ordered `messages` collection is the sole live transcript. Read-only daemon history pages join its display under {§web-session-history}, never its collection or request input. No custom-row reconstruction, browser persistence or second event reducer. |
| Identity & prompt-top glyph pills | Conversation messages render directly in `<ul data-messages>` without `Loop N` wrapper disclosures (recording `data-loop-seq` on each top-level entry). User prompts, assistant/system/developer prose, and `send`, `done` and `fail` replies render as open conversational articles; a `done` or `fail` whose `repliedTo` resolves a mid-loop prompt nests inside that prompt's `[data-prompt-replies]` list. Non-conversational working entries (`reasoning`, `note`, `find`, `read`, `edit`, script/MCP calls, tool receipts, and activity) attach to their preceding user prompt inside an initially closed `<details data-prompt-work>` strip at the top of that prompt's entry above its `<article>`, rendering compact glyph pill tallies (`[data-prompt-pills] > [data-operation-tally]`, marked `data-work-running="true"` while any operation or reasoning chunk is in progress) that expand `<ul data-work-items>` inline when clicked. Prompts with zero working operations omit `[data-prompt-work]`; working operations preceding any user prompt fall back to a standalone `[data-operations]` disclosure. Unchanged bodies, selection and native disclosure state survive streaming updates and passive reconnections. |
| User and assistant | Content-first semantic articles, with accessible names identifying role and supplied author/actor/subagent attribution, without visible operation headers, decorative `✉️`/`🐹` glyphs, or `message://` target URIs on ordinary operator user prompts and operator-targeted replies (`assistant`, `send`, `done`, `fail`). When `_meta.plurnk` identifies a non-operator actor (`actor` / `actorProfile.handle`, `message://<session>/<handle>_<seq>`, `acp://<principal>`, `mcp://<principal>`, `session://<peer>`, or `schedule:///<alias>`, preferring readable handles over raw `acp://`/`mcp://` `sub` authorities while preserving `session://<peer>` intra-workspace links), a compact `[data-message-actor]` attribution line (`✉️ <actor> →` on inbound prompts, `✉️ → <actor>` on outbound replies/sends, linking `#<peer>` in `0ms` for intra-workspace `session://` peers) heads the article. `{ type: "skill", name }` content blocks project as `$<name>` text; text is rendered as Markdown. |
| Reasoning | Apply {§web-session-reasoning}. Reasoning entries participate in `[data-prompt-work]` as ordinary `💭` (`Thinking` / `Thinking…`) operation pills and collapsed cards without a separate live streaming preview box. |
| Calls and results | Confirmed Plurnk operations use {§web-operation-summary}. Their immediate result completes the call's existing entry rather than creating another article. Results with their own row metadata remain distinct observations or replies. Standard tool errors remain visible. |
| Working notes | `note` calls follow {§web-working-notes}; they remain working calls inside `[data-prompt-work]`, not answers or provider reasoning. |
| Delivered replies | `send`, `done` and `fail` bodies use the same sanitized Markdown renderer as assistant prose. Other authored operation bodies remain literal preformatted text. |
| Other messages | System/developer messages use the same accessible article boundary. Verified raster images follow {§web-inline-images}. |
| Semantics | Entry attributes carry only identity, role, attribution, loop sequence, operation/category and result state relevant to presentation or interaction. Native structure and controls supply meaning and behavior; CSS alone owns arrangement and decoration. |
| Layout | Native unnumbered `ul` lists, prompt-work disclosures, and content articles, with card body disclosure under {§web-card-disclosure}. Literal content wraps under {§web-content-reflow}; explicit code, tables, formulas and diagrams scroll locally when too wide. |
| Connection | Only a supplied empty message collection says “No messages.” A transport failure retains the last observed projection, never an invented empty or successfully completed conversation. |

## §web-card-disclosure Card bodies

| Boundary | Contract |
|---|---|
| Order | The always-visible header or summary contains the heading (decorative glyph and authored aside), optional diagnostic, then optional operation operands/counts. Omit absent regions. |
| Interaction | Working operations, observed activity and diagnostics with a nonempty body use native `details/summary`; with no body there is no disclosure. User prompts, assistant/system/developer prose, and `send`, `done` and `fail` replies render directly in their article without an individual card disclosure. |
| Spacing | Retain substrate card padding and spacing between body paragraphs, without an extra trailing disclosure/content margin or an empty body strip below a header-only card. |
| Defaults | `[data-prompt-work]` disclosures and working-operation card disclosures (including `note`, `edit`, ordinary tool evidence, observed activity and completed reasoning) start closed. Each disclosure is independent, never an exclusive accordion. |
| Continuity | Set the initial open state only when creating a disclosure. Surviving disclosures retain the reader's choice across content updates, receipt arrival, paging, replay and reconnect. Preserve unchanged body nodes and selection. |
| Boundaries | Disclosure changes visibility, not content policy or lifecycle. Referenced bodies load only when visible under {§web-result-bodies}; non-image `read` operations do not disclose readback bodies, while verified raster image receipts follow {§web-inline-images}. |

## §web-conversation-surfaces Conversation backgrounds

| Entry | Surface |
|---|---|
| Operator user content, including incoming operator messages annotated as `send`, `done` or `fail` | Distinguishable green tint derived from the active substrate theme with an explicit tinted border; user authorship takes precedence over operation metadata. |
| Non-operator actor messages (`[data-actor]`) | Inbound actor messages (`[data-actor-direction="inbound"]`) use a warm amber tint (`--plurnk-actor-surface`) and amber border; outbound replies/sends to actors (`[data-actor-direction="outbound"]`) use a subtle amber-rimmed card (`--plurnk-actor-reply-surface`) and amber border. |
| Assistant prose and confirmed operator `send`, `done` and `fail` bodies, including delivered tool-role replies | Ordinary substrate card surface. |
| Working operation entries (`note`, tool calls, reasoning) and `[data-prompt-work]` cards | Neutral muted slate sectioning surface derived from the substrate's theme tokens; prompt-top pills use a subtle pill surface highlighted with `--otm-primary` while `data-work-running="true"`. |

Existing role and operation attributes select the category in CSS; no additional
markup, presentation field or JavaScript classification. Normal text and links retain at least 4.5:1 contrast
in light and dark modes.
## §web-operation-summary Shared operation summary

| Boundary | Contract |
|---|---|
| Structure | One article follows {§web-card-disclosure}: glyph and authored aside, optional diagnostic, then supplied operands and returned count, all visible independently of its body. Omit absent fields and empty rows. Runtime names remain visible beside their generic glyph. |
| Identity | An accessible article name identifies the operation and attribution independently of CSS. Glyphs are CSS-generated from operation/signal attributes, never body text or HTML icons. Authored asides stay visible beside the glyph. |
| Operands | Format the adapter's authored `target.raw` as plain path text, `lineMarker.marks` as human-readable line coordinates (`L12`, `L1–50`), `matcher.raw` as pattern text, and non-script runtime JSON argument field names (`field, …`), separating fields with ` · ` and `copy`/`move` source/destination operands with ` → `. Without an authored target, the operation's own receipt path or row address may identify its resource. |
| Result | `read` formats its line count (`1 line`, `N lines`) from `lineOrdinals` or its inclusive returned range; `find` formats its match count (`1 match`, `N matches`) from its inclusive returned range or supplied total. Inline summaries show supplied failure `detail` (or `title` when `detail` is absent), distinct single-line `problem.diagnostic`, standard tool errors, and a no-content diagnostic when supplied, omitting `problem.recovery` from the inline header while keeping `problem.recovery` and multi-line `problem.diagnostic` inspectable on card disclosure under {§web-card-disclosure}; do not print successful status numbers or receipt JSON. |
| Content | Authored bodies and failure `problem.recovery` / `problem.diagnostic` details retain {§web-working-notes} and {§web-conversation-content}, with disclosure under {§web-card-disclosure}. The shared summary does not display or fetch text receipt bodies, including text `read` results; verified raster image previews follow {§web-inline-images}. |
| Continuity | Derive the summary from the live collection and read-only pages under {§web-session-history}. Receipt arrival updates summary fields without replacing an unchanged authored body or its selection. |

## §web-session-history Read-only conversation pages

| Boundary | Contract |
|---|---|
| Authority | `_meta.plurnk.history.older` on the `session/resume` response is an opaque URL or null. Follow it unchanged for `{final, updates, older}` (projected via `SessionTranslator.projectMessages`). The daemon owns loop membership, cuts and overflow; web imposes no second count/size policy and derives no cursor from message IDs or coordinates. Standard schemas validate pages. |
| Loading | A native **Load earlier messages** control marks each unloaded boundary, ordinarily at the top. Initial attachment never speculatively prefetches older history; once the reader actively scrolls upward near the topmost boundary, auto-loading triggers the next page seamlessly while preserving exact visual scroll anchor across Chromium, Firefox, and WebKit. Explicit activation remains available for keyboard/manual triggers, mid-transcript reconnect gaps, and error recovery. One pending read per URL using same origin, fresh credential, no-store and redirect refusal; failures pause auto-loading at that boundary, retain the view, and show a concise retryable diagnostic without automatic failure retries. |
| Projection | Retain explicitly loaded pages for the page visit. Render their supplied chronology with the live window, once per message identity; current live values win overlap. A late immediate result completes its archived call in place. Never append fetched pages, references or preserved reading material to the ACP client, incoming notification streams or prompt submissions. |
| Advancement | A replacement snapshot owns the live window. Explicitly loaded pages remain. An unloaded gap between explicitly loaded pages and the new window has its own history control: do not imply continuity or silently fetch intervening history. |
| Freshness | `final: true` pages are immutable for this visit. Revalidate loaded non-final pages on a new snapshot, preserving live precedence during the read. Failed revalidation remains visible with explicit retry. In-flight reads cannot resurrect a discarded boundary or publish after page departure. A reload starts from a fresh daemon window. |
| Reading | Prepending pages preserves unchanged nodes, selection and disclosure state. The native main scroll region is the only page scroller, and stream updates never move focus. Unless the URL targets an in-main `#footnote-*` fragment, initial transcript arrival lands at main's bottom edge. Explicit prompt submission frames the new turn at the top of `<main>` (Reading Slate: aligning the prompt top when `<= 35%` of `<main>` height, or the bottom tail of the prompt / top of the incoming response when taller) using a CSP-clean `<svg data-slate-spacer>` trailing buffer that shrinks proportionally as response content grows, without chasing `scrollHeight` during streaming, and releases the frame anchor as soon as the reader scrolls in either direction or activates an in-page disclosure, fragment link or history boundary. Client slash-command submission scrolls command results into view, session tab switches preserve exact `scrollTop`, and a sticky floating `↓` control (`[data-jump-bottom]`, labeled `↓ Review waiting` when an active review gate sits below the fold) appears whenever real content extends below `<main>`'s visible bottom. A review, message feedback and command results follow the conversation at main's end. |

## §web-result-bodies Results by reference

| Boundary | Contract |
|---|---|
| Intake | Standard `resource_link` content blocks (`type: "resource_link"`, `uri`, `mimeType`) provide content for one preformatted text outlet or, for eligible raster media types under {§web-inline-images}, one inline image reference outlet where that surface displays bodies. Operation summaries under {§web-operation-summary} do not mount text receipt-body outlets. Do not display the transport URL, MIME inventory or a Read body inspector. Reference locations remain in JavaScript; the client's parts remain unchanged. |
| Fetch | Native intersection observation reads a body once its outlet enters the viewport. Off-screen bodies and closed disclosures do not fetch. Require an HTTP(S) URL on `acpOrigin()` without embedded credentials; reject redirects. Attach `Authorization: Bearer` under {§web-oidc} when an OIDC grant is stored, or none for unauthenticated sessions. Never forward credentials to another origin, substitute a guessed URL or start an ACP request. |
| Content | Show non-raster fetched bytes decoded as text in a literal preformatted outlet, even for HTML, SVG or Markdown; verified raster image references mount through {§web-inline-images}. A body cannot create controls, application bindings, scripts or further requests. This read-only inspection is not an attachment editor or a second Markdown rendering policy. |
| Failure | The outlet announces pending state through `aria-busy`. A failed read shows its diagnostic (the daemon's Problem detail when it supplies one) and a native Retry button in place of content. A read the page abandoned, as when it is left, is no failure: it rests empty with a native Read button. No automatic retry, duplicate pending fetch or silent empty success. |
| Lifetime | Fetched text belongs only to its existing DOM outlet. Unchanged replay preserves it; replacing/removing the content invalidates late results. It never enters client messages, subsequent prompt submissions, browser storage or a separate cache. Page departure aborts these browser-owned fetches, not daemon work. |

## §web-session-reasoning Linked reasoning inspection

| Boundary | Contract |
|---|---|
| Negotiation | Browser session `session/resume` and `session/prompt` requests supply `_meta.plurnk.reasoning: "link"` and `_meta.plurnk.bodies: "link"`. The ACP client retains empty reasoning placeholders while streaming (`_meta.plurnk.streaming: true`) and attaches `_meta.plurnk.body` once finalized; web never accumulates streamed reasoning text in browser memory or writes fetched text into client messages. |
| Pill & card presentation | Reasoning participates in the prompt's `[data-prompt-work]` strip as an ordinary `💭` pill (`data-operation-tally="reasoning"`). While streaming before `_meta.plurnk.body` settles, `[data-prompt-work]` marks `data-work-running="true"` and the item inside `[data-work-items]` renders `💭 Thinking…`. Once `_meta.plurnk.body` is available, the card becomes an initially collapsed disclosure headed by `💭 Thinking` (retaining `#<sessionName>` and `Loop <L> · Turn <T>` as a hover `title` when supplied) that lazily reads the literal reasoning text on demand under {§web-result-bodies}. |
| Ownership | Neither streaming thought chunks nor reading linked reasoning bodies moves focus, mutates browser storage, or contributes text to subsequent client requests. |

## §web-conversation-content Untrusted message content

| Boundary | Contract |
|---|---|
| Markdown | Marked parses ordinary text, code, links, lists and tables. Raw HTML is escaped. Authored images become links rather than automatic network requests. Tables have native figure containers. Mermaid follows {§web-diagram-content}; other language-tagged fences follow {§web-code-content}; no embedded application is implied. Malformed fences follow the parser's ordinary Markdown semantics, without expression recovery or inferred intent. Math follows {§web-math-content}; footnotes follow {§web-footnote-content}. |
| DOM admission | DOMPurify sanitizes the generated HTML into a fragment before insertion. Only Markdown presentation elements and their necessary attributes are admitted; no application data attributes, authored IDs, styles, scripts, forms, frames, SVG or active controls. Generated footnote anchors and accessible labels are presentation, not permission to interpret authored HTML. GFM task checkboxes remain disabled. Links use the sanitizer's URI checks; no model-supplied HTML bypasses sanitization. |
| Literal content | `note`, reasoning and ordinary operation evidence enter template-owned `pre` elements as text nodes, never Markdown or HTML. Whitespace, entities and tag-shaped strings stay literal; content cannot close its container or create elements. `pre` supplies semantics, not sanitization. No escaping-and-reparsing filter or body copy in attributes. |
| Ownership | Markdown owns only its content outlet. OTM owns message structure and scoped application state; rendered content cannot become an OTM binding or mutate navigation, credentials or controls. Sanitized fragments are inserted directly; only recognized math, diagram and code outlets receive their bounded enhancements. |
| Continuity | The same admission boundary applies to every rich-text message and `send` body, including partial updates and replay. Message identities, author/category labels, call arguments, errors and structured payloads remain data, never markup. Rendering performs no model-directed navigation or resource request; ordinary links require user activation. |
| Build | Parser and sanitizer are bundled only with the session entry and include their licenses. The allowed Markdown elements inherit the 5-S substrate presentation directly. Math code and its vendor stylesheet load only when a recognized formula occurs; fonts are requested by the renderer's CSS when needed. Highlighter code and its palette load only when a language-tagged fence occurs. Only recognized Mermaid blocks request server compilation. All assets and licenses are locally packaged. |

## §web-working-notes Inspectable working material

A standard call whose `name` and `_meta.plurnk.op` are both `note`
presents its string `body` as literal text in a `pre` inside one direct list entry's
article. No Markdown interpretation or `code` semantics are implied.
`data-plurnk-type="note"` identifies the operation, and any supplied `aside`
renders in the shared operation header under {§web-operation-summary}.
No enclosing assistant article, nested call list or arguments copy is added. Its
literal body uses the initially collapsed disclosure under {§web-card-disclosure}.
Incomplete JSON, non-object arguments or non-string bodies supply no body;
they are not repaired or printed as protocol envelopes. An absent or non-string
`aside` cannot erase a valid body.

The message identity, call identity and attribution remain unchanged. The
correlated immediate receipt contributes to {§web-operation-summary}, not a second
body. Changes to argument shape preserve the call entry; unchanged bodies retain
their nodes and selection.
Generic tool calls and results do not acquire Markdown interpretation from their
name or content. This presentation adds no conversation store or protocol role.

## §web-footnote-content Message-local footnotes

| Boundary | Contract |
|---|---|
| Interpretation | The locally bundled `marked-footnote` extension parses references and definitions. Marked's public renderers supply presentation; no parser fork, token rewriting or post-render anchor repair. Undefined references and incomplete syntax follow the library and remain readable. Code retains ordinary Markdown boundaries. |
| Presentation | Superscript reference links lead to a native ordered list labelled Footnotes. Each definition has a back-link for every occurrence, with accessible reference labels. Fragment navigation is native; no scrolling handler or application action. |
| Identity | Each rich message body and `send` call has its own anchor namespace, derived from its SDK identity. Definition and occurrence coordinates come from the extension, never arbitrary source-label concatenation. Distinct outlets cannot collide, including when a message and a call have the same ID. Identical content and identity reproduce identical anchors after streaming or replay; no persistent footnote registry or cross-message definition lookup. |
| Admission | Definition bodies pass through the same Markdown renderer and sanitizer as ordinary prose, including nested Markdown and math. Raw HTML remains text. Footnote labels cannot create IDs, controls or bindings. `note`, reasoning and ordinary operation evidence remain literal. |
| Continuity | Parsing state is confined to one body render. Partial updates cannot borrow definitions from earlier renders or other bodies. Unchanged bodies preserve their nodes, selection and native disclosure state under {§web-session-conversation}. Reflow follows {§web-content-reflow}. |

## §web-math-content Native mathematics

| Boundary | Contract |
|---|---|
| Delimiters | Marked extensions recognize `$…$`, `$$…$$`, `\(…\)` and `\[…\]` outside inline/fenced/indented code. Single-dollar math stays on one line, has no whitespace immediately inside either delimiter, and cannot end immediately before a digit; ordinary currency such as `$50 and $100` remains text. Escaped delimiters remain literal. Block forms can span lines. |
| Interpretation | Temml's public DOM renderer produces native MathML, with an annotation retaining the TeX source. No TeX document engine, cross-expression macro state, global equation numbering or browser-specific renderer. |
| Admission | Untrusted mode rejects TeX HTML/media/link extensions. DOMPurify sanitizes renderer-owned DOM in place, without serializing styles back through HTML. Renderer-required classes and layout styles remain inside this content boundary; IDs, navigation attributes and application bindings do not. The Markdown allowlist is not widened to accept authored MathML or HTML. |
| Failure and streaming | Incomplete delimiters stay text. Unsupported/malformed complete formulas retain their exact delimited source with a concise local error. The source remains readable while the renderer loads or if loading fails. Detached outlets cannot overwrite a newer message. Unchanged bodies retain their existing MathML and native selection. Unexpected implementation failures remain diagnostics, not concealed parse errors. |

## §web-code-content Syntax-highlighted code

| Boundary | Contract |
|---|---|
| Recognition | A fenced block whose first info-string word is a plausible language name (`[a-z0-9][a-z0-9_+#.-]*`, case-folded) marks its `code` with `data-code-lang`; `text`, `txt`, `plain`, `plaintext`, `mermaid`, untagged, indented and inline code do not. Recognition requests nothing; the pinned Highlight.js common language set decides what it can highlight, and an unknown language stays plain. |
| Interpretation | Highlight.js tokenizes the code's text. Its escaped HTML is read as a token stream and never becomes DOM; the decoded tokens must reproduce the code exactly. Scopes collapse onto a fixed palette registered as `plurnk-code-*` CSS Custom Highlight ranges over the code's single text node. No class, style or element is added to the content; the Markdown allowlist adds only `data-code-lang`. |
| Presentation | `::highlight()` rules color tokens from a palette with at least 4.5:1 contrast on the substrate's code background in light and dark schemes; scheme selection follows the native preference. Selection, copying, wrapping and local scrolling remain those of plain code. |
| Failure and streaming | Code stays readable literal text while the highlighter loads or if it fails; a failed load marks the outlet `data-code-error` with a local note and reports the error. Each highlight pass releases ranges whose text node has left the document, so replaced generations hold none; an unchanged outlet is highlighted once. |
| Build | Highlighter code and palette are one lazy chunk with its own stylesheet, loaded on the first marked outlet; ordinary pages download neither. |

## §web-diagram-content Static diagram images

| Boundary | Contract |
|---|---|
| Recognition | Marked code blocks whose first language word is `mermaid` (case-insensitive) are eligible. Inline code, indented code and nested fenced examples retain ordinary Markdown meaning. No inferred fence repair, orientation rewrite or alternate parser. |
| Interpretation | The web module compiles source through Ondine's public Node compiler under {§web-diagram-service}. Supported syntax belongs to the pinned compiler, not a second parser or a promise of complete Mermaid conformance. Preserve authored direction and intrinsic dimensions; use standalone appearance, not an application theme system. No browser compiler, DOM-dependent runtime or headless browser. |
| Image boundary | Generated SVG becomes a data-URI source of a native `img` in a document-owned OTM template. Never insert SVG markup into the application DOM or an embedded document. Native SVG image restrictions prevent scripts and external resource loading, including renderer font imports; the application CSP is unchanged. Authored Markdown images and raw SVG receive no new permission. |
| Source and failure | Source remains readable while compilation is pending. A successful image has an accessible label and an adjacent native source disclosure. Unsupported syntax, HTTP or rendering/decoding failure retains the source with a concise local diagnostic and the returned diagnostic or original error available as its title. A page compiles one diagram at a time, so any number of diagrams stays within {§web-diagram-service}'s admission. A refusal for capacity or time (429, 408, 503) or a lost request also offers a native Retry button that queues the same source again; other failures are final. No rewriting, alternate renderer or automatic retry. |
| Continuity | Detached outlets cannot publish a late image into a newer message. Unchanged bodies retain their image and native source-disclosure state. A rendered diagram is static presentation, not an interactive link or control; the image/source boundary applies to every rich-text message and `send` body. `note` and reasoning cannot initiate diagram compilation. |
| Viewport | Center rendered diagrams (`margin-inline: auto` on `[data-diagram-viewport] > img`) while keeping intrinsic diagram dimensions and browser zoom. Wide images scroll inside their own viewport without shrinking labels or widening the whole page; source remains selectable text. |

Reference: [SVG image restrictions](https://developer.mozilla.org/en-US/docs/Web/SVG/Guides/SVG_as_an_image#restrictions).

## §web-diagram-service Diagram compilation boundary

| Boundary | Contract |
|---|---|
| HTTP | `POST /render/mermaid` accepts UTF-8 `application/json` containing one `source` string and returns standalone `image/svg+xml`. Other methods return 405 with `Allow: POST`; other media types return 415; invalid UTF-8, JSON or shape returns 400. Enforce same-origin (`Origin` matches the effective target host — honoring the first `X-Forwarded-Host` hop on loopback reverse-proxy sockets and falling back to `Host` — and `Sec-Fetch-Site` is `same-origin` or `none`, else `403` Problem JSON). |
| Admission | When `seam.credentials?.face?.() != null`, require `Authorization: Bearer <token>` where `seam.credentials.verify(token)` resolves to a non-null claim set (else `401` Problem JSON). Unauthenticated loopback/proxy hosts (`face() == null`) admit same-origin compilation directly. |
| Isolation | Ondine executes in a bounded Node thread pool, never on the daemon event loop. The environment owns concurrency, admitted render count, queue-inclusive execution deadline, request-byte limit, compiler edge limit and SVG-byte limit. Request-body transport deadlines remain the HTTP host's concern. Compiler limits and thread termination are not an OS memory sandbox. |
| Failure | Oversized input returns 413; unsupported or invalid diagrams and compiler/output limits return 422; full admission returns 429; execution deadline returns 408; module shutdown returns 503. Failures are Problems, not images. Preserve unexpected compiler failures for the host's normal error path. |
| Lifetime | Start compiler threads only on demand and retire idle threads automatically (`idleTimeout: 0`). Expired or disconnected render requests stop their pending or active compilation. Module close rejects outstanding compilation and awaits thread termination. Neither browser departure nor renderer failure changes agent work. No persisted render cache or temporary files. |
| Output | Responses are private and not cached. Compiled SVGs include an embedded `@media (prefers-color-scheme: dark)` `--ondine-*` custom-property block so lines, surfaces, borders, and labels remain high-contrast in dark mode inside sandboxed `<img>` elements across Chromium, Firefox, and WebKit. SVG has `nosniff` and a sandboxed CSP denying scripts and external resource loads, including when opened as a document. The browser consumes it only through {§web-diagram-content}, without changing the application's CSP. |

## §web-inline-images Safe inline raster images

| Boundary | Contract |
|---|---|
| Formats and verification | Only `image/png`, `image/jpeg`, `image/gif` and `image/webp` are eligible. Both composer intake and inline display verify binary magic bytes and browser `HTMLImageElement.decode()` before revealing `#conversation-inline-image` via a canonical `data:image/<subtype>;base64,…` URI. SVG, HTML, text and corrupt payloads are rejected as text diagnostics, never rendered as `<img>` or inline DOM. |
| Sources and boundaries | Authored Markdown `![alt](url)` remains demoted to `<a>` under {§web-conversation-content} so model prose cannot trigger ambient network fetches. Inline images render only from ACP `{ type: "image" }` content blocks, daemon-published user attachment lines (`<session://…/attachments/<hex>/<name>>`) paired with same-origin `/acp/<workspace ID>/<session ID>/entry`, MCP or tool raster channel references (`<(session\|mcp\|file)://…> — image/<subtype>`), and successful (`status < 400`) `read` operations whose `receipt.image.mimetype` is an eligible raster format. |
| Disclosures and credentials | Working-operation image previews (`read`, MCP and tool results) live inside their card's initially closed `<details>` disclosure under {§web-card-disclosure} and fetch through {§web-result-bodies} (`IntersectionObserver` + `Authorization: Bearer` to same-origin `/acp/<workspace ID>/<session ID>/entry?target=…`, `redirect: "error"`), issuing zero requests while collapsed or off-screen and preserving strict `default-src 'self'; img-src 'self' data:` under {§web-browser-security}. |
| Composer attachments | When `initialize` advertises `capabilities.session.prompt.image`, `#session-controls` exposes `📎 Attach image` (`<input type="file">`), clipboard image paste on `#session-message`, and file drag-and-drop on `#session-compose`, queueing removable attachment items (`name`, formatted byte size) in the order they were added, without arbitrary browser-side size policy and submitting ACP `{ type: "image", mimeType, data, uri }` blocks on `session/prompt`. Sessions without `capabilities.session.prompt.image` hide the button and report a local diagnostic on paste or drop; daemon or model refusals surface in `#session-feedback` while retaining queued attachments and draft text. |

## §web-content-reflow Constrained and changing viewports

Ordinary prose, literal working material and controls reflow at 320 CSS pixels
without page-wide horizontal scrolling. Literal text preserves authored newlines,
indentation and source text while wrapping long lines and unbroken tokens; visual
wraps add no hard line breaks. Native selection is not intercepted. Settled entries
grow vertically without an internal vertical scroll area.
Explicit code, tables, formulas and diagrams that intrinsically require two
dimensions scroll within their own content boundary, not the whole message.
Raw tool output is literal working material, not inferred code or a table.
Keep readable font sizes and native zoom; do not shrink content or rewrite diagram orientation.
Native CSS responds to viewport changes without a JavaScript layout or scroll
controller. Browser rendering
limitations do not introduce a second renderer or compatibility polyfill.

## §web-page-shell Native page shell

| Surface | Contract |
|---|---|
| Shared header | Single horizontal header row preceding `<main>`, flowing left-to-right from broad to narrow scope with a flex spacer before right-aligned controls and `Main navigation`: far-left `Search` link (`a[data-nav="search"]` to `/settings/search`), `#header-place` (`<a id="session-workspace">` to `/settings/workspaces` and `<a id="header-session">` `#<session>` to `/settings/sessions` on workspace/session pages; or `<a data-settings-back>` `← WSLabel#SessionLabel` returning to `/~/<workspace>#<session>` on `/settings/<section>`), a wide-viewport (`>= 64rem`) companion pane toggle (`<button id="header-companion" data-companion-toggle>` `◫` on workspace/session pages), and `Main navigation` (`Disconnected` indicator, quiet storage indicator `<li data-storage-indicator><a href="/settings/service" data-badge="warn\|danger">` shown strictly when observed daemon storage state is `pressure` or `exceeded` via `storage/changed` or `service.storage.status` and absent for `unlimited` or `normal`, optional HTTP module surface launcher links `<li data-module-surface="<id>"><a href="…" target="_blank" rel="noopener">` projected from `/acp` `initialize` `_meta.plurnk.surfaces` when non-empty and omitted otherwise, plus conditional `Sign out` button `[data-action="sign-out"]` when `localStorage` holds an active OIDC grant under {§web-oidc} or BFF logout is configured under {§web-bff-auth}). Visible text labels (`[data-header-label]`) collapse below `62em`, and below `48rem` workbench headers collapse cleanly to `[🔍] WSLabel#SessionLabel [Sign out]` so the header fits cleanly at `320px`. |
| Disconnection | A decorative inline SVG indicator with an accessible Disconnected name/title appears in `Main navigation` when the session or search observation is disconnected or signed out. It is absent during initial connection, healthy observation and ordinary input interrupts, and on documents without live observation. |
| Document title | Static root: `Plurnk`. Workspace session: `<workspace>#<session> — Plurnk`. Settings section: `<workspace> · <Section> — Plurnk` (or `<Section> — Plurnk` when unbound). Callback and error pages: their title or HTTP status followed by ` — Plurnk`. Settings, callback, and error pages retain one `h1`. |
| Page width & viewport layout | Header and `#workspace-tabs` span the full viewport width; session `main`/`footer` center a wide `58rem` desktop content measure and `/settings/<section>` centers a `72rem` measure while keeping edge-aligned viewport scrollbars and safe-area gutters down to `320px`, while callback and error pages retain the `65ch` reading measure. Session, `/settings/<section>`, and `/auth/callback` documents use a `100dvh` CSS grid (`header`, scrollable `main`, optional stationary `footer#session-status`, and on `>= 768px` when `data-tab-count >= 1`, bottom `#workspace-tabs`). |
| Directory entries | Native lists use `li > article`. Workspace headers retain folder/cloud identity; session cards use the identity/disclosure under {§web-session-directory}. Accessible names do not depend on CSS glyphs. |
| Expected HTTP failures | A semantic `article` card within the same HTML shell: heading, decorative warning emoji, escaped explanation and native Home link. Preserve status/Allow/HEAD semantics and private headers from {§web-directory-documents}. |

## §web-document Document

The static HTML shell initializes OTM from locally packaged ES modules without inline scripts. Locally packaged OTM Classless Green (`on_the_money/css/schema` and `on_the_money/css/schemes/green`) styles semantic elements
without application classes. Brand green is `#148800`; dark-mode link colors remain
bright enough for contrast. Native color-scheme selection is preserved via CSS `light-dark()`; typography
pairs the substrate's system sans-serif stack (`--otm-font-family`) and comfortable `1.5` line-height for UI and prose with system monospace (`--otm-font-family-monospace`, tabular numerals where appropriate) for code, environment keys, model selectors, handles, and live telemetry.
There is no theme switcher, client-only route table, or external asset request; `localStorage` holds only `plurnk_oidc_grant` when OIDC is active under {§web-oidc} and `plurnk:notifications-leader:<origin>` when plain-HTTP tabs elect a `/notifications` SSE leader without Web Locks under {§web-workspace-tabs}, and tab-ephemeral `sessionStorage` holds only `plurnk_oidc_pkce` during sign-in, unsent session prompt drafts (`plurnk:draft:<sessionId>`) under {§web-session-input}, companion split width (`plurnk_companion_split`) under {§web-companion-pane}, and last full-page Settings return context (`plurnk_settings_return`) under {§web-workspace-settings}.

Source stylesheets load in the 5-S `@layer schema, scheme, structure, style, state;` cascade order, with one concern per layer. Production
compilation may combine them without changing their cascade:

| Layer | Responsibility |
|---|---|
| `on_the_money/css/schema` (`@layer schema`) | Classless semantic HTML foundation, native `<button type>` hierarchy (`submit`/default primary, `button` secondary, `reset` quiet), and `light-dark()` / derived `--otm-secondary-*` & `--otm-danger-*` tokens. |
| `on_the_money/css/schemes/green` (`@layer scheme`) | Green palette scheme. |
| `app-structure.css` (`@layer structure`) | Readable page width, gutters, grouped controls and wrapping. |
| `app-style.css` (`@layer style`) | Presentation through `--otm-*` substrate tokens; brand accents, semantic surface/badge tokens, and conversation surface colors. |
| `primitives-state.css` (`@layer state`) | Shared zero-class semantic primitives: contextual & domain-semantic action hierarchy built on OTM's native `<button type>` and `--otm-secondary-*` / `--otm-danger-*` tokens, status badges (`[data-badge]`), responsive toolbars (`[data-toolbar]`), smart single-page pagination (`[data-pagination]`), and responsive flat/disclosure entity lists (`ul[data-entity-list="flat"\|"disclosure"]`). |
| `*-state.css` (`@layer state`) | Domain-scoped state stylesheets (`shell-state.css`, `overview-state.css`, `conversation-state.css`, `session-state.css`, `settings-state.css`, `schedule-state.css`, `files-state.css`) for page layout, semantic background selection, observer connection/error presentation, interactive controls and native focus visibility. |

Session content, diagnostics and status inherit the substrate's typography and colors.
Additional session CSS supplies geometry, overflow containment, declared glyphs,
visibility and the three backgrounds in {§web-conversation-surfaces}, not a
separate component theme. Layout uses
the substrate's spacing scale rather than a session-specific compact scale.

## §web-language Source language

The shipped document is English, declared by `html[lang]`. Its readable source
text remains in HTML; `data-i18n` keys identify text rather than appearing in its
place. OTM boot explicitly uses the document language and opts into no persistent
state. Browser language, query parameters and unrelated stored preferences do not
select an unshipped translation. No translation endpoint or duplicate source
dictionary is declared or packaged. Boot neither fetches a dictionary nor
rewrites the document into English, and completes without accessing browser
storage even when storage is denied. No language picker or additional locale is shipped.

## §web-authoring Browser boundaries

| Concern | Owner |
|---|---|
| Document structure and ordinary navigation | Semantic HTML, real links, lists and native forms; not a JavaScript-created application shell. |
| Interactive session | JavaScript-dependent product surface, not a parallel no-JS implementation. Status, conversation and explicit input use {§web-session-observer}, {§web-session-conversation} and {§web-session-input}. |
| Browser mechanisms | OTM public APIs and native controls; reusable gaps are repaired upstream rather than through local shims. |
| Document content | Native text or sanitized fragments enter template-owned outlets under {§web-conversation-content}. No competing state/translation writer or body attribute mirror. Unchanged text retains its nodes and native selection. |
| Visual state | Native element state or semantic attributes projected through CSS; no imperative style mutation. |
| Static checks | General JavaScript correctness and modern-idiom rules cover the server module, browser, tests and build tooling. OTM HTML/JavaScript/CSS rules and unsafe-HTML sink checks cover browser authoring. Separate server, browser and test type checks enforce public client types with DOM libraries and no Node globals in browser code; the application port remains server-only, and test callers are checked against module and browser signatures. |

## §web-browser-security Browser execution and diagnostics

| Boundary | Contract |
|---|---|
| Scripts and styles | Same-origin resources only (`script-src 'self'`); no inline `<script>` execution or dynamic code generation. Browser schema validation runs without JIT, configured before SDK schema initialization. |
| Connections and images | Default `connect-src 'self'` and `img-src 'self' data: blob:`. When `PLURNK_ACP_URL` names an external `http(s):` origin, `Content-Security-Policy` adds both its `http(s):` and `ws(s):` origins to `connect-src` and its `http(s):` origin to `img-src`; when an external OIDC issuer is configured, its `http(s):` origin is added to `connect-src`. |
| Other directives | Default same-origin; no objects, base URL changes or framing. Forms submit to the same origin. |
| Browser gate | Capture console warnings/errors and uncaught exceptions from document, authentication, directory, SDK and actual session journeys. Healthy paths produce none. Negative cases assert their specific expected diagnostics; no blanket filtering of CSP or SDK errors. |
| Content checks | Adversarial compiled-renderer tests exercise HTML/SVG, executable URL schemes, application-binding injection, literal fields, streaming and replay in Chromium and Firefox. Assert preserved application structure, inert rejected links, no model-directed requests or new browsing contexts, and clean diagnostics. Math additionally exercises untrusted extensions, macro isolation and delayed rendering. A packed session receives hostile `note` and answer bodies through real SDK delivery and refresh. These checks verify concrete cases, not a claim of exhaustive security assurance. |

## §web-contract-checks Specification gate

The web lint gate uses the shared `@plurnk/plurnk-spec-check` development tool.
Named declarations are unique, citations resolve, and each contract has a
non-prose witness. No unwitnessed-contract allowance is used. The gate works from
a standalone checkout with installed dependencies, without a neighboring service
checkout. This checks traceability, not whether a cited test proves its contract.

## §web-build Development and production

| Command | Contract |
|---|---|
| `npm run dev` | Prepare static assets, then serve `web/` through Vite on loopback with HTML reload and CSS hot updates. No daemon or model is started. |
| `node --import ./scripts/dev-loader.mjs` | Redirect `@plurnk/plurnk-web/module` in a development daemon checkout to `scripts/dev-module.mjs`, recompiling `web/` and reloading `src/documents.js` into a disposable directory when source files change while preserving production CSP and Brotli/gzip asset negotiation without restarting the daemon. Never packaged in the npm archive. |
| `npm run build` | Prepare assets, clean and compile into `dist/`, then generate `dist/assets.json` from the complete output. |
| `npm run preview` | Locally preview the last build through Vite; not a production server. |
| Daemon startup | Load the inventory and every listed production asset; serve them through the module's existing mount. No Vite runtime or development server in the published module. |

`web/index.html` owns the document shell and assembles static `web/templates/*.html` partials at build and dev time, `web/app.js` imports OTM's npm entry,
and `web/public/` supplies unchanged public assets. The application CSS source
layers remain under `web/styles/`. Generated output is packed, not committed.
Production contains no development-client injection, frontend sources, or source maps.
Current stable browsers are the supported platform. Compile native modern syntax;
do not add legacy browser transforms or a module-preload polyfill.
A CSS import entry composes the 5-S `@layer schema, scheme, structure, style, state;`
cascade directly from `on_the_money/css` and `web/styles/`, which Vite bundles and
minifies without heuristic selector pruning. Browser coverage verifies the compiled
presentation, including error cards, native controls, light/dark mode and narrow viewports.

## §web-installation App identity and installation

| Surface | Contract |
|---|---|
| Manifest | Stable origin-relative `id`, `start_url` and `scope` of `/`; Plurnk name, English description, `standalone` display, no orientation lock. |
| Identity | Brand green `#148800`; Google Noto hamster SVG with glasses and a green bow, retaining Apache-2.0 licensing and modification attribution. |
| Icons | Scalable SVG (`sizes: any`) paired with pre-rasterized PNG exports (`192x192` and `512x512` `purpose: any`, plus opaque full-bleed `512x512` `purpose: maskable` alongside the generated maskable SVG with artwork inside the 40% safe circle) for universal Chromium, Edge, Firefox, Safari, Android, and iOS/macOS PWA compatibility, plus an opaque padded `180x180` `<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png">`. |
| Document metadata | UTF-8, language, zoomable `viewport-fit=cover` viewport, description, application name, early `color-scheme: light dark` and brand theme color. The standard manifest owns standalone launch; no legacy `apple-mobile-web-app-*` or `mobile-web-app-capable` launch meta tags. |
| Privacy | Discourage indexing with `noindex, nofollow`; suppress cross-origin referrers (`Referrer-Policy: no-referrer` on HTTP shell responses, with `<meta name="referrer" content="same-origin">` in `<head>` so WebKit retains `Origin` on same-origin `POST /render/mermaid`). No external fonts, analytics or deployment-specific canonical URL. |
| Installation | Browser-owned installation and standalone launch. HTTPS is required remotely; localhost/loopback is eligible without TLS. Browser and OS support varies. |
| Availability | Requires the daemon. No offline cache, background sync, notifications or claim of offline functionality. |

Installation metadata does not create a second server or change ownership of
`/acp` or other daemon mounts. No in-page install prompt or application UI is added.

References: [installability](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable),
[manifest icons](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/icons).

## §web-workspace-files Collaborative project files (`file:///`)

The `Files` section (`/settings/members`, and docked under {§web-companion-pane}) provides a strict `file:///` project-file browser and collaborative UTF-8/Markdown editor backed by `workspace.files.*` (`_plurnk/action`), streaming `GET/HEAD/PUT /acp/:workspaceId/files`, and Watch SSE `workspace/file-changed`.

| Surface | Contract |
|---|---|
| Strict `file:///` boundary | Rooted workspaces (`projectRootKind: "project"`) present the navigable member tree, file actions, collaborative editor, and collapsible `<details data-members-rules>` rules disclosure. Folderless workspaces (`projectRootKind: "headless"`) render an honest empty state (*"This workspace has no project folder"*) without exposing internal Extended Storage (`workspace:///`, `session:///`). |
| Member browser & transfers | Directories-first collapsible tree starting collapsed at top level (preserving user-expanded folders across refreshes; flat filtered list across all depths when searching). Root toolbar provides filter, **Upload** (`↑`), **New file** (`+`), and **Refresh** (`↻`); every folder row provides contextual **Upload** (`↑`, plus direct drag-and-drop onto the folder row) and **New file** (`+`) scoped to that folder. Every file row renders uniform button-styled **Download** (`↓`, native `<a download>` to `GET /acp/:workspaceId/files?path=...&download=1` with `?access_token=` when OIDC is active), **Move / Rename** (`✎`), explicit **Untrack** (removes workspace membership without deleting the disk file), and confirmation-gated **Delete** (`🗑`, `507`-exempt quota recovery). Uploads stream via `PUT /acp/:workspaceId/files` with `If-None-Match: *` and `credentials: "same-origin"`. |
| Collaborative editor & adaptive preview | Native `<textarea data-file-editor>` (prose measure + spellcheck for Markdown/plain text; monospace for code/config) with dirty indicator, **Back** (`←`), `Ctrl/Cmd+S` **Save**, **Revert** (`↶`), and button-styled **Download** (`↓`). Markdown files render through the zero-XSS `web/markdown.js` pipeline (Temml math, Mermaid, highlight.js); `@container companion (width >= 52rem)` upgrades **Edit \| Preview** into **Edit \| Split \| Preview** (defaulting to **Split**). |
| Linearized 3-way merge (`node-diff3`) | `web/file-merge.js` wraps `diff3Merge` (`excludeFalseConflicts: true`) with exact EOL/trailing-newline fidelity and cursor-line mapping. On `workspace/file-changed` for the open file (or `412` on save), the editor fetches latest, ignores self-echoes matching `baseRevision.hash`, silently refreshes when clean, applies clean merges while staying dirty for review, and on overlapping conflicts presents a non-destructive 4-action banner (**Insert conflict markers**, **Show diff**, **Keep mine & save**, **Discard mine & load latest**) without ever auto-saving unreviewed merges or silently overwriting local drafts. |

## §web-companion-pane Dockable `[Chat | Companion Pane]`

On wide desktop viewports (`>= 64rem` / `1024px`), `/~/<workspace>` supports docking Settings, Files, and the collaborative file editor beside the live chat session without tearing down the chat WebSocket or moving `#main`/`#session-status`/`#workspace-tabs` out of the document.

| Boundary | Contract |
|---|---|
| Adaptive CSS Grid (`>= 64rem`) | Closed by default so chat retains its calm `58rem` centered measure. Opening `#companion-pane` (`data-companion-open="true"` on `<body>`) places chat (`#main`, `#session-status`, `#workspace-tabs`) in column 1, a keyboard- and pointer-accessible `<div id="companion-splitter" role="separator">` in column 2, and `<aside id="companion-pane">` (`container: companion / inline-size`) in column 3 (`26rem` minimum per pane). Expanding `#companion-pane` to `>= 52rem` (or opening full-screen `/settings/members`) automatically engages `[Edit \| Preview]` split, composing `[Chat \| [Edit \| Preview]]` on ultrawides. |
| Deep-linking & symmetry | URL query `?pane=<section>[&scope=<service\|workspace\|session>][&file=<path>]#<session>` encodes docked state and restores across reloads and Back/Forward (`popstate`, including closing or reopening an active `?file=` editor without tearing down the chat WebSocket). On `>= 64rem`, clicking `#header-companion` (`◫`) toggles the pane (defaulting to `Files` on rooted workspaces or `Workspace` on folderless workspaces), while clicking `#session-workspace`, `#header-session`, or composer-adjacent `#session-model`/`#session-effort` docks directly to `Workspace`, `Session`, or `Models` with zero WebSocket teardown; multi-scope sections (`Models`, `Personas`, `Environment`, `Skills`, `MCP`) render the shared `[data-service-scope-bar]` inside `#companion-pane` for in-place `Session` / `Workspace` / `Service` switching, docked `Help` renders `#about` alongside shortcuts and slash commands, and docked `Workspace` and `Session` panels render the full active management cards (`[data-active-workspace-card]` rename/archive/delete + sessions list; `[data-active-session-card]` title/fork/archive + lineage) and re-sync when switching session tabs. Docked chrome enforces `daemonPolicy()` tab availability and offers **Expand (`↗`)** to the scope-matched `/settings/<section>` URL and **Close (`✕`)**; full-page Settings on `>= 64rem` offers **Dock beside chat (`◫`)** back to `/~/<ws>?pane=<section>[&scope=…][&file=<path>]#<sess>`. Below `64rem`, links navigate to full-page Settings cleanly. |
| Resize & persistence | Dragging `#companion-splitter` or pressing `ArrowLeft`/`ArrowRight`/`Home`/`End`/`Enter` adjusts discrete `data-split-ratio` steps (`30`..`70` in 5% increments, zero inline style mutation) stored only in tab-ephemeral `sessionStorage`. Clicking a same-workspace file or companion deep link inside chat opens that file directly in the docked editor on `>= 64rem` without tearing down the chat WebSocket. |

## §web-package Package boundary

The npm archive exports `./module` and `./package.json` and includes the native module,
root `.env.defaults`, document and its complete browser dependency graph, including OTM,
the ACP SDK and artwork licenses, and declares single-major `^` peer ranges on the platform's
contracts, modules and ACP packages. Standard SemVer direct dependencies (`dependencies`,
`devDependencies`, `optionalDependencies`) use `^x.y.z`, while `deps-waivers.json` governs
watched protocol/waived entries (`@agentclientprotocol/sdk`, `ondine`), `ownerVeto`, and
verification age budgets; `npm run deps:check` (`test:lint`) enforces range grammar, lockfile
alignment, and `allowScripts` review hermetically, and `npm run deps:drift` (`release:gate`)
verifies manifest floors and lockfile resolutions against registry `latest`.
Tests and build tooling are not runtime inputs. Verification installs the archive
beside candidate service archives in an isolated environment and exercises actual module
composition, routing and browser execution.
Shared-client review verification installs the terminal client archive beside the
same platform and web archives. A real PTY and headless terminal exercise both
manual/YOLO choices against the browser; tests observe one execution, convergent
results and withdrawn review controls, without another prompt or reconnection.
These drivers are test tooling, not runtime dependencies or a client transport.

Upstream contracts: [module lifecycle and mounts](https://github.com/plurnk/plurnk-service/blob/main/plurnk-modules/SPEC.md)
and OTM's installed README.
