# Flamingo CLI

Run the CLI with Node.js 22 or newer. `npx` fetches the package on first use and caches it. No global installation or PATH changes are needed.

```sh
npx @semistrict/flamingo --help
```

For unattended runs, use `npx --yes @semistrict/flamingo` to skip the package prompt. Once cached, `npx --offline @semistrict/flamingo docs` reads the bundled guides without network access.

The CLI exposes the MCP commands and adds local workflows for people and agents.

- **Declarative database projects (`flamingo.jsonc`):** define rules, indexes, add-ons, outside APIs, and hosted pages in a Git-friendly JSONC directory and sync bidirectionally (`npx @semistrict/flamingo init`, `npx @semistrict/flamingo sync`, `npx @semistrict/flamingo diff`, `npx @semistrict/flamingo pull`) with automatic safety checkpoints and HTML validation.
- **Local files & directories:** push or pull an entire hosted site (`pages push` / `pages pull`), verify live site health in one command (`sites check`), upload or download arbitrary binary assets (`assets put` / `assets download`), and import or export database records (`records import` / `records export`).
- **Realtime LiveQuery & long-polling:** subscribe to collections, collection-groups, or recursive subtrees (`npx @semistrict/flamingo watch`), with bounded `--timeout`, return-on-first-data `--once` long-polling, and gapless `--after-seq` resume.
- **Unified logs:** query recent logs (`npx @semistrict/flamingo logs`) or follow live (`npx @semistrict/flamingo logs -f`).
- **Offline embedded docs & skills:** every Flamingo guide and agent skill ships with the CLI (`npx @semistrict/flamingo docs`, `npx @semistrict/flamingo docs search`, `npx @semistrict/flamingo skill`) — zero network calls or source downloads required.
- **Project & user defaults:** save your server, organization, and database once with `npx @semistrict/flamingo use` (or commit `.flamingo.json` per repo).
- **Flat MCP command parity:** every MCP tool is exposed as idiomatic flat subcommands — action-dispatched tools expand directly into subcommands with no `manage` or `--action` flag (e.g. `npx @semistrict/flamingo database create app`, `npx @semistrict/flamingo rules audit`, `npx @semistrict/flamingo connections rotate`), and section-dispatched inspect tools accept a positional section (e.g. `npx @semistrict/flamingo org inspect theme`).

## How commands stay current

With CLI 0.5.0 or later, deploying a new MCP command, flag, or action makes it available on the next invocation. Set the server once with `flamingo use --server https://flamingo.semistrict.com`, or select it per invocation with `--server`.

```sh
flamingo --help
flamingo connections --help
flamingo connections inspect --help
```

The CLI reads public JSON schemas from the selected server before parsing server commands. Help works before sign-in and can list commands your account cannot use. Execution still goes through authenticated MCP, where the server checks access and validates the input. The CLI never installs code from a command description.

A tool named `reports_run_daily` would appear as `flamingo reports run-daily`. A field named `maxRows` becomes `--max-rows`. Use inline JSON for complex values or pass the entire input with `--input @file.json` or `--input -`. Local workflows take precedence when names overlap.

If discovery is unavailable, the CLI falls back to the commands bundled with your installation. Use `FLAMINGO_DISCOVERY=0 flamingo --help` to see that snapshot without a network request. The `docs` and `skill` commands always work offline. Changes to local behavior such as file transfers, browser sign-in, or the embedded guides still require a CLI upgrade.

## Setup & Context

```sh
# 1. Sign in with OAuth 2.1 in your browser (requires explicit base URL and saves it)
npx @semistrict/flamingo login --server https://flamingo.semistrict.com

# Or, when your browser is on another machine (SSH, a container, a remote agent): approve a code there
npx @semistrict/flamingo login --device --server https://flamingo.semistrict.com

# Or, for AI coding agents without a browser: provision an instant temporary workspace
# (solves a Proof-of-Work challenge, lives 60 minutes, prints a single-use Claim URL, and saves the server URL)
npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com --workspace-name "Scratch App"

# 2. Save default database (user config, or --local for .flamingo.json)
npx @semistrict/flamingo use --db db_your_database

# 3. Inspect active context and sign-in status (including temporary Claim URL / expiry)
npx @semistrict/flamingo status
```

