# MCP Server & OAuth 2.1 (`/mcp`)

The MCP endpoint is the fastest way for a **stock AI agent** or **custom agent runtime** to create databases, manage permissions, query and mutate records, ship live apps, and coordinate sessions in Flamingo — with zero custom backend code.

```text
https://flamingo.semistrict.com/mcp
```

## Authentication (OAuth 2.1 Only)

`/mcp` requires an OAuth 2.1 bearer token (raw API keys are intentionally rejected on `/mcp`):

- **Stock coding & chat agents (interactive):** Connect to `https://flamingo.semistrict.com/mcp`. Your agent discovers OAuth metadata at `/.well-known/oauth-protected-resource/mcp` and completes browser PKCE sign-in on your behalf.
- **Headless runtime agents:** Register an agent in the Flamingo Console with the exact scopes it needs, then exchange client credentials at `POST /oauth/token`.

## Command Line (`flamingo`)

The `flamingo` CLI runs every MCP tool as a subcommand, so scripts and people can do anything an agent can:

```sh
flamingo login --server https://flamingo.semistrict.com   # OAuth 2.1 sign-in in your browser
export FLAMINGO_URL=https://flamingo.semistrict.com FLAMINGO_DATABASE_ID=db_...
flamingo org overview
flamingo records query --collection tasks --limit 5
flamingo rules test --input @request.json
flamingo pages push ./site --prune
```

Tool `records_query` is `flamingo records query`; its fields are options (`--collection-group`, `--where '<json>'`), or pass the whole input with `--input <json|@file|->`. Run `flamingo --help` for every command, and `flamingo <command> --help` for its options. Headless runtimes pass an OAuth access token with `--token` or `FLAMINGO_TOKEN` instead of signing in.

## Progressive Scope Disclosure

Agents only see the tools their token's scopes authorize — keeping agent context windows small and enforcing least privilege:

| Scope | Unlocks |
| :--- | :--- |
| `org:read` | `org_overview`, `org_audit_log`, `org_encryption_get`, `database_summary`, `database_audit_log`, `templates_list`, `usage_report` |
| `org:manage` (organization admins) | `org_theme_set`, `org_encryption_set`, `org_encryption_remove` |
| `db:create` / `db:delete` | `database_create`, `database_delete`, `database_template_set`, `database_checkpoint`, `database_rollback` |
| `data:read` / `data:write` | `records_query`, `records_watch`, `logs_query`, `logs_watch`, `records_mutate`, `pages_preview`, `apis_list`, `apis_fetch` |
| `db:manage` | `database_create`, `database_clone`, `database_rename`, `database_move`, `database_delete`, `database_template_set`, `extensions_install`, `extensions_remove`, `database_checkpoint`, `database_rollback`, `folders_create`, `folders_rename`, `folders_delete`, `apis_install`, `apis_remove`, `secrets_request` |
| `rules:read` / `rules:write` | `rules_get`, `rules_plan`, `rules_test`, `rules_apply`, `security_audit` |
| `assets:write` | `assets_upload`, `assets_read_text`, `assets_edit` |
| `sessions:write` | `sessions_manage` |
| *(always available)* | `docs_get` |

---

## Tool Catalog (Organized by Agent Workflow)

