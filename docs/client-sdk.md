# TypeScript Client SDK (`@semistrict/flamingo-client`)

`@semistrict/flamingo-client` is a universal TypeScript SDK (Browser, Node, Bun, Deno, Cloudflare Workers) built on **`capnweb`** object-capability RPC (promise pipelining over HTTP batch), standard `fetch` for binary uploads (`<1 MiB` in one request; larger files through an upload intent, in parts with bounded concurrency and retries when it says so, reading a `File`/`Blob` part by part), and `WebSocket` for hibernating LiveQuery.

## Client Initialization

### Direct Client (`createClient`)
```ts
import { createClient, Asset, op, ref, siteRef, userRef } from '@semistrict/flamingo-client';

const db = createClient({
  url: 'https://api.flamingo.dev',
  orgId: 'org_01J9X...',
  siteId: 'site_01J9X...',
  // Provide an async token getter (OIDC JWT, OAuth 2.1 access token, or agent key)
  getToken: async () => authProvider.getAccessToken(),
  // Optional: bind all requests & LiveQuery to a first-class AgentSession
  sessionId: 'ses_01J9W...',
});
```

### Hosted Site Client (`createSiteClient`)
A site's pages run in a sandboxed iframe with no network access and no cookies. Flamingo's shell page frames them and is their only channel out: `createSiteClient()` performs a `postMessage` handshake, receives a `MessagePort`, and speaks Cap'n Web RPC to the shell's `SiteBridge`, which acts as the signed-in org-member viewer within this one site (`root.site()`: data plane only, no admin, no `flamingo:` writes; unauthenticated and cross-org callers are rejected).
```ts
import { createSiteClient } from '/__flamingo/client.js';

const { db, site } = await createSiteClient();      // site.db === db
site.viewer;                                       // { uid, name, principalType }
site.host.embedded;                                // shown inside another app? (context, appearance, suggestPrompt, onChange)
await site.fetch('https://api.github.com/user');   // outside API declared in apis/*.jsonc
await site.apis.connect('github');                 // Flamingo-run OAuth: the shell opens the popup
await site.download(csv, 'tasks.csv', 'text/csv');  // pages cannot start downloads themselves
await site.readFile('./rooms.json');               // bytes of the site's own files and of assets, read by the shell without the viewer's session
```

## Optional Client-Side Type Safety (Standard Schema)

Documents are schemaless on the server; attach optional compile-time + runtime validation on the client using any Standard Schema library (Zod, Valibot, ArkType):

```ts
import { z } from 'zod';

const TaskSchema = z.object({
  title: z.string().min(1),
  status: z.enum(['open', 'in_progress', 'done']),
  priority: z.number().int().min(1).max(5),
  assignee: z.string().optional(),
});

const tasks = db.collection('sessions/ses_01J9W/tasks', { schema: TaskSchema });
```

## Reading & Querying

```ts
// Single document (auto-expands $asset fields into signed GET URLs)
const task = await tasks.get('rec_01J9X...');

// Filtered, sorted, cursor-paginated query (default limit 25, max 100)
const page = await tasks.query({
  where: {
    status: { $eq: 'open' },
    priority: { $gte: 3 },
  },
  orderBy: [{ field: 'priority', dir: 'desc' }],
  limit: 25,
  cursor: null,
  explain: false,
});
// page = { records, nextCursor, ops: { read: 12, quotaRemaining: 98420 } }
// Loop with `cursor: page.nextCursor` until `page.nextCursor === null` to read all pages.

// Collection-group query across all nested "tasks" subcollections
const allOpen = await db.collectionGroup('tasks').query({
  where: { status: { $eq: 'open' } },
  limit: 25,
});
```

## Writing, Atomic Ops, Assets & Batches

```ts
// Create with transparent Asset upload & $ref link
const created = await tasks.create(
  {
    title: 'Generate quarterly chart',
    status: 'open',
    priority: 4,
    // SDK handles intent -> direct R2 PUT (or <1MB proxy) -> record commit automatically
    specFile: Asset.fromFile(file),
    parentGoal: ref('goals/rec_01J8A', { onDelete: 'cascade' }),
    // A person of the organization: an ID, 'caller', site.viewer, or one of `await db.people()`
    assignee: userRef('caller'),
    analyticsSite: siteRef('site_01J9Z', { path: 'reports/q4' }),
  },
  { idempotencyKey: 'create-q4-chart-task' }
);

// Atomic update with optimistic concurrency & unforgeable $identity stamp
await tasks.update(
  created.id,
  {
    attempts: op.inc(1),
    tags: op.addUnique(['finance']),
    touchedAt: op.serverTimestamp(),
    signedBy: op.identity(), // requires active AgentSession; sealed & verified by DatabaseDO
  },
  { ifVersion: created.version, idempotencyKey: 'touch-q4-1' }
);

// Verify a sealed $identity value (or record.createdBy / record.updatedBy)
const check = await db.verifyIdentity(created.createdBy!, {
  path: created.path,
  field: '_createdBy',
});

// Atomic multi-document batch (up to 100 ops in one DatabaseDO transactionSync)
await db.batch(
  [
    tasks.opCreate({ title: 'Step 1', status: 'open', priority: 1 }),
    tasks.opUpdate(created.id, { status: 'in_progress' }),
  ],
  { idempotencyKey: 'batch-init-1' }
);
```

## Reactive LiveQuery Store (`live` & `liveTree`)

Use `.live()` on a `collection` or `collectionGroup`, or `db.liveTree(prefix)`, for managed reactive views. All live queries on a client multiplex onto a single WebSocket with automatic reconnect (`afterSeq` catch-up), automatic `SUBSCRIPTION_OVERFLOW` resync, client-side `orderBy` maintenance, ref-counted deduplication, and 0ms optimistic updates (reconciled via `commitSeq` / `clientMutationId` with automatic rollback on error):