`npx @semistrict/flamingo login` (including `--temporary`) always requires an explicit server base URL (`--server <url>`, positional `<url>`, or `FLAMINGO_URL`) and saves it to `~/.config/flamingo/config.json` on success so subsequent commands use it automatically.

### Signing in from a remote machine

Plain `login` receives the sign-in on `127.0.0.1`, so its browser must run on the same machine as the CLI (with or without `--no-browser`). Everywhere else, use `login --device`:

1. The CLI prints a link and a code, then waits.
2. Open the link in a browser on any machine, enter the code, and approve. (The CLI also prints a link with the code already entered: check that it shows the same code.)
3. The CLI stores the sign-in and exits. It refreshes itself for up to 90 days; then sign in again. `flamingo logout` ends it at once, on the server too.

A code is valid for 15 minutes. If the command is interrupted, run it again to keep waiting for the same code.

**Agents** whose output reaches the user only after a command ends should not wait in the first command:

```sh
npx @semistrict/flamingo login --device --no-wait --server https://flamingo.semistrict.com   # prints { verificationUrl, userCode, ... }
# Give the user verificationUrl and userCode. Then finish the same login:
npx @semistrict/flamingo login --device --server https://flamingo.semistrict.com
```

The device gets the permissions of the person who approves it, in the organization they are signed in to. `connections:manage` is not included: manage API connections with `login --connections` or in the Console. You approve with however you sign in to that Flamingo site; an API key or an OIDC ID token works too.

When a human opens the **Claim URL** printed by `npx @semistrict/flamingo login --temporary` and signs in, the temporary workspace is promoted in-place to a permanent organization with the exact same `orgId` and databases (lifting temporary bounds: 10,000 ops, 50 MiB storage, 5 databases). `npx @semistrict/flamingo login --temporary` refuses to overwrite an existing login unless `--force` is passed.

Headless runtimes and CI pass an OAuth 2.1 access token via `--token` or `FLAMINGO_TOKEN` instead of running `npx @semistrict/flamingo login`.

Configuration precedence (highest to lowest):

1. CLI flags (`--server`, `--db`, `--org`, `--token`)
2. Environment variables (`FLAMINGO_URL`, `FLAMINGO_DATABASE_ID`, `FLAMINGO_ORG_ID`, `FLAMINGO_TOKEN`)
3. Nearest `.flamingo.json` walking upward from the current directory
4. User defaults in `~/.config/flamingo/config.json` (written by `npx @semistrict/flamingo login` and `npx @semistrict/flamingo use`)

There is no implicit default server URL; online commands fail until a server URL is configured or passed explicitly.

### Machine-Readable Errors (`--json-errors`)

By default, failures write `CODE: message`, concise actionable `Details:` (such as `suggestedIndexedFields`, validation paths, `expectedVersion` / `actualVersion`, or `cliVersion`), `Retryable: true` when retryable, and `Hint: ...` to stderr.

For scripts, CI, and AI agents, pass the global `--json-errors` flag to emit the full canonical JSON error envelope on stderr so callers never have to parse prose:

```sh
npx @semistrict/flamingo records query --collection tasks --json-errors
# stderr:
# {"error":{"code":"SCAN_LIMIT_EXCEEDED","message":"...","retryable":false,"details":{"suggestedIndexedFields":[...]},"hint":"..."}}
```

`--json-errors` covers server errors, unknown commands, invalid flags, and local validation failures with the same `{ error: { code, message, retryable, details, hint } }` structure.

## Agent sessions

An external agent can register the current thread with a database. Session commands require `sessions:write`. The CLI detects `T3CODE_THREAD_ID` before checking nested runtimes. To override detection or use a different host, set `FLAMINGO_SESSION` to a stable value unique to the thread. The CLI hashes the variable name and value locally. Each authenticated principal and database has its own registration.

```sh
pnpm dlx @semistrict/flamingo session start --name "Invoice review"
pnpm dlx @semistrict/flamingo session status
pnpm dlx @semistrict/flamingo session ls
pnpm dlx @semistrict/flamingo poll invoices --where '{"status":{"$eq":"pending"}}'
pnpm dlx @semistrict/flamingo session end
```

