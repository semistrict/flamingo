# Backing an Agent for End Users

In this scenario, **you are the agent developer** (using a stock agent + skills, or a custom agent runtime), and **your end users** interact with your agent or web app — often completely unaware that Flamingo is powering the backend.

Flamingo handles multi-user data isolation, realtime sync, human-in-the-loop approvals, file uploads, and optional white-label UI hosting so you can focus on your agent's behavior and skills.

---

## How the Two Personas Interact

| Persona | What They See & Do |
| :--- | :--- |
| **Agent Developer (You)** | Creates a Flamingo database, writes its Security Rules, registers a scoped runtime agent (or connects a stock agent with skills), and optionally ships a white-label frontend. |
| **End User** | Signs into your app, chats with your agent or uses its live UI, uploads documents, approves agent actions, and collaborates with teammates — **never needing to open Flamingo Console or know Flamingo exists**. |

---

## 1. Isolate Each End User's Data Automatically

Model per-user data inside nested subcollections (`users/{userId}/...`) and protect each user's entire subtree with Security Rules. By default the whole organization reads every collection, so these rules first close everything, and then open to each user what is theirs:

```rules
function isUser(userId) {
  return request.auth != null && request.auth.uid == userId;
}
function isWorker() {
  return request.auth != null && 'agent_worker' in request.auth.token.flamingo.roles;
}
// Fields only the end user may set.
function workerSafe() {
  let before = resource == null ? {} : resource.data;
  return !request.resource.data.diff(before).affectedKeys().hasAny(['billingTier', 'approved', 'approvedBy']);
}
function inSession(sessionId) {
  let session = request.auth.token.flamingo.session;
  return request.auth != null && session != null && session.id == sessionId;
}

// What no rule below opens stays closed, collections you add later included.
match /{document=**} {
  allow read, write: if false;
}

// Each end user's private subtree; the runtime agent works in it but cannot approve or change billing.
match /users/{userId}/{document=**} {
  allow read, write: if isUser(userId);
  allow read: if isWorker();
  allow create, update: if isWorker() && workerSafe();
}

// Agent internals end users never see.
match /agentTraces/{userId}/runs/{runId} {
  allow read, write: if isWorker();
}

// Conversation rooms: only the session's agent and participants.
match /sessions/{sessionId}/{document=**} {
  allow read, create, update: if inSession(sessionId);
}
```

What these rules guarantee for your end users:
- **Zero cross-user leaks:** Alice (`usr_alice`) can only read and write under `users/usr_alice/...`. Bob (`usr_bob`) gets `RULE_DENIED` (`403`) on Alice's path even if he guesses a document ID.
- **Clean user experience:** Internal agent metadata (prompt traces, model costs) lives in `agentTraces/...`, which only your runtime agent can read, so end users never see debug internals.
- **Agent safety rails:** Even though your runtime agent holds the `agent_worker` role, the rules prevent it from self-approving actions (`approved`, `approvedBy`), modifying account fields (`billingTier`), or deleting user data.
- **Selective sharing:** To share a single note between users, keep it in a shared collection with a `members` list and allow `request.auth.uid in resource.data.members`.

---

## 2. Scope Every Conversation with an `AgentSession`

For multi-turn chat, copilot, or multiplayer workspaces, create an **`AgentSession`** (`ses_...`) that binds your agent to **`0..N` human end users**:

```ts
// 1. Your backend/agent creates a session for Alice's workspace
const session = await db.createSession({
  agentId: "agt_assistant",
  participants: ["usr_alice"],
  metadata: { workspace: "q4-planning" },
});

// 2. Bind requests to the session (sessionId / X-Flamingo-Session); the
//    `sessions/{sessionId}/{document=**}` rule above admits only its agent + participants

// 3. Invite Bob later -> Bob immediately gains LiveQuery access to the room
await db.addSessionParticipant(session.id, "usr_bob");
```

- Every message or artifact written inside the session automatically gets server-minted, unforgeable `createdBy` / `updatedBy` provenance, and can stamp explicit `{ "$identity": true }` fields (e.g. `approvedBy`) that cannot be forged or copied across records.
- Removing a participant (`removeSessionParticipant`) revokes their access: their next reads and writes are denied, and their open LiveQuery listeners stop receiving the room's changes.

---

## 3. Human-in-the-Loop Approvals Without Polling

Let your agent propose risky actions (sending emails, issuing refunds, deploying changes) while requiring explicit end-user approval:

1. **Agent proposes:** Writes a record to `users/usr_alice/approvals` with `{ action: "refund_charge", amount: 49, status: "pending" }` and `proposedBy: op.identity()`.
2. **End user sees it live:** The user's frontend subscribes via LiveQuery (`where: { status: { $eq: "pending" } }`) and displays a crisp Approve / Reject card the instant the agent writes it.
3. **End user approves:** Clicking **Approve** updates `{ status: "approved", approved: true, approvedBy: op.identity() }` (allowed for Alice, blocked for the agent by `workerSafe()`).
4. **Agent reacts immediately:** Your agent's LiveQuery subscription receives an `enter` event for `{ approved: { $eq: true } }`, verifies the `approvedBy` `$identity` stamp via `verifyIdentity()`, executes the action, and writes `{ status: "executed", executedAt: op.serverTimestamp() }`.

---

## 4. White-Label Live UI Hosting (Optional)

If you don't want to host a separate frontend for your end users, commit your app under `site/` and set **`hideChrome: true`** under `"site"` in `flamingo.jsonc`, then deploy with `npx @semistrict/flamingo deploy`:

```jsonc
// flamingo.jsonc
{
  "schemaVersion": 1,
  "name": "customer-portal",
  "rules": "flamingo.rules",
  "site": {
    "dir": "site",
    "spa": true,
    "hideChrome": true
  }
}
```

With `hideChrome: true`, Flamingo does **not** show its top bar — end users only see your product's UI, backed by `createSiteClient()`, realtime LiveQuery, and per-user Security Rules. Pages run sandboxed as the signed-in end user, so your rules (for example `request.auth.uid == userId`) govern everything the page does.

---

## 5. Least-Privilege Runtime Agent Setup

When deploying an agent for end users:

1. Register a dedicated runtime agent in **Settings → Agents** (`/console/settings/agents`) with only the scopes it needs (e.g. `data:read`, `data:write`, `sessions:write` — omit `site:manage` and `rules:write` so the agent can never weaken its own guardrails!).
2. Grant it a custom site role (like `agent_worker`) instead of `owner`, so your Security Rules apply to it strictly (owners bypass rules).
3. Run `rules_inspect(audit)` and `rules_inspect(test)` (simulating both an end user and the runtime agent) before launching.
