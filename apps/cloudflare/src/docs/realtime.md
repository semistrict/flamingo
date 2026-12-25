# Realtime LiveQuery & Presence

Flamingo streams live query changes and viewer presence over a WebSocket endpoint per database:

```text
wss://flamingo.semistrict.com/v1/orgs/<orgId>/sites/<siteId>/realtime
```

## Reactive LiveQuery Store (`live` & `liveTree`)

Prefer `.live()` on a `collection` or `collectionGroup`, or `db.liveTree(prefix)`, over manual event callbacks. `@semistrict/flamingo-client` multiplexes all live queries over a single WebSocket, maintains `orderBy` sorting across live transitions, auto-reconnects with gapless `afterSeq` catch-up, auto-resyncs on `SUBSCRIPTION_OVERFLOW`, hydrates cached snapshots from the shell's scoped IndexedDB in hosted pages, and applies optimistic local mutations across every matching query with automatic rollback on error:

```ts
const openTasks = db.collection("tasks").live({
  where: { status: { $eq: "open" } },
  orderBy: [{ field: "priority", dir: "asc" }],
  limit: 50, // default 50, max 1000
});

// Works directly in vanilla JS or via a ~20-line React/Preact/Solid hook
const unsub = openTasks.subscribe((state) => {
  // state = { status, records, byId, byPath, seq, truncated, fromCache, hasPending, error }
  renderTasks(state.records, state.truncated);
});

// Later
unsub();
openTasks.close();
```

### LiveQuery limits and cursor pagination

