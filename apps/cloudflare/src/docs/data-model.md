# Data Model & Queries

Flamingo stores schemaless JSON documents organized into **collections** and **nested subcollections**.

## Paths & Nested Collections

Paths alternate between collection names and document IDs:

- **Collection path (odd number of segments):**
  - `tasks`
  - `users/usr_alice/notes`
  - `projects/prj_1/milestones/m_2/tasks`
- **Document path (even number of segments):**
  - `tasks/tsk_1`
  - `users/usr_alice/notes/note_9`
  - `projects/prj_1/milestones/m_2/tasks/tsk_42`

Collection segments must start with a letter and match `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`. Leading `_` is reserved. Document IDs match `^[a-zA-Z0-9._-]{1,128}$` (no `:`, `.`, or `..`; natural keys like `v0.13.142` are supported).

### Collection Namespaces

A collection segment may carry a namespace: `namespace:name`, e.g. `crm:contacts`. Namespace and name each start with a letter (`^[a-zA-Z][a-zA-Z0-9_-]*`), and namespaced collections nest like any other:

- `crm:contacts/c1`
- `crm:contacts/c1/crm:notes/n1`

Namespaces keep collections from different features or agents apart, and the same names appear in Security Rules (`match /crm:contacts/{contactId}`, `get(/crm:owners/$(request.auth.uid))`) and in field settings such as `indexedFields` (`crm:contacts/{contactId}`).

The `flamingo:` namespace is reserved for Flamingo's built-in system paths: `flamingo:comments` (the only reserved runtime data collection, storing built-in hosted-page comments), plus `flamingo:apis/<id>` ([outside APIs](page-apis.md)) and `flamingo:bindings/<NAME>` ([stored bindings](code.md)) which are deployed via Git and referenced in Security Rules (`allow invoke`). Writing to any other `flamingo:` collection, or nesting a built-in collection, fails with `INVALID_QUERY`.

## Record Envelope

Every stored document is returned wrapped in a standard envelope:

```json
{
  "id": "rec_01J...",
  "path": "projects/prj_1/tasks/rec_01J...",
  "collection": "projects/prj_1/tasks",
  "version": 3,
  "createdAt": "2026-12-05T01:00:00.000Z",
  "updatedAt": "2026-12-05T01:12:00.000Z",
  "ownerId": "usr_alice",
  "sessionId": null,
  "createdBy": { "$identity": "idn_...", "actorId": "usr_alice", "actorType": "user", "verified": true },
  "updatedBy": { "$identity": "idn_...", "actorId": "usr_alice", "actorType": "user", "verified": true },
  "data": {
    "title": "Ship release",
    "status": "open",
    "priority": 1,
    "tags": ["launch"]
  }
}
```

- `version` increments on every write. Pass `ifVersion` on `update` or `delete` for optimistic concurrency control (`VERSION_CONFLICT` on mismatch).
- `ownerId` (the creator) and `sessionId` are set by Flamingo and cannot be forged; your Security Rules see them as `resource.flamingo.owner_id` and `resource.flamingo.session_id`.
- User fields always live inside `data` (max 1 MiB per document). Top-level envelope keys (`id`, `path`, `collection`, `version`, `createdAt`, `updatedAt`, `ownerId`, `sessionId`, `createdBy`, `updatedBy`, `data`) are reserved for Flamingo metadata — read user fields from `record.data` rather than flattening `{ ...record, ...record.data }` so user fields never collide with envelope keys like `updatedBy`.

## Special Field Values

