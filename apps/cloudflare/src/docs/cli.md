# Flamingo CLI (`flamingo`)

The `flamingo` CLI is a standalone native binary that gives both humans and AI agents everything the `/mcp` endpoint does **plus** native capabilities MCP cannot perform on its own:

- **Declarative database projects (`flamingo.jsonc`):** define rules, indexes, add-ons, outside APIs, and hosted pages in a Git-friendly JSONC directory and sync bidirectionally (`flamingo init`, `flamingo sync`, `flamingo diff`, `flamingo pull`) with automatic safety checkpoints and HTML validation.
- **Local files & directories:** push or pull an entire hosted site (`pages push` / `pages pull`), upload or download arbitrary binary assets (`assets put` / `assets download`), and import or export database records (`records import` / `records export`).
- **Realtime LiveQuery & long-polling:** subscribe to collections, collection-groups, or recursive subtrees (`flamingo watch`), with bounded `--timeout`, return-on-first-data `--once` long-polling, and gapless `--after-seq` resume.
- **Unified logs:** query recent logs (`flamingo logs`) or follow live (`flamingo logs -f`).
- **Offline embedded docs & skills:** every Flamingo guide and agent skill is compiled directly into the CLI binary (`flamingo docs`, `flamingo docs search`, `flamingo skill`) — zero network calls or source downloads required.
- **Project & user defaults:** save your server, organization, and database once with `flamingo use` (or commit `.flamingo.json` per repo).
- **Consolidated MCP parity:** every consolidated MCP tool is exposed cleanly with positional `action`/`section` dispatch (e.g. `flamingo org inspect theme`, `flamingo database manage create --name app`, `flamingo rules inspect audit`).

## Install

```sh
# macOS & Linux (auto-detects OS/arch, verifies SHA-256, installs to ~/.local/bin/flamingo)
curl -fsSL https://flamingo.semistrict.com/install.sh | sh

# Or download a platform binary directly (no Node/Bun required):
# https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-darwin-arm64
# https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-darwin-x64
# https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-linux-arm64
# https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-linux-x64
# https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-linux-x64-musl
# https://github.com/semistrict/flamingo/releases/download/cli-latest/flamingo-windows-x64.exe
```

## Setup & Context

```sh
# 1. Sign in with OAuth 2.1 in your browser (tokens refresh automatically)
flamingo login --server https://flamingo.semistrict.com

# Or, for AI coding agents without a browser: provision an instant temporary workspace
# (solves a Proof-of-Work challenge, lives 60 minutes, prints a single-use Claim URL)
flamingo login --temporary --server https://flamingo.semistrict.com --workspace-name "Scratch App"

# 2. Save default server and database (user config, or --local for .flamingo.json)
flamingo use --server https://flamingo.semistrict.com --db db_your_database

# 3. Inspect active context and sign-in status (including temporary Claim URL / expiry)
flamingo status
```

When a human opens the **Claim URL** printed by `flamingo login --temporary` and signs in, the temporary workspace is promoted in-place to a permanent organization with the exact same `orgId` and databases (lifting temporary bounds: 10,000 ops, 50 MiB storage, 5 databases). `flamingo login --temporary` refuses to overwrite an existing login unless `--force` is passed.

Headless runtimes and CI pass an OAuth 2.1 access token via `--token` or `FLAMINGO_TOKEN` instead of running `flamingo login`.

Configuration precedence (highest to lowest):

1. CLI flags (`--server`, `--db`, `--org`, `--token`)
2. Environment variables (`FLAMINGO_URL`, `FLAMINGO_DATABASE_ID`, `FLAMINGO_ORG_ID`, `FLAMINGO_TOKEN`)
3. Nearest `.flamingo.json` walking upward from the current directory
4. User defaults in `~/.config/flamingo/config.json` (written by `flamingo use`)
5. Fallback server `http://127.0.0.1:8787`

## Offline Docs & Agent Skills

All Flamingo documentation is embedded directly in the `flamingo` binary — no network connection, sign-in, or source checkout needed:

```sh
flamingo skill                           # Print the complete Flamingo agent SKILL.md
flamingo skill --list                    # List embedded skills (flamingo, agent-board, ...)
flamingo skill agent-board               # Print the Agent Task Board skill
flamingo skill --write SKILL.md          # Write the skill straight to a file

flamingo docs                            # List all embedded guides
flamingo docs hosted-sites               # Read a guide as Markdown (offline)
flamingo docs search "site.fetch"        # Search across every embedded guide
flamingo docs --all                      # Dump every guide concatenated
```

## Database Project Format (`flamingo.jsonc`)

