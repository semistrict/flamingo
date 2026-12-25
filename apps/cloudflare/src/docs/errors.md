# Errors & Quotas

Every Flamingo HTTP, RPC, LiveQuery, and MCP error uses one canonical JSON envelope designed for both developers and self-healing AI agents:

```json
{
  "error": {
    "code": "RULE_DENIED",
    "message": "Operation 'update' on 'tasks/tsk_1' denied by rules: no 'allow update' condition evaluated to true.",
    "retryable": false,
    "details": {
      "path": "tasks/tsk_1",
      "method": "update",
      "evaluations": [
        {
          "match": "/tasks/{taskId}",
          "methods": ["update"],
          "line": 16,
          "column": 3,
          "result": false
        }
      ]
    },
    "hint": "Call rules_inspect({ action: 'test', ... }) with the current auth and record to verify permissions."
  }
}
```

## Error Codes

| Code | HTTP | Retryable | When it happens |
| :--- | :---: | :---: | :--- |
| `UNAUTHENTICATED` | 401 | No | Missing, expired, or invalid bearer token or session cookie |
| `FORBIDDEN_SCOPE` | 403 | No | Token lacks required scope or database `owner` role |
| `RULE_DENIED` | 403 | No | No `allow` statement in your Security Rules granted the request (`details.evaluations` lists each one checked, with its line). For queries and subscriptions: some matching document fails `allow list` — narrow the query |
| `INVALID_RULES` | 400 | No | Rules failed to compile on apply; `details.diagnostics` lists each problem (with its line and column for rules) |
| `IDENTITY_FORGERY` | 403 | No | Tampered, forged, or transplanted `$identity` token |
| `NOT_FOUND` | 404 | No | Document, database, asset, checkpoint, or doc slug does not exist, or the server cannot run the command (`details.missingFeature`), as in the local emulator |
| `CLIENT_VERSION_MISMATCH` | 426 | No | The CLI is older than the server supports (`details.minimumVersion`); update it with `npm install -g @semistrict/flamingo@latest` |
| `VERSION_CONFLICT` | 409 | Yes | `ifVersion` mismatch or duplicate document ID on `create`; or a deploy would replace a commit yours does not contain (run `git pull --rebase`, or pass `--force`) |
| `IDEMPOTENCY_CONFLICT` | 409 | No | Same `idempotencyKey` reused with a different request payload |
| `REF_RESTRICTED` | 409 | No | Cannot delete a document referenced by another record with `$onDelete: "restrict"` |
| `INVALID_QUERY` | 400 | No | Malformed path, query operator, or edit target; or a full-text `search` naming fields no `fullTextFields` entry declares (the hint says what to add) |
| `INDEX_REQUIRED` | 400 | No | Reserved; not currently returned (`SCAN_LIMIT_EXCEEDED` names the index a query needs) |
| `SCAN_LIMIT_EXCEEDED` | 400 | No | Query would read more than 5000 documents (`details.reason: "documents"`), or documents holding more than 16 MiB (`details.reason: "bytes"`). Add `details.suggestedIndex` to `indexes` (the query then reads only the page it returns) or `details.suggestedIndexedFields` to `indexedFields` in `flamingo.jsonc` and deploy via Git, filter by equality on one of `details.indexableFields`, or query a narrower subcollection; for `bytes`, you can also move large values out of the documents into files |
| `INDEX_REBUILDING` | 503 | Yes | The database is rebuilding its indexes (after you changed `indexes`, `indexedFields`, `fullTextFields`, or `vectorFields`), and this query cannot be answered completely until it finishes: a full-text search, or a query over a scan limit that they will serve (5,000 documents or 16 MiB) that the new index will serve. Retry with backoff, usually within seconds to minutes |
| `DOCUMENT_TOO_LARGE` | 413 | No | Document JSON exceeds the 1 MiB limit |
| `ASSET_NOT_UPLOADED` | 400 | Yes | Referenced `$asset` was not uploaded or its staging intent expired; or a [build](http-api.md#upload-a-build-without-the-cli) was published with contents missing (`details.missing`) |
| `QUOTA_EXCEEDED` | 429 | Yes | Organization operation or storage quota exhausted |
| `RATE_LIMITED` | 429 | Yes | Temporary request rate limit hit; retry with exponential backoff |
| `SUBSCRIPTION_OVERFLOW` | 429 | Yes | LiveQuery skipped updates (rate limit or compacted `afterSeq` backlog); resync with `includeInitial: true` |
| `API_NOT_CONNECTED` | 409 | No | An OAuth outside API (`apis/*.jsonc`) has no connection for this viewer; connect with `site.apis.connect(apiId)` |
| `UPSTREAM_UNAVAILABLE` | 502 | Yes | An outside API, the npm CDN, or Google Fonts could not be reached |
| `CODE_ERROR` | 422 | No | [`code_execute` code or a stored binding](code.md) threw (or could not run); `details: { binding?, method?, error, stack, logs? }`. Fix the code or its arguments; check `env` with `code_describe` |
| `CODE_TIMEOUT` | 504 | Yes | Code ran out of time (60 s per run or binding call) or CPU (30 s); `details: { binding?, timeoutMs }`. Do less per run |

## Operation Accounting & Quotas

Flamingo tracks usage per organization, database, principal, and session across:

- `op.read`, `op.write`, `op.delete`
- `rt.event`, `rt.conn_sec` (realtime events and connection seconds)
- `asset.ingress_bytes`, `asset.storage_byte_hours`, `asset.egress_ops`
- `mcp.tool_call`
- `api.call` (requests to outside APIs declared in `apis/*.jsonc`)
- `code.execute` (`code_execute` runs) and `binding.open` (stored binding instances a run starts)

Query responses include an `ops` summary (`{ read, write, delete, quotaRemaining }`), and you can inspect period totals at any time via `usageReport()` in the SDK or `org_inspect({ section: "usage" })` over MCP.
