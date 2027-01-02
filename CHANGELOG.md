# @plurnk/plurnk-web

## 14.7.1

### Patch Changes

- **CloudEvents 1.0 Watch Framing, WS Bearer Subprotocol & RFC 9728 PRM:** Adopt CNCF CloudEvents 1.0 Watch event framing, WebSocket bearer subprotocol transport auth, and RFC 9728 `/.well-known/oauth-protected-resource` discovery without bespoke `client_id` (`https://repo.possumtech.com/plurnk/plurnk-service/issues/1898`), bump `dompurify` to `^3.5.3` (`#286`), harden Playwright loopback `ERR_NETWORK_CHANGED` retries (`#285`), and advance `@plurnk/*` floors through `^14.12.0` (`#284`, `#287`).

## 14.7.0

### Minor Changes

- **RFC 9457 `application/problem+json`, OAuth CIMD & Blob Downloads:** Parse RFC 9457 `application/problem+json` error envelopes across `endpoints.js` and `workspace-files.js`, support `data-oauth-client-id` (`window.__PLURNK_WEB__.oauthClientId`) for URL-based OAuth Client ID Metadata Documents alongside dynamic registration, download binary workspace files via `Blob` object URLs (`#281`), admit native Claude `"max"` reasoning effort options (`#282`), and advance `@plurnk/*` floors through `^14.10.0` (`#280`).

## 14.6.0

### Minor Changes

- **5-Layer Functionality `opt-in` Posture, Session Selectors, Persona Bindings & Confinement Parity:** Support 3-state `active` / `opt-in` / `disabled` Functionality posture controls, session-scoped `skills` and `mcp` selection, persona `skills` and `mcp` selector bindings, and daemon egress/confinement disclosure hiding across `Models`, `MCP`, and `HTTP` settings (`#278`), and advance `@plurnk/*` floors through `^14.9.1` (`#276`, `#277`).

## 14.5.0

### Minor Changes

- **v14 Client-Kit Parity, `client-kit-bridge` Erasure, & Reliability:** Erase legacy `client-kit-bridge` shims and adopt `@plurnk/plurnk-client-kit` v14 command parity (`#274`), drain in-flight POST responses before closing fixture SSE streams (`#274`), upgrade `marked` to `^18.4.5`, and retire hosted `.github/workflows/ci.yml` (`#275`).

## 14.4.0

### Minor Changes

- **`/version` Composer Command & SSE Fixture Synchronization:** Add interactive `/version` slash command in the session composer reporting both `@plurnk/plurnk-web` and the connected `@plurnk/plurnk-service` daemon version (`#272`), synchronize `GET /acp` SSE push readiness across resume fixtures (`#271`), and advance `@plurnk/plurnk-meta` and `@plurnk/plurnk-client-kit` floors to `^14.7.0` (`#273`).

## 14.3.0

### Minor Changes

- **Persona `title` & Structured `metadata` in Settings:** Render optional human-readable persona `title` and arbitrary JSON `metadata` in `/settings/personas` disclosure rows, round-trip `title` and `metadata` through `+ Add persona` / `Edit` (`workspace.personas.{add,replace}` and `service.personas.{add,replace}`), and advance `@plurnk/plurnk-meta` through `^14.5.0` (`#268`, `#269`).

## 14.2.1

### Patch Changes

- Render `"Connection error"` instead of `"HTTP null"` when `renderInPageError` handles a statusless transport or network failure (`#267`).

## 14.2.0

### Minor Changes