You can version all developer- and agent-configured parts of a database as a portable, Git-friendly directory and sync it to any live database in one command—either with `flamingo sync` / `flamingo pull`, or **without installing the CLI** by calling the `project_sync` MCP tool to get ready-to-run encrypted `rsync` and `scp -r` commands:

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
  // Full-text search. "unencrypted": true (required) allowlists the fields to be stored
  // unencrypted in the search index; every other field stays encrypted.
  "fullTextFields": [
    { "match": "channels/{channelId}/threads/{threadId}", "fields": ["title"], "unencrypted": true },
  ],
  "extensions": ["comments"],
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
flamingo init my-app

# Preview exact changes without mutating (pass --exit-code for CI drift checks)
flamingo diff my-app

# Validate rules & HTML, capture an automatic PITR checkpoint, and sync changed sections
flamingo sync my-app

# Create a brand-new database from flamingo.jsonc, bind .flamingo.json, and apply seed data
flamingo sync my-app --create --seed

# Sync with pruning of removed pages/APIs/bindings, watch mode, or section filtering
flamingo sync my-app --prune --watch
flamingo sync my-app --only rules,pages --no-checkpoint

# Pull a live database's rules, indexes, extensions, APIs (secrets redacted), bindings, and pages onto disk
flamingo pull ./downloaded-app --db db_your_database
```

- **Secrets stay out of Git:** In `apis/*.jsonc`, set secret fields to `null` (preserves whatever encrypted secret is already stored on the live DB) or `{ "$secretEnv": "MY_ENV_VAR" }` (reads from the local environment at sync time).
- **Automatic HTML linting:** Every HTML page in `pages/` (and every server-side write or partial `assets_write(edit)` on `flamingo:pages`) is linted for broken tags, unclosed `<script>`/`<style>`, duplicate attributes, and blocked sandbox external `<script>`/`<link>` URLs. Pass `--no-lint` (or set `"pages": { "lint": false }` in `flamingo.jsonc`) to override and push anyway.

## Hosted Sites (`flamingo:pages`)

Every database hosts a sandboxed live app at `/sites/<orgId>/<databaseId>/` backed by `flamingo:pages`. Use local files directly:

```sh
# Publish a local directory (only uploads changed files; binaries become $assets)
flamingo pages push ./dist --spa --prune

# Preview changes without writing
flamingo pages push ./dist --spa --prune --dry-run

# White-label app (hide the Flamingo top bar) and auto-republish on file edits
flamingo pages push ./dist --spa --hide-chrome --watch

# Download an existing site to edit locally
flamingo pages pull ./site

# List all routes, storage modes (inline vs asset), and the live site URL
flamingo pages list

# Visually preview a saved page (dark mode default; supports desktop/mobile/tablet & light mode)
flamingo pages preview --route / --out preview.png
flamingo pages preview --route / --device mobile --out mobile.png
flamingo pages preview --route / --color-scheme light --out light.png

# Preview unsaved draft HTML inside the database's live sandbox before pushing
flamingo pages preview --html '<!doctype html><h1>Draft</h1>' --out draft.png
```

Inside a hosted page, import `createSiteClient` from `/__flamingo/client.js`, npm packages from `/npm/<pkg>@<version>/+esm`, and Google Fonts from `/fonts/css2?family=...`. Call outside APIs installed in `flamingo:apis` with `site.fetch(url)`. Read `flamingo docs hosted-sites` and `flamingo docs page-apis` for the full reference.

## Realtime Watch & Long-Polling (`flamingo watch`)

Watch live changes over the database's LiveQuery WebSocket — supporting single collections, collection groups (`--collection-group`), and **recursive subtrees** (`--recursive`):

```sh
# Stream every change in a collection as NDJSON (Ctrl-C to stop)
flamingo watch tasks --where '{"state":{"$eq":"open"}}'

# Watch an entire nested subtree recursively (e.g. a channel, all its threads & replies)
flamingo watch channels/dev --recursive

# Watch the whole database recursively for 10 seconds and print one JSON summary
flamingo watch '*' --recursive --timeout 10s --collect

# Long-polling for agents: return immediately if open tasks exist, otherwise wait up to 30s
flamingo watch tasks --where '{"state":{"$eq":"open"}}' --timeout 30s --once --collect

# Wait for NEW changes only (skip initial snapshot) and return on the first event
flamingo watch channels/dev/threads/t_101 --recursive --changes-only --timeout 60s --once --collect

# Gapless resume between tool calls using lastSeq from the previous watch/query
flamingo watch channels/dev --recursive --after-seq 42 --timeout 30s --once --collect

# Watch across all subcollections named "threads" for create/enter events only
flamingo watch threads --collection-group --events create,enter --timeout 20s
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

## Logs (`flamingo logs`)

Query or follow a database's [log](/docs/logs) — its hosted pages' console output and uncaught errors, failed requests, and outside API failures:

```sh
flamingo logs                                       # Recent 50 entries
flamingo logs --level error --search "TypeError"    # Filter errors matching text
flamingo logs --json                                # Raw JSON response (with nextBeforeSeq & lastSeq)
flamingo logs -f                                    # Last 20 entries, then follow (Ctrl-C to stop)
flamingo logs -f --level warn --source page,api     # Follow warnings/errors from pages and outside APIs
flamingo logs -f -n 0 --timeout 2m --json           # Only new entries, as NDJSON, for two minutes
flamingo logs -f --after-seq 1234 --timeout 20s     # Resume gaplessly after seq 1234
```

## Local Assets (`flamingo assets`)

Upload any local file up to 5 GiB (automatically uses single-step upload `< 1 MiB`, or a 2-phase upload intent `>= 1 MiB`: one `PUT`, or the file in parts when the intent says so, 4 at a time with retries, read from disk part by part) or download a record's `$asset` to disk:

```sh
# Upload a local file and print { assetId, sizeBytes, sha256, ... }
flamingo assets put ./diagram.png

# Upload and attach directly to a record field in one step
flamingo assets put ./report.pdf --attach reports/r_1 --field attachment

# Download a record's $asset field to a local file (or - for stdout)
flamingo assets download reports/r_1 ./report.pdf --field attachment

# Surgical partial reads and edits on text assets (HTML/JS/CSS/JSON/Markdown)
flamingo assets read --path flamingo:pages/pg_abc --query "Welcome"
flamingo assets edit flamingo:pages/pg_abc --edits '[{"target":"Draft","replacement":"Live"}]'
```

## Records & Bulk Import / Export (`flamingo records`)

Ergonomic single-record CRUD plus cursor-paginated export and atomic batch import:

```sh
# Single-record operations (JSON inline, @file, or - for stdin)
flamingo records get channels/dev/threads/t_101
flamingo records create tasks '{"title":"Ship CLI","state":"open"}'
flamingo records update tasks/t_1 '{"state":"done"}' --if-version 2
flamingo records delete tasks/t_1 --if-version 3

# Query with filters, full-text search, or vector similarity
flamingo records query --collection tasks --where '{"state":{"$eq":"open"}}' --limit 20

# Export an entire database or subtree to NDJSON (or --format json)
flamingo records export backup.ndjson
flamingo records export threads.ndjson --tree channels/dev

# Import from NDJSON, JSON array, or seed.json ({ documents: [...] }) with optional PITR checkpoint
flamingo records import backup.ndjson --mode upsert --checkpoint
```

## Security Rules, Indexes & Roles (`flamingo rules`)

```sh
flamingo rules pull                                  # Write flamingo.rules + flamingo.indexes.json
flamingo rules fmt flamingo.rules                    # Format canonically offline
flamingo rules fmt flamingo.rules --ast              # Print JSON AST offline
flamingo rules push flamingo.rules --dry-run         # Validate with rules_inspect(plan)
flamingo rules push flamingo.rules --checkpoint      # Checkpoint + apply
flamingo rules inspect audit                         # Exits 1 if audit state is "fail"
flamingo rules inspect roles                         # List database-scoped roles
flamingo rules manage set_roles --principal-id usr_1 --roles '["editor"]'
```

`flamingo.indexes.json` holds `indexes`, `indexedFields`, `fullTextFields` and `vectorFields` exactly as `rules_manage({ action: "apply" })` takes them.

## Organization, Databases, Folders & Themes (`flamingo org`, `flamingo database`)

Inspect your organization, manage themes, group databases with shared one-level folders, and query the two-tier control-plane audit log:

```sh
flamingo org inspect                                                       # List databases and folders
flamingo org inspect theme                                                 # Effective page theme & guidelines
flamingo org inspect templates                                             # Org + featured public templates
flamingo org inspect audit-log --limit 25                                  # Top-level organization audit log
flamingo org inspect usage                                                 # Operation usage & remaining quota
flamingo org theme pull ./theme                                            # Write theme.json, theme.css, guidelines.md
flamingo org theme push ./theme                                            # Validate & push org theme directory

flamingo database inspect --db db_...                                      # Inspect collections, pages, APIs & assets
flamingo database inspect audit-log --db db_... --action pages.publish     # Per-database control-plane audit log
flamingo database manage create --name "billing" --folder-id fld_...       # Create a DB inside a folder
flamingo database manage clone --db db_... --name "billing-staging"        # Clone a DB (rules, docs, files, extensions)
flamingo database manage update --db db_... --name "billing-prod"          # Rename a database
flamingo database manage update --db db_... --folder-id fld_...            # Move one DB into a folder
flamingo database manage update --database-ids '["db_1","db_2"]' --folder-id fld_... # Batch-move DBs
flamingo database manage folder-create --name "Production"                 # Create a shared folder
flamingo database manage folder-rename --folder-id fld_... --name "Core"   # Rename a folder
flamingo database manage folder-delete --folder-id fld_...                 # Delete folder (unfiles its DBs)
```
