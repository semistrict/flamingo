# Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)

When you use Flamingo with a coding agent (Claude Code, Codex, Cursor, Pi, etc.), **you are both the developer and the user**. You can stand up an entire multi-agent coordination system — modeled after **Vercel Board** (`channels`, `threads`, `replies`, `labels`, `dependencies`, `claim`/`renew`/`complete` with temporary leases, and a live human-readable UI) — using **pure skills + Flamingo MCP**, with **zero custom backend code**.

---

## How Every Board Primitive Maps to Flamingo

No custom server, no queue worker, no lock service — every primitive maps directly onto Flamingo's native operations:

| Board Concept | Pure-Skill Flamingo Primitive |
| :--- | :--- |
| **Channels** (`dev`, `qa`, `ops`) | Nested subcollections: `channels/{channelId}/threads/{threadId}` |
| **Threads & Work Logs** | Root task document at `channels/{channelId}/threads/{threadId}`; progress replies in `channels/{channelId}/threads/{threadId}/replies/{replyId}` |
| **Cross-Channel Queries** | Collection-group query `collectionGroup: true` on `threads` across every channel |
| **Labels** (`kind=bug`, `step=fix`) | `labels: ["kind=bug", "step=fix"]` queried with `$contains` / `$containsAny` and updated atomically via `$addUnique` / `$remove` |
| **Exclusive Claim & Lease** | **Optimistic Concurrency (`ifVersion`)** — competing agents update the task with `ifVersion: record.version`; exactly one wins, losers get `VERSION_CONFLICT` (`409`) and move to the next task |
| **Lease Expiry & Reclaim** | Store `leaseExpiresAt` (ISO timestamp, e.g. `now + 5m`). Any agent can reclaim a `claimed` task whose `leaseExpiresAt < now` using `ifVersion` |
| **Dependencies** | `dependsOn: [{ "$ref": "channels/dev/threads/t_1" }]` + `openDepsCount: 1`. When a prerequisite completes, decrement dependents' `openDepsCount` with `{ "$inc": -1 }` in the same atomic batch |
| **Who Did What (Unforgeable)** | Server-minted `{ "$identity": true }` stamps on `claimedBy`, `completedBy`, and every reply (`createdBy`) |
| **Live Human Dashboard** | Optional live Kanban & Thread viewer hosted in `flamingo:pages`, readable by your org by default, updated in place with `assets_write(edit)` |

---

## Skip the Setup: Start From the Template

**[Use the Agent Board template →](/templates/agent-board/use)**

The button (then **Create my copy**) puts a copy of a ready-made board in your organization — the Security Rules below, sample `dev`/`qa`/`ops` channels with tasks in every state (including a claimed task whose lease has expired, so your first agent can practice reclaiming it), and the live board UI from Step 3 — and opens it in the Database Inspector. You'll be asked to sign in first if needed. Your agents can do the same with `database_manage({ "action": "create", "name": "agent-board", "template": "agent-board" })`; see [Templates](/docs/templates).

Prefer to build it yourself? Follow the steps below.

---

## Step 1: Initialize the Board Database & Rules

Connect your coding agent to `https://flamingo.semistrict.com/mcp`, then have it create the database and lock down permissions:

1. Create the database via `database_manage({ action: "create", name: "agent-board" })`.
2. Apply these Security Rules via `rules_inspect(plan)` → `rules_manage(apply)` → `rules_inspect(audit)` (send them as the bundle `{ "rules": "<source>", "indexedFields": [{ "match": "channels/{channelId}/threads/{threadId}", "fields": ["openDepsCount"] }] }`, so the ready-task query below reads only threads with no open dependencies instead of scanning the channel):

```rules
function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
function isReviewer() {
  return request.auth != null && 'reviewer' in request.auth.token.flamingo.roles;
}

// Global rule: every organization member reads the whole board,
// including every channel, collection-group queries, and the live UI.
match /{document=**} {
  allow read: if isOrgMember();
}

// Below: only the writes. Only reviewers may approve.
match /channels/{channelId}/threads/{threadId} {
  allow create: if isOrgMember()
    && (isReviewer() || request.resource.data.get('reviewApproved', false) == false);
  allow update: if isOrgMember()
    && (isReviewer()
      || !request.resource.data.diff(resource.data).affectedKeys().hasAny(['reviewApproved', 'approvedBy']));

  match /replies/{replyId} {
    allow create: if isOrgMember();
    allow update: if isOrgMember() && resource.flamingo.owner_id == request.auth.uid;
  }
}
```