```ts
const openTasks = tasks.live({
  where: { status: { $eq: 'open' } },
  orderBy: [{ field: 'priority', dir: 'desc' }],
  limit: 50,
});

// Standard external-store contract (works in vanilla JS, React/Preact useSyncExternalStore, or Solid)
const unsub = openTasks.subscribe((state) => {
  // state = { status, records, byId, byPath, seq, truncated, fromCache, hasPending, error }
  render(state.records);
});

// Writes reflect immediately across all matching live queries and roll back if rejected
await tasks.update(id, { status: 'done', attempts: op.inc(1) });

// Later
unsub();
openTasks.close();
```

In hosted pages (`createSiteClient()`), `live()` also hydrates cached snapshots automatically from the shell's scoped IndexedDB over the Cap'n Web `MessagePort` and catches up with `afterSeq` deltas. For direct browser apps (`createClient()`), pass `cacheScope: viewerUid` to opt into viewer-isolated IndexedDB caching.

**LiveQuery and pagination.** `live()`, `liveTree()`, `subscribe()`, and `subscribeTree()` accept an integer `limit` in `1..1000` (default `50`). Invalid limits fail with `INVALID_QUERY`. If more records match, the initial snapshot contains the first `limit` records. Check `state.truncated` on the live store or `meta?.truncated` in `onSnapshot(records, seq, meta)`.

To read the rest, narrow `where` or use paginated `query()`, which accepts `1..100` records per page (default `25`). Pass `{ limit: 100, cursor: page.nextCursor }` until `nextCursor === null`.

### Low-Level Event Stream (`subscribe`)

If you want raw 5-event transitions without a managed store:

```ts
const unsub = tasks.subscribe(
  {
    where: { status: { $eq: 'open' } },
    limit: 50, // default 50, max 1000
    includeInitial: true,
  },
  {
    onSnapshot: (records, seq, meta) => console.log('initial', records.length, 'truncated:', meta?.truncated),
    onCreate: (rec) => console.log('created', rec.id),
    onEnter: (rec) => console.log('entered query', rec.id),
    onLeave: (rec) => console.log('left query', rec.id),
    onUpdate: (rec, prev) => console.log('updated', rec.id, prev?.version, '->', rec.version),
    onDelete: (rec) => console.log('deleted', rec.id),
    onOverflow: (info) => console.warn('overflow', info.skipped, info.reason),
    onError: (err) => console.error(err.code, err.hint),
  }
);

// Later
unsub();
```

## Realtime Presence Rooms (`db.presence`)

Join an ephemeral presence room over the client's existing multiplexed WebSocket for multiplayer cursors, active selections, typing indicators, or fire-and-forget broadcasts (zero SQLite writes). Works identically in both `createClient()` and hosted pages (`createSiteClient()`):

```ts
const room = db.presence<{ cursor: { x: number; y: number } | null; editingId?: string }>("canvas:main", {
  initialState: { cursor: null },
  throttleMs: 33, // default ~30Hz leading+trailing coalescing for update()
});

// Standard external-store contract (compatible with vanilla JS, React useSyncExternalStore, Preact, Solid)
const unsub = room.subscribe(({ status, self, others, peers }) => {
  renderRemoteCursors(others);
});

// Shallow-merge partial state (throttled & coalesced cleanly; local `self` updates at 0ms)
room.update({ cursor: { x: 240, y: 180 } });

// Replace full room state immediately
room.setState({ cursor: null });

// Fire-and-forget ephemeral broadcasts (reactions, pings, live strokes)
const offReaction = room.onEvent<{ emoji: string }>("reaction", (msg) => {
  spawnBurst(msg.name, msg.payload.emoji);
});
room.broadcast("reaction", { emoji: "🔥" });

// Clean up
offReaction();
unsub();
room.close();
```

In hosted pages (`createSiteClient()`), room names starting with `flamingo:` are reserved for the Flamingo Shell's built-in collaboration overlays.

## Stored Bindings (`db.env()`)

`db.env()` gives you the site's `env`, as you, over one connection (Cap'n Web: a hosted page's shell bridge, or a WebSocket of its own for `createClient()`): `env.CALLER` (who you are), `env.DB` (the database as you, Security Rules enforced) and each Git-deployed stored binding (`bindings/*.ts`) that `allow invoke` admits you to, by name. A binding is a live object: call its methods, and those of the objects they return, directly; calls on a result you have not awaited are pipelined. See [code.md](../apps/cloudflare/src/docs/code.md#pages-and-clients-dbenv).

```ts
const env = await db.env<{ TRACKER: Tracker }>();     // types: the declarations code_describe shows
await env.TRACKER.issue('ENG-104').move('done');       // one round trip
const mine = await env.TRACKER.mine();
env.close();                                           // stops the connection's binding instances
```

Each binding has one instance per connection, shared by every call, until `env.close()` or the connection ends; then call `db.env()` again.

## Agent Sessions API

```ts
const session = await db.sessions.create({
  agentId: 'agt_planner',
  participants: ['usr_alice'], // 0..N human participants
  metadata: { topic: 'Q4 roadmap' },
});

await db.sessions.addParticipant(session.id, 'usr_bob');
await db.sessions.close(session.id);
```

## Structured Error Handling

All SDK methods throw `FlamingoError`, a typed subclass of `Error` matching [docs/errors.md](errors.md):

```ts
import { isFlamingoError } from '@semistrict/flamingo-client';

try {
  await tasks.update(id, { status: 'done' }, { ifVersion: 2 });
} catch (err) {
  if (isFlamingoError(err) && err.code === 'VERSION_CONFLICT') {
    const latest = await tasks.get(id);
    // re-apply against latest.version
  }
}
```