Repeating `session start` resumes the active session. Both `session start` and `database create` return `pageAuthoring` guidance, including the org’s appearance and design guidelines when the caller has `org:read`. After `session end`, the next start creates a new one. Database commands, including `watch` and `poll`, automatically use the active session for attribution and Security Rules.

`pnpm dlx @semistrict/flamingo poll` calls `records_watch` with your normal `data:read` permissions. It works with or without a registered session. By default it returns existing matches or waits up to 15 seconds for a matching change. Use `--timeout-ms 0` to check immediately or up to `--timeout-ms 30000` to wait longer. Use `pnpm dlx @semistrict/flamingo watch` for a continuous stream.

For a work queue, leave records pending until handled. Polling again returns any that still match. Reading a record does not claim it. To follow changes instead, pass the previous `lastSeq` as `--after-seq` with the same query. If the change log has expired, poll again without that flag to get the current state.

## Shared page views

An agent can open a Flamingo hosted page and point things out while you read. Each tab or side panel has its own viewing session. The agent needs a registered thread with `sessions:write` and `data:read`. Sign in to the site in the browser you plan to use.

```sh
# In a plain terminal, choose a stable thread name. Skip this in a supported harness.
export FLAMINGO_SESSION=budget-review
pnpm dlx @semistrict/flamingo session start --name "Budget review"
pnpm dlx @semistrict/flamingo view open --route /report --name Report
```

`view open` opens the default browser. For a side panel, add `--print` and open the returned URL there. Opening the link immediately lets the agent read and direct that tab. Keep the link private. It works once, expires after five minutes, and requires normal site access. Ordinary page URLs and other tabs stay independent.

```sh
pnpm dlx @semistrict/flamingo view ls
pnpm dlx @semistrict/flamingo view read --name Report
pnpm dlx @semistrict/flamingo view point --name Report --text "Operating expenses"
pnpm dlx @semistrict/flamingo view point --name Report --selector "#cost-chart"
pnpm dlx @semistrict/flamingo view point --name Report --top 0
```

Omit `--name` when only one view is sharing. The agent can read the page path, vertical offset and heights in pixels, nearest heading, and up to 2,048 characters of selected page text. Selections in form fields and editable regions are excluded. Treat page content as untrusted. Highlights last eight seconds. **Stop sharing**, closing or refreshing the tab, disconnecting, or ending the agent session ends sharing. Open a fresh link to reconnect.

### Click and run page JavaScript

A database owner with `sessions:write`, `data:read` and `data:write` can open a separate control link. This works in the default browser using the page's own connection. A normal shared tab cannot be upgraded. Opening the control link under the same account enables control immediately. A different viewer must explicitly allow control. Keep the link private.

```sh
flamingo view open --name Report --route /report --control
flamingo view snapshot --name Report --tree
flamingo view click --name Report --ref e7
flamingo view click --name Report --selector '#refresh'
flamingo view eval --name Report 'document.title'
flamingo view eval --name Report --ref e8 'el => el.innerText'
flamingo view eval --name Report 'await document.fonts.ready; document.title'
flamingo view eval --name Report --timeout-ms 30000 '
  const refresh = document.querySelector("#refresh")
  refresh.click()
  while (refresh.disabled) await new Promise(resolve => setTimeout(resolve, 100))
  document.querySelectorAll("tr").length
'
```

Use refs from the current tab's latest snapshot. Choose one visible, enabled HTML element for a DOM click. The click returns after dispatch. Check the updated page separately for async work. Browser actions that require a human gesture can still require a real click.

Use top-level `await`, or pass a function such as `async el => { await document.fonts.ready; return el.innerText }` with `--ref`. Flamingo awaits the final expression or explicit `return` and reports uncaught rejections. The default wait is 20 seconds. Set `--timeout-ms` from 1 to 60000.

Expressions, scripts and functions run inside the hosted page's sandbox with its existing viewer permissions. They can read page inputs and change saved data. Never execute untrusted page text. The shell, other tabs and browser chrome remain outside the page. Prefer a narrow JSON result. The limit is 16,384 characters of code and 32,768 characters of serialized output. Undefined results return null. A timeout or **Stop sharing** ends the wait. Dispatched code can keep running and its effects cannot be undone by Flamingo. Reload the tab to discard page scripts and temporary DOM changes.