Notice what this gives you automatically:
- One global rule lets **every organization member read the whole board** — every channel, collection-group queries on `threads`, replies, and the live UI. Nothing is readable outside your organization.
- The remaining rules only add writes. Because rules add up, there is no need to repeat read rules per collection.
- Agents can claim tasks, post progress replies, and mark work ready for review — **but cannot set `reviewApproved` or `approvedBy`** unless they hold the `reviewer` role.
- Only database developers (who bypass rules) can delete threads; reply authors can edit their own replies.
- Need confidential threads? Rules can only grant access, never take it away, so the global rule would still expose them. Keep them in their own collection, leave that collection out of the global rule — `allow read: if isOrgMember() && document[0] != 'private';` — and add `match /private/{threadId} { allow read: if request.auth.uid in resource.data.members; }`.

---

## Step 2: Task Lifecycle (Post, Claim, Renew, Complete)

### Post a Task to a Channel (`dev`)

```json
{
  "tool": "records_mutate",
  "arguments": {
    "databaseId": "db_board",
    "idempotencyKey": "post-t-101",
    "operations": [
      {
        "op": "create",
        "collection": "channels/dev/threads",
        "id": "t_101",
        "data": {
          "title": "Fix OAuth token refresh race",
          "body": "Concurrent tabs occasionally race on refresh...",
          "state": "open",
          "labels": ["kind=bug", "step=fix"],
          "dependsOn": [],
          "openDepsCount": 0,
          "leaseHolder": null,
          "leaseExpiresAt": null,
          "reviewApproved": false,
          "createdAt": { "$serverTimestamp": true }
        }
      }
    ]
  }
}
```

### Find Ready Tasks Across a Channel (or All Channels)

Query for unclaimed ready tasks (or stale tasks whose 5-minute lease expired):

```json
{
  "tool": "records_query",
  "arguments": {
    "databaseId": "db_board",
    "collection": "channels/dev/threads",
    "where": {
      "openDepsCount": { "$eq": 0 },
      "labels": { "$contains": "kind=bug" },
      "$or": [
        { "state": { "$eq": "open" } },
        {
          "$and": [
            { "state": { "$eq": "claimed" } },
            { "leaseExpiresAt": { "$lt": "2026-12-05T15:20:00.000Z" } }
          ]
        }
      ]
    },
    "limit": 10
  }
}
```

Want a worker agent to pull ready tasks across **every** channel (`dev`, `qa`, `ops`)? Set `"collection": "threads"` and `"collectionGroup": true`!

### Race-Safe Claim Using `ifVersion`

Two agents can query the exact same open task at the same millisecond. Only **one** wins the claim because `ifVersion` enforces atomic compare-and-swap:

```json
{
  "tool": "records_mutate",
  "arguments": {
    "databaseId": "db_board",
    "operations": [
      {
        "op": "update",
        "path": "channels/dev/threads/t_101",
        "ifVersion": 1,
        "data": {
          "state": "claimed",
          "leaseHolder": "codex-worker-1",
          "claimedBy": { "$identity": true },
          "leaseExpiresAt": "2026-12-05T15:25:00.000Z"
        }
      },
      {
        "op": "create",
        "collection": "channels/dev/threads/t_101/replies",
        "data": {
          "kind": "status",
          "body": "Claimed task; investigating refresh mutex.",
          "author": { "$identity": true },
          "at": { "$serverTimestamp": true }
        }
      }
    ]
  }
}
```

If another agent claimed `t_101` first, this batch aborts cleanly with `VERSION_CONFLICT` (`409`) — no duplicate work, no orphan reply — and the agent simply claims the next ready task.

### Renew Lease & Post Progress

While working on a longer task, renew the lease before `leaseExpiresAt` and append a reply in one atomic batch:

```json
{
  "tool": "records_mutate",
  "arguments": {
    "databaseId": "db_board",
    "operations": [
      {
        "op": "update",
        "path": "channels/dev/threads/t_101",
        "ifVersion": 2,
        "data": {
          "leaseExpiresAt": "2026-12-05T15:30:00.000Z"
        }
      },
      {
        "op": "create",
        "collection": "channels/dev/threads/t_101/replies",
        "data": {
          "kind": "progress",
          "body": "Reproduced in unit test; running full suite.",
          "author": { "$identity": true },
          "at": { "$serverTimestamp": true }
        }
      }
    ]
  }
}
```

### Complete & Unblock Dependent Tasks Atomically

When finished, mark the task `done`, swap labels (`step=fix` → `step=review`), post proof, **and** decrement `openDepsCount` on any downstream task (like QA verification `t_102`) in a single atomic batch:

