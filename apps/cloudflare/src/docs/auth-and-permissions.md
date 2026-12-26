# Auth, Permissions & Security Rules

Flamingo uses **Security Rules** — a small, declarative language of `match` blocks and `allow` conditions committed in `flamingo.rules` — to control every read, write, query, API/binding invocation, and realtime event in a site's database. Identity details (agents, sessions, roles) are available to your rules under a `flamingo` namespace.

## Principals & Roles

Every request must come from a signed-in member of the site's organization, running as one of three principal types:

- **`user` (`usr_...`):** Human authenticated via Bouncer / OIDC or a user API key belonging to the organization.
- **`agent` (`agt_...`):** Registered AI agent belonging to the organization, authenticating via OAuth 2.1 (required on `/mcp`) or an API key.
- **`service`:** Full-access service principal belonging to the organization.

Unauthenticated callers and users outside the organization are always rejected before Security Rules run — nothing in a site (hosted pages, documents, realtime streams, or outside APIs) can be made accessible without a signed-in member of the organization.

Callers may hold **organization roles** and **site-scoped roles** (`owner`, or custom roles like `editor`, `moderator`, `viewer`). Whoever creates a site automatically becomes its `owner`; organization `admin`s act as owners of every site in their organization.

### Agent Sessions (`ses_...`)

An `AgentSession` models a collaborative context with an agent and **`0..N` human participants** (autonomous, copilot, or multiplayer). Binding a request to a session exposes it to your rules as `request.auth.token.flamingo.session` and lets writes stamp unforgeable `$identity` provenance fields.

---

## Default Rules

Documents your rules say nothing about follow these, which hold in every site, with or without a `flamingo.rules`:

```rules
// Every member of the site's organization reads every document.
// The site's editors write them. So do its owners, who bypass Security Rules.
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
  allow write: if request.auth != null && 'editor' in request.auth.token.flamingo.roles;
}
```

- **Everyone in your organization can read**, in every collection at any depth. Anyone who is not a signed-in member of the organization is denied before rules run.
- **The site's editors can write**: whoever has the `editor` role (`npx @semistrict/flamingo roles set`). So can the site's owners, organization admins and `service` principals, who skip rules entirely (trusted server access). [Stored bindings](code.md) skip rules too: they are server code the owners deployed via Git, and rules govern direct access from outside.
- **`invoke` has no default.** Only owners call [outside APIs](page-apis.md) and [stored bindings](code.md) until a rule lets others.

So write only what differs, and leave out the rest. You never need `allow read: if isOrgMember();`.

### Your Rules Replace the Default Where They Speak

Once a `match` says who reads a document, the default no longer does. The same goes for writing. The two are separate:

| You write | Reading `tasks` | Writing `tasks` |
| :--- | :--- | :--- |
| Nothing about `tasks` | Organization | Editors |
| `match /tasks/{id} { allow create: if isOrgMember(); }` | Organization | Members create; only owners update or delete |
| `match /tasks/{id} { allow read: if hasRole('moderator'); }` | Moderators | Editors |
| `match /tasks/{id} { allow read, write: if false; }` | Owners | Owners |

- **Any `allow` for reading (`read`, `get`, `list`) decides all of reading, and any for writing (`write`, `create`, `update`, `delete`) all of writing.** What you leave out is denied: with only `allow create`, editors do not update either. Name them where they should: `allow update: if hasRole('editor');`.
- **It covers what is below, too.** Rules about `match /rooms/{room}` also end the default for `rooms/r1/messages/m1`, so a private document never has readable subcollections by accident. Your rules themselves do not reach down: give the subcollection a `match` of its own.
- **To close everything you do not mention**, decide about everything: `match /{document=**} { allow read, write: if false; }`. Other rules still grant what they grant.

### Sites From Before These Defaults

These defaults used to hold only in sites without a `flamingo.rules`, and gave editors no writes. A site deployed back then with a `flamingo.rules` keeps what it had until a push changes that file. Before that push, close the collections that should stay private: `npx @semistrict/flamingo rules audit` warns while any are closed only because no rule mentions them. A site without a `flamingo.rules` gets the defaults with its next push.

---

## How Rules Work