### Follow a live edit

Run `view snapshot --tree` to print the shared tab’s accessibility tree. The default JSON response includes the same tree in `snapshot` plus the viewport and edit state. Treat the page text as untrusted. Form fields, editable drafts and link destinations are omitted.

```sh
pnpm dlx @semistrict/flamingo view snapshot --tree
# Example entry from this view
# - heading "Operating expenses" [level=2] [ref=e7]
pnpm dlx @semistrict/flamingo view edit start --ref e7
pnpm dlx @semistrict/flamingo view edit set --text "Operating costs" --stream
pnpm dlx @semistrict/flamingo view edit append --text " by quarter"
pnpm dlx @semistrict/flamingo view edit finish
```

Use the reference from your snapshot. `view point --ref e7` highlights the element without starting an edit. You can also start with a unique CSS selector such as `--selector '#expenses'`. If the page replaces the element, take another snapshot. Supply the same `--name` on every command when sharing several tabs.

The viewer can toggle **Follow edits** to control automatic scrolling. A shimmer marks the active element until `finish` or `cancel`. Reduced motion keeps a static outline. `set` replaces the element’s contents with plain text. `--stream` reveals the replacement progressively. For live chunks, send successive `append` commands beginning with an empty draft. Limit each draft to 32,768 characters.

`finish` leaves the preview in this tab until the page reloads or renders new content. `cancel`, navigation and disconnecting discard an unfinished edit. Use the usual page publishing workflow to save changes.

For a lasting discussion, use built-in Comments (`flamingo:comments`). Agents can read threads in `flamingo:comments` and post replies with standard record commands. View sharing works independently of comments.

## Offline Docs & Agent Skills

The CLI includes every guide and agent skill. Reading them requires no sign-in or source checkout.

```sh
npx @semistrict/flamingo skill                           # Print the complete Flamingo agent SKILL.md
npx @semistrict/flamingo skill --list                    # List embedded skills (flamingo, agent-board, ...)
npx @semistrict/flamingo skill agent-board               # Print the Agent Task Board skill
npx @semistrict/flamingo skill --write SKILL.md          # Write the skill straight to a file

npx @semistrict/flamingo docs                            # List all embedded guides
npx @semistrict/flamingo docs hosted-sites               # Read a guide as Markdown (offline)
npx @semistrict/flamingo docs search "site.fetch"        # Search across every embedded guide
npx @semistrict/flamingo docs --all                      # Dump every guide concatenated
```

## Database Project Format (`flamingo.jsonc`)

You can version all developer- and agent-configured parts of a database as a portable, Git-friendly directory and sync it to any live database in one command with `npx @semistrict/flamingo sync` and `npx @semistrict/flamingo pull`:

```text
my-app/
├── flamingo.jsonc      # Portable JSONC manifest (comments + trailing commas allowed)
├── flamingo.rules      # Plain-text Flamingo Security Rules
├── pages/              # Hosted site files -> flamingo:pages (or custom pages.dir)
│   ├── index.html
│   └── app.js
├── apis/               # Optional: one <id>.jsonc file per outside API -> flamingo:apis/<id>
│   └── github.jsonc
├── bindings/           # Optional: stored bindings' TypeScript modules (named in flamingo.jsonc) -> flamingo:bindings/<Name>
│   └── Tasks.ts
├── seed.jsonc          # Optional: initial records (ONLY applied when --seed is passed)
└── .flamingo.json      # Local target binding ({ server, org, db }) — separate & gitignorable
```

Example `flamingo.jsonc`:

