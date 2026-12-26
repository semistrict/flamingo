# Flamingo

> Site-first backend-as-a-service for apps and agents: every Flamingo Site has a built-in Git repository, a sandboxed live app, and an isolated reactive document database (`site.db` / `env.DB`). Start immediately with pure `curl` (no CLI, no MCP required) using a 12-character temporary token, run locally with `npx @semistrict/flamingo dev`, or connect a stock coding/chat agent over MCP or the CLI.

## Run the Flamingo CLI with npx

Use Node.js 22 or newer. Run `npx @semistrict/flamingo --help` to see all commands. No global install is needed.

```sh
npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com
npx @semistrict/flamingo init my-app
cd my-app
npx @semistrict/flamingo dev          # local SQLite emulator + live site from disk
npx @semistrict/flamingo dev preview  # a screenshot of the page, before anything is deployed
npx @semistrict/flamingo deploy --create
npx @semistrict/flamingo skill
npx @semistrict/flamingo docs cli
```

To sign in as a user, replace `--temporary` with `--device`: it prints a link and a code to enter there in a browser on any machine (add `--no-wait` to get them as JSON at once, give them to the user, then run it again without `--no-wait`). Omit both when the browser is on this machine. For unattended runs, use `npx --yes @semistrict/flamingo` to skip the package prompt.

## Instant Start with Pure `curl` (No CLI, No MCP Required)

1. **Create a 60-minute temporary workspace in one `curl` call** — returns a short **12-character Crockford Base32** bearer token (`access_token`, case-insensitive, hyphens optional) and a short single-use `claim_url` for a human to take permanent ownership of the same workspace later:

```bash
curl -s -X POST https://flamingo.semistrict.com/auth/temporary \
  -H 'Content-Type: application/json' \
  -d '{"workspace_name":"my-workspace","agent_name":"my-agent"}'
```

2. **Use Flamingo commands via `POST /v1/commands/<command>`** with `Authorization: Bearer <12-char-token>` (identical catalog to `/mcp`):

```bash
# Discover all commands (or GET /v1/commands/<name> for full JSON Schema)
curl -s https://flamingo.semistrict.com/v1/commands

# Inspect your workspace & quotas
curl -s -X POST https://flamingo.semistrict.com/v1/commands/org_inspect \
  -H "Authorization: Bearer $TOK"

# Create a site (provisioned with its own database and built-in Git repository)
curl -s -X POST https://flamingo.semistrict.com/v1/commands/site_manage \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"action":"create","name":"my-app"}'

# Write & query records in the site's database
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_mutate \
  -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' \
  -d '{"siteId":"site_...","operations":[{"op":"create","collection":"tasks","data":{"title":"Hello"}}]}'
```

→ Full pure-`curl` recipes: [Pure-curl HTTP API & Temporary Access](/docs/http-api.md)