| Marker | Description |
| :--- | :--- |
| `{ "$asset": "ast_..." }` | Reference to an uploaded binary or text file; automatically expanded with a signed download URL on read. |
| `{ "$ref": "projects/prj_1", "$onDelete": "cascade" \| "restrict" \| "nullify" \| "none" }` | Typed reference to another document in the same database with referential delete behavior. |
| `{ "$siteRef": "site_...", "path": "reports/q4" }` | Reference to another site (or a document inside its database) within the same organization. Automatically enriched with `name` and `linkedAt`. |
| `{ "$user": "usr_..." }` | A person of the organization, such as an assignee: see [People](#people). `{ "$user": "caller" }` is whoever writes it. |
| `{ "$ts": "2026-12-05T01:00:00.000Z" }` | ISO-8601 timestamp value (produced by `op.serverTimestamp()`). |
| `{ "$actor": "caller" }` | Unforgeable server-stamped caller summary, resolved before Security Rules run into `{ id, name, handle, type, isOwner, agentName?, agentHandle? }`. |
| `{ "$identity": "idn_..." }` | Server-minted, cryptographically verified actor provenance stamp (produced by `op.identity()`). |
| `{ "$secret": "<value>" }` | Write-only secret (API key, client secret): stored encrypted, and every read shows only `{ "$secret": true, "hint": "…f3a9", "setAt": "…" }`. Writing the marker back keeps the value. Used by [outside APIs](page-apis.md); not copied with templates or clones. |

## People

Store a person as `{ "$user": "usr_..." }`, not as a name or an email address:

```ts
import { op, userRef } from "@semistrict/flamingo-client";

const people = await db.people(); // [{ id: "usr_...", name: "Ada Lovelace" }, …], by name
await tasks.create({ title: "Plan the offsite", assignee: userRef(people[0]), author: userRef("caller") });
await tasks.update("tsk_1", { watchers: op.addUnique([userRef("caller")]) });

const mine = await tasks.query({ where: { assignee: userRef(site.viewer.uid) } });
```

- **Reading it** gives `{ "$user": "usr_...", "name": "Ada Lovelace" }`. Flamingo sets the name when the record is written, so nobody can write another one.
- **Only people who have signed in** to the organization can be stored. Others fail with `NOT_FOUND`.
- **Filters go by the person,** whatever name is stored: `{ assignee: { "$user": "usr_1" } }`, or with `$in`, `$ne` and `$contains` (for a list). Declare the field in `indexedFields` as any other.
- **In Security Rules** the ID is `resource.data.assignee['$user']`:

```text
match /tasks/{taskId} {
  allow create: if request.resource.data.author['$user'] == request.auth.uid;
  allow update: if resource.data.assignee['$user'] == request.auth.uid;
}
```

- **`db.people()`** gives IDs and names, never email addresses, to members of the organization. Guests get `FORBIDDEN_SCOPE`.
- **`$user` or `$actor`?** `$user` is a person that anyone may choose. `{ "$actor": "caller" }` is who wrote it, with the agent that did it for them, and cannot name anyone else: use it for the author of a comment that agents write too.

In a page, `UserPicker` of `flamingo/combobox` chooses people, and `User` of `flamingo/react` shows them: see [People and Comments](react.md#people-and-comments).

## Atomic Field Operators

Apply conflict-free updates without reading the document first:

```ts
import { op } from "@semistrict/flamingo-client";

await db.collection("tasks").update("tsk_1", {
  votes: op.increment(1),
  tags: op.addUnique(["urgent"]),
  staleNote: op.unset(),
  completedAt: op.serverTimestamp(),
  approvedBy: op.identity(),
});
```

Available wire operators: `$inc`, `$addUnique`, `$remove`, `$unset`, `$serverTimestamp`, `$identity`.

## Querying & Collection Groups

Filter, sort, and cursor-paginate any collection or nested subcollection:

```ts
const page = await db.collection("projects/prj_1/tasks").query({
  where: {
    status: { $eq: "open" },
    priority: { $lte: 2 },
    tags: { $containsAny: ["launch", "urgent"] },
  },
  orderBy: [{ field: "priority", dir: "asc" }],
  limit: 25,
  cursor: null,
});
```

`dir` is `"asc"` (the default) or `"desc"`. A field that queries do not have, such as `filter` or `direction`, fails with `INVALID_QUERY` and the ones they do.

### Supported Filter Operators

| Operator | Meaning |
| :--- | :--- |
| `$eq` / `$ne` | Equals / not equals |
| `$gt` / `$gte` / `$lt` / `$lte` | Numeric or lexicographical comparison with a number or a string; values of another type (or missing) never match. A `$ts` timestamp compares as a number, its epoch milliseconds |
| `$in` / `$nin` | Value is / is not in array (up to 30 items) |
| `$contains` / `$containsAny` | Array field contains value / any of values |
| `$exists` | Field exists (`true`) or is absent (`false`) |
| `$startsWith` | String prefix match |
| `$and` / `$or` | Boolean combinators (up to 10 branches) |

### Collection-Group Queries

Query across **every nested subcollection** with the same leaf name (for example, all `tasks` under every project or user) by setting `collectionGroup: true`:

```ts
const allMyTasks = await db.collectionGroup("tasks").query({
  where: { assigneeId: { $eq: "usr_alice" } },
  limit: 50,
});
```

Every returned document is authorized against its full nested path before being included in the response.

### Recursive Subtree Queries (`recursive: true`)

Query a document and every nested subcollection/document underneath a path prefix (or `"*"` for the entire database) in a single query:

```ts
const tree = await db.queryTree("channels/dev", {
  where: { state: { $eq: "open" } },
  limit: 50,
});
```

## Indexes & the Scan Limits (5000 Documents, 16 MiB)

A query reads its candidate documents, filters them with `where`, checks `allow list` on every match, then sorts and paginates. **A query may read at most 5000 candidate documents** (`MAX_QUERY_SCAN_DOCUMENTS`; for vector search, 5000 vectors to score), **holding at most 16 MiB** as stored (`MAX_QUERY_SCAN_BYTES`: their bodies, plus the vectors a vector search scores). One that needs more fails with `SCAN_LIMIT_EXCEEDED` before reading any of them, instead of returning partial results. A single document of the largest size (1 MiB) always fits; many large documents may not, so keep large values in files (`$asset` fields) rather than in documents you query in bulk. LiveQuery subscriptions and `records_watch` count as queries; reading one document by path never does.

**A list that keeps growing needs an [ordered index](#ordered-indexes-lists-that-keep-growing)**, with which a query reads only the page it returns.

Without an index, the candidates are every document in the queried collection (or collection group, or subtree). **Nothing is indexed unless you declare it**. Fields to look up by equality go in `indexedFields` in `flamingo.jsonc`; deploy via Git (`flamingo deploy` / `git push`; existing documents are backfilled in the background, in batches; a small database is done when the push returns, a large one shortly after). Until it is done, queries scan instead; a query over either limit that the new index will serve, and full-text search, fail with the retryable `INDEX_REBUILDING` meanwhile, and vector search scores the documents directly:

```jsonc
// flamingo.jsonc
{
  "rules": "flamingo.rules",
  "indexedFields": [
    { "match": "tasks/{taskId}", "fields": ["status", "address.city"] }
  ]
}
```

- Fields may be dotted paths into nested maps (`address.city`); arrays index each element.
- An equality filter on a declared field (`status: "open"` or `status: { $eq: "open" }`, at the top level or inside `$and`) then reads only the matching documents. Equality on `id` always reads just that document.
- The index must cover **every** document the query could match: `tasks/{taskId}` serves queries on `tasks`, and `users/{userId}/notes/{noteId}` serves every user's `notes`. Collection-group queries are served only by `{document=**}`; recursive subtree queries are never index-served.
- Range filters (`$gt`, …), `$in`, `$contains`, `$or` branches and `orderBy` never use these indexes: they need an ordered index (below).
- Git push validation rejects field paths with empty or `$`-prefixed segments, system fields such as `id` or `createdAt`, and fields that are also `vectorFields`.

### Ordered Indexes: Lists That Keep Growing

For anything that only grows (messages, events, logs), declare an ordered index in `indexes`. A query it serves reads its results in order and **stops at its `limit`**, so it costs the same with a hundred documents as with a million, and so does a LiveQuery's snapshot:

```jsonc
// flamingo.jsonc
{
  "indexes": [
    // Newest first in one channel: where { channel: "dev" }, orderBy sentAt desc
    { "name": "by_channel", "collection": "messages", "fields": [{ "field": "channel" }, { "field": "sentAt", "dir": "desc" }] },
    // A subcollection, under every channel, by when each document was created
    { "name": "timeline", "collection": "channels/{channelId}/messages", "fields": [{ "field": "createdAt" }] },
    // Every collection named "messages": collectionGroup queries
    { "name": "all", "collection": "messages", "collectionGroup": true, "fields": [{ "field": "sentAt" }] },
  ]
}
```

- An index serves a query whose equality filters cover its first fields and whose `orderBy` is exactly the rest, in the same directions or all of them reversed. A query without `orderBy` is ordered by `createdAt`.
- Range filters on the first `orderBy` field narrow it too: `{ channel: "dev", sentAt: { $gt: since } }`. Any other filter is applied to what is read, which still may not exceed the scan limits.
- 1 to 6 fields: document fields (dotted paths too) or system fields such as `createdAt`, `updatedAt` and `id`. Every document is listed, with missing values first.
- Like `indexedFields`, they are built in the background after a deploy; until then their queries scan, or fail with the retryable `INDEX_REBUILDING` over a scan limit.
- Search, vector and recursive subtree queries never use them.

`explain: true` returns `{ indexUsed, rowsScanned, scanLimit, bytesScanned, scanLimitBytes, rulesChecked, opsCharged }`. When a query hits a limit, its error says which (`reason`: `documents` or `bytes`) and how to fix it:

```json
{
  "code": "SCAN_LIMIT_EXCEEDED",
  "details": {
    "reason": "documents",
    "limit": 5000,
    "limitBytes": 16777216,
    "scope": { "kind": "collection", "collectionPath": "tasks" },
    "indexUsed": "collection_scan",
    "indexableFields": [],
    "suggestedIndexedFields": { "match": "tasks/{tasksId}", "fields": ["status"] },
    "suggestedIndex": { "name": "tasks_status_createdAt", "collection": "tasks", "collectionGroup": false, "fields": [{ "field": "status", "dir": "asc" }, { "field": "createdAt", "dir": "asc" }] }
  }
}
```

Add `suggestedIndex` to `indexes` in `flamingo.jsonc` and deploy via Git, and the query reads only the page it returns. Or add `suggestedIndexedFields` to `indexedFields`, if few documents equal the value; without a suggestion, filter by equality on one of `indexableFields`, or query a narrower subcollection. Over the byte limit (`"reason": "bytes"`), the same fixes apply, or move large values out of the documents into files.

## Opt-In Full-Text & Vector Search

Equality indexes are declared with `indexedFields` (above). You can also opt specific fields into **full-text search** and **vector similarity search** for any document path with `fullTextFields` and `vectorFields` in `flamingo.jsonc` and deploy via Git (existing records are backfilled automatically):

```jsonc
// flamingo.jsonc
{
  "rules": "flamingo.rules",
  "fullTextFields": [
    { "match": "channels/{channelId}/threads/{threadId}", "fields": ["title", "body"] }
  ],
  "vectorFields": [
    {
      "match": "channels/{channelId}/threads/{threadId}",
      "fields": { "embedding": { "dimensions": 384, "metric": "cosine" } }
    }
  ]
}
```

Search queries follow the same Security Rules as every other query: every document a search matches must satisfy `allow list`, so combine `search`/`vector` with a `where` filter that your rules require.

### Full-Text Search (BM25 Ranking)

Search across opted-in `fullTextFields` (supports phrases `"token refresh"` and prefix matching `refres*`), optionally combined with `where`, `collectionGroup: true`, or `recursive: true`:

```ts
const hits = await db.collectionGroup("threads").query({
  search: { query: "\"token refresh\" oauth", fields: ["title", "body"] },
  where: { state: { $eq: "open" } },
  limit: 20,
});
// Each returned record includes a relevance `score` (higher = better match)
```

### Vector Similarity Search (`cosine`, `dot`, `l2`)

Store embeddings as a plain `number[]` (or `{ "$vector": number[] }`) on opted-in `vectorFields` (validated against `dimensions` on write; a vector field cannot also be an `indexedFields` field). Query top-K nearest neighbors, combined with `where` filters:

```ts
const similar = await db.collectionGroup("threads").query({
  vector: {
    field: "embedding",
    values: queryEmbedding, // must match configured dimensions
    minScore: 0.75,         // optional threshold (higher = more similar for all metrics)
  },
  where: { state: { $eq: "open" } },
  limit: 10,
});
```

## Batches & Idempotency

- Execute up to **100** `create`, `update`, and `delete` operations atomically in a single `batch()` call.
- Pass an `idempotencyKey` on `create`, `update`, `delete`, or `batch` so retries safely replay the original result without duplicating writes.
