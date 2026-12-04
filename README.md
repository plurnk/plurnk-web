# Plurnk Web (`@plurnk/plurnk-web`)

Browser and installable PWA client for **Plurnk Service** ([`@plurnk/plurnk-service`](https://github.com/plurnk/plurnk-service)), installed via `optionalDependencies` and mounted at `/` by default (`plurnk web [--app]`, `/web`, or `http://127.0.0.1:1066/`; omit with `npm install --omit=optional`). Contract: [`SPEC.md`](SPEC.md). Boundaries: [`ARCHITECTURE.md`](ARCHITECTURE.md). Knobs: [`.env.defaults`](.env.defaults).

`@plurnk/plurnk-web` is a pure `/acp` + `/notifications` client: its Node module mounts only static HTML shells, pre-compressed static assets, and stateless `POST /render/mermaid`, with zero server-side workspace/session backdoors or session cookies.

## Routes

| Path | Surface |
| --- | --- |
| `/` | Client arrival (`session/list` over `/acp` to the most recent unarchived root model session, else one newly allocated starter `workspace1#session1`). |
| `/~/<workspace>#<session>` | Singular session workbench: broad-to-narrow top bar (`Search`, `WSLabel`, `#SessionLabel`, `◫` companion toggle on `>= 64rem`, right-aligned connection/storage indicators and conditional `Sign out`; collapsing on mobile `< 48rem` to `[🔍] WSLabel#SessionLabel [Sign out]`), dockable `[Chat \| Companion Pane]` (`?pane=<section>[&scope=…][&file=…]#<session>` on `>= 64rem` with zero WebSocket drop), Google Sheets-style bottom session bar on `>= 768px` (`+` to `/settings/sessions?…&new=1`, `#session1` tabs in creation order with inline `×` archive), WebSocket ACP v2 live session attachment, Reading Slate scroll framing with floating `↓`, warm-amber non-operator actor bubbles, prompt-top glyph pills, steady status bar (`🎲 model (effort)`) and composer with `↑`/`↓` prompt history, and inline approval/elicitation forms ([directory addresses](SPEC.md#web-directory-addresses-named-directory-addresses)). |
| `/settings/<section>` | Universal path-based tabbed hub (`Search`, `Service` with containment scope bar `[Service] › [Workspace ▾] › [Session ▾]` and scope-matched sub-tabs `Service`, `Workspace`, `Session`, `Files`, `Models`, `Personas`, `Skills`, `MCP`, `Environment`, `Schedule`, optional host extension tabs via `PLURNK_WEB_SETTINGS_TABS`, and `Help` including `#about`, with `/~/` and `/settings/` `303`-redirecting to `/settings/search`, live `/notifications` SSE updates, and 1-click return or dock beside the active workbench session). |
| `/auth/callback` | Browser OIDC Authorization Code + PKCE (`S256`) callback completing token exchange into `localStorage` (`plurnk_oidc_grant`). |
| `/render/mermaid` | Stateless same-origin `POST` compiling Mermaid source to sandboxed SVG via `ondine` worker threads. |

## Deployment & Authentication

| Posture | Configuration |
| --- | --- |
| Loopback / unauthenticated | No auth knobs or OIDC issuer configured: `accessHeaders()` returns `{}` with zero preflight and connects directly to `/acp` and `/notifications` with no `Sign out` control. |
| BFF reverse proxy (`HttpOnly` cookie) | Set `PLURNK_WEB_AUTH_LOGIN_URL` (e.g. `/auth/login` or `/oauth2/start?rd={returnTo}`) and `PLURNK_WEB_AUTH_LOGOUT_URL` (e.g. `/auth/logout`, `PLURNK_WEB_AUTH_LOGOUT_METHOD=POST` default or `GET`): all same-origin transports carry `HttpOnly` cookies (`credentials: "same-origin"`), `401` routes to the BFF login URL without browser OIDC discovery, and header `Sign out` / `/logout` submit to the BFF logout endpoint with zero tokens in browser storage. |
| OIDC resource server | Configure `PLURNK_AUTH_ISSUER` and `PLURNK_AUTH_CLIENT_ID` on the daemon: a `401` on `/acp` discovers `/.well-known/oauth-protected-resource` + OIDC metadata, runs PKCE `S256` to `/auth/callback`, attaches `Authorization: Bearer` (and `?access_token=` on WebSockets), and exposes `Sign out` in the header. |
| Cross-origin / split host | Set `PLURNK_ACP_URL` (e.g. `https://acp.example/acp`): the HTML shell stamps `data-acp-url` and expands `Content-Security-Policy` `connect-src` (`http(s):` + `ws(s):`) and `img-src` automatically while keeping `script-src 'self'`. |
| Installable app | Browser **Install app** / **Add to Home Screen** uses the bundled web manifest (requires localhost HTTP or proxy HTTPS; online-only, no offline service-worker cache). |

## Development

```sh
npm ci --no-audit --no-fund
npm run dev                                        # standalone Vite frontend server
npm run build                                      # compile production assets into dist/
npm test                                           # spec-check, lint, OTM contracts, pure + SDK unit suites
npm run test:intg                                  # Chromium/Firefox/WebKit journeys on real plurnk-service daemons
npm run test:candidate -- /path/to/packed-packages # clean-clone packed-tarball + intg + PTY/Playwright gate
```

To serve live `web/` and `src/documents.js` edits directly from a running development daemon without manual builds or daemon restarts, preload `./scripts/dev-loader.mjs`:

```sh
node --conditions=plurnk-dev --import /path/to/plurnk-web/scripts/dev-loader.mjs src/service.ts start
```

### Stylesheet layers (`web/styles/index.css`)

| Layer | Role |
| --- | --- |
| `on_the_money/css/schema` (`@layer schema`) | Classless semantic HTML foundation and `light-dark()` tokens. |
| `on_the_money/css/schemes/green` (`@layer scheme`) | Green palette scheme. |
| `app-structure.css` (`@layer structure`) | Viewport grid, wide desktop reading width, composer sizing, local horizontal scroll. |
| `app-style.css` (`@layer style`) | `#148800` brand accents, system monospace, light/dark conversation surface tokens. |
| `primitives-state.css` & `*-state.css` (`@layer state`) | Shared zero-class primitives and domain-scoped state stylesheets (`shell`, `overview`, `conversation`, `session`, `settings`, `schedule`, `files`). |

## License

Code: MIT. Hamster artwork derives from Google Noto Emoji (Apache-2.0); see [`NOTO-NOTICE.txt`](web/public/icons/NOTO-NOTICE.txt).