```jsonc
{
  "schemaVersion": 1,
  "name": "agent-board",
  "rules": "flamingo.rules",
  "indexes": [],
  // Equality-indexed fields: nothing is indexed unless declared, and a query reads at most 5000 documents (16 MiB).
  "indexedFields": [
    { "match": "channels/{channelId}/threads/{threadId}", "fields": ["state"] },
  ],
  // Full-text search fields (documents and indexes are stored in plain text; R2 assets use per-object SSE-C keys and $secret values are sealed).
  "fullTextFields": [
    { "match": "channels/{channelId}/threads/{threadId}", "fields": ["title"] },
  ],
  "pages": {
    "dir": "pages",
    "spa": true,
    "theme": "inherit", // "inherit" | "flamingo" | "none"
    "routes": {
      "/embed.html": { "hideChrome": true, "theme": "none" },
    },
  },
  // Either a directory ("apis") of <id>.jsonc files or an inline { "<id>": { ... } } map
  "apis": "apis",
  // Stored bindings: env.<NAME> in code_execute (see code.md); agents see the declarations of their TypeScript
  "bindings": {
    "TASKS": { "description": "Tasks, as objects.", "source": "bindings/tasks.ts" },
  },
  "seed": "seed.jsonc",
}
```

Workflow commands:

```sh
# Scaffold a new project directory
npx @semistrict/flamingo init my-app

# Preview exact changes without mutating (pass --exit-code for CI drift checks)
npx @semistrict/flamingo diff my-app

# Validate rules & HTML, capture an automatic checkpoint, and sync changed sections
npx @semistrict/flamingo sync my-app

# Create a brand-new database from flamingo.jsonc, bind .flamingo.json, and apply seed data
npx @semistrict/flamingo sync my-app --create --seed

# Sync with pruning of removed pages/APIs/bindings, watch mode, or section filtering
npx @semistrict/flamingo sync my-app --prune --watch
npx @semistrict/flamingo sync my-app --only rules,pages --no-checkpoint

# Pull a live database's rules, indexes, APIs (secrets redacted), bindings, and pages onto disk
npx @semistrict/flamingo pull ./downloaded-app --db db_your_database
```

- **Organization connections & 11-provider catalog:** Run `flamingo connections catalog` to inspect built-in presets (GitHub, Google Workspace, Notion, Slack, Linear, Stripe, Discord, Jira, Figma, OpenAI, Anthropic) and scope bundles, then install with `flamingo apis install --id github --preset github --bundles '["repos-read"]'` (or declare `auth: { "type": "connection", "name": "reports" }` with exact or wildcard paths like `/repos/*`). Run `flamingo login --connections` and `flamingo connections inspect` to review pending requests, `flamingo connections test --name <name>` to verify credentials, `flamingo connections grant` to approve, or `flamingo connections delete --name <name> --revision <rev>` to retire a connection. Each viewer can run `flamingo connections connect --api agenda` to open the personal OAuth consent page. See [outside APIs](/docs/page-apis).
- **Secrets stay out of Git:** In `apis/*.jsonc`, set secret fields to `null` (preserves whatever encrypted secret is already stored on the live DB) or `{ "$secretEnv": "MY_ENV_VAR" }` (reads from the local environment at sync time).
- **Automatic HTML linting:** Every HTML page in `pages/` (and every server-side write or partial `assets_write(edit)` on `flamingo:pages`) is linted for broken tags, unclosed `<script>`/`<style>`, duplicate attributes, and blocked sandbox external `<script>`/`<link>` URLs. Pass `--no-lint` (or set `"pages": { "lint": false }` in `flamingo.jsonc`) to override and push anyway.

## Hosted Sites (`flamingo:pages`)

Every database hosts a sandboxed live app at `/sites/<orgId>/<databaseId>/` backed by `flamingo:pages`. Before writing any HTML, run `pnpm dlx @semistrict/flamingo org inspect theme` and read the org guidelines. Inherit the page background, text and fonts. Keep outer wrappers transparent and use the injected CSS variables for colors and surfaces.

```sh
# Publish a local directory (only uploads changed files; binaries become $assets)
npx @semistrict/flamingo pages push ./dist --spa --prune

# Preview changes without writing
npx @semistrict/flamingo pages push ./dist --spa --prune --dry-run

# White-label app (hide the Flamingo top bar) and auto-republish on file edits
npx @semistrict/flamingo pages push ./dist --spa --hide-chrome --watch

# Download an existing site to edit locally
npx @semistrict/flamingo pages pull ./site

# List all routes, storage modes (inline vs asset), and the live site URL
npx @semistrict/flamingo pages list

# Visually preview a saved page (dark mode default; supports desktop/mobile/tablet & light mode)
npx @semistrict/flamingo pages preview --route / --out preview.png
npx @semistrict/flamingo pages preview --route / --device mobile --out mobile.png
npx @semistrict/flamingo pages preview --route / --color-scheme light --out light.png

# Preview unsaved draft HTML inside the database's live sandbox before pushing
npx @semistrict/flamingo pages preview --html '<!doctype html><h1>Draft</h1>' --out draft.png

# Verify live site health (preview runtime errors + error-level logs) for one DB or all org sites
npx @semistrict/flamingo sites check --db db_your_database
npx @semistrict/flamingo sites check --all --device mobile
npx @semistrict/flamingo pages check --db db_your_database --route /dashboard --since 2026-12-18T00:00:00Z
```

