# Flamingo Codebase Map

A concise guide to the monorepo layout and recently decomposed modules so new humans and agents can locate the right seam on the first try.

## Monorepo Packages

| Package | Role | Key Entrypoints |
| :--- | :--- | :--- |
| `packages/protocol` | Zero-runtime-dependency wire schemas, query AST, error envelopes, limits, provider catalog, and RPC types | `src/types.ts`, `src/errors.ts`, `src/provider-catalog.ts`, `src/apis.ts`, `src/site.ts`, `src/rpc.ts`, `src/docs.ts` |
| `packages/core` | Runtime-agnostic engine: Security Rules parser/evaluator/audit, query matcher, index planner, HTML linter, CSV/tar, pure Web Crypto AWS SigV4/STS signer, and `CodeRuntime` seam | `src/rules/`, `src/query.ts`, `src/indexing.ts`, `src/html-lint.ts`, `src/aws-sigv4.ts`, `src/code/runner.ts` |
| `packages/code-compiler` | Rust/WASM oxc TypeScript stripper & `isolatedDeclarations` extractor running in its own isolate (rebuilt by `build.ts` / Vite plugin) | `src/`, `build.ts`, `vite` plugin |
| `packages/site-build` | Builds sites written in React with Vite, on the client: the project that `flamingo eject` writes, kept out of sight | `src/site.ts`, `src/project/`, `src/build.ts`, `src/tools.ts` |
| `packages/commands` | Single source of truth for every Flamingo command (name, Zod schema, scopes, annotations, handler) | `src/catalog/` |
| `packages/mcp` | `/mcp` Streamable HTTP MCP server registering scope-permitted commands with progressive disclosure | `src/` |
| `packages/client` | Zero-dependency universal TypeScript SDK (`FlamingoClient`, `live()`, `liveTree()`, Cap'n Web RPC) | `src/` |
| `packages/emulator` | Local SQLite (`node:sqlite`) + disk R2 runtime running the exact Worker & DOs for `flamingo dev` | `src/` |
| `packages/cli` | `npx @semistrict/flamingo` CLI: MCP client, dynamic command discovery, offline embedded docs/skills, local emulator (`dev`), and Git-backed site workflows (`init`, `clone`, `deploy`, `seed`) | `src/cli.ts`, `src/project/`, `src/commands/workflows/`, `src/auth/` |
| `apps/cloudflare` | Cloudflare Worker entrypoint, 4 SQLite Durable Objects, built-in Git Smart HTTP, R2 asset store, Dynamic Worker Loader runtime, and `/console/*` UI | `src/server.ts`, `src/api/`, `src/dos/`, `src/sites/`, `src/components/`, `src/browser/` |
| `packages/templates` | Every template's subtree as a commit of its own, packed at build time for the Worker to import into organizations | `extract.ts`, `vite.ts` |
| `templates/` | The projects a site can start as (`agent-board`, `board`, `charts`, `issue-tracker`, `workspace-calendar`, …), kept in every organization's **Templates** folder ([how](architecture.md#templates-in-every-organization)) | `templates/` |

## Cloudflare Worker & Durable Objects (`apps/cloudflare/src/`)

### 4-DO Actor Topology & Extracted Storage Modules (`apps/cloudflare/src/dos/`)

Flamingo uses **4 SQLite-backed Durable Objects** (`OrgDO`, `UserDO`, `MemberDO`, `DatabaseDO`), routed deterministically via `doNames.*` and bound through `ctx.exports` (`src/env.ts`) — zero global registries and zero D1 bindings.

| Module | Responsibility |
| :--- | :--- |
| `durable-object.ts`, `sql-schema.ts`, `entry-points.ts`, `shared-api.ts` | Base `FlamingoDurableObject` setup (`setUpDurableObject` one-time schema bootstrap in `blockConcurrencyWhile`), shared SQLite helpers, and RPC entrypoints |
| `audit-log.ts` | Shared append-only control-plane audit log store used by both `OrgDO` and `DatabaseDO` |
| `org-do.ts`, `org-teams.ts` | Organization metadata, database/folder catalog, teams & inherited database roles, quotas/accounting, OIDC IdPs, org theme, templates, and org audit log |
| `connections.ts` | Organization-level **Connections Hub** registrations, sealed credentials, maintainer lists, grant policies, safe probes (`test`), and retirement (`delete`) inside `OrgDO` |
| `org-members.ts` | Who has signed in to the organization, for `OrgDO`: its members list when no identity provider has a directory |
| `user-do.ts` | Global user identity and cross-org membership index |
| `member-do.ts`, `member-workspace.ts`, `provider-accounts.ts`, `session-threads.ts` | Per-org member state: personal inbox & starred/recent workspace state, encrypted personal OAuth provider accounts & consents, and active agent thread sessions |
| `database-do.ts` | Core per-database actor orchestrating records, Security Rules, LiveQuery WebSocket hibernation, assets, checkpoints, and usage |
| `database-query.ts` | Extracted query execution planner: collection/group/subtree scoping, index candidate selection, FTS5 full-text & vector scoring, and scan-budget enforcement |
| `database-indexes.ts`, `ordered-index.ts`, `index-rebuild.ts` | Extracted opt-in equality/ordered/full-text/vector index maintenance, reference integrity tracking, and background index rebuild state machine |
| `record-store.ts`, `data-codec.ts`, `record-cipher.ts` | Plain-text SQLite `_records` storage and column codec (with legacy envelope opening support) |
| `database-keyring.ts`, `database-key-material.ts`, `secret-store.ts` | Platform-wrapped database data keys and write-only `$secret` sealing/redaction |
| `database-objects.ts`, `asset-uploads.ts` | R2 `$asset` lifecycle, ref-counting, per-object SSE-C key derivation, and single/multipart upload coordination |
| `database-logs.ts`, `change-log.ts`, `checkpoint-parts.ts` | Unified site log (`page`, `request`, `api`, `code`), LiveQuery sequence log, and PITR checkpoint snapshots |
| `database-git.ts`, `git-refs.ts`, `git-objects.ts`, `git-browse.ts`, `git-config-activation.ts` | The site's Git repository: pushes and garbage collection; refs and `HEAD`; stored objects; reading files, the log, all of a commit's paths and its changes for the Console; activating pushed configuration |
| `database-schedules.ts`, `schedules/`, `database-triggers.ts`, `triggers/`, `binding-call.ts` | Calls Flamingo makes to stored bindings: on a schedule, when documents are written, or when a time they hold comes |
| `database-site.ts`, `site-deploys.ts`, `site-builds.ts`, `site-serving.ts`, `git-site-serving.ts`, `site-manifests.ts` | What a site serves ([how](architecture.md#site-builds)): picking what is live; the record of it; builds, their upload and clean-up; answering page requests; the files of a commit; the manifests from which the Worker serves a version's files |
| `site-code-stores.ts`, `site-code-access.ts`, `stored-contents.ts` | Shared by the repository and the builds: assembling their stores; who may read and change a site's code; storing contents in SQLite or R2 and counting them |
| `legacy-deploy-ref.ts` | Turns the deploys of CLI 0.7.0 and older, and of sites from then, into builds |
| `page-apis.ts`, `page-views.ts`, `scheduled-tasks.ts` | Git-activated outside API declarations, shared live page views, and DO alarm/scheduled tasks |

### Ordered Worker HTTP Domain Handlers (`apps/cloudflare/src/api/`)

`src/worker-api.ts` dispatches incoming HTTP requests through focused, cleanly ordered domain handlers instead of a monolithic router:

| Module | Routes & Domain |
| :--- | :--- |
| `shared.ts` | Shared HTTP helpers, CORS/header guards, and auth extraction |
| `auth-api.ts` | Bouncer OIDC/PKCE browser login, logout, session refresh, and temporary workspace PoW provisioning/claiming |
| `oauth-api.ts` | OAuth 2.1 authorization server metadata, token issuance, dynamic client registration, and external provider OAuth callbacks |
| `device-login-api.ts`, `oauth-shared.ts` | Device login (`/oauth/device_authorization`, `/oauth/device/approve`, `/oauth/revoke`, and its `/oauth/token` grants); request parsing and approver checks shared with `oauth-api.ts` |
| `assets-api.ts` | Worker-signed single/multipart R2 asset upload/download endpoints and `<1 MiB` proxy uploads |
| `site-builds-api.ts` | Uploading and publishing [site builds](architecture.md#site-builds) |
| `realtime-api.ts` | LiveQuery WebSocket upgrade handshakes and hibernation routing |
| `webhooks-api.ts` | Calls from outside APIs to stored bindings, once shown to come from them |
| `embed-api.ts` | Hosted pages inside other apps: a grant for the app's assertion about its viewer, and opening the page (`src/embed/`) |
| `docs-api.ts` | Markdown docs (`/docs/*`), `/llms.txt`, and public command catalog endpoints (`/v1/commands/*`) |
| `console-databases-api.ts`, `console-identity-api.ts`, `console-inbox-api.ts` | Console data APIs for databases/folders/Inspector, org/member identity & themes, and personal inbox/workspace state |
| `superadmin-api.ts` | Superadmin org administration endpoints |
| `workload-identity-api.ts` | OIDC discovery (`/.well-known/openid-configuration`) and JWKS (`/.well-known/jwks.json`) endpoints for keyless cloud workload identity federation |

Alongside `src/api/`, top-level Worker adapters and extracted seams live in:
- `src/command-api.ts` (HTTP command dispatch), `src/mcp-handler.ts` (`/mcp` Streamable HTTP), `src/rpc-gateway.ts` (Cap'n Web RPC), and `src/backend.ts` (`FlamingoBackend` implementation).
- `src/trusted-issuers/` (apps that vouch for their own users: assertions, keys, provisioning, the JWT bearer grant) and `src/identity-ids.ts` (ids derived from an issuer).
- `src/workload-identity.ts` (short-lived RS256 OIDC workload identity token issuer for keyless AWS/cloud federation) and `src/lib/startup-secrets.ts` (fail-closed startup validation of deployment secrets and forbidden dev defaults).
- `src/server/inspector-query.ts` (extracted server-side Inspector cursor pagination, search, and query-explain shaping used by `src/server/inspector-fns.ts`) and `src/server/inspector-git.ts` (what the Source tab shows: file views and unified diffs, worked out in the Worker).
- `src/code/` (Dynamic Worker Loader isolate runner & bindings harness) and `src/sites/` (hosted site shell, the pages' files without a Durable Object (with `src/site-files/`), Connections Hub API broker, `oidc-discovery.ts` OIDC/RFC 8414 metadata discovery, the `/fonts/` proxy, and headless Chromium `site_preview`).

### Console UI (`apps/cloudflare/src/components/`) & Hosted-Page UI Kit (`apps/cloudflare/src/browser/`)

- **`components/ui/`:** Reusable Base UI React primitives (`alert.tsx`, `alert-dialog.tsx`, `badge.tsx`, `button.tsx`, `card.tsx`, `checkbox.tsx`, `dialog.tsx`, `input.tsx`, `menu.tsx`, `popover.tsx`, `select.tsx`, `separator.tsx`, `switch.tsx`, `table.tsx`, `tabs.tsx`, `textarea.tsx`, `toast.tsx`, `tooltip.tsx`) sharing unified dark/light tokens.
- **Code and file trees:** `components/code/` shows files with their language's colors (`CodeFile`, by `@pierre/diffs`; Security Rules by `security-rules-language.ts`) and trees of paths (`PathTree`, by `@pierre/trees`). They load in the browser only, through `browserOnly` (`components/browser-only.tsx`), and stay out of the Worker's bundle.
- **Feature views:** Modularized Console surfaces including `provider-picker.tsx` / `connections-panel.tsx` / `connection-setup.tsx` (curated Connections Hub including Cloudflare & AWS by role or access key; `connections/site-connection-setup.tsx` is the same form inside a site's access dialog), `command-palette.tsx` (`Cmd+K` switcher), `console-ux-helpers.ts`, `inbox-view.tsx`, `console-home.tsx` + `home/` (`database-card.tsx`, `share-database-popover.tsx`, `home-dialogs.tsx`), `database-inspector.tsx` + `inspector/` (`inspector/git/` is the Source tab, whose pages live under `/console/sites/:siteId/source/`, with diffs by `@pierre/diffs`; `inspector/logs/` is the Logs tab, one timeline of the site's logs and its audit log), and `console-settings.tsx` + `settings/` (`settings-panels.tsx`, `teams-panel.tsx`).
- **`browser/` & `browser/ui-kit/`:** Client scripts bundled into the Worker for hosted sites:
  - `shell.ts`, `chrome.ts`, `comments/`, `client.ts` (`/__flamingo/client.js`), `cache.ts` (scoped IndexedDB cache), `page-bridge.ts`, `view-page.ts`, `view-edit.ts`, `view-control.ts`.
  - `embed.ts` & `embed/` (`/__flamingo/embed.js`): the shell of a page inside another app (host channel, who is looking, tool relay, history). `page-host.ts`, `page-tools.ts` and `host-theme.ts` are the page's side (`site.host`, WebMCP).
  - `ui-kit.css` (`/__flamingo/ui.css`), whose classes the components of `packages/react` use too.

## Command Registry (`packages/commands/src/catalog/`)

Every Flamingo operation is defined **once** in `packages/commands/src/catalog/` (consumed automatically by `/mcp`, the HTTP command API, and the CLI):

| Module | Commands |
| :--- | :--- |
| `index.ts`, `shared.ts` | Aggregated `FLAMINGO_COMMANDS` list, shared Zod field shapes (`siteId`, `AuditFilterShape`), and read-only annotations |
| `org-inbox.ts` | `org_inspect`, `org_manage`, `teams_manage`, `inbox_read`, `inbox_manage` |
| `site.ts` | `site_inspect`, `site_manage` |
| `data-rules-assets.ts` | `records_get`, `records_query`, `records_mutate`, `records_watch`, `rules_inspect`, `roles_manage`, `assets_read`, `assets_write`, `logs_read` |
| `comments.ts` | `comments_manage` |
| `integrations-code.ts` | `connections_catalog`, `connections_inspect`, `connections_manage`, `connections_connect`, `apis_manage`, `apis_fetch`, `code_execute`, `code_describe`, `bindings_manage` |
| `site-preview.ts` | `site_preview` headless Chromium visual preview |
| `sessions-views.ts` | `session_*` and `view_*` shared live page viewing/editing/control tools |
| `project-docs.ts` | `docs_get` |

## CLI Architecture (`packages/cli/src/`)

- **`cli.ts` & `agent-context.ts`:** Global flag parsing (including `--json-errors` canonical stderr envelopes, concise human `Details:` formatting, profiles, and destructive-action `--force` guards), dynamic command discovery, and command dispatch.
- **`project.ts` & `project/`:** Git-backed `flamingo.jsonc` site project engine behind the thin `project.ts` barrel:
  - `project/types.ts`, `project/load.ts`, `project/build.ts`, `project/validate.ts`, `project/init.ts`, `project/seed.ts`
  - `project/templates.ts`: what `init --template` starts from: `packages/cli/starters/*` and each `templates/*` with a `flamingo.jsonc`, shipped in the npm package
  - `project/local-emulator.ts`: the project served locally, for `dev` and `dev preview`; `project/dev-server.ts` runs its `dev.command`
  - `project/edit-jsonc.ts`: changes to `flamingo.jsonc` that keep its comments
- **`eject/`:** What `eject` checks (`checks.ts`), and decides (`plan.ts`); the project that it writes is defined in `packages/site-build/src/project/`
- **`commands/server-commands.ts` & `commands/discovery.ts`:** Auto-generates CLI subcommands from `FLAMINGO_COMMANDS` and live `/v1/commands` discovery schemas.
- **`auth/`:** Serialized credential storage (`credential-store.ts`), token refresh (`credentials.ts`), OAuth 2.1 + temporary workspace login (`login.ts`, `oauth-provider.ts`), device login (`device-login.ts`).
- **`commands/workflows/`:** Rich local & composite CLI workflows that extend or override raw server tools:
  - `login.ts` (`login`) & `setup.ts` (`logout`, `auth scopes`, `use`, `status`)
  - `git.ts` (`git-credential`, `clone`), `deploy.ts` (`deploy`; its steps are in `src/deploy/`: whether a build is needed, uploading it, pushing the source; `pre-push.ts` does the same for a plain `git push`), `project.ts` (`init`, `seed`), `eject.ts` (`eject`), `dev.ts` (`dev` local SQLite emulator), & `dev-preview.ts` (`dev preview` screenshots with the machine's own Chrome)
  - `site.ts` (`site create/rename/set-slug/checkpoint/rollback/audit/delete/check`) & `open.ts` (`open`), `doctor.ts` (`doctor`)
  - `cli-meta.ts` & `complete.ts` (`search`, `schema`, and shell completion generation)
  - `docs.ts` (`docs`, `docs search`, `skill` — offline guides embedded from `apps/cloudflare/src/docs/*.md` by `scripts/sync-docs.ts`)
  - `watch.ts` (`watch` — LiveQuery WebSocket streaming & `--once` long-polling)
  - `logs.ts` (`logs` — query & `-f` live follow)
  - `assets.ts` (`assets put`, `assets download`, `assets edit`)
  - `records.ts` (`records get/create/update/delete/import/export`)
  - `rules.ts` (`rules fmt/status/audit/test`) & `roles.ts` (`roles list/set/revoke`)
  - `apis-connections.ts`, `code-bindings.ts`, `comments.ts`, `inbox.ts`, `org-teams.ts`, `theme.ts` (`org theme pull/push`)
  - `shared.ts` (shared integer/signal helpers)

## Quick "Where Do I Edit?" Lookup

| Task | Start Here |
| :--- | :--- |
| Add or change an MCP tool / server command | `packages/commands/src/catalog/<domain>.ts` + `packages/commands/src/backend.ts` + `apps/cloudflare/src/backend.ts` |
| Add or update a provider preset or scope bundle | `packages/protocol/src/provider-catalog.ts` + `apps/cloudflare/src/components/provider-picker.tsx` |
| Change AWS connections (keyless OIDC, access keys, SigV4 signing) | `packages/core/src/aws-sigv4.ts`, `apps/cloudflare/src/dos/shared-api.ts`, `apps/cloudflare/src/dos/connections/aws-access-key.ts`, `apps/cloudflare/src/workload-identity.ts`, `apps/cloudflare/src/api/workload-identity-api.ts`, & `apps/cloudflare/src/sites/oidc-discovery.ts` |
| Change how a connection is set up from a site's access dialog | `apps/cloudflare/src/lib/connection-setup-frame.ts`, `apps/cloudflare/src/browser/shell/connection-setup.ts`, & `apps/cloudflare/src/components/connections/site-connection-setup.tsx` |
| Change self-host startup secret validation | `apps/cloudflare/src/lib/startup-secrets.ts` & `deploy/workerd/entrypoint.sh` |
| Change query execution, scan caps, or indexes | `apps/cloudflare/src/dos/database-query.ts`, `database-indexes.ts`, & `apps/cloudflare/src/server/inspector-query.ts` |
| Change how sites speak Git (packs, clones, fetches, pushes) | `packages/core/src/git/` (`upload-pack.ts`, `shallow.ts`, `receive-pack.ts`, `ref-updates.ts`, `pack.ts`), `apps/cloudflare/src/dos/database-git.ts`, & `tests/git-compat/` |
| Change what a site serves, or how builds are stored | `packages/protocol/src/site-builds.ts` & `site-files.ts`, `apps/cloudflare/src/dos/site-builds.ts`, `site-deploys.ts` & `site-serving.ts`, `apps/cloudflare/src/site-files/` & `src/sites/pages/sandbox.ts`, `packages/cli/src/deploy/` ([how](architecture.md#site-builds)) |
| Change what the Console shows of a site's Git repository | `packages/core/src/git/history.ts` & `trees.ts`, `apps/cloudflare/src/dos/git-browse.ts`, `apps/cloudflare/src/server/inspector-git.ts`, & `apps/cloudflare/src/components/inspector/git/` |
| Change Security Rules syntax or evaluation | `packages/core/src/rules/` |
| Change `flamingo.jsonc` load, build, validate, init, or seed | `packages/cli/src/project/` (`project.ts` thin barrel) & `packages/cli/src/commands/workflows/deploy.ts` |
| Add a local CLI workflow or global CLI flag | `packages/cli/src/commands/workflows/` & `packages/cli/src/cli.ts` |
| Change what an app and an embedded page say to each other | `packages/protocol/src/embed.ts`, then `apps/cloudflare/src/browser/embed/`; try it with `pnpm embed:demo` |
| Let an app vouch for its own users (`TRUSTED_ISSUERS`) | `apps/cloudflare/src/trusted-issuers/`, `docs/auth-and-sessions.md#trusted-issuers` |
| Add or restyle an `fl-` class of `/__flamingo/ui.css` | `apps/cloudflare/src/browser/ui-kit/*.css`, imported by `ui-kit.css` |
| Update Console UI primitives or views | `apps/cloudflare/src/components/ui/` & `components/` |
| Update user/agent guides (and CLI offline docs) | Edit `apps/cloudflare/src/docs/*.md`; the CLI's build, typecheck and tests embed them again |