- **Separated Chat/Files/Settings Surfaces, Unified Auth & `?view=` Role Preview:** Separate `[Chat]`, `[Files]`, `[Settings]`, and `[Sign out]` top-bar navigation surfaces, unify MCP and Provider secret/authentication UX, gate lazy Settings panels until controller hydration settles, suppress `Enable`/override controls on outer-disabled entries, and support URL-triggered `?view=read|write|session|admin|off` role-attenuation previews (`#260`, `#262`, `#263`).
- **Composer `!` vs `!!` Shell Sigils, Direct MCP Parity & Actors/Personas Alignment:** Split single `! <command>` passive `op.exec` modal execution from double `!! <command>` shell-to-turn prompt submission (`#264`), support standalone `mcp`-fenced blocks and enabled workspace `<server>.<tool>(...)` composer expressions, and align `/actors`, `/read`, `/find`, `/config`, and Persona scopes/visibility controls (`#261`).
- **Transport & Dependencies:** Propagate `AbortSignal` stream errors on wrapped >8 KiB SSE frames instead of clean EOF (`#259`), upgrade `@agentclientprotocol/sdk` (`^2.16.1`), `@codemirror/view` (`^6.44.5`), `stylelint` (`^18.3.0`), and `@plurnk/plurnk-meta` (`^14.2.0`), and restore Gitea as canonical development forge (`#12`, `#256`, `#257`, `#258`).

## 14.1.0

### Minor Changes

- **Workspace & Service `Models` Settings, Custom Secrets & BYOK Onboarding:** Expose the `Models` settings family at both `workspace` and `service` scopes (write-only encrypted provider API keys, custom OpenAI-compatible `baseUrl` / `*_BASE_URL` endpoints, scoped `PLURNK_MODEL_<alias>` aliases with target-model combobox search, and default `PLURNK_MODEL` / subagent `PLURNK_CHILD_MODEL` selectors), add the arbitrary `"Store as secret"` toggle in `Env` (`secret: true`), and enable zero-host-model BYOK onboarding in the New Session modal (`#9`).
- **`[Files]` `"New folder"` Action & Empty-Directory Tree Projection:** Add the **"New folder"** button in the `[Files]` tab (`_plurnk/workspace/files/mkdir`), render empty directory nodes (`kind: "dir"`) across rooted and headless workspaces, and support deleting empty directories (`#10`).
- **ACPv2 `2.16.0`, Multi-Engine Playwright CI & Dependency Freshness:** Adopt `@agentclientprotocol/sdk` `^2.16.0`, `@plurnk/plurnk-meta` `^14.1.0`, `@codemirror/view` `6.44.4`, and `marked` `18.4.4`, and add zero-secret read-only GitHub Actions verification across Chromium, Firefox, and WebKit (`#5`, `#6`, `#7`, `#8`).

## 14.0.0

### Major Changes

- **Lockstep `v14.0.0` & `@plurnk/plurnk-client-kit` Adoption:** Import shared interactive slash, schedule, and family command helpers, browser OAuth 2.1 PKCE helpers, SSE watch/notification stores, and session UI projections from `@plurnk/plurnk-client-kit` instead of `@plurnk/plurnk-contracts`, bundle `Validator` statically on offline and shutdown error paths, defer browser `WebSocket.close()` while `CONNECTING` until `open`, and align `@plurnk/plurnk-meta`, `@plurnk/plurnk-acp`, `@plurnk/plurnk-client-kit`, `@plurnk/plurnk-contracts`, and `@plurnk/plurnk-modules` to `^14.0.0` (`#5`).

## 13.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk/issues).

### Major Changes

- **Lockstep `v13.0.0` Platform Alignment:** Align `@plurnk/plurnk-web` to the `13.0.0` platform train (`@plurnk/plurnk-meta@^13.0.0`, `@plurnk/plurnk-acp@^13.0.0`, `@plurnk/plurnk-contracts@^13.0.0`, `@plurnk/plurnk-modules@^13.0.0`), add `PLURNK_WEB_ENABLED` opt-out support, and align candidate clone peer ranges across major bumps (`#251`, `#253`).
- **Live Collaborative Files & Read-First Workbench:** Add lazy CodeMirror 6 + Yjs live collaborative file editing with idle room resting, switch Files to read-first preview with clean `[edit]`/`[read]`/`[split]` controls, refine native header selects and membership rule links, and sync workspace renames across ACP `state_update` and SSE snapshots (`#248`, `#249`, `#251`).
- **ACPv2 `session/rewind`, Structured Output & Settings UX:** Adopt ACPv2 point-in-time `session/rewind` and unified `ProblemDetails` presentation (`#245`), support persona JSON `outputSchema` editing and structured output previews, reorder Service tabs with Workspaces first, remove manual storage-reclaim clutter, and project `/settings/help` from `INTERACTIVE_COMMANDS` (`#246`, `#247`, `#251`, `#252`).
- **OTM `0.22` & Build Modernization:** Adopt `on_the_money` `^0.22.0` boolean bindings and plain HTML shells, migrate bundling to `esbuild`, enforce self-expiring waiver predicates in `deps:drift`, and add npm discovery metadata (`#250`, `#252`).