`sites check` (also aliased as `pages check`) runs `pages_preview` (route `/` or `--route`) and `logs_read` (recent `error`-level entries) against a single database (`--db`) or every database with hosted pages in the current organization (`--all`). It prints a structured JSON report `{ ok, checked, failures: [{ databaseId, name, siteUrl, pageErrors, consoleErrors, failedRequests, recentLogErrors }] }` and exits `1` if any site has runtime errors — ideal for agent self-verification and CI gates.

Whenever `pages push` (or `pages push --watch`) publishes changes (uploads or prunes), it prints a `next` verification hint: open the live `siteUrl` in a real signed-in browser, exercise the workflow end-to-end, and check console and network requests for errors, alongside `npx @semistrict/flamingo pages preview --route / --out preview.png` (and `--device mobile`) for desktop/mobile visual checks. If the live URL is unavailable (e.g. a token without `org:read`), pass `--org <orgId>` or save it with `npx @semistrict/flamingo use --org <orgId>`.

Inside a hosted page, import `createSiteClient` from `/__flamingo/client.js`, npm packages from `/npm/<pkg>@<version>/+esm`, and Google Fonts from `/fonts/css2?family=...`. Call outside APIs installed in `flamingo:apis` with `site.fetch(url)`. Read `npx @semistrict/flamingo docs hosted-sites` and `npx @semistrict/flamingo docs page-apis` for the full reference.

## Realtime Watch & Long-Polling (`npx @semistrict/flamingo watch`)

Watch live changes over the database's LiveQuery WebSocket — supporting single collections, collection groups (`--collection-group`), and **recursive subtrees** (`--recursive`):

```sh
# Stream every change in a collection as NDJSON (Ctrl-C to stop)
npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}'

# Watch an entire nested subtree recursively (e.g. a channel, all its threads & replies)
npx @semistrict/flamingo watch channels/dev --recursive

# Watch the whole database recursively for 10 seconds and print one JSON summary
npx @semistrict/flamingo watch '*' --recursive --timeout 10s --collect

# Long-polling for agents: return immediately if open tasks exist, otherwise wait up to 30s
npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}' --timeout 30s --once --collect

# Wait for NEW changes only (skip initial snapshot) and return on the first event
npx @semistrict/flamingo watch channels/dev/threads/t_101 --recursive --changes-only --timeout 60s --once --collect

# Gapless resume between tool calls using lastSeq from the previous watch/query
npx @semistrict/flamingo watch channels/dev --recursive --after-seq 42 --timeout 30s --once --collect

# Watch across all subcollections named "threads" for create/enter events only
npx @semistrict/flamingo watch threads --collection-group --events create,enter --timeout 20s
```

Key flags:

| Flag | Purpose |
| :--- | :--- |
| `--recursive` | Subscribe recursively to a document/collection prefix or `*` for the whole database. |
| `--collection-group` | Subscribe across every nested subcollection with this name. |
| `--where <json>` | Filter predicate (inline JSON, `@file`, or `-`). |
| `--timeout <duration>` | Stop cleanly after `<duration>` (`500ms`, `10s`, `2m`, or bare seconds) with exit code `0`. |
| `--once` | Long-poll: return immediately if the initial snapshot is non-empty, else on the first matching event or timeout. |
| `--count <n>` | Stop after receiving `n` matching live events. |
| `--changes-only` | Omit the initial snapshot; emit only new live events. |
| `--after-seq <n>` | Replay missed changes since sequence `n` without fetching a full snapshot. |
| `--events <list>` | Comma-separated event filter (`create,update,delete,enter,leave`). |
| `--collect` | Print one aggregated JSON summary `{ lastSeq, snapshot, events, overflow, timedOut, reason }` at exit instead of NDJSON lines. |