### 1. Discover & Manage Databases
| Tool | Purpose |
| :--- | :--- |
| `org_overview` | List the organization's databases, shared folders, registered agents, and current quota |
| `org_audit_log` | Query the immutable top-level organization audit log (DB/folder lifecycle, templates, theme, encryption key changes, API keys, agents) |
| `org_encryption_get` | Show which key protects the organization's databases (`platform` or your own `aws-kms` key), its status, and the `trust` values (issuer, subject, audience) for your IAM role; see [Encryption Keys](/docs/encryption) |
| `org_encryption_set` / `org_encryption_remove` | Admins: switch to your own AWS KMS key (verified by an encrypt/decrypt round trip before saving) or back to the platform key; databases' data keys are rewrapped in the background (their data, always encrypted, is not re-encrypted) |
| `database_create` | Create a new database (readable by the org, writable by owners and developers, by default); pass `template` to start from a [template](/docs/templates) or `folderId` to place it in a folder |
| `database_clone` | Copy a database you own/develop into a new one in the same organization (rules, documents, files, extensions; not secrets, `$identity` values or roles); see [Templates](/docs/templates#clone-a-database-in-your-organization) |
| `database_rename` | Rename a database without changing its ID |
| `database_summary` | Inspect a database's collections, document counts, hosted page routes, installed APIs, assets, and folder at a glance |
| `database_audit_log` | Query a database's sharded control-plane audit log (lifecycle events, page publishes, API installs, rules, add-ons, roles, checkpoints) |
| `logs_query` | Read a database's [log](/docs/logs): hosted page console output and errors, failed requests, and outside API failures (owners/developers; filter by `minLevel`, `sources`, `search`, `since`) |
| `logs_watch` | Follow the log: long-poll for entries after `afterSeq` (up to 30s) |
| `database_move` | Move one (`databaseId`) or multiple (`databaseIds`) databases into a shared organization folder (`folderId`), or pass `folderId: null` to unfile |
| `folders_create` | Create a shared organization folder for grouping databases |
| `folders_rename` | Rename a shared organization folder |
| `folders_delete` | Delete a shared organization folder (moves its databases back to Unfiled without deleting them) |
| `templates_list` | List templates you can start from: your organization's plus featured public ones |
| `database_template_set` | Share a database you own as a template for your organization (`template: null` stops sharing) |
| `database_delete` | Permanently delete a database (requires explicit `confirmDatabaseId`) |
| `database_checkpoint` | Snapshot the database before risky writes or migrations |
| `database_rollback` | Restore a database to a previous checkpoint |
| `usage_report` | Check operation counts and remaining quota |

### 2. Query & Mutate Data
| Tool | Purpose |
| :--- | :--- |
| `records_query` | Filter, sort, and cursor-paginate any collection or collection-group (`collectionGroup: true`) |
| `records_watch` | Long-poll a collection, collection-group (`collectionGroup: true`), or recursive subtree (`recursive: true`) for up to 30s (`timeoutMs`); returns immediately on data (`returnOnFirst: true`) and supports gapless `afterSeq` resume |
| `records_mutate` | Atomically run up to 100 `create`, `update`, and `delete` operations with optional `idempotencyKey` and `ifVersion` |

### 3. Configure & Verify Permissions
| Tool | Purpose |
| :--- | :--- |
| `rules_get` | Read the active Security Rules (source text and JSON form) and field settings (`indexes`, `indexedFields`, `fullTextFields`, `vectorFields`); `fullTextEncryption` lists the fields stored unencrypted for search |
| `rules_plan` | Validate proposed rules (source or JSON) and indexes without applying; returns errors with line and column |
| `rules_apply` | Atomically apply a versioned `{ rules, indexes, indexedFields, fullTextFields, vectorFields }` bundle (invalid rules fail with `INVALID_RULES`); nothing is equality-indexed unless listed in `indexedFields`; every `fullTextFields` entry needs `"unencrypted": true` ([encryption](/docs/encryption#full-text-search-only-allowlisted-fields)) |
| `rules_test` | (Owners/developers) Simulate a request against the active rules or a draft, as yourself or any organization member (`auth`), with a stored document and incoming data |
| `security_audit` | Flag compile errors, writes open to anyone, public reads of data collections, and writes that only require being signed in |

### 4. Ship & Iterate on Hosted Sites & Files
| Tool | Purpose |
| :--- | :--- |
| `assets_upload` | Upload a `<1 MiB` file directly (`contentBase64`) and receive `{ assetId }`; or, with `sizeBytes`, mint an upload intent for a larger file (up to 5 GiB): one upload URL, or a file in parts (see [assets](/docs/assets#uploading-in-parts)) |
| `assets_read_text` | Read line slices or search matches inside a text `$asset` (HTML, JS, CSS, JSON, Markdown, SVG) |
| `assets_edit` | Atomically apply exact find/replace edits to a text `$asset` (fails cleanly on missing or ambiguous targets unless `replaceAll: true`) |
| `pages_preview` | Render a saved `flamingo:pages` route or inline draft HTML in headless Chromium (`device`: `desktop`/`mobile`/`mobile-landscape`/`tablet`/`tablet-landscape`, `colorScheme`: `dark` default or `light`) and return a PNG screenshot, `contentHeight`, console logs, uncaught `pageErrors`, and failed/blocked requests |
| `apis_install` | Install or replace an [outside API](/docs/page-apis) pages may call with `site.fetch()` (static `$secret` keys or Flamingo-run OAuth) |
| `apis_list` / `apis_remove` | List installed APIs (secrets as markers, OAuth connection status) or uninstall one |
| `apis_fetch` | Call an installed outside API as yourself, e.g. to check an installation |
| `secrets_request` | One-time link for a person to type a secret (API key, client secret) into a document field, so it never passes through you |

### 5. Coordinate Sessions & Self-Serve Docs
| Tool | Purpose |
| :--- | :--- |
| `sessions_manage` | Create, inspect, add/remove human participants, or close an `AgentSession` |
| `docs_get` | Fetch any Flamingo guide as Markdown (`getting-started`, `build-an-agent-board`, `templates`, `backing-end-user-agents`, `mcp`, `cli`, `auth-and-permissions`, `hosted-sites`, `data-model`, `assets`, `realtime`, `client-sdk`, `page-apis`, `errors`, `llms`) |

## Recommended Agent Skill Snippet

Include this short checklist in your agent's skill instructions when backing a project with Flamingo:

```markdown
When using Flamingo MCP:
1. Call `org_overview` first to find or create the target database.
2. Call `database_checkpoint` before bulk mutations or structural updates.
3. Keep the default global read rule (organization members only) and add only the write or narrower read rules you need; non-members are always denied before rules run.
4. Always run `rules_plan` before `rules_apply`, and run `security_audit` after changing permissions.
5. Before authoring `flamingo:pages`, call `org_theme_get`. Leave `html`, `body`, and outer wrappers with a transparent/unset background (no outer card or border) so pages fit the org's theme and custom styles; use `:root` theme CSS variables instead of fixed colors, fluid widths, `16px` padding + `var(--radius)` on inner surface boxes, fixed pixel heights for charts, and content-driven height (avoid `vh` or `height: 100%` on `html`/`body`).
6. For edits to existing HTML/JS/CSS assets in `flamingo:pages`, use `assets_read_text` + `assets_edit` instead of re-uploading whole files.
7. After writing or editing `flamingo:pages` (or before saving draft HTML), call `pages_preview` (desktop and `device: "mobile"`) to inspect the rendered PNG screenshot, `contentHeight`, console output, and any runtime/network errors before sharing the site URL.
```
