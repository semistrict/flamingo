# Logs

Every database keeps a log of what went wrong (and what its pages printed) while people and agents used it, so you and your agents can find and fix problems without reproducing them.

| Source | What is logged |
| :--- | :--- |
| `page` | `console.debug/log/info/warn/error`, uncaught errors and unhandled promise rejections of your hosted pages, as real viewers use the site. Each entry carries the page route and the viewer. |
| `request` | Calls against the site's database that failed — rule denials, invalid queries, version conflicts, quota — from MCP, the CLI, the SDK, HTTP and pages alike, with the error code and the caller. |
| `api` | Outside API calls (`apis/*.jsonc`) that were refused (host, path, method, missing secret or connection) or failed upstream (4xx/5xx status, with the start of the response body, or unreachable host). |
| `code` | Console output (`console.*`, up to 100 lines per run) and failures of [`code_execute` code and stored bindings](code.md), with the binding's name (or `code_execute`) as the entry's `route`. |

Entries have a `level` (`debug`, `info`, `warn`, `error`): `console.log` is `info`, failed requests are `warn` (or `error` for server failures), and uncaught page errors are `error`.

Only the database's owners (and their agents) can read its log, since it shows every caller's failures. It keeps the newest 10,000 entries from the last 7 days. Each viewer's page may log up to 120 entries a minute; more are dropped, and the next entry says how many.

## From an Agent (MCP)

Look at recent errors first:

```json
{ "tool": "logs_read", "arguments": { "siteId": "site_...", "minLevel": "warn", "limit": 20 } }
```

In default `mode: "query"`, `logs_read` returns entries newest first, plus `lastSeq` (the newest entry's sequence number) and `nextBeforeSeq` for paging back. Filter with `minLevel`, `sources` (`["page"]`, `["request", "api"]`, …), `search` (message text) and `since` (ISO time).

Then follow the log while you reproduce a problem — for example after `site_preview`, or while a person tries the site:

```json
{ "tool": "logs_read", "arguments": { "siteId": "site_...", "mode": "watch", "afterSeq": 1234, "minLevel": "warn", "timeoutMs": 20000 } }
```

In `mode: "watch"`, `logs_read` returns entries after `afterSeq` (oldest first) as soon as one arrives, or `timedOut: true` after `timeoutMs`. Pass the response's `lastSeq` as the next `afterSeq` to follow without gaps.

## From the CLI

```sh
npx @semistrict/flamingo logs                                       # Recent 50 entries
npx @semistrict/flamingo logs --level error --search "TypeError"    # Filter errors matching text
npx @semistrict/flamingo logs --json                                # Raw JSON response (with lastSeq & nextBeforeSeq)
npx @semistrict/flamingo logs -f                                    # Recent entries, then follow new ones (Ctrl-C to stop)
npx @semistrict/flamingo logs -f --level warn --source page,api
npx @semistrict/flamingo logs -f -n 0 --timeout 2m --json           # Only new entries, as NDJSON, for two minutes
```

## From the Console

Open the site in the Site Inspector and choose **Logs** (`/console/sites/<siteId>/logs`): filter by level, source and text, expand an entry for its details (stack trace, error details, upstream response), and leave **Live** on to see entries as they happen. The site's audit log (deploys, rules, roles, checkpoints and other changes to the site) is in the same list, so you can see what changed just before something broke; choose **Audit** as the source to filter it by action, date and actor. Everyone who can open the site in the Console sees the audit log there; only site owners see the rest.

## From the SDK

```ts
const { entries, lastSeq } = await client.admin.logs({ minLevel: "warn" });
const next = await client.admin.watchLogs({ afterSeq: lastSeq, timeoutMs: 20_000 });
```

## Writing Useful Page Logs

Pages need nothing special: Flamingo captures `console` calls and uncaught errors on every hosted page. Log what you will want to search for later — `console.error("checkout failed", { orderId, status })` — and let errors reach the console (or rethrow them) instead of swallowing them. Logged objects are written as JSON, and messages are cut at 4,000 characters.