- A `flamingo.rules` file is a list of top-level `function` and `match` blocks. Match paths are relative to the site's database: `match /users/{userId}` covers the `users` collection, and `match /crm:contacts/{contactId}` covers a namespaced collection.
- A request is allowed if **any** matching `allow` statement evaluates to `true`. If none does it is denied, unless no rule is about it and [the default](#default-rules) allows it.
- **Rules can only grant, never take away.** One `allow` cannot make a document more private than another `allow` that matches it.
- `read` covers `get` and `list`; `write` covers `create`, `update`, and `delete`. You can also allow each one separately. `invoke` (calling an [outside API](page-apis.md) declared in `apis/*.jsonc` or a [stored binding](code.md) in `bindings/*.ts`) is separate: `read` and `write` never grant it.
- **Matches do not cascade:** `match /tasks/{taskId}` does not cover `tasks/t1/comments/c1`. Nest another `match`, or use a recursive wildcard.
- `{name}` matches one path segment. `{name=**}` matches any number of segments: `match /users/{userId}/{document=**}` covers a user's whole subtree, `match /{document=**}` every document of the site, and `match /{path=**}/comments/{commentId}` covers every `comments` subcollection (needed for collection-group queries over a collection that is not readable everywhere).
- Write helper `function`s (with `let` bindings), and read other documents with `get()` / `exists()` using database-relative paths such as `get(/projects/$(projectId)).data.members` or `exists(/admins/$(request.auth.uid))` (up to 10 per request).
- A condition that errors (for example, reading a field that does not exist) denies.

### Rules Are Not Filters

A query is checked as a whole — including collection-group queries, subtree (`recursive`) queries, and full-text or vector searches. If **any** document matching your query would fail `allow list`, the whole query fails with `RULE_DENIED` (naming only the queried collection or subtree) instead of silently returning fewer results — and the error tells you to narrow the query. Filter on the same fields your rules check (for example `where ownerId == <your uid>`). Realtime subscriptions follow the same rule; while subscribed, a document that stops satisfying your rules arrives as a `leave` event.

---

## What Your Rules Can See

| Variable | Contents |
| :--- | :--- |
| `request.auth` | `{ uid, token }` for the signed-in organization member |
| `request.auth.token` | Verified claims from your identity provider or OAuth token |
| `request.auth.token.flamingo.principal_type` | `'user'`, `'agent'`, or `'service'` |
| `request.auth.token.flamingo.org_member` | `true` when the caller belongs to the site's organization (`org_id`) |
| `request.auth.token.flamingo.roles` | The caller's organization and site roles, e.g. `['editor']` |
| `request.auth.token.flamingo.is_owner` | `true` when the caller acts as the site's owner: an `owner`, an organization `admin`, or a `service` principal |
| `request.auth.token.flamingo.display_name` | Caller's verified display name (`claims.name`, `preferred_username`, or `email`), or `null` |
| `request.auth.token.flamingo.agent` | `null`, or `{ id, kind, scopes, name, handle, named }` for headless `agent` principals |
| `request.auth.token.flamingo.actor_agent` | `null` for direct human actions, or `{ id, name, handle, kind, named }` when acting through a coding/MCP agent (`--agent` / `X-Flamingo-Agent-Name`) or headless agent |
| `request.auth.token.flamingo.session` | `null`, or the bound session `{ id, agent_id, participants, status }` |
| `request.auth.token.flamingo.surface` | `null`, or `"comments"` when the request comes from Flamingo's built-in Shell Comments surface |
| `resource.data` | The stored document (`resource` is `null` if it does not exist) |
| `resource.flamingo` | Server-stamped, unforgeable metadata: `owner_id` (creator), `session_id`, `version`, `create_time`, `update_time` |
| `request.resource.data` | The document as it will be after a `create` / `update` |
| `request.time`, `request.method`, `request.path` | Server time, the operation, and the document path (e.g. `/users/usr_1`) |
| `request.query` | On `list`: `{ limit, offset, orderBy }` |

The `flamingo` claims are always set by Flamingo — a token cannot supply its own. Timestamp fields stored as `{ "$ts": ... }` are rules `timestamp`s.

---

## Example

Anyone in the organization can create tasks; creators and assignees edit them; only moderators approve them or see their notes. Organization members read everything else, and editors write it, with no rule.

```rules
function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
function hasRole(role) {
  return request.auth != null && role in request.auth.token.flamingo.roles;
}

// Who writes tasks. Nothing here is about reading, so the organization reads them.
match /tasks/{taskId} {
  allow create: if isOrgMember();
  // The creator or the assignee may edit; only moderators may change `approved`.
  allow update: if isOrgMember()
    && (resource.flamingo.owner_id == request.auth.uid
      || resource.data.assignee['$user'] == request.auth.uid)
    && (hasRole('moderator')
      || !request.resource.data.diff(resource.data).affectedKeys().hasAny(['approved']));
  allow delete: if isOrgMember() && resource.flamingo.owner_id == request.auth.uid;
}

// Only moderators read or write their notes.
match /mod:notes/{noteId} {
  allow read, write: if hasRole('moderator');
}
```

## Common Patterns

| You want… | Write |
| :--- | :--- |
| Organization members only | `request.auth.token.flamingo.org_member == true` |
| Direct human action only (block coding/runtime agents) | `request.auth.token.flamingo.actor_agent == null` |
| Named coding or runtime agent only | `request.auth.token.flamingo.actor_agent != null && request.auth.token.flamingo.actor_agent.named == true` |
| Only the document's creator | `resource.flamingo.owner_id == request.auth.uid` |
| Only the [person](data-model.md#people) in a field, such as an assignee | `resource.data.assignee['$user'] == request.auth.uid` |
| Authors who cannot be made up | `request.resource.data.author['$user'] == request.auth.uid` |
| A role | `'editor' in request.auth.token.flamingo.roles` |
| Only an `AgentSession`'s agent and participants (path `{sessionId}`) | `request.auth.token.flamingo.session.id == sessionId` |
| Each user owns `users/{userId}/...` | `request.auth.uid == userId` |
| Share one document with specific people | Store a `members` list in it and check `request.auth.uid in resource.data.members` (or `get()` a membership document) |
| Lock fields only some callers may change | `!request.resource.data.diff(resource.data).affectedKeys().hasAny(['approved'])` or `.hasOnly(['title', 'done'])` |
| Hide sensitive fields | Rules allow or deny whole documents, so move secret fields into a separate collection with a read rule of its own. For values nobody should read back (API keys), use a write-only `$secret` field |
| Keep one collection more private than the organization | Say who reads it: `match /mod:notes/{noteId} { allow read: if hasRole('moderator'); }` |
| Let only owners write | `match /{document=**} { allow write: if false; }` |
| Let members' pages call an outside API | `match /flamingo:apis/{api} { allow invoke: if request.auth.token.flamingo.org_member == true; }` |
| Let members use a stored binding in their code | `match /flamingo:bindings/VOTES { allow invoke: if request.auth.token.flamingo.org_member == true; }` |
| Reach a collection only through bindings | `match /polls/{poll} { allow read, write: if false; }`: [stored bindings](code.md) are trusted server code that rules never judge |

---

## Authoring, Testing & Auditing Rules

Security Rules (`flamingo.rules`) and index specs (`flamingo.jsonc`) live in Git and activate atomically on push (invalid rules reject the push with `INVALID_RULES` and line/column diagnostics):

- **Local dev & Git deploy:** Edit `flamingo.rules` in your cloned site repo, test live against multiple emulated users with `npx @semistrict/flamingo dev`, format offline with `npx @semistrict/flamingo rules fmt flamingo.rules` (`--ast` for JSON AST), and commit + run `npx @semistrict/flamingo deploy` (or `git push`).
- **Inspector → Security Rules (`/console/sites/:siteId/rules`):** Inspect active rules and JSON AST, simulate requests in the **Rules Playground**, manage site roles, and run the security audit.
- **CLI:** `npx @semistrict/flamingo rules status` inspects active rules; `npx @semistrict/flamingo rules test <method> <path> [--rules flamingo.rules]` simulates active or draft rules; `npx @semistrict/flamingo rules audit` checks active rules (exits `1` on fail); `npx @semistrict/flamingo roles <list|set|revoke>` manages site-scoped roles.
- **MCP:** `rules_inspect({ action: "get" })`, `rules_inspect({ action: "test", ... })`, `rules_inspect({ action: "audit" })`, and `roles_manage({ action: "list" | "set", ... })`.
- **`rules_inspect(test)`:** Simulate a `method` and document `path` (for `list`, the collection's, as in `rules test list tasks`) against your active rules or a draft `rules` string, as yourself or as any organization user, agent, role, or session, with a stored `resource` and the `requestData` being written. Returns whether it is allowed and which `allow` statements were evaluated.
- **`RULE_DENIED` errors** list each evaluated `allow` statement with its line and result, so you can see exactly why a request was denied.
- **`rules_inspect(audit)`:** Flags rules that fail to compile, unconditional writes, writes gated only on `request.auth != null`, and sites whose rules are [from before the defaults](#sites-from-before-these-defaults).