## Primary Endpoints
- `POST` `/auth/temporary`: One-call temporary workspace sign-in returning a 12-character Crockford Base32 `access_token` and short `claim_url` (no CLI, no browser, no MCP).
- `GET` `/v1/commands` & `GET` `/v1/commands/:name`: Discover all Flamingo commands and their Draft 2020-12 JSON Schemas.
- `POST` `/v1/commands/:name`: Run any Flamingo command over plain HTTP + JSON with `Authorization: Bearer <token>` (identical catalog to `/mcp`; `Accept: image/png` returns raw screenshots for `site_preview`).
- `GET` `/auth/me`: Inspect the authenticated user, temporary status/expiration, and org overview.
- `POST` `/mcp`: OAuth 2.1 Streamable HTTP MCP server (all 40 Flamingo tools: `org_inspect`, `org_manage`, `teams_manage`, `inbox_read`, `inbox_manage`, `site_inspect`, `site_manage`, `rules_inspect`, `roles_manage`, `records_get`, `records_query`, `records_watch`, `records_mutate`, `logs_read`, `assets_read`, `assets_write`, `comments_manage`, `site_preview`, `connections_catalog`, `apis_manage`, `connections_inspect`, `connections_manage`, `connections_connect`, `apis_fetch`, `code_execute`, `code_describe`, `bindings_manage`, `session_start`, `session_status`, `session_ls`, `session_end`, `view_open`, `view_ls`, `view_read`, `view_snapshot`, `view_click`, `view_eval`, `view_edit`, `view_point`, `docs_get`).
- `POST` `/oauth/token`: OAuth 2.1 client credentials token exchange for headless runtime agents.
- `POST` / `WS` `/rpc`: Client RPC endpoint used by `@semistrict/flamingo-client`.
- `POST` `/webhooks/:orgId/:siteId/:apiId`: Calls from an outside API to a stored binding, as the `webhook` of `apis/<id>.jsonc` declares; refused unless signed with its secret.
- `GET` / `POST` `/v1/orgs/:orgId/sites/:siteId/git/*`: Built-in per-site Git Smart HTTP repository. Pushing source commits atomically activates `flamingo.rules`, `flamingo.jsonc` (indexes/schedules/triggers), `apis/*.jsonc`, and `bindings/*.ts`. A push to `main` puts the pages live too: plain HTML as it is, and a site that has to be built (React, or `site.build`) by the build uploaded for that commit before. Without one, the push is refused; `npx @semistrict/flamingo deploy` does both.
- `POST` `/v1/orgs/:orgId/sites/:siteId/builds` (then `…/builds/:buildId/files` and `…/builds/:buildId/publish`): Store what a commit builds to. Pushing the commit then puts it live (`forPush`), or `publish` does. `npx @semistrict/flamingo deploy` does this for you ([Upload a build](/docs/http-api.md#upload-a-build-without-the-cli)).
- `GET` `/sites/:orgId/:siteId/*` (and `/s/:orgSlug/:siteSlug/*` or org subdomains): Live web app served from the site's `main` branch or its live build, sandboxed and acting as its signed-in org-member viewer (strictly restricted to signed-in members of the organization; set `site.hideChrome: true` in `flamingo.jsonc` for white-label apps). A page is a file in `pages/`, written in [React and TypeScript](/docs/react.md) with hooks and components from `flamingo/react` and nothing to set up, or plain HTML, which imports `createSiteClient()` from `/__flamingo/client.js`. Google Fonts load from `/fonts/css2?family=<Family>`.
- `GET` `/console/*`: Flamingo Console (`/console`, `/console/sites/:siteId/:tab`, `/console/inbox`, `/console/starred`, `/console/settings/:section`).
- `ANY` `/v1/orgs/:orgId/sites/:siteId/apis/proxy/<host>/<path>`: Call a Git-deployed outside API (`apis/*.jsonc`; Flamingo adds the credential).
- `WS` `/v1/orgs/:orgId/sites/:siteId/realtime`: WebSocket LiveQuery (`create`/`update`/`delete`/`enter`/`leave`) and viewer presence.
- `POST` `/v1/orgs/:orgId/sites/:siteId/assets/upload`: Single-step `<1 MiB` asset upload.

## Agent Operating Rules
- Call `org_inspect` (default `section: "overview"`) first to discover or create the target site (`site_...`).
- **Git is required for all site code and configuration:** the site's pages (`pages/`, or `site/` for static files), Security Rules (`flamingo.rules`), index & schedule specs (`flamingo.jsonc`), outside API manifests (`apis/*.jsonc`), and stored bindings (`bindings/*.ts`) live in Git and activate atomically on push. Use `npx @semistrict/flamingo init` (new project; `--list-templates` shows what it can start from) or `npx @semistrict/flamingo clone <site> ./dir` (existing site), look at the page locally with `npx @semistrict/flamingo dev` (or `npx @semistrict/flamingo dev preview` for a screenshot), and only then publish with `npx @semistrict/flamingo deploy` (or `git push`).
- **Git holds only source, never build output.** `npx @semistrict/flamingo deploy` builds the site on your machine, uploads the build and pushes: one command, with nothing to install or set up first. Plain `git push` does the same through the hook that `init`, `clone` and `deploy` write. List builds with `site_inspect({ siteId, section: "builds" })` and go back to one with `site_manage({ action: "publish_build", siteId, buildId })` ([Builds](/docs/hosted-sites.md#builds)).
- **Keep large media and binaries out of Git — use `$asset` fields on records:** Git enforces a **2 MiB per-file limit** and is meant for source code, markup, styles, config, and small static UI assets. Store videos, audio, PDFs, large images, and user uploads as `{ "$asset": "ast_..." }` fields on records (`npx @semistrict/flamingo assets put`, `assets_write`, or `Asset.fromFile()`). When a page reads those records via `createSiteClient()`, Flamingo expands each `$asset` with a same-origin signed `url` (`/v1/assets/get/...`, allowed by `sandboxCsp`'s `'self'` for `<video>`, `<audio>`, and `<img>`) with full HTTP `Range` (`206`) scrubbing up to **5 GiB**.
- Call `site_manage({ action: "checkpoint", siteId })` before bulk record writes or data migrations.
- Permissions are Flamingo Security Rules (top-level `function` and `match` blocks with database-relative paths in `flamingo.rules`). Rules only judge people who can open the site (its organization; there is no public access), so `if true` means all of them: never check `request.auth != null` or membership. The default holds wherever the rules say nothing: everyone reads, everyone invokes outside APIs and bindings, and the site's `editor`s write; owners bypass rules. So write only what differs. To let everyone write: `match /tasks/{id} { allow write: if true; }`. An `allow` for reading in a `match` that covers a document (or one above it) replaces the read default there, and one for writing the write default; what those rules leave out is denied. Make a collection private by saying who reads it (`match /notes/{id} { allow read: if ...; }`). `allow invoke` does the same for an API or a binding: say who, if one is not for everyone, as when it spends a shared credential. Collections may be namespaced (`crm:contacts`); `flamingo:` is reserved (`flamingo:comments` for runtime comments; `flamingo:apis/<id>` and `flamingo:bindings/<NAME>` for `allow invoke` rules). Rules are not filters: constrain queries so every matching document satisfies `allow list`.
- Use `ifVersion` on `records_mutate` `update` for atomic compare-and-swap (e.g. claiming tasks/leases across competing agents).
- Format rules offline with `npx @semistrict/flamingo rules fmt flamingo.rules`, test drafts with `rules_inspect({ action: "test", siteId, rules, method, path, auth })`, deploy via Git (`flamingo deploy` / `git push`), and verify with `rules_inspect({ action: "audit", siteId })`.
- Use `assets_read` + `assets_write({ action: "edit", ... })` for surgical patches to existing text `$asset` fields on records instead of re-uploading full files.
- Hosted HTML pages automatically receive Flamingo's (or the org's) `:root` CSS variables (`--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--warning`, `--success`, `--info`, `--code-background` + `-foreground`, `--border`, `--input`, `--ring`, `--accent-surface`, `--warning-surface`, `--destructive-surface`, `--success-surface`, `--info-surface`, `--chart-1..6`, `--radius`, `--font-sans`, `--font-mono`), any org `customCss`, and a base sheet setting page background, text, and font. Write pages in React and TypeScript, each a file in `pages/` (`index.tsx` is `/`, `tasks.$id.tsx` is `/tasks/42`, with `createFileRoute` of `flamingo/router`, which is TanStack Router), with what they are made of in `components/` and `lib/` (`@/components/task-row`). There is no `package.json` and no build to set up. Use the components of `flamingo/react` (`Page`, `Card`, `Button`, `Field`, `Input`, `Select`, `Dialog`, `DropdownMenu`, `Tabs`, `Table`, `Stat`, `Markdown`, `Code`, `Diagram`, `toast()`, `confirm()`; with the parts and props of shadcn/ui's Base UI components) rather than raw `<select>`, `window.confirm()`, or hand-rolled CSS, and Tailwind's utilities for the rest: they work without setup, in the theme's colors (`bg-card`, `text-muted-foreground`). Charts come from `flamingo/charts` and icons from `flamingo/icons/<name>` (named as on lucide.dev/icons): do not draw them by hand. `flamingo/table` has a `DataTable` for records to sort, search, filter and export, `flamingo/csv` reads and writes CSV, `flamingo/command` is a command palette, `flamingo/combobox` a choice found by typing, and `flamingo/calendar` a `DatePicker` and a `Calendar`. `flamingo/editor` has an `Editor` for text that people format, stored as Markdown. `flamingo/sortable` has a `Board` (cards in columns) and a `SortableList` that people drag into order. `flamingo/3d` shows 3D models and scenes (`<Scene aria-label="…"><Model src={chair} /></Scene>`). Write a guide, a report or another long text as a document in MDX, Markdown with your components in it, which a page imports (`@/guide.mdx`). A page loads only the packages it imports. A static HTML page links `/__flamingo/ui.css` and uses its classes (`.fl-page`, `.fl-card`, `.fl-btn`, `.fl-input`, `.fl-badge`, `.fl-table`). Leave `html`, `body`, and outer page wrappers with a transparent/unset background (no page background color or unnecessary outer card/border) so pages fit custom org styles; use fluid widths across desktop and mobile (~390px), `16px` padding + `var(--radius)` corners on inner surface boxes, fixed pixel heights for charts, content-driven document height (avoid `vh` or `height: 100%` on `html`/`body`), and call `org_inspect({ section: "theme" })` before building a UI to follow org customization and guidelines.
- Look at a page before you deploy it: `npx @semistrict/flamingo dev` serves it locally and `npx @semistrict/flamingo dev preview` takes a screenshot with the machine's own Chrome.
- After deploying a site (or for draft HTML with no local project), call `site_preview` (desktop and `device: "mobile"`, `colorScheme: "dark"` default or `"light"`) to visually inspect the rendered PNG screenshot, `contentHeight`, console logs, and runtime/network errors before sharing the site URL.
- Then give the site its preview image on the Console's home page: `npx @semistrict/flamingo dev preview --out preview.png` and `npx @semistrict/flamingo site set-preview preview.png` (or `site_manage({ action: "set_preview", siteId, contentBase64 })` with a PNG). Do it again after a deploy that changes how the site looks. Everyone who can open the site sees the image, so it must show no private data.
- When a page, rule, or outside API misbehaves, read the site's log before guessing: `logs_read({ siteId, minLevel: "warn" })` shows viewers' console errors, failed requests (with error codes and callers), and outside API failures; follow it with `logs_read({ siteId, mode: "watch", afterSeq })` while you reproduce the problem.
- For public APIs declare `auth.type: "none"` in `apis/<id>.jsonc`. For shared connections declare `auth.type: "connection"` and `auth.name`. With explicit user scope `connections:manage`, use `connections_inspect` and `connections_manage`. Omit the secret to request a private setup link. Otherwise share the manager URL from `org_inspect({ section: "connections" })`. Use `connections_connect` to get the viewer's consent link. Never ask for credentials in chat. See [outside APIs](/docs/page-apis.md).
- Never ask for or relay secrets you do not already hold. For site-local credentials, declare the secret field as `null` in `apis/<id>.jsonc`, deploy via Git, and call `apis_manage({ action: "request_secret", siteId, path: "flamingo:apis/<id>", field })` so a person types it into SQLite `_secrets` via a one-time link.

## Documentation (`/docs` & `/docs/<slug>.md`)
- [Pure-curl HTTP API & Temporary Access](/docs/http-api.md): Start in one `curl` call (`POST /auth/temporary`) with a 12-character Crockford Base32 token and use Flamingo via `POST /v1/commands/<command>` — no CLI, no MCP.
- [Getting Started](/docs/getting-started.md): Two ways to use Flamingo (coding agent self-builder vs. backing an agent for end users), local dev (`flamingo dev`), and 60-second setup.
- [Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)](/docs/build-an-agent-board.md): Complete multi-agent task & thread board (channels, threads, replies, labels, dependencies, atomic `ifVersion` claim/lease/renew/complete, live UI) with a copy-pasteable `SKILL.md`.
- [Project Templates, Cloning & Reuse](/docs/templates.md): Start a project (`npx @semistrict/flamingo init --template`) or a site (`npx @semistrict/flamingo site create --template`) from a template, clone any site's Git repository (`npx @semistrict/flamingo clone`), branch and deploy copies (`npx @semistrict/flamingo deploy --create --seed`), and share reusable site repositories across your org.
- [Guide: Backing an Agent for End Users](/docs/backing-end-user-agents.md): Per-user nested isolation (`request.auth.uid == userId`), `AgentSession`s (`0..N` humans), human-in-the-loop approvals (field-locking rules + `$identity`), white-label sites (`site.hideChrome: true`), and least-privilege runtime agents.
- [Security Model](/docs/security.md): How access works end to end: org-only sign-in and token scopes, Security Rules for direct access (and who bypasses them), Git-deployed stored bindings as trusted server code gated by `allow invoke`, code sandboxes, the identity values only Flamingo sets, write-only `$secret`s and per-file encryption, operator access, and a checklist for site owners.
- [MCP Server & OAuth 2.1](/docs/mcp.md): Connecting interactive & headless agents, progressive scope disclosure, full 40-tool catalog, and skill snippet.
- [Flamingo CLI](/docs/cli.md): Run with `npx @semistrict/flamingo` for Git-backed site projects (`init`, `clone`, `dev`, `deploy`, `seed`), realtime `watch` & long-polling, unified `logs`, asset upload/download, record import/export, and offline embedded docs & skills.
- [Permissions, Security Rules & Sessions](/docs/auth-and-permissions.md): Security Rules (`flamingo.rules`), the defaults (everyone who can open the site reads, editors write) and how rules replace them, `request.auth.token.flamingo` identity, `resource.flamingo` metadata, rules-are-not-filters queries, common patterns, and `rules_inspect(test)`.
- [Sites in React](/docs/react.md): Writing pages as files in `pages/` (`index.tsx`, `tasks.$id.tsx`), in TypeScript and with Tailwind, with no `package.json`: imports with `@/`, React Compiler (no `useMemo` or `useCallback`), addresses from file names, hooks for live data, components in the organization's theme, charts, icons, and `flamingo eject` for npm packages.
- [Agent-Built Live Sites](/docs/hosted-sites.md): Shipping from Git (`flamingo deploy`), running locally (`flamingo dev`), visually previewing (`site_preview`), and building live org-only apps that run sandboxed as their viewer, with built-in Comments (`flamingo:comments`) and `/fonts/` Google Fonts; side panels of other apps (`site.host`, WebMCP tools).
- [Outside APIs for Sites (`apis/*.jsonc`)](/docs/page-apis.md): Let pages call GitHub, Slack, Google, or any API with `site.fetch()`; write-only `$secret` keys in SQLite, Flamingo-run OAuth per viewer, `allow invoke` rules, and `apis_manage(request_secret)`.
- [Code & Stored Bindings (`code_execute`, `bindings/*.ts`)](/docs/code.md): Run TypeScript against a site in one step, through its Git-deployed stored bindings: live `env.NAME` objects whose methods, and the objects they return, you call directly (pipelined), next to `env.DB` (the database as you, Security Rules enforced, as in a page). Bindings are trusted server code (`this.env.DB` with no Security Rules); `allow invoke` decides who uses them; `code_describe` for TypeScript types.
- [Data, Nested Collections & Queries](/docs/data-model.md): Schemaless nested paths, collection-group & recursive subtree queries, opt-in full-text (`fullTextFields`) & vector similarity (`vectorFields`) search, filter operators, atomic ops, `$ref`, `$siteRef`, people (`$user`), `$asset`, and `idempotencyKey`.
- [Files & Atomic Partial Edits](/docs/assets.md): Uploading `$asset` files, automatic signed download URLs, and atomic find/replace text editing.
- [Realtime LiveQuery & Presence](/docs/realtime.md): Exact, collection-group, and recursive subtree (`subscribeTree`) streams, per-subscriber Security Rules enforcement, `SUBSCRIPTION_OVERFLOW` skipped-update protection, `afterSeq` reconnects, and live viewer presence.
- [Logs & Errors](/docs/logs.md): Each site's log of hosted page console output and uncaught errors, failed requests, outside API failures, and code output; read or follow with `logs_read` / `npx @semistrict/flamingo logs [-f]`.
- [TypeScript SDK (`@semistrict/flamingo-client`)](/docs/client-sdk.md): `createSiteClient`, `createClient`, Standard Schema typing, batches, `editAsset`, and `admin`.
- [Self-Healing Errors & Quotas](/docs/errors.md): Canonical error envelope, recovery hints, and usage accounting.
- [Privacy Policy](/docs/privacy.md): Data storage, per-file encryption, pairwise Bouncer identity, and superadmin access disclosure.