`watch` and `poll` accept an integer `--limit` in `1..1000` (default `50`). If more records match, the initial snapshot reports `truncated: true`. Narrow `--where` or paginate with `records query --limit 100 --cursor <nextCursor>`. Paginated queries accept `1..100` records per page (default `25`).

## Logs (`npx @semistrict/flamingo logs`)

Query or follow a database's [log](/docs/logs) — its hosted pages' console output and uncaught errors, failed requests, and outside API failures:

```sh
npx @semistrict/flamingo logs                                       # Recent 50 entries
npx @semistrict/flamingo logs --level error --search "TypeError"    # Filter errors matching text
npx @semistrict/flamingo logs --json                                # Raw JSON response (with nextBeforeSeq & lastSeq)
npx @semistrict/flamingo logs -f                                    # Last 20 entries, then follow (Ctrl-C to stop)
npx @semistrict/flamingo logs -f --level warn --source page,api     # Follow warnings/errors from pages and outside APIs
npx @semistrict/flamingo logs -f -n 0 --timeout 2m --json           # Only new entries, as NDJSON, for two minutes
npx @semistrict/flamingo logs -f --after-seq 1234 --timeout 20s     # Resume gaplessly after seq 1234
```

## Local Assets (`npx @semistrict/flamingo assets`)

Upload any local file up to 5 GiB (automatically uses single-step upload `< 1 MiB`, or a 2-phase upload intent `>= 1 MiB`: one `PUT`, or the file in parts when the intent says so, 4 at a time with retries, read from disk part by part) or download a record's `$asset` to disk:

```sh
# Upload a local file and print { assetId, sizeBytes, sha256, ... }
npx @semistrict/flamingo assets put ./diagram.png

# Upload and attach directly to a record field in one step
npx @semistrict/flamingo assets put ./report.pdf --attach reports/r_1 --field attachment

# Download a record's $asset field to a local file (or - for stdout)
npx @semistrict/flamingo assets download reports/r_1 ./report.pdf --field attachment

# Surgical partial reads and edits on text assets (HTML/JS/CSS/JSON/Markdown)
npx @semistrict/flamingo assets read --path flamingo:pages/pg_abc --query "Welcome"
npx @semistrict/flamingo assets edit flamingo:pages/pg_abc --edits '[{"target":"Draft","replacement":"Live"}]'
```

## Records & Bulk Import / Export (`npx @semistrict/flamingo records`)

Ergonomic single-record CRUD plus cursor-paginated export and atomic batch import:

```sh
# Single-record operations (JSON inline, @file, or - for stdin)
npx @semistrict/flamingo records get channels/dev/threads/t_101
npx @semistrict/flamingo records create tasks '{"title":"Ship CLI","state":"open"}'
npx @semistrict/flamingo records update tasks/t_1 '{"state":"done"}' --if-version 2
npx @semistrict/flamingo records delete tasks/t_1 --if-version 3

# Query with filters, full-text search, or vector similarity
npx @semistrict/flamingo records query --collection tasks --where '{"state":{"$eq":"open"}}' --limit 20

# Export an entire database or subtree to NDJSON (or --format json)
npx @semistrict/flamingo records export backup.ndjson
npx @semistrict/flamingo records export threads.ndjson --tree channels/dev

# Import from NDJSON, JSON array, or seed.json ({ documents: [...] }) with optional checkpoint
npx @semistrict/flamingo records import backup.ndjson --mode upsert --checkpoint
```

### Import CSV

Use **Records → Import CSV** in the Inspector to choose a file, preview the first three rows and create records. For repeatable imports, use the CLI from the project directory.

```sh
flamingo records import sales.csv --collection sales --id-column month --dry-run
flamingo records import sales.csv --collection sales --id-column month --mode upsert
flamingo records import - --format csv --collection contacts --all-text < contacts.csv
```