`live()`, `liveTree()`, `subscribe()`, `subscribeTree()`, `records_watch`, and raw WebSocket subscriptions accept an integer `limit` in `1..1000` (default `50`). Invalid limits fail with `INVALID_QUERY`. The scan budget remains 5000 candidate documents and 16 MiB per query; with an [ordered index](data-model.md#ordered-indexes-lists-that-keep-growing) a snapshot reads only the documents it returns.

- When more matching records exist than `limit`, the initial `snapshot` returns the first `limit` records and sets **`truncated: true`** (`state.truncated` on `.live()` / `liveTree()`, `meta?.truncated` in `onSnapshot(records, seq, meta)`, and `truncated` on the WebSocket `snapshot` frame).
- When `truncated` is `true`, narrow `where` or paginate with `collection.query({ limit: 100, cursor: page.nextCursor })` or `records_query` until `nextCursor === null`. Paginated queries accept `1..100` records per page (default `25`).

### Following One Document

Filter by `id`: the document is found by its key, however large the collection is, and the query is empty while it does not exist.

```ts
const task = db.collection("tasks").live({ where: { id: taskId }, limit: 1 });
```

### Low-Level Event Stream (`subscribe`)

If you want raw 5-event callbacks without a materialized store:

```ts
const unsubscribe = db.collection("tasks").subscribe(
  {
    where: { status: { $eq: "open" } },
    orderBy: [{ field: "priority", dir: "asc" }],
    limit: 50, // default 50, max 1000
    includeInitial: true,
  },
  {
    onSnapshot: (records, seq, meta) => renderTasks(records, meta?.truncated),
    onCreate: (record, seq) => upsert(record),
    onUpdate: (record, previous, seq) => upsert(record),
    onEnter: (record, seq) => upsert(record),
    onLeave: (record, previous, seq) => remove(record.path),
    onDelete: (record, seq) => remove(record.path),
    onOverflow: ({ skipped, reason, seq }) => resync(),
    onError: (err) => console.error(err),
  },
);
```

## The 5 LiveQuery Event Transitions

Every mutation is evaluated against each active subscription's filter (`before` vs `after`) and classified into one of five transitions:

| Event | Before matched? | After matched? | Meaning |
| :--- | :--- | :--- | :--- |
| `create` | — (new) | Yes | A newly created record matches your query |
| `update` | Yes | Yes | A matching record was updated and still matches |
| `enter` | No | Yes | An existing record changed so it now matches your query |
| `leave` | Yes | No | A matching record changed so it no longer matches (or access was revoked) |
| `delete` | Yes | — (deleted) | A matching record was deleted |

## Recursive Subtree Subscriptions (`subscribeTree`)

Watch an entire nested hierarchy — such as a board document, every thread underneath it, and every reply underneath those threads — with a single subscription:

```ts
const unsubscribe = db.subscribeTree(
  "channels/dev", // or "boards/brd_1", or "*" for the whole database
  {
    includeInitial: true,
    maxEventsPerSecond: 100, // optional rate cap (default 250, max 1000)
  },
  {
    onSnapshot: (records, seq) => renderTree(records),
    onCreate: (record, seq) => upsert(record),
    onUpdate: (record, prev, seq) => upsert(record),
    onDelete: (record, seq) => remove(record.path),
    onOverflow: ({ skipped, reason, seq }) => {
      // Explicit lag notification — never silently dropped!
      console.warn(`Skipped ${skipped} updates (${reason}) up to seq ${seq}; resyncing...`);
      resyncFromSnapshot();
    },
  },
);
```

## Overflow & Skipped-Events Control (`SUBSCRIPTION_OVERFLOW`)

Flamingo never silently drops live updates on a noisy or huge subscription:

- **Live rate-limit overflow (`reason: "rate_limit"`):** Every subscription enforces a per-second delivery cap (`maxEventsPerSecond`, default `250`, max `1000`). If a burst exceeds the cap, excess events are skipped and Flamingo sends an `overflow` frame reporting the exact `skipped` count with `resyncRequired: true`.
- **Expired reconnect backlog (`reason: "backlog_expired"`):** If you reconnect with `afterSeq` older than the retained change log window, Flamingo sends an `overflow` frame with `reason: "backlog_expired"` and the number of missed changes.
- **Client behavior (`@semistrict/flamingo-client`):** If you provide `onOverflow`, it receives `{ subId, seq, skipped, reason, message, resyncRequired }`. If you omit `onOverflow`, `@semistrict/flamingo-client` raises a `FlamingoError("SUBSCRIPTION_OVERFLOW", ...)` to `onError` (or throws if neither handler is attached) so stale state is never silently ignored.

## Security & Reconnect Catch-Up

- **Per-subscriber enforcement:** Subscriptions follow Security Rules like queries — rules are not filters, so subscribing fails with `RULE_DENIED` if any matching document fails `allow list`. Before delivering any event, Flamingo re-checks `allow list` for that subscriber (a document that stops satisfying the rules arrives as `leave`) and expands `$asset` download URLs.
- **Gapless reconnects:** Every snapshot and event carries a monotonically increasing `seq` number. Pass `afterSeq` when re-subscribing after a disconnect to replay missed changes without fetching a full snapshot.

## Long-Polling Over MCP (`records_watch`)

Agents connected over `/mcp` (where long-lived WebSockets are not available) can watch collections, collection groups, and recursive subtrees using the `records_watch` tool:

```json
{
  "tool": "records_watch",
  "arguments": {
    "siteId": "site_board",
    "collection": "channels/dev",
    "recursive": true,
    "timeoutMs": 20000,
    "returnOnFirst": true
  }
}
```

- **`returnOnFirst: true` (default):** returns immediately if matching records already exist in the initial snapshot (when `includeInitial: true` and no `events` filter is set), or blocks up to `timeoutMs` (max `30000`) and wakes up the instant a matching mutation commits.
- **Gapless catch-up:** save `lastSeq` from the response and pass `afterSeq: lastSeq` on the next call to replay missed changes without re-fetching a full snapshot.
- **New changes only:** pass `includeInitial: false` (or `events: ["create", "enter"]`) to wait exclusively for live transitions.
- **Windowed collection:** pass `returnOnFirst: false` to gather up to `maxEvents` changes across the full `timeoutMs` window.

## WebSocket Protocol Frames

If you connect directly over WebSockets instead of `@semistrict/flamingo-client`:

### Client → Server
- Authenticate (optional when using browser session cookie; pass `agentName` when a coding agent connects on behalf of a user so Flamingo stamps verified agent + human controller attribution):
  `{ "op": "auth", "token": "<bearer>", "sessionId": "ses_...", "agentName": "Claude" }`
- Subscribe:
  `{ "op": "subscribe", "subId": "s1", "collection": "channels/dev", "collectionGroup": false, "recursive": true, "where": { ... }, "limit": 50, "includeInitial": true, "afterSeq": 12, "maxEventsPerSecond": 250 }`
- Unsubscribe:
  `{ "op": "unsubscribe", "subId": "s1" }`
- Broadcast viewer presence:
  `{ "op": "presence", "page": "/tasks", "name": "Alice" }`
- Ephemeral presence rooms (cursors, selections, custom app state, and fire-and-forget broadcasts — zero SQLite writes):
  - `{ "op": "presence_join", "room": "canvas:main", "state": { "cursor": null }, "name": "Alice" }`
  - `{ "op": "presence_state", "room": "canvas:main", "state": { "cursor": { "x": 120, "y": 240 } }, "merge": true }`
  - `{ "op": "presence_broadcast", "room": "canvas:main", "event": "reaction", "payload": { "emoji": "🔥" } }`
  - `{ "op": "presence_leave", "room": "canvas:main" }`
- Keepalive:
  `{ "op": "ping" }`

### Server → Client
- `{ "op": "auth_ok", "principalId": "usr_...", "expiresAt": null, "ttlMs": null }` (when the token ends, and how many milliseconds from now: go by `ttlMs`, since your clock may differ from the server's)
- `{ "op": "subscribed", "subId": "s1", "queryHash": "..." }`
- `{ "op": "synced", "subId": "s1", "seq": 14 }` (emitted once an `afterSeq` replay completes without overflow)
- `{ "op": "snapshot", "subId": "s1", "seq": 13, "records": [...], "truncated": false }`
- `{ "op": "event", "subId": "s1", "seq": 14, "event": "update", "record": {...}, "previous": {...}, "clientMutationId": "evt_..." }`
- `{ "op": "overflow", "subId": "s1", "seq": 64, "skipped": 50, "reason": "rate_limit", "code": "SUBSCRIPTION_OVERFLOW", "message": "...", "resyncRequired": true }`
- `{ "op": "presence", "viewers": [...], "selfId": "..." }` (when a participant is an agent, each viewer/peer/event carries server-verified `principalType` and `agent: { id, name, handle, kind, controlledBy: { uid, name } | null }`)
- `{ "op": "presence_snapshot", "room": "canvas:main", "selfPeerId": "sock_...", "peers": [...] }`
- `{ "op": "presence_peer_joined", "room": "canvas:main", "peer": { ... } }`
- `{ "op": "presence_peer_updated", "room": "canvas:main", "peerId": "sock_...", "state": { ... }, "merge": true, "updatedAt": 1735000000000 }`
- `{ "op": "presence_peer_left", "room": "canvas:main", "peerId": "sock_..." }`
- `{ "op": "presence_event", "room": "canvas:main", "peerId": "sock_...", "uid": "usr_...", "name": "Alice", "agent": null, "event": "reaction", "payload": { ... }, "sentAt": 1735000000000 }`
- `{ "op": "pong" }`
- `{ "op": "error", "subId": "s1", "room": "canvas:main", "code": "RULE_DENIED", "message": "...", "hint": "..." }`