## 6.4.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk/issues).

### Minor Changes

- **Responsive Container Queries & Tables:** Migrate `#workspace-settings`, `ul[data-entity-list]`, Model Catalog cards (`<= 54rem`), and Schedule step grids from viewport `@media` to `@container` inline-size queries, clamp Companion Pane `70%` split so `↗`/`✕` stay in bounds, and delegate table overflow containment and cell padding tokens to `on_the_money` (`#234`, `#235`).
- **Personas Cascade Default, Instructions Preview & 1-Click Edit Symmetry:** Add the Service/Workspace `PLURNK_PERSONA` default persona selector with origin provenance and reset, render full inline persona instructions previews (`<pre data-family-body-preview>`), add 1-click `Edit` pre-fill across Personas, MCP, Skills, and Model Aliases (with target-model combobox), show untruncated Schedule details, add `+ New workspace` / `+ New session` CTAs, allow clearing session titles, and add `Escape` cancel on inline Env edit (`#234`).
- **Scope Breadcrumbs, Honest Status/Filters & Form Clarity:** Retain the Workspace link on docked `Service` scope breadcrumbs, preserve scope on `◫ Dock beside chat` and return context across `Service` scope, replace misleading Personas `active` badges with `selected`/`default`/`available`, tailor per-family state filters and empty states, add visible `<label for>` associations and section dividers across all settings forms, standardize `[Cancel] [Save]` order and destructive footer separation, and unify Companion Pane tab order with Full-Page Settings (`#234`).
- **MCP Inline Secrets, Custom HTTP Headers & Admission Diagnostics:** Pass inline per-server `secrets` atomically on `{service,workspace}.mcp.replace` so `${VAR}` bearer/header references resolve during initial admission, surface scrubbed `ProblemDetails.diagnostic` details in action error feedback (`describeFailure`), and add repeatable optional HTTP `headers` rows (with `Authorization` mutual-exclusion validation and 1-click `Edit` pre-fill) on `streamable-http` MCP servers (`#237`, `#238`).
- **Dependencies & OTM 0.21 Adoption:** Adopt `on_the_money` `^0.21.0` (single opaque `--otm-focus-ring-color` outline, app-owned busy-region spinner, `--otm-measure: none`, and `--otm-table-cell-spacing-*` tokens), and upgrade `@agentclientprotocol/sdk` (`^2.13.2`), `marked` (`^18.4.1`), `vite` (`^8.4.2`), and `@plurnk/*` floors (`#233`, `#234`, `#235`).

## 6.3.1

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk/issues).

### Patch Changes

- Rebuild `dist/` browser ACP client bundle on `@agentclientprotocol/sdk` `^2.13.0` (`#231`).

## 6.3.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk/issues).

### Minor Changes

- Add `$XDG_CONFIG_HOME/plurnk/theme.css` discovery, live stylesheet retinting on reload, and `0px` square-corner pill scaling (`#227`).
- Drop `ProblemDetails.title` stuttering on inline operation summary headers while exposing `problem.recovery` and multi-line `problem.diagnostic` inside expandable card disclosures (`#230`).
- Remove retired `PLURNK_SERVICE_MEMBERS_MODEL_SCOPE` enum hints (`#226`), create zero-session workspaces via `workspace.create` (`#225`), and upgrade `on_the_money` (`^0.19.0`), `@plurnk/plurnk-meta` (`^4.3.1`), `@plurnk/plurnk-acp` (`^5.4.0`), and `@plurnk/plurnk-contracts` (`^12.3.0`) (`#228`, `#229`).

## 6.2.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk/issues).

### Minor Changes

