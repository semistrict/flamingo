# Realtime LiveQuery (WebSocket Hibernation)

Each `DatabaseDO` hosts its own reactive LiveQuery engine over **Cloudflare WebSocket Hibernation**, delivering 5-event semantics (`create`, `update`, `delete`, `enter`, `leave`) with zero external Pub/Sub infrastructure.

## Connection & Auth

- Endpoint: `wss://<host>/v1/orgs/:orgId/dbs/:databaseId/realtime`
- Authenticate on upgrade via `Authorization: Bearer <token>` (OIDC JWT, OAuth 2.1 token, or agent key) or immediately on open via an `{ "op": "auth", "token": "..." }` frame (required for browser WebSockets that cannot set custom headers).
- Optional session binding: `{ "op": "auth", "token": "...", "sessionId": "ses_..." }`.
- **Token refresh:** Before a short-lived OIDC/OAuth JWT expires, send `{ "op": "auth", "token": "<fresh-jwt>" }` on the live socket; expired tokens pause event delivery and emit `{ "op": "error", "code": "TOKEN_EXPIRED" }`. `auth_ok` says how long the token still lasts (`ttlMs`), so a client whose clock is wrong renews in time too.

## Wire Protocol (Client ↔ `DatabaseDO`)

### Client → Server Frames
```jsonc
// Subscribe to a query (same filter AST as docs/data-model.md)
{
  "op": "subscribe",
  "subId": "sub_1",
  "collection": "sessions/ses_1/tasks",
  "collectionGroup": false,
  "where": { "status": { "$eq": "open" } },
  "orderBy": [{ "field": "priority", "dir": "desc" }],
  "limit": 50,
  "includeInitial": true
}

// Unsubscribe
{ "op": "unsubscribe", "subId": "sub_1" }

// Heartbeat (handled cleanly with WebSocket auto-response without waking DO)
{ "op": "ping" }
```

### Server → Client Frames
```jsonc
// Registration acknowledgement
{ "op": "subscribed", "subId": "sub_1", "queryHash": "col:sessions/ses_1/tasks:{\"status\":{\"$eq\":\"open\"}}", "seq": 1042 }

// Initial snapshot (when includeInitial: true; limit defaults to 50, max 1000)
{ "op": "snapshot", "subId": "sub_1", "seq": 1042, "records": [ /* expanded & filtered */ ], "truncated": false }

// Live mutation event
{
  "op": "event",
  "subId": "sub_1",
  "seq": 1043,
  "event": "enter",          // "create" | "update" | "delete" | "enter" | "leave"
  "record": { /* current record (expanded assets) */ },
  "previous": { /* previous record, on update only; `leave` and `delete` carry the last image the listener could read in `record` */ }
}
```

For a new events-only subscription (`includeInitial: false` without `afterSeq`), save the registration `seq` as the first replay cursor, even when it is zero. After a disconnect or token expiry, resume from that cursor or the latest event processed. When requesting a snapshot or replay, keep the previous cursor until the snapshot, replayed events, or final `synced` frame arrive. The registration acknowledgement can precede those frames.

## Bindings' Watches

A stored binding's `this.env.DB.watch(query, onChange)` is a subscription on this same engine, over a socket the Worker opens to the `DatabaseDO` for the binding. It is the one kind of socket whose caller keeps a `bindingId` (trusted server access: no Security Rules), and only the code runner opens one (`X-Flamingo-Binding-Socket`, which the public route strips). See [Code & Stored Bindings](architecture.md#watches-bindings-push-callers-never-poll).

## Five-Event Semantics (`before` vs `after`)

On every committed mutation in `DatabaseDO`:
- **`create`**: No `before` existed; `after` matches the subscription filter.
- **`update`**: Both `before` and `after` match the subscription filter.
- **`delete`**: `before` matched the subscription filter; `after` does not exist.
- **`enter`**: `before` existed and did **not** match; `after` **does** match.
- **`leave`**: `before` matched; `after` still exists and no longer matches.

## Canonical `queryHash` & Hibernation Mechanics

1. **Query Deduplication:** Subscriptions are grouped by canonical `queryHash(collection, collectionGroup, canonicalize(where))` (sorting object keys and order-insensitive operators `$and`, `$or`, `$in`, `$nin`, `$containsAny`). If 500 clients watch the same query, `DatabaseDO` evaluates the predicate against `(before, after)` **once**.
2. **Hibernation-Safe State:**
   - `DatabaseDO` accepts sockets with `ctx.acceptWebSocket(server, [socketId])` and stores compact auth metadata (`{ socketId, principalId, exp, sessionId }`) in `ws.serializeAttachment(...)` (well under the 2 KiB attachment limit).
   - Full subscription filters live in SQLite `_live_subscriptions(socket_id, sub_id, collection_path, collection_name, query_hash, filter_json, created_at)` so arbitrary filters survive DO eviction/hibernation.
   - On wake, `DatabaseDO` lazily rebuilds the in-memory `queryHash → subscribers` index from `_live_subscriptions` intersected with `ctx.getWebSockets()`.
   - `webSocketClose` and `webSocketError` delete the socket's rows from `_live_subscriptions` and record `rt.conn_sec` accounting.
3. **Per-Subscriber Security Re-Evaluation:** Subscribing runs the query through the database's Security Rules like any query — rules are not filters, so a subscription whose `where` matches a document failing `allow list` is rejected with `RULE_DENIED`. Before sending any event frame, `DatabaseDO` re-checks `allow list` for the document against that socket's `AuthContext`, expands `$asset` GET URLs, and bills `1 rt.event`. A document that stops satisfying the rules is delivered as `leave`; documents the subscriber may not read are withheld.
4. **Reconnect Catch-Up (Optional `afterSeq`):** When a client reconnects within the `_change_log` retention window, it may pass `afterSeq` on `subscribe` to replay missed events sequentially; if `afterSeq` has been evicted, `DatabaseDO` emits an `overflow` frame (`reason: "backlog_expired"`, `resyncRequired: true`) so the client can resync from a fresh snapshot.
5. **Snapshot limits and truncation.** `subscribe` and `records_watch` accept an integer `limit` in `1..1000` (default `50`). Invalid limits fail with `INVALID_QUERY`. If more records match, the initial snapshot returns the first `limit` records with `truncated: true`. To read all results, use `records_query` or `collection.query({ limit: 100, cursor: page.nextCursor })` until `nextCursor === null`. Paginated queries accept `1..100` records per page (default `25`). Both paths scan at most 5000 candidate documents and 16 MiB per query.
