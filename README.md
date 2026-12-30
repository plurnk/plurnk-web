# Plurnk Web

> Browser and installable PWA client for [Plurnk](https://github.com/plurnk/plurnk).

- **Live Sessions.** Stream ACPv2 conversations, run slash commands, review proposals, and answer structured questions across parallel workspace sessions.
- **Workspace Files.** Browse, preview, and edit workspace files with conflict detection — narrowing automatically to files-only or read-only views for capability-scoped users.
- **Scoped Control.** Search across workspaces and configure models, MCP servers, skills, personas, environment variables, and schedules at Service, Workspace, or Session scope.

## Get started

`@plurnk/plurnk-web` ships with `plurnk-service` and mounts at `/` by default:

```sh
plurnk web # or open http://localhost:1066/
```

To disable the web client on a headless server, set `PLURNK_WEB_ENABLED=0` at runtime (or omit the package at install time with `npm install --omit=optional`).

## Hosting & authentication

`@plurnk/plurnk-web` runs strictly over standard `/acp` and `/notifications` endpoints with no private backend state:

- **Local:** Works out of the box on loopback with no login prompt.
- **OIDC:** Set `PLURNK_AUTH_ISSUER` and `PLURNK_AUTH_CLIENT_ID` on `plurnk-service` for OAuth 2.1 / PKCE sign-in.
- **Reverse-proxy login:** Set `PLURNK_WEB_AUTH_LOGIN_URL` and `PLURNK_WEB_AUTH_LOGOUT_URL` when an upstream proxy manages `HttpOnly` session cookies.
- **Split origin:** Set `PLURNK_ACP_URL` (and optional `PLURNK_WEB_OAUTH_CLIENT_ID`) to connect the static web shell to an external `/acp` host.

## Development

```sh
npm ci --no-audit --no-fund
npm run dev       # loopback esbuild frontend dev server
npm run build     # build production bundle into dist/
npm test          # spec-check, lint, contracts, and unit suites
npm run test:intg # browser suites against plurnk-service
```

## Documentation

- [Client specification](SPEC.md) and [architecture](ARCHITECTURE.md)
- [Environment defaults](.env.defaults)
- [Plurnk Service](https://github.com/plurnk/plurnk-service) and [CLI / Term](https://github.com/plurnk/plurnk)

## License

MIT. Icons derive from Google Noto Emoji (Apache-2.0; [`NOTO-NOTICE.txt`](web/public/icons/NOTO-NOTICE.txt)).