The first row must contain unique, nonempty column names. The importer handles quoted commas, newlines and escaped double quotes. It infers a type for each column across the file. Booleans use lowercase `true` and `false`. Decimal numbers become numbers when they round-trip safely. Codes with leading zeros, dates and mixed columns stay strings. Empty cells become null. Use `--all-text` to preserve all strings, including empty ones.

Each row gets a generated key unless you select a unique `--id-column`. The key remains a string field in the record. CSV upserts require a key and read access to the target collection. Use `--dry-run` to see counts, inferred types and sample records. Validation runs before writing. Normal rules apply and each batch of up to 100 writes commits independently. Earlier batches remain if a later one fails. Use `--checkpoint` to capture a recovery point.

The `examples/charts` project includes a sample file, a live sales chart and a second chart backed by the USGS public API.

## Security Rules, Indexes & Roles (`npx @semistrict/flamingo rules`)

```sh
npx @semistrict/flamingo rules pull                                  # Write flamingo.rules + flamingo.indexes.json
npx @semistrict/flamingo rules fmt flamingo.rules                    # Format canonically offline
npx @semistrict/flamingo rules fmt flamingo.rules --ast              # Print JSON AST offline
npx @semistrict/flamingo rules push flamingo.rules --dry-run         # Validate with rules_inspect(plan)
npx @semistrict/flamingo rules push flamingo.rules --checkpoint      # Checkpoint + apply
npx @semistrict/flamingo rules audit                                 # Exits 1 if audit state is "fail"
npx @semistrict/flamingo roles list                                  # List database-scoped roles
npx @semistrict/flamingo roles set usr_1 editor                      # Grant or replace roles for a principal
```

`flamingo.indexes.json` holds `indexes`, `indexedFields`, `fullTextFields` and `vectorFields` exactly as `rules_manage({ action: "apply" })` takes them.

## Organization, Databases, Folders & Themes (`npx @semistrict/flamingo org`, `npx @semistrict/flamingo database`)

Inspect your organization, manage themes, group databases with shared one-level folders, and query the two-tier control-plane audit log:

```sh
npx @semistrict/flamingo org inspect                                                       # List databases and folders
npx @semistrict/flamingo org inspect workspace                                             # Starred/recent DBs & unread inbox count
npx @semistrict/flamingo org inspect theme                                                 # Effective page theme & guidelines
npx @semistrict/flamingo org inspect templates                                             # Org + featured public templates
npx @semistrict/flamingo org inspect audit-log --limit 25                                  # Top-level organization audit log
npx @semistrict/flamingo org inspect usage                                                 # Operation usage & remaining quota
npx @semistrict/flamingo org theme pull ./theme                                            # Write theme.json, theme.css, guidelines.md
npx @semistrict/flamingo org theme push ./theme                                            # Validate & push org theme directory

npx @semistrict/flamingo inbox list                                                        # List unread inbox events
npx @semistrict/flamingo inbox watch --timeout 25000                                       # Long-poll for new inbox events
npx @semistrict/flamingo inbox notify "Review ready" --db db_...                           # Post an inbox notification
npx @semistrict/flamingo inbox star --database-id db_...                                   # Star a database in your workspace
npx @semistrict/flamingo inbox mark-read --all                                             # Mark all unread inbox events read

npx @semistrict/flamingo database inspect --db db_...                                      # Inspect collections, pages, APIs & assets
npx @semistrict/flamingo database inspect audit-log --db db_... --action pages.publish     # Per-database control-plane audit log
npx @semistrict/flamingo database create "billing" --folder fld_...                        # Create a DB inside a folder
npx @semistrict/flamingo database clone "billing-staging" --db db_...                      # Clone a DB (rules, docs, files: what you may read)
npx @semistrict/flamingo database update --db db_... --name "billing-prod"                 # Rename a database
npx @semistrict/flamingo database update --db db_... --folder-id fld_...                   # Move one DB into a folder
npx @semistrict/flamingo database update --database-ids '["db_1","db_2"]' --folder-id fld_... # Batch-move DBs
npx @semistrict/flamingo database folder-create --name "Production"                        # Create a shared folder
npx @semistrict/flamingo database folder-rename --folder-id fld_... --name "Core"          # Rename a folder
npx @semistrict/flamingo database folder-delete --folder-id fld_...                        # Delete folder (unfiles its DBs)
```
