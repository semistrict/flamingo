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
| `FORBIDDEN_SCOPE` | 403 | No | Token lacks required scope or database `owner`/`developer` role |
| `RULE_DENIED` | 403 | No | No `allow` statement in your Security Rules granted the request (`details.evaluations` lists each one checked, with its line). For queries and subscriptions: some matching document fails `allow list` — narrow the query |
| `INVALID_RULES` | 400 | No | Rules failed to compile on apply, or a `fullTextFields` entry lacks `unencrypted: true` (the diagnostic says what to add); `details.diagnostics` lists each problem (with its line and column for rules) |
| `IDENTITY_FORGERY` | 403 | No | Tampered, forged, or transplanted `$identity` token |
| `NOT_FOUND` | 404 | No | Document, database, asset, checkpoint, or doc slug does not exist |
| `VERSION_CONFLICT` | 409 | Yes | `ifVersion` mismatch or duplicate document ID on `create`; or a multipart upload discarded because the file moved to encrypted storage while it was uploaded (`details.reason: "upload_target_moved"`: create a new upload intent) |
| `IDEMPOTENCY_CONFLICT` | 409 | No | Same `idempotencyKey` reused with a different request payload |
| `REF_RESTRICTED` | 409 | No | Cannot delete a document referenced by another record with `$onDelete: "restrict"` |
| `INVALID_QUERY` | 400 | No | Malformed path, query operator, or edit target; or a full-text `search` naming fields no `fullTextFields` entry declares (the hint says what to add); or a rollback to a checkpoint taken before the database's data was fully encrypted (`details.reason`) |
| `INDEX_REQUIRED` | 400 | No | Reserved for queries that need a composite index (`details.requiredIndex`); not currently returned |
| `SCAN_LIMIT_EXCEEDED` | 400 | No | Query would read more than 5000 documents (`details.reason: "documents"`), or documents holding more than 16 MiB (`details.reason: "bytes"`). Add `details.suggestedIndexedFields` to the rules bundle's `indexedFields` (`rules_inspect(plan)` → `rules_manage(apply)`), filter by equality on one of `details.indexableFields`, or query a narrower subcollection; for `bytes`, you can also move large values out of the documents into files |
| `INDEX_REBUILDING` | 503 | Yes | The database is rebuilding its indexes (after you changed `indexedFields`, `fullTextFields` or `vectorFields`, or it started encrypting its data), and this query cannot be answered completely until it finishes: a full-text search, or an equality query over a scan limit (5,000 documents or 16 MiB) that the new index will serve. Retry with backoff, usually within seconds to minutes |
| `DOCUMENT_TOO_LARGE` | 413 | No | Document JSON exceeds the 1 MiB limit |
| `ASSET_NOT_STAGED` | 422 | No | Referenced `$asset` was not uploaded or its staging intent expired |
| `QUOTA_EXCEEDED` | 429 | Yes | Organization operation or storage quota exhausted |
| `RATE_LIMITED` | 429 | Yes | Temporary request rate limit hit; retry with exponential backoff |
| `SUBSCRIPTION_OVERFLOW` | 429 | Yes | LiveQuery skipped updates (rate limit or compacted `afterSeq` backlog); resync with `includeInitial: true` |
| `API_NOT_CONNECTED` | 409 | No | An OAuth outside API (`flamingo:apis`) has no connection for this viewer; connect with `site.apis.connect(apiId)` |
| `UPSTREAM_UNAVAILABLE` | 502 | Yes | An outside API, the npm CDN, or Google Fonts could not be reached |
| `TOOL_ERROR` | 422 | No | A [database tool](tools.md)'s own code threw (or could not run); `details: { tool, error, stack, logs }` (`logs` for owners and developers). Fix the input or the tool |
| `TOOL_TIMEOUT` | 504 | Yes | A tool ran out of time (10 s for queries and mutations, 60 s for actions) or CPU; `details: { tool, timeoutMs }`. Make it do less per call |
| `ENCRYPTION_KEY_UNAVAILABLE` | 503 | Yes | Your organization's own KMS key could not be reached (outage, timeout, throttling); `details: { provider, keyRef }`. Retry with backoff. See [Encryption Keys](/docs/encryption) |
| `ENCRYPTION_KEY_ACCESS_DENIED` | 403 | No | Your organization's own KMS key refused Flamingo (access denied, disabled, pending deletion, not found, or the role does not trust Flamingo); `details: { provider, keyRef }`. A database protected by that key returns no data until access is restored. Fix the key or role, then retry. See [Encryption Keys](/docs/encryption) |

## Operation Accounting & Quotas

Flamingo tracks usage per organization, database, principal, and session across:

- `op.read`, `op.write`, `op.delete`
- `rt.event`, `rt.conn_sec` (realtime events and connection seconds)
- `asset.ingress_bytes`, `asset.storage_byte_hours`, `asset.egress_ops`
- `mcp.tool_call`
- `api.call` (requests to outside APIs installed in `flamingo:apis`)
- `tool.call` (calls of database tools and `tools_run` code)

Query responses include an `ops` summary (`{ read, write, delete, quotaRemaining }`), and you can inspect period totals at any time via `usageReport()` in the SDK or `org_inspect({ section: "usage" })` over MCP.
