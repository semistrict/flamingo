# TypeScript Client SDK (`@flamingo/client`)

`@flamingo/client` is a universal TypeScript SDK that works in browsers, Node.js, Bun, Deno, and edge runtimes with automatic promise pipelining.

## Installation

```bash
pnpm add @flamingo/client
```

## Creating a Client

### Standard Client (Server, CLI, or External App)

```ts
import { createClient } from "@flamingo/client";

const db = createClient({
  url: "https://flamingo.semistrict.com",
  orgId: "org_your_org",
  databaseId: "db_your_database",
  getToken: () => process.env.FLAMINGO_TOKEN!,
  sessionId: "ses_optional", // optional AgentSession binding
  cacheScope: "usr_alice", // optional viewer key to enable browser IndexedDB cache hydration
});
```

### Site Client (Inside `flamingo:pages`)

Hosted pages run sandboxed, without network access or cookies; they reach their database through Flamingo's shell, as the person viewing the page. Import the SDK from Flamingo and call `createSiteClient()` (no IDs or tokens):

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { db, site } = await createSiteClient();

site.info; // { orgId, databaseId, databaseName, viewer }
site.viewer; // { uid, name, principalType } — signed-in member of this organization

await db.collection("tasks").create({ title: "Review PR", status: "open" });

// Outside APIs installed in flamingo:apis (see Outside APIs for Pages)
const res = await site.fetch("https://api.github.com/user");
await site.apis.list(); // [{ id, name, hosts, auth, tokens, connected, connectUrl }]
await site.apis.connect("github"); // from a click handler: OAuth sign-in popup
await site.apis.disconnect("github");

// Pages cannot start downloads or open popups themselves
await site.download(csvText, "tasks.csv", "text/csv");
await site.open("https://github.com/org/repo/pull/42"); // shows Flamingo confirm dialog for off-site URLs

// The app this page is a side panel of, if any (see Live Apps: Side Panels)
site.host.embedded; // false when opened on its own; everything below then does nothing
site.host.context; // { threadId, title } | null
site.host.suggestPrompt("Finish the checklist", { label: "Finish it" }); // from a click handler
```

`db` supports everything on this page except `db.org.*` and `db.admin.*`, and it cannot write the `flamingo:` collections.

## Collections & Typed Schemas

Pass any Standard Schema validator (such as Zod, Valibot, or ArkType) to get end-to-end TypeScript types and runtime validation:

```ts
import { z } from "zod";

const TaskSchema = z.object({
  title: z.string(),
  status: z.enum(["open", "done"]),
  votes: z.number(),
});

const tasks = db.collection("tasks", { schema: TaskSchema });

const created = await tasks.create(
  { title: "Write tests", status: "open", votes: 0 },
  {
    id: "tsk_custom", // optional custom document ID
    idempotencyKey: "idem-123", // optional retry safety
  },
);

const fetched = await tasks.get("tsk_custom");
await tasks.update("tsk_custom", { status: "done" }, { ifVersion: 1 });
await tasks.delete("tsk_custom", { ifVersion: 2 });
```

Nested subcollections use the same API:

```ts
const notes = db.collection("users/usr_alice/notes");
const allNotes = db.collectionGroup("notes");
```

## Queries, Batches & Operators

```ts
import { op, ref, dbRef } from "@flamingo/client";

// Query with filters, ordering, and cursor pagination (default limit 25, max 100)
const res = await tasks.query({
  where: { status: { $eq: "open" } },
  orderBy: [{ field: "votes", dir: "desc" }],
  limit: 25,
  cursor: null,
  select: ["title", "status", "votes"],
});
// When more matching records exist, pass `res.nextCursor` into the next `query()` call until `nextCursor === null`.

