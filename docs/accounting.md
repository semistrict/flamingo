# Operation Accounting, Quotas & Billing

Flamingo meters every read, write, realtime delivery, asset byte, and MCP invocation at the point of execution, enforces org-wide budgets with zero hot-path latency via **quota leasing**, and retains an immutable usage ledger in `OrgDO`.

## Billable Operation Units

| Metric | Unit | Accounting Rule |
| :--- | :--- | :--- |
| `op.read` | Document reads | 1 per record returned by `get` or `query` (minimum 1 per empty query). |
| `op.write` | Document writes | 1 per record created or updated (each item in a `batch` counts individually). |
| `op.delete` | Document deletes | 1 per record deleted (including `$ref` cascade deletes). |
| `rt.event` | LiveQuery fan-out | 1 per event frame delivered to a subscribed WebSocket client. |
| `rt.conn_sec` | Active WS duration | Elapsed seconds from socket open to close (billed even while hibernating at reduced rate). |
| `asset.ingress_bytes` | Upload bytes | Verified byte size on commit (`R2.head()`) or proxy upload. |
| `asset.storage_byte_hours` | Object storage | Time-weighted integral of `staging + committed + orphan` asset bytes in `_assets`. Orphaned files count for as long as they are kept: the whole 30-day restore window after their last reference went. |
| `asset.egress_ops` | Download URL mints | 1 per expanded download URL minted on read. |
| `mcp.tool_call` | MCP tool calls | 1 per `/mcp` invocation, whatever its outcome (calls refused for the caller's role or invalid arguments count too, attributed to no database), tagged by `principalId` (`agt_...` / `usr_...`) and `sessionId`. |
| `api.call` | Outside API calls | 1 per request forwarded to a Git-deployed outside API (`apis/*.jsonc`, via pages' `site.fetch()`, the HTTP proxy, MCP `apis_fetch`, or `fetch()` in bindings). |
| `code.execute` | Code runs | 1 per `code_execute` run, counted when it is authorized; the reads, writes, binding instances and outside API calls it makes are metered on their own. |
| `binding.open` | Stored binding instances | 1 per Git-deployed stored binding (`bindings/*.ts`) a `code_execute` run starts: one instance per binding per run, however many calls it then serves. |

Storage as implemented today: the organization's `storageBytesUsed` grows by each `asset.ingress_bytes` event (a file's verified size, metered once when it is committed or uploaded in one request) and is not reduced when asset GC deletes a file, so an orphaned file counts as stored throughout its 30-day retention (and beyond). `asset.storage_byte_hours` is defined but not emitted yet. What a site's Git repository and its [builds](architecture.md#site-builds) hold counts from when it is stored, and is credited when it is deleted.

Every usage event carries attribution tags: `{ eventId, orgId, databaseId, principalId, sessionId, metric, units, ts }`.

## Org-Wide Quota Leasing (`OrgDO` ↔ `DatabaseDO`)

To enforce a single **Org-wide** budget across multiple `DatabaseDO` instances without a cross-DO RPC on every query:

1. **Lease Grant:** When a `DatabaseDO` wakes or its local lease drops below 20% remaining, it calls `OrgDO.requestQuotaLease({ databaseId, requestedUnits })` over Workers RPC.
2. **Synchronous Local Deduction:** On every operation inside `DatabaseDO`, the exact op count is deducted from the local lease and recorded in `_usage_counters` + `_usage_outbox` inside the **same `ctx.storage.transactionSync()`** as the data mutation.
3. **Hard vs. Soft Limits:**
   - **Soft cap reached:** Request succeeds; response includes `X-Flamingo-Quota-Warning: approaching_limit`.
   - **Hard cap exhausted (local lease empty and `OrgDO` denies renewal):** Request fails fast before mutating data with `429 QUOTA_EXCEEDED` containing `{ metric, used, limit, scope: "org" | "database" | "agent", resetsAt }`.
4. **Per-Agent Caps (`MemberDO`):** Each `Agent`'s `MemberDO` may enforce stricter per-agent or per-session op/spend ceilings independent of the org plan.

## Response Telemetry Headers

Every HTTP response exposes exact operation costs so autonomous agents can self-regulate spend:

```http
X-Flamingo-Ops-Read: 12
X-Flamingo-Ops-Write: 1
X-Flamingo-Ops-Delete: 0
X-Flamingo-Quota-Remaining: 98420
```

MCP tool results include an equivalent compact `_meta.usage` object when supported by the client, plus `org_inspect({ section: "usage" })` for aggregated inspection.

## Immutable Ledger & Billing Export (`OrgDO`)

1. **Outbox Flush:** On Alarm (every 60s or when `_usage_outbox` exceeds 500 entries), `DatabaseDO` calls `OrgDO.ingestUsageBatch(events)` via Workers RPC.
2. **Idempotent Ingestion:** `OrgDO` inserts events into its SQLite `usage_events(event_id PRIMARY KEY, ...)` table (dropping duplicate retries safely) and updates `usage_rollups_hourly` / `usage_rollups_daily`.
3. **Watermarked Period Close & Export:** `OrgDO.alarm()` waits a configurable grace window (default 15 minutes) for late-arriving batches before closing an hourly/billing period, then exports verified rollups to configured sinks:
   - **Stripe Billing Meters** (via idempotency key `event_id` / rollup window)
   - **OpenMeter / Lago** (CloudEvents / batch JSON)
   - **Custom Billing Webhook** (HMAC-SHA256 signed POST)
4. **Re-Rating Safety:** Raw `usage_events` are retained in `OrgDO` (and optionally archived to R2 NDJSON per billing period) so invoices can always be audited or re-rated.
