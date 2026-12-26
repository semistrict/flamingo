# Security Model

How Flamingo decides who can do what, from sign-in to the last byte stored. Every request comes from someone signed in to the database's organization. Security Rules judge what that caller does directly. Stored bindings are server code the database's owners installed, and they enforce access themselves.

## The Short Version

1. **Nobody outside the organization gets in.** An unauthenticated caller, or one signed in to another organization, is turned away before any rule runs. There is no public option: no rule can open a database to the public, and `if true` means everyone who can open the site.
2. **Direct access is judged by Security Rules.** Every get, list, query, write, live-query event and page request is checked, unless the caller is an owner, admin or service principal.
3. **Bindings are trusted server code.** `allow invoke` decides who may use a binding. Inside it, `this.env.DB` ignores rules, and the binding decides from `this.env.CALLER` what its caller may do.
4. **Agent code is a caller like a page.** `code_execute` gets what a page gets: `env.DB` as the caller, judged by Security Rules, and the bindings `allow invoke` admits. It has no network of its own.

## Two Ways to Reach Data

Callers reach a database's data either directly, through Security Rules, or through a binding, once `allow invoke` lets them use it. Past the trust boundary, rules no longer run.

```mermaid
flowchart TB
  direct["Signed-in callers<br/>pages, apps, agent code, MCP tools"]
  invoke{{"allow invoke"}}
  rules{{"Security Rules"}}
  binding["Binding instance<br/>trusted server code"]
  db[("Database")]
  direct -- "env.NAME" --> invoke
  direct -- "env.DB, records_*" --> rules
  invoke --> binding
  binding -- "this.env.DB: no rules" --> db
  rules --> db
```

- **Direct access** is anything a caller does with its own credential: MCP's `records_*` tools, `@semistrict/flamingo-client` queries and writes, `env.DB` in a page or in agent code, realtime subscriptions. Security Rules check each request ([Permissions & Security Rules](auth-and-permissions.md)).
- **Through a binding**, a caller calls a binding's methods (`env.TRACKER.issue("ENG-104").move("done")`). Rules decide only whether the caller may use the binding at all; what the binding then reads and writes is up to its code ([Code & Stored Bindings](code.md)).

## Who Is Asking

Each credential resolves to one identity: the principal (a `user`, an `agent` or a `service`), its organization roles and database roles, its token's scopes, and any agent session it acts in.