// Atomic multi-operation batch (up to 100 ops)
await db.batch([
  tasks.opCreate({
    title: "Follow up",
    status: "open",
    votes: 0,
    project: ref("projects/prj_1", { onDelete: "cascade" }),
    linkedAnalytics: dbRef("db_analytics", { path: "reports/weekly" }),
  }),
  tasks.opUpdate("tsk_1", {
    votes: op.inc(1),
    tags: op.addUnique(["reviewed"]),
    touchedAt: op.serverTimestamp(),
  }),
  tasks.opDelete("tsk_old"),
]);
```

## Reactive LiveQuery Store (`live` & `liveTree`)

Prefer `.live()` (on `collection` / `collectionGroup`) or `db.liveTree(prefix)` for reactive UIs. All live queries multiplex over one WebSocket with auto-reconnect (`afterSeq` catch-up), automatic `SUBSCRIPTION_OVERFLOW` resync, ref-counted deduplication, shell IndexedDB cache hydration in hosted pages, and 0ms optimistic mutations with automatic rollback:

```ts
const openTasks = tasks.live({
  where: { status: { $eq: "open" } },
  orderBy: [{ field: "votes", dir: "desc" }],
  limit: 50, // default 50, max 1000
});

// Standard external-store contract ({ getSnapshot, subscribe, resync, close })
const unsub = openTasks.subscribe((state) => {
  // state = { status, records, byId, byPath, seq, truncated, fromCache, hasPending, error }
  // `state.truncated` is true when more matching records exist than `limit`
  render(state.records, state.truncated);
});

// Optimistically updates every matching live query at 0ms
await tasks.update("tsk_1", { status: "done", votes: op.inc(1) });

// Cleanup
unsub();
openTasks.close();
```

**LiveQuery and pagination.** `live()`, `liveTree()`, `subscribe()`, and `subscribeTree()` accept an integer `limit` in `1..1000` (default `50`). Invalid limits fail with `INVALID_QUERY`. If more records match, the initial snapshot contains the first `limit` records. Check `state.truncated` on the live store or `meta?.truncated` in `onSnapshot(records, seq, meta)`.

To read the rest, narrow `where` or use paginated `query()`, which accepts `1..100` records per page (default `25`). Pass `{ limit: 100, cursor: page.nextCursor }` until `nextCursor === null`.

## Ephemeral Presence Rooms (`db.presence`)

Join an ephemeral room over the multiplexed WebSocket for multiplayer cursors, active selections, typing indicators, or fire-and-forget broadcasts (zero SQLite writes). Works in both `createClient()` and hosted pages (`createSiteClient()`):

```ts
const room = db.presence<{ cursor: { x: number; y: number } | null }>("canvas:main", {
  initialState: { cursor: null },
});

const unsub = room.subscribe(({ status, self, others }) => renderCursors(others));
room.update({ cursor: { x: 120, y: 240 } }); // throttled & coalesced shallow merge
room.onEvent<{ emoji: string }>("reaction", (msg) => showBurst(msg.name, msg.payload.emoji));
room.broadcast("reaction", { emoji: "🔥" });

unsub();
room.close();
```

## Assets & Partial Text Editing

```ts
import { Asset } from "@flamingo/client";

// Upload & attach in one call
await db.collection("docs").create({
  title: "Handbook",
  file: Asset.fromFile(file),
});

// Inspect & atomically patch text assets without re-uploading the full file
const preview = await db.readAssetText({
  path: "flamingo:pages/pg_app",
  field: "asset",
  query: "API_URL",
  startLine: 1,
  endLine: 50,
});

await db.editAsset({
  path: "flamingo:pages/pg_app",
  field: "asset",
  edits: [{ target: "Old Heading", replacement: "New Heading" }],
});
```

## Database Admin API

Database owners (and organization admins) can manage Security Rules, roles, checkpoints, and audits via `db.admin()`:

```ts
const admin = db.admin();
const { rules, ast, version, ...indexSettings } = await admin.rulesGet(); // rules = Security Rules source
const plan = await admin.rulesPlan({ ...indexSettings, rules: newRulesSource });
if (plan.valid) await admin.rulesApply({ ...indexSettings, rules: newRulesSource });
const check = await admin.rulesTest({ method: "get", path: "tasks/t1", auth: { uid: "usr_member" } }); // as another org member
const audit = await admin.securityAudit();
const chk = await admin.checkpoint("before-migration");
await admin.rollback(chk.checkpointId);
```