- Add consistent whole-database (`.db` and `.tar.gz`) and per-workspace (`.tar.gz`) export downloads in `/settings/service`, `/settings/workspaces`, and interactive `/share` over authenticated `GET /share` alongside the unredacted-data notice, and deduplicate storage quota formatters onto `@plurnk/plurnk-contracts` `^12.2.0` (`#221`).
- Admit `mailto:` and origin-relative `PLURNK_WEB_ABOUT_LINKS` entries alongside `https://`, point `bugs.url` and default About issue links to `https://github.com/plurnk/plurnk/issues`, and upgrade `on_the_money` (`^0.18.0`), `@plurnk/plurnk-meta` (`^4.3.0`), and `@plurnk/plurnk-acp` (`^5.3.0`) (`#222`, `#223`, `#224`).

## 6.1.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Minor Changes

- Converge Watch `/notifications` SSE parsing, permission/question gate settlement, `$<skill>` prompt block parsing, and settings controllers onto `@plurnk/plurnk-acp` `^5.2.0` and `@plurnk/plurnk-contracts` `^12.1.0`, decomposing workspace settings and workbench modules into focused collaborators (`#210`, `#219`).
- Suspend active `/notifications` Watch SSE and `/acp` pools prior to programmatic cross-document navigation (`navigateTo`) so WebKit never emits teardown `fetch` rejections during rapid settings navigation (`#220`), and unify `deps-waivers.json`, version-range grammar, and `@plurnk/plurnk-meta` `^4.2.0` policy checks (`#218`).

## 6.0.6

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Start session, workbench, and settings live `/acp` / `/notifications` network controllers strictly after `window` `load` (`document.readyState === "complete"`) so WebKit/Safari document loading never stalls on long-lived WebSocket or SSE streams, preserve settled mutation feedback across background Watch refreshes, budget browser test concurrency against `process.availableMemory()`, and replace page-level `window.fetch` monkey-patching with `page.route` (`#217`).

## 6.0.5

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Clear `dirtyWhileBusy` when `refreshActiveSection` or `loadFamilySection` begins fetching, propagate `disabled` busy state across `[data-otm-scope]` row `<fieldset>` controls so in-flight mutations disable concurrent row actions until settled, and defer `/notifications` Watch SSE stream startup until `window` `load` so WebKit/Safari document loading settles cleanly (`#216`).

## 6.0.4

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Abort stale in-flight model combobox searches immediately on debounced input, drain deferred Watch refreshes inside `runMutation` before clearing `busy`, and preserve active unsaved model-form edits across background Watch refreshes (`#215`).

## 6.0.3

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Enforce bounded deadlines across HTTP/SSE/WebSocket/OIDC/Mermaid boundaries (`deadline`, `page-lifetime`, `acp-http`), decouple single-flight OIDC refresh from individual caller aborts, decompose browser settings/files/MCP/provider controllers, eliminate mock `/acp` test harnesses in favor of official `AcpServer` unit fixtures and a 14-suite real-daemon `test:intg` tier, and harden BFCache/unload connection teardown (`#214`).

## 6.0.2

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Keep `poolAbort` attached to `GET /acp` SSE streams while `DELETE /acp` drains in `managementAction` (with a bounded teardown fallback) and abort `pageLifetime` unconditionally on `pagehide` across settings and workbench documents so WebKit BFCache navigations and cancelled actions never leak open HTTP/1.1 streams (`#213`).

## 6.0.1

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Keep the deferred SSE header-flush wrapper in `managementAction` scoped to Firefox, cancel `resolved.body` when a deferred stream is cancelled before `fetch` settles, and bound `test:unit` browser concurrency (`#212`).

## 6.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Upgrade

Upgrade this module, `@plurnk/plurnk-service` (`11.0.0`), and `@plurnk/plurnk` (`11.0.0`) together.

### Major Changes