| Credential | Accepted on | Notes |
| :--- | :--- | :--- |
| Bouncer session | Console, hosted pages, `/rpc` | A sealed `__Host-bouncer_session` cookie. Pages never see it: the shell holds it, not the page. |
| App grant | Hosted pages shown [inside another app](hosted-sites.md#side-panels-pages-inside-another-app) | Given for what the app says about its signed-in user, for one organization, that app (by its web address) and 15 minutes. Only apps the deployment trusts are taken at their word, and only about organizations of their own. Good for what a page can do as that member, and nothing else: not the Console, MCP or the API. Held in memory by Flamingo's frame; neither the app nor the page sees it. |
| OAuth 2.1 token | `/mcp` (required), `/rpc`, WebSockets | Interactive agents sign in with PKCE; headless agents use client credentials, with exactly the scopes they were registered with ([MCP](mcp.md)). |
| API key | `/rpc`, HTTP | `flg_<orgId>_<keyId>_<secret>`. Rejected on `/mcp`. |

- **Scopes cap what a token can do at all**, whatever the rules say: `data:read`, `data:write`, `rules:read`, `rules:write`, `site:manage`, `assets:write`, and so on. A token without `data:write` writes nothing, even where rules allow it.
- **Roles come from two places.** Organization roles come from the member's record; database roles (`owner`, or your own, such as `editor`) are granted per database. Whoever creates a database becomes its `owner`, and organization admins act as owners of every database in their organization.
- **Agents are first-class.** Rules see a headless agent as `request.auth.token.flamingo.agent`, and a coding agent acting for a person as `actor_agent`, so they can treat an agent differently from the person behind it.

## Security Rules

One rules source per database, written as top-level `function` and `match` blocks with database-relative paths, and run by Flamingo's own interpreter (no `eval`). They only judge people who can open the site, so no rule has to check that. Where no rule says otherwise, all of them read and invoke, and the database's editors write.

- **Rules replace the default where they speak.** Once a rule says who reads a document, or one above it, only those people do, and the same goes for writing and for `invoke`. A request passes when any `allow` in any matching block is true; one rule can't take away what another grants.
- **Errors deny.** A condition that fails, such as reading a missing field, denies. Evaluation is bounded: 1,000 expressions, 10 document lookups, call depth 20.
- **Queries are checked whole.** If any matching document fails `allow list`, the query fails with `RULE_DENIED`. Results are never silently filtered.
- **Live queries re-check every event,** per subscriber. A document that stops passing arrives as `leave`.
- **`invoke` is its own method.** `read` and `write` neither grant nor close it. It gates [outside APIs](page-apis.md) (`apis/*.jsonc`, matched as `/flamingo:apis/{api}`) and stored bindings (`bindings/*.ts`, matched as `/flamingo:bindings/{name}`).
- **Who bypasses rules:** owners, organization admins, service principals, and bindings. Each still has to be a signed-in member of the organization.

Test rules before you rely on them: `rules_inspect({ action: "test" })` simulates any caller against any path, and `rules_inspect({ action: "audit" })` flags writes to every collection for everyone, and rules from before these defaults, whose unmentioned collections, outside APIs and bindings open with their next change.

## Bindings: Trusted, Like a Service Key

A binding is a TypeScript class committed in `bindings/*.ts`. Agent code, pages, and apps call its methods, and the objects those return, as live objects. Rules don't judge what a binding does; they judge who may use it.

- **Only site owners deploy bindings via Git.** Every push is versioned in Git and recorded in the audit log.
- **`allow invoke` decides who gets `env.NAME`.** By default that's everyone who can open the site.
- **`this.env.DB` runs with no rules,** but as the caller: the audit log and metering still name them.
- **A binding acts with its own scopes.** Using one needs only `data:read`, but the binding can write: a caller whose token can't write can still change data through a binding that does.
- **Callers reach only public methods,** and everything on the prototype of the objects a binding returns. They never reach its fields, `#private` members, methods starting with `_`, or `this.env`.
- **A binding's `fetch()` reaches only deployed outside APIs** (`apis/*.jsonc`), with Flamingo adding the credential. Anything else fails.

Lock a collection in rules, and bindings become the only way in, for every client:

```rules
// Nobody reads or writes polls directly. Everyone may use env.POLLS, which needs no rule.
match /polls/{poll} {
  allow read, write: if false;
}
```

> **Trust has a cost.** A binding that forgets to check `this.env.CALLER` exposes everything it touches to everyone `allow invoke` admits. Review bindings like server code, because they are server code.

## Where Code Runs

Flamingo runs code from agents, owners, and pages separately from the database.

| Code | Runs in | Can reach | Can't reach |
| :--- | :--- | :--- | :--- |
| Agent code (`code_execute`) | A fresh sandbox per run, with no outbound network, a CPU limit and a 60 s deadline | What a page reaches: its database as the caller (`env.DB`), and the bindings `allow invoke` admits | The network, writes to `flamingo:` collections, administration |
| Binding | A separate sandbox: one instance per run, or per page or client connection | `this.env.DB` (no rules), other bindings, installed APIs (at most 50 calls per run) | Any other network |
| Hosted page (Git-deployed `site/`) | An opaque-origin sandboxed frame, never `allow-same-origin` | Its own database as the viewer, through the shell; the bindings `allow invoke` admits; deployed APIs through `site.fetch()` | Cookies, the network, other sites, writes to `flamingo:` collections, administration |
See [Live Apps](hosted-sites.md) for the page sandbox in detail.

## What Only Flamingo Sets

Trust a caller could claim would be no trust at all. These values come from the server, and anything a caller sends in their place is dropped.

| Value | What it means |
| :--- | :--- |
| A binding's identity | Marks a request as a binding's, which bypasses rules. Only Flamingo's code runner sets it, when it starts a binding for a run or connection, and clears it everywhere else, including on agent code's own calls. A binding's live queries (`this.env.DB.watch`) travel over sockets only the code runner opens; the public realtime route strips the marker from anything a client sends. |
| `request.auth.token.flamingo` | The identity rules read: roles, organization membership, agent, session, binding. Flamingo writes it, and replaces any `flamingo` claim a token carries. |
| `resource.flamingo` | Each document's owner, session, version and timestamps, stamped by the server. |
| `createdBy`, `updatedBy`, `$identity` | Provenance stamps sealed with AES-256-GCM, signed with Ed25519, and bound to their document and field. A forged, edited or moved stamp fails with `IDENTITY_FORGERY`. |
| Agent session membership | A request joins an agent session only if the caller is that session's agent or one of its human participants. |

## Secrets and Storage

- **`$secret` fields are write-only.** Every read shows a marker. Nobody can read the value back, owners and agents included; Flamingo uses it only to call the API it belongs to. Agents ask an owner for a secret with a one-time link (`apis_manage({ action: "request_secret" })`) instead of handling it.
- **API credentials are tied to their hosts.** Changing an API's hosts or OAuth client means entering its secrets again, so an edit can't send existing credentials somewhere new. Flamingo never forwards the viewer's cookies and never passes back `Set-Cookie`.
- **Files are encrypted.** Each file has its own key. Downloads use short-lived signed URLs, issued only after a rules check ([Files](assets.md)).
- **Documents are stored in plain text.** Documents, indexes, logs, history and checkpoints are stored without application-level encryption.
- **Pages are never cached publicly.** Hosted pages are always served with private caching.

## Operator Access

The service's superadmin (Bouncer's superadmin, never an agent token) can list every organization and database, read their contents and logs, run maintenance SQL, and impersonate any user. Impersonation runs through Bouncer: it needs a fresh sign-in and explicit confirmation, lasts at most 60 minutes, carries an `act` claim naming the operator, and is recorded in Bouncer's audit trail, where the impersonated user can see it. See the [Privacy Policy](privacy.md).

## Checklist for Database Owners

- **Say who invokes what is not for everyone.** Without a rule, everyone who can open the site uses each binding and outside API, shared credentials included: `match /flamingo:apis/billing { allow invoke: if 'finance' in request.auth.token.flamingo.roles; }`.
- **Check `this.env.CALLER` in every binding method** that reads or changes something a caller shouldn't always reach.
- **Lock collections that should change only through bindings** with `allow read, write: if false;`.
- **Test as a member.** As an owner you bypass rules, including on your own pages: use the page shell's **View as member**, and `rules_inspect({ action: "test" })` with a simulated caller.
- **Put credentials in `$secret` fields,** and never paste them into prompts, page code or documents.
- **Know what is encrypted.** Files and secrets are; documents are not. Keep data that needs more than that out of documents.
