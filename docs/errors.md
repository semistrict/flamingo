# Errors & Self-Healing Recovery Contract

Every HTTP response (`4xx`/`5xx`), LiveQuery error frame, and MCP tool failure returns the exact same JSON error envelope so agents can recover programmatically without guessing.

## Canonical Error Envelope

```json
{
  "error": {
    "code": "RULE_DENIED",
    "message": "Operation 'update' on 'sessions/ses_1/tasks/rec_9' denied by rules: no 'allow update' condition evaluated to true.",
    "retryable": false,
    "details": {
      "path": "sessions/ses_1/tasks/rec_9",
      "method": "update",
      "evaluations": [
        {
          "match": "/sessions/{sessionId}/tasks/{taskId}",
          "methods": ["update"],
          "line": 24,
          "column": 3,
          "result": false
        }
      ]
    },
    "hint": "Call rules_inspect({ action: 'test', ... }) with the current auth and record to verify permissions."
  }
}
```

## Canonical Error Code Table

| Code | HTTP | Retryable | Meaning | Agent Recovery Action |
| :--- | :--- | :--- | :--- | :--- |
| `UNAUTHENTICATED` | 401 | No | Missing, malformed, or invalid OIDC JWT / OAuth 2.1 token / key. | Refresh OAuth 2.1 / OIDC token and retry. |
| `TOKEN_EXPIRED` | 401 | Yes | JWT or WebSocket auth token expired (`exp` passed). | Re-issue token (or send `{ op: "auth", token }` on WS) and retry. |
| `FORBIDDEN_SCOPE` | 403 | No | Caller lacks required OAuth scope or `MemberDO` database grant. | Inspect `details.requiredScope`; request a token with that scope or escalate to a human admin. |
| `ORG_MISMATCH` | 403 | No | Token `orgId` does not match target `DatabaseDO` owning org. | Verify `orgId` and `databaseId` via `org_inspect`. |
| `SESSION_FORBIDDEN` | 403 | No | Caller is neither the `AgentSession`'s `agentId` nor in `participants` (or wrote `$identity: true` without an active session). | Start or bind an active `sessionId` (`session_start` / `db.sessions`). |
| `IDENTITY_FORGERY` | 403 | No | Submitted `$identity` value failed Ed25519 signature or AES-256-GCM AAD verification (forged, tampered, or copied across records/fields). | Write `{ "$identity": true }` (or `op.identity()`) inside an active `AgentSession`. |
| `RULE_DENIED` | 403 | No | No matching `allow` statement in the database's Security Rules evaluated to `true`. For queries and LiveQuery subscriptions: at least one matching document fails `allow list` (rules are not filters). | Inspect `details.evaluations` (`match`, `line`, `result`, `error`); for queries, add a `where` filter so every matching document satisfies `allow list`; verify with `rules_inspect({ action: "test" })` before modifying data or rules. |
| `NOT_FOUND` | 404 | No | Database, record, asset, session, or checkpoint does not exist, or the server cannot run the command (`details.missingFeature`: `code` or `browser`, as in the local emulator). | Verify path/ID via `records_query` or `org_inspect`. |
| `VERSION_CONFLICT` | 409 | Yes | `ifVersion` did not match current record version or duplicate document ID on `create`; or a deploy would replace a commit it does not contain. | Re-read latest record (`get`), merge changes, retry with updated `ifVersion`. For a deploy, run `git pull --rebase` and deploy again, or pass `--force` to replace the other version. |
| `IDEMPOTENCY_CONFLICT` | 409 | No | `Idempotency-Key` reused with a different request payload hash. | Generate a new `Idempotency-Key` for distinct mutations. |
| `REF_RESTRICTED` | 409 | No | Record deletion blocked by an incoming `$ref` with `$onDelete: "restrict"`. | Inspect `details.referencingPaths`; delete or unlink referencing records first. |
| `INVALID_QUERY` | 400 | No | Unsupported operator, a query field that does not exist (such as `direction` for `dir`; the message lists those that do), >10 `$or` branches, >30 `$in` items, or invalid path; or a command's arguments fail its input schema (`details: { command, issues: [{ path, message }] }`, after the caller's permissions are checked); or a full-text `search` naming fields no `fullTextFields` entry covering its scope declares, or on a scope none covers (`details.fields`, `details.allowlistedFields`); or a multipart upload part of another size than the intent lists (`details.reason: "part_size_mismatch"`, `details.expectedBytes`) or with a part number the file does not have (`details.reason: "unknown_part"`); or a request to a site's Git endpoint that breaks Git's protocol or formats. | Fix query AST per [docs/data-model.md](data-model.md), or the arguments named in `details.issues`; for `search`, add a `fullTextFields` entry for the fields or search only declared fields; for a part, send exactly the bytes the intent lists for it to its URL; for Git, use a standard Git client. |
| `INVALID_RULES` | 400 | No | Git push (`flamingo.rules` / `flamingo.jsonc`) received rules or index config that fail to parse or compile. | Fix each `details.diagnostics` entry (`message`, `line`, `column`), check with `npx @semistrict/flamingo rules fmt` / `rules_inspect(test)`, then commit and push again. |
| `INDEX_REQUIRED` | 400 | No | Reserved: a multi-field range/order query requires a composite index. Not currently returned (`SCAN_LIMIT_EXCEEDED` names the index a query needs in `details.suggestedIndex`). | Add `details.requiredIndex` to `indexes` in `flamingo.jsonc`, deploy via Git, then re-run query. |
| `SCAN_LIMIT_EXCEEDED` | 400 | No | A query (including a LiveQuery subscription or `records_watch`) would read more than `MAX_QUERY_SCAN_DOCUMENTS` (5000) candidate documents, or vector entries to score, after index narrowing (`details.reason: "documents"`), or candidates holding more than `MAX_QUERY_SCAN_BYTES` (16 MiB) as stored, bodies plus scored vectors (`details.reason: "bytes"`). Refused before any candidate is loaded; nothing is returned. `details`: `{ reason, limit, limitBytes, scope, indexUsed, indexableFields, suggestedIndexedFields? }`. | Add `details.suggestedIndexedFields` (present when `where` has an equality on an undeclared field) to `indexedFields` in `flamingo.jsonc` and deploy via Git; otherwise add an equality filter on one of `details.indexableFields`, or query a narrower (sub)collection. For `reason: "bytes"`, also: move large values out of the documents into files (`$asset`). Subtree queries are never index-served. |
| `INDEX_REBUILDING` | 503 | Yes | The database's indexes are stale and being rebuilt (after a change to `indexes`, `indexedFields`, `fullTextFields`, or `vectorFields`, or a new index format), and the query cannot be answered completely without them: a full-text `search` (BM25 needs the index), or an equality query over a scan limit (5000 documents or 16 MiB) that the index will serve once rebuilt. Nothing is returned. `details`: `{ scope, indexUsed }`. Vector queries meanwhile score the documents themselves (within the scan cap), and other queries scan. | Retry with backoff; rebuilds take seconds to minutes. |
| `DOCUMENT_TOO_LARGE` | 413 | No | Serialized JSON record exceeds 1 MiB. | Move binary/large payload to an `$asset` via [docs/assets.md](assets.md). |
| `ASSET_TOO_LARGE` | 413 | No | Proxy upload (`/assets/upload`) exceeded 1 MiB limit, or an upload intent exceeds the 5 GiB file limit (`details.sizeBytes`, `details.maxBytes`). | Switch to 2-phase upload (`/assets/intents`, then `PUT` to `uploadUrl` or upload the `multipart` parts); split a file larger than 5 GiB. |
| `ASSET_NOT_UPLOADED` | 400 | Yes | Record references a `staging` `$asset` not yet present in R2 (`head()` miss, including a multipart upload not completed yet) or size mismatch; or a multipart upload was completed with parts missing (`details.reason: "parts_missing"`, `details.missingParts`); or a [site build](architecture.md#site-builds) was published with contents missing (`details.missing`: how many). | Complete the R2 PUT to `uploadUrl`, or upload every part and `POST` to `multipart.complete.url` (or re-request intent if expired) before committing record. For a site build, send the missing contents to `…/builds/:buildId/files`, then publish again. |
| `CLIENT_VERSION_MISMATCH` | 426 | No | The CLI (`X-Flamingo-CLI-Version`) is older than `MIN_CLI_VERSION`, the oldest this server supports. The CLI also reports an answer it cannot read this way. | Run `npm install -g @semistrict/flamingo@latest`, then retry. |
| `QUOTA_EXCEEDED` | 429 | Yes* | Org, database, or agent op/storage quota cap reached. | Inspect `details.{metric, used, limit, resetsAt}` and `org_inspect({ section: "usage" })`; halt loop until `resetsAt` or quota increase. |
| `RATE_LIMITED` | 429 | Yes | Burst rate limit exceeded. | Respect `Retry-After` header with exponential backoff + jitter. |
| `STORAGE_LIMIT_EXCEEDED` | 507 | No | `DatabaseDO` reached its 10 GiB SQLite ceiling (`SQLITE_FULL`). | Delete obsolete records/assets or shard into a new site via `site_manage({ action: "create" })`. |
| `API_NOT_CONNECTED` | 409 | No | An OAuth outside API (`flamingo:apis`) has no connection for the caller (`details.apiId`). | In a page call `site.apis.connect(apiId)` from a click handler; otherwise open the API's `connectUrl` from `GET .../apis`. |
| `UPSTREAM_UNAVAILABLE` | 502 | Yes | An outside API, OAuth token endpoint, the npm CDN, or Google Fonts could not be reached; or the sign-in service failed while checking a credential, which says nothing about the credential (keep it). | Retry with exponential backoff. |
| `CODE_ERROR` | 422 | No | `code_execute` code or a stored binding (`flamingo:bindings`) threw something other than a Flamingo error, or its isolate could not run it. `details`: `{ error, stack }`, plus `{ binding, method }` for a binding, and `logs` (console output) for the caller's own code. A Flamingo error the code lets propagate (e.g. `RULE_DENIED`) reaches the caller unchanged instead. | Read `details.stack` and `logs_read({ sources: ['code'] })`; check the `env` API with `code_describe`; fix the code. |
| `CODE_TIMEOUT` | 504 | No for `view_eval`, otherwise yes | A page evaluation exceeded `details.timeoutMs` (default 20 s). It may still finish, so check the page before retrying. A run or binding call did not finish in 60 s, or used up its 30 s of CPU time. `details`: `{ binding?, method?, timeoutMs }`. Its `env` stops working at the deadline. | Do less per run (narrower queries, fewer calls), or split the work. |
| `ENCRYPTION_KEY_UNAVAILABLE` | 503 | Yes | The organization's customer-managed key provider (`details.provider`, `details.keyRef`) could not be reached: AWS STS/KMS outage, 5xx, timeout, or throttling. | Retry with exponential backoff; if it persists, check the provider's health for the key's region. |
| `ENCRYPTION_KEY_ACCESS_DENIED` | 403 | No | The customer's key or role refused Flamingo: `AccessDenied*`, `DisabledException`, `KMSInvalidStateException` (pending deletion), `NotFoundException`, `InvalidIdentityToken`, or any other non-transient refusal. Also returned by `org_manage({ action: "set_encryption" })` when its round trip fails (nothing is saved), and by every call (and LiveQuery `error` frame) into a database while its data key cannot be unwrapped. | Compare the key state, key policy and role trust policy with `org_inspect({ section: "encryption" })` (`trust`), fix them, then retry. Do not retry unchanged. |
| `INTERNAL_ERROR` | 500 | Yes | Unexpected runtime or transient DO/R2 failure; for an upload or a part object storage failed to store, `details.reason: "storage_failed"` (nothing was stored, the upload goes on). | Retry idempotently using the same `Idempotency-Key` (max 3 attempts with backoff). |