- **Collaborative Project Files, 3-Way Merge & Dockable Companion Pane:** Add a workspace `Files` browser, inline editor, 3-way conflict resolution (`node-diff3`), and dockable companion pane unified with workbench navigation, collapsed file trees, scroll-up session history, and archived-session tab filtering (`#199`, `#201`, `#202`, `#203`, `#205`).
- **Storage Quota UI & Workspace Deletion:** Surface daemon and workspace storage quota gauges across `Files`, `Extended`, `Sessions`, and `Other` domains, Watch `storage/changed` updates, reclamation, and guarded workspace deletion (`#197`, `#200`).
- **Drillable Settings IA, OTM `0.17.0` Design System & PWA Icons:** Unify progressive-disclosure `Service` / `Workspace` / `Session` settings scopes with upward cascade travel, compact `Providers & API keys`, responsive disclosure lists, OTM `0.17.0` 4-tier button hierarchy (retiring `data-tone` and `data-size`), 12-section glyphs, modality badges, module surface launchers, and PWA raster/touch icons (`#184`, `#186`, `#187`, `#190`, `#191`, `#194`, `#195`, `#196`, `#198`, `#203`).
- **Transport, OIDC, Hydration & Hygiene:** Project `state_update.background` and `cursor_update` (`#188`), share single-tab SSE notifications, ACP pools, and OIDC `BroadcastChannel` locks (`#187`, `#192`, `#203`), withdraw answered review forms and guard `pagehide` module loads (`#193`), drain HTTP-stream writables in `session/cancel` and sequence `DELETE /acp` ahead of SSE teardown in `managementAction` (`#208`, `#211`), mark SSR About links hydrated (`#207`), and erase the retired `plurnk-desktop` user-agent shim (`#204`).
- **Dependencies:** Update `@agentclientprotocol/sdk` (`2.12.1`), `on_the_money` (`^0.17.0`), `dompurify` (`3.5.1`), `marked` (`18.4.0`), `globals` (`17.15.0`), `playwright` (`1.65.2`), `stylelint` (`18.2.0`), and `vite` (`8.4.1`), and widen `@plurnk/plurnk-contracts` (`^11.0.0 || ^12.0.0`) and `@plurnk/plurnk-acp` (`^5.0.0 || ^6.0.0`) peer ranges for `11.0.0` (`#189`, `#192`, `#196`, `#197`, `#199`, `#206`, `#208`, `#211`).

## 5.0.1

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Patch Changes

- Pull `@plurnk/plurnk-meta` manifest floor to `^4.1.0`, record the zero-runtime-dependency `ondine@0.0.2` waiver (`#183`), and enforce `deps:drift` on release gates (`#182`).

## 5.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Upgrade

Upgrade this module, `@plurnk/plurnk-service` (`10.0.0`), and `@plurnk/plurnk` (`10.0.0`) together.

### Major Changes