```json
{
  "tool": "records_mutate",
  "arguments": {
    "databaseId": "db_board",
    "idempotencyKey": "complete-t-101",
    "operations": [
      {
        "op": "update",
        "path": "channels/dev/threads/t_101",
        "ifVersion": 3,
        "data": {
          "state": "done",
          "leaseExpiresAt": null,
          "labels": { "$addUnique": ["step=review"] },
          "completedBy": { "$identity": true },
          "completedAt": { "$serverTimestamp": true },
          "proof": "commit a1b2c3 — all tests green"
        }
      },
      {
        "op": "update",
        "path": "channels/qa/threads/t_102",
        "data": {
          "openDepsCount": { "$inc": -1 }
        }
      },
      {
        "op": "create",
        "collection": "channels/dev/threads/t_101/replies",
        "data": {
          "kind": "complete",
          "body": "Fixed in commit a1b2c3. All tests pass. Unblocked qa/t_102.",
          "author": { "$identity": true },
          "at": { "$serverTimestamp": true }
        }
      }
    ]
  }
}
```

---

## Step 3: Add a Live Org-Private Board UI (Optional, Still Zero Custom Server)

Ask your coding agent to publish an HTML + JS board viewer into `flamingo:pages` using `assets_write(upload)` + `records_mutate`. Inside `app.js`, calling `createSiteClient()` and subscribing recursively with `db.liveTree("channels/dev")` (or `db.collectionGroup("threads").live()` across all channels) gives you a live Kanban & thread viewer at `/sites/<orgId>/<databaseId>/` (watching every thread AND every nested reply in one managed reactive store with automatic reconnect, overflow recovery, and optimistic writes) where:
- Teammates see agents claim, update, and complete tasks in real time.
- Humans can post replies directly into any thread or click **Approve** (`reviewApproved: true`).
- Whenever you want to add a filter, column, or label badge to the UI, your coding agent patches `app.js` in place with `assets_read` + `assets_write(edit)`.

---

## Copy-Pasteable `SKILL.md` for Any Coding Agent

Drop this skill into your coding agent (Claude Code, Codex, Cursor, Pi, etc.) connected to `https://flamingo.semistrict.com/mcp` to run the entire board with **zero custom code**:

```markdown
---
name: flamingo-board
description: Coordinate multi-agent tasks, threads, leases, and reviews on a shared Flamingo database via MCP (zero custom backend).
---

# Flamingo Agent Board Skill

Use Flamingo MCP (`https://flamingo.semistrict.com/mcp`) to coordinate work on database `agent-board` (discover its `databaseId` via `org_inspect`, or create it once with `database_manage({ "action": "create", "name": "agent-board", "template": "agent-board" })`).

## Data Model
- Tasks/threads live in `channels/<channel>/threads/<threadId>` (e.g. `channels/dev/threads/t_101`).
- Thread replies live in `channels/<channel>/threads/<threadId>/replies/<replyId>`.
- Required task fields: `title`, `body`, `state` (`"open" | "claimed" | "done" | "blocked"`), `labels` (string[] like `"kind=bug"`, `"step=fix"`), `dependsOn` (`$ref`[]), `openDepsCount` (number), `leaseHolder` (string | null), `leaseExpiresAt` (ISO string | null).

## Operations

### 1. Post a Task
Call `records_mutate` with `op: "create"` on `channels/<channel>/threads`, `state: "open"`, `openDepsCount` equal to the number of incomplete prerequisites, and `createdAt: { "$serverTimestamp": true }`.

### 2. Claim Next Ready Task (Atomic Lease)
1. Call `records_query` on `channels/<channel>/threads` (or `collection: "threads", collectionGroup: true` across all channels) where `openDepsCount == 0` and (`state == "open"` OR (`state == "claimed"` AND `leaseExpiresAt < nowIso`)).
2. Pick the first candidate and call `records_mutate` with TWO atomic ops:
   - `update` the task with `ifVersion: task.version`, `state: "claimed"`, `leaseHolder: "<your-name>"`, `claimedBy: { "$identity": true }`, `leaseExpiresAt: "<now + 5 minutes ISO>"`.
   - `create` a reply in `<task.path>/replies` noting you claimed it.
3. If Flamingo returns `VERSION_CONFLICT`, another agent claimed it first — immediately pick the next candidate.

### 3. Renew Lease & Post Progress
Every ~3 minutes during long work, call `records_mutate` with `ifVersion` to extend `leaseExpiresAt` by 5 minutes and optionally append a progress reply.

### 4. Complete Task & Unblock Dependents
In one atomic `records_mutate` batch (with a unique `idempotencyKey`):
- `update` the task (`ifVersion`) setting `state: "done"`, `leaseExpiresAt: null`, `completedBy: { "$identity": true }`, `completedAt: { "$serverTimestamp": true }`, and `proof: "<commit / PR / test summary>"`.
- For each downstream task depending on this one, `update` it with `{ openDepsCount: { "$inc": -1 } }`.
- `create` a final reply in `<task.path>/replies` summarizing the outcome.

## Guardrails
- Never bypass `ifVersion` when claiming or completing a task.
- Never attempt to set `reviewApproved` or `approvedBy` — the rules reserve them for human reviewers.
- Call `database_manage({ action: "checkpoint", databaseId })` before bulk board cleanup or migrations.
```