- **Homomorphic Watch Plane & Single-Pass Overview:** Adopt the `v10.0.0` `GET /notifications` Watch plane (`notifications/snapshot`, `session/replied`, `loop/started.opening`, `loop/started.session`) and single-pass `session/list` overview (`_meta.plurnk.workspaces`, `parentName`, `parentOrigin`, `opening`, `proposals`, `interactions`), retaining active (`running`, `parked`, `queued`) and gated sessions past `limit`, materializing woken omitted sessions inline, replacing raw `log/entry` scraping, and eliminating the `1 + 1 + N + M` `/acp` directory waterfall across `/settings/search` and `#workspace-tabs` (`#179`, `#180`, https://repo.possumtech.com/plurnk/plurnk-service/issues/1601, https://repo.possumtech.com/plurnk/plurnk-service/issues/1602).
- **Service-Tier Cascade, Scope Switcher & Unified `/settings/<section>` Hub:** Adopt the four-tier `host | service | workspace | session` Functionality origin model (`#171`), unify the top bar and settings navigation onto `/settings/<section>` (`#172`), and add per-family scope switching (`Service` vs `Workspace`), `service.config` / `workspace.config` editing, provider credential onboarding (`models.providers`), and multi-key MCP secret management across `service` and `workspace` scopes (`#174`, `#175`).
- **Model Catalog Filtering, Actor Attribution & Packaged Asset Caching:** Add model catalog pricing filters, alert banners, and form ergonomics (`#173`), prefer readable actor `handle` and `name` over opaque OIDC `sub` identifiers in conversation attribution (`#177`), emit `aria-busy="true"` on SSR `#workspace-settings` documents until active-section mounting and hydration settle and reconcile combobox options via `$.reconcile` so async catalog refreshes preserve keyboard `aria-activedescendant` focus (`#178`), and serve packaged static assets through a bounded page cache (`#170`).
- **Dependencies:** Update `dompurify` (`3.5.0`), `marked` (`18.3.0`), `eslint` (`10.16.0`), `stylelint` (`18.1.0`), `stylelint-config-standard` (`41.1.0`), and `vite` (`8.4.0`) (`#176`), and widen `@plurnk/plurnk-acp` (`^4.0.0 || ^5.0.0`) and `@plurnk/plurnk-contracts` (`^10.0.0 || ^11.0.0`) peer dependency ranges for `10.0.0` (`#178`).

## 4.1.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Minor Changes

- **Daemon Policy, Branding & Host Extension Tabs:** Reflect daemon confinement policy (`projectRoot`, registered `families`, MCP/skills policy) in Settings and workspace dialogs (`#163`), add configurable brand identity, startup CSS/icons, and About links (`#164`), and support declarative startup-loaded host Settings extension tabs (`#165`).
- **BFF Reverse-Proxy Cookie Auth & Origin Alignment:** Send `credentials: "same-origin"` across HTTP/WS/SSE transports with configurable BFF login/logout handoff (`PLURNK_WEB_AUTH_*`, `#166`), and honor loopback `X-Forwarded-Host` in `sameOriginRequest()` (`POST /render/mermaid`) and `resolveIssuerOrigin()` while ignoring spoofed non-loopback headers (`#168`).
- **UI Architecture & Fixes:** Adopt OTM `$.reconcile` for keyed directory/tab/descendant lists (`#159`), decompose shell HTML templates and CSS into domain partials (`#160`), and preserve quick model dialog effort during `session/options` hydration (`#167`).

## 4.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Upgrade

Upgrade this module, `@plurnk/plurnk-service` (`9.0.0`), and `@plurnk/plurnk` (`9.0.0`) together. When deploying standalone or behind a reverse proxy, point `PLURNK_ACP_URL` at the daemon's ACP endpoint and configure external OIDC (`PLURNK_AUTH_*`) instead of retired in-daemon passwords.

### Major Changes

- **Pure ACP v2 Workbench & OIDC PKCE:** Converge on a pure ACP v2 client surface over `PLURNK_ACP_URL` with OIDC PKCE sign-in, `no-store` cache headers on `/acp` and `/auth/token`, linked ACP bodies, and remembered arrival routing (`#143`, `#150`, `#151`, `#152`).
- **Singular Chat Workbench, Settings, & Schedule Panel:** Introduce browser-style session tabs, workspace-grouped `/search/`, `/settings/` tabs and dialogs, interactive `/schedule` macro and receipt inspection, unified multi-token autocomplete and APG comboboxes (`on_the_money@0.16.0`), `turn_queued` status indicators, and full Plurnk Term parity (`#141`, `#142`, `#144`, `#145`, `#146`, `#148`, `#149`, `#153`, `#156`, `#161`).
- **Unified Collection Browsing & Wire Freeze:** Unify search, filtering, and pagination across collection panels with inline `members` preview (`#158`), align camelCase wire projections, `actor` attribution, `child` / `childModel`, `review | accept | reject` approval mode, and erase retired kill-note distillation (`#141`, `#154`, `#157`).
- **Architecture & Dependencies:** Extract shared widgets and decompose web monoliths (`#157`), fix reading-slate scroll anchoring and inter-session inbox reconciliation (`#141`, `#147`), bump `on_the_money` (`0.16.0`), `@agentclientprotocol/sdk` (`2.12.0`), and `@types/node` (`^26.6.7`), and widen `@plurnk/plurnk-meta` (`^3.0.0 || ^4.0.0`), `@plurnk/plurnk-acp` (`^3.0.0 || ^4.0.0`), `@plurnk/plurnk-contracts` (`^9.0.0 || ^10.0.0`), `@plurnk/plurnk-modules` (`^4.3.0 || ^5.0.0`), and `@plurnk/plurnk-spec-check` (`^0.2.0 || ^0.3.0`) ranges for `9.0.0` (`#157`).

## 3.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Major Changes

- Erase the retired `Capabilities` workspace modal tab and `/capabilities` slash command (#138, https://repo.possumtech.com/plurnk/plurnk-service/issues/1517).
- Subscribe workspace notification streams via `/notifications/<workspace>`, adopt the discrete notification stream and gate settlement protocol, expose workspace members management, and scope `/learn` target coordinates (#139, #140, https://repo.possumtech.com/plurnk/plurnk-service/issues/1518, https://repo.possumtech.com/plurnk/plurnk-service/issues/1523).
- Widen `@plurnk/plurnk-acp` (`^2.0.0 || ^3.0.0`), `@plurnk/plurnk-contracts` (`^8.0.0 || ^9.0.0`), and `@plurnk/plurnk-meta` (`^2.3.0 || ^3.0.0`) peer and runtime dependency ranges for `8.0.0`, and upgrade `@agentclientprotocol/sdk` (`2.8.0`).

## 2.3.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Minor Changes

- Align `/learn` prompt expansion, Markdown fence documentation, and model fixtures with Plurnk `7.0` universal `mcp` tool calls and MCP expressions.
- Widen `@plurnk/plurnk-acp` (`^1.6.0 || ^2.0.0`), `@plurnk/plurnk-contracts` (`^7.5.0 || ^8.0.0`), and `@plurnk/plurnk-meta` (`^2.2.2 || ^2.3.0`) peer and runtime dependency ranges for `7.0.0`, and upgrade `marked` (`18.2.1`) and lockfile dependencies.

## 2.2.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Minor Changes

- Add the tabbed workspace session workbench and tab bar, lazy workspace subsystem management modal, and interactive native `/env` configuration panel with family provenance (#121, #124).
- Support verified raster inline images and ordered composer image attachments, and render lazy syntax highlighting through CSS Custom Highlight ranges (#126, #131).
- Adopt `@agentclientprotocol/sdk` `2.7.0` `replay_complete` session replay boundaries and skill command entries, add the live source development daemon module (`scripts/dev-module.mjs`), enable standalone PWA `viewport-fit=cover` safe-area clearance, replace sticky-tail `ResizeObserver` anchoring with `MutationObserver` and viewport resize tracking, and align composer `Shift+Tab` YOLO toggling, `Escape`, and review keyboard shortcuts (#132, #133, #135, #136, #137).

## 2.1.0

> Bare `#N` issue citations reference our private development forge rather than public GitHub issues — our apologies for the opaque provenance; open public bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-web/issues).

### Minor Changes

- Auto-reconnect passive `/notifications` and session observation streams across transient network drops and daemon restarts without retrying mutations or `4xx` refusals (#122).
- Preserve unsent session composer drafts across reloads and navigation in `sessionStorage` (`plurnk:draft:<sessionId>`) until emptied or confirmed accepted (#123).
- Render readable target paths/URIs and semantic unified diffs on file-edit approval proposals (#125).
- Retire `PLURNK_WEB_ENABLED` in favor of npm `optionalDependencies` modularity (`npm install --omit=optional`), align session settings and slash-command verification with live turn-boundary model and effort switching, and retire the `todo` operation, `parseTodoItems` import, `Open tasks` (`data-loop-plan`) loop card, `plan_update` / `plan_removed` synthetic `todo` rows, and stream `lifetime` projection to align with `@plurnk/plurnk-service@6.0.0` and `@plurnk/plurnk-contracts@7.4.0` (#134, https://repo.possumtech.com/plurnk/plurnk-service/issues/1439).
- Decompose `session-agent` into focused state, gate, and translator modules, replace positional HTML splits with named template slots, verify multi-type Mermaid SVG compilation through `ondine`, and prune the README surface (#127, #128, #129).

## 2.0.0

- Statically composable native OTM browser module (`@plurnk/plurnk-web/module`) for Plurnk `6.0+` (#119).
