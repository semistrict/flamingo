# Auth, Agents, Agent Sessions & Security Rules

Flamingo delegates human authentication to external Identity Providers (OIDC/JWKS, e.g. Bouncer) while modeling **Agents**, **Agent Sessions (`0..N` human participants)**, and **Members** as first-class primitives. Authorization uses **Flamingo Security Rules**, with agent, session, and role identity exposed under a `flamingo` namespace.

## Identity & Principal Model

Every request resolves to a normalized `AuthContext`:

```ts
interface AuthContext {
  orgId: string;            // org workspace ID (`org_...`)
  principalType: 'user' | 'agent' | 'service';
  uid: string | null;          // usr_... (human) | agt_... (agent) | key_... (service)
  issuer: string | null;       // external OIDC issuer for human users
  member: {
    id: string;                // mem_<orgId>:<uid>
    roles: string[];           // from MemberDO merged with mapped OIDC role claims
    siteGrants: string[];      // ["*"] or specific site_... IDs
  } | null;
  dbRoles: string[];           // database-scoped roles (`owner`, custom)
  agent: {
    id: string;                // agt_...
    kind: 'coding' | 'runtime';
    scopes: string[];
  } | null;
  session: {
    id: string;                // ses_...
    agentId: string;           // agt_...
    participants: string[];    // 0..N human user IDs (usr_...)
    status: 'active' | 'paused' | 'closed';
  } | null;
  claims: Record<string, unknown>; // verified external JWT or OAuth 2.1 claims
  scopes: string[];
}
```

### 1. Delegated Human Users (`UserDO` + `MemberDO`)
- Each `OrgDO` configures one or more OIDC/JWKS providers (`{ issuer, jwksUri, audience, claimMap }`) — compatible with Bouncer or any standards-compliant OIDC issuer / custom JWTs.
- The Edge Worker verifies JWTs with `jose` (Web Crypto, JWKS cached with `kid` rotation) and maps `(issuer, sub)` to the global `UserDO` (`usr_...`), then fetches org roles/grants from `MemberDO`.
- Whoever creates a `Site` automatically receives the site-scoped `owner` role in `_db_roles` inside that `DatabaseDO`. Org `admin`s act as owners of every site in their organization.
- **Browser sign-in (Bouncer):** `@bouncer/client`'s web layer serves `GET /auth/login` (`return_to`, `organization_id`, `prompt=login`), `/auth/callback`, `GET|POST /auth/logout`, `GET /auth/session`, and `POST /auth/switch-org` (`organization_id`). The session lives in the `__Host-bouncer_session` cookie, sealed with keys derived from `BOUNCER_ORIGIN_SEED` (rotating the seed signs everyone out). Flamingo derives `usr_`/`org_` ids from it and provisions the `OrgDO`/`UserDO`/`MemberDO` on first sight, and again when the identity says something new: the `MemberDO` records what it was provisioned from, so an isolate that has not seen a member spends one read on it (`apps/cloudflare/src/sign-in/provision-member.ts`). Refresh tokens are single use, so only responses that carry the refreshed cookie refresh a session; API calls and `/rpc` read it as is. No page waits for a refresh while the session's claims (one hour) hold: hosted pages and the Console show at once, and the browser then renews a session older than five minutes through `GET /auth/session` (`apps/cloudflare/src/lib/session-refresh.ts`). `/auth/me` and the approvals that grant lasting access (device login, OAuth consent) still refresh a due session first. An organization's URL slug is looked up in its own `slug:<orgSlug>` object, and Bouncer's list, which decides, is checked after the response (`resolveOrgIdBySlug`). A failed sign-in lands on `return_to?bouncer_error=<code>`.
- **Device login (`flamingo login --device`):** RFC 8628 for a CLI whose user's browser is on another machine. Flamingo is the authorization server, and approving takes any signed-in session, so it does not depend on how the site signs people in.
  - `POST /oauth/device_authorization` (client `flamingo-cli`) opens a login under an 8-letter user code, held by a `UserDO` instance of its own (`dev:<userCode>`) because its organization is unknown until someone approves. The object erases itself when the login is redeemed, or after 15 minutes. The device code (`flgd_<userCode>_<secret>`) is stored hashed.
  - A person types the code on `/device` and approves (`POST /oauth/device/approve`), signed in to the browser or with an API key or OIDC ID token. Agents, OAuth access tokens, impersonated users and temporary workspaces cannot approve. The device gets the requested scopes the approver holds (`org:manage` only for org admins, never `*` or `connections:manage`).
  - The CLI polls `POST /oauth/token` and gets a one-hour `flgo_` access token and a refresh token (`flgr_<orgId>_<loginId>_<family><secret>`; the family half stays the same for the whole login, so an outdated token is told from an invented one), kept in the `OrgDO`'s `_device_logins`. Every refresh replaces the refresh token. The previous one works for 60 more seconds, for clients that lost the response; after that, using an old one ends the login. A login lasts at most 90 days. `POST /oauth/revoke` ends it earlier.
  - Errors use Flamingo's canonical envelope, not RFC 8628's body: the OAuth code (`authorization_pending`, `slow_down`, `expired_token`, `invalid_grant`) is in `details.oauthError`.
- **Without Bouncer (`SIGN_IN_PROVIDER=none`, or `BOUNCER_ORIGIN_SEED` and `OIDC_ISSUER` unset):** browser sign-in routes are not served and no browser has a session. People authenticate with API keys or an organization's own OIDC provider, and the CLI signs in with device login.
- **Pluggable OIDC sign-in (`SIGN_IN_PROVIDER=oidc`):** Flamingo runs against any standard OAuth 2.1 / OpenID Connect provider purely by environment variables (`OIDC_NAME`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, optional `OIDC_CLIENT_SECRET`, `OIDC_SCOPES`, `OIDC_ALLOWED_ORGS`, `OIDC_MCP_CLIENT_IDS`, `OIDC_CLI_CLIENT_ID`, `OIDC_MCP_SCOPES`, `OIDC_CLAIMS`, `OIDC_DEFAULT_ROLES`), with zero `BOUNCER_*` configuration.
  - **Browser sign-in:** `GET /auth/login` uses Authorization Code + S256 PKCE with sealed `state`/`nonce` cookies, verifies the ID token against the discovered JWKS, provisions `OrgDO`/`UserDO`/`MemberDO` (claiming a deterministic `slug:<orgSlug>` lookup so `/s/<org>/<app>` and subdomains work without Bouncer), and keeps a sealed session cookie under `SESSION_SECRET`. Failed sign-ins render a dedicated error page instead of redirecting back to `return_to?error=...`.
  - **`/mcp` & CLI:** `/.well-known/oauth-protected-resource[/mcp]` advertises `OIDC_ISSUER`, `OIDC_MCP_SCOPES`, and optional `flamingo_client_id` (`OIDC_CLI_CLIENT_ID`), which `flamingo login` uses instead of dynamic client registration. Bearer JWTs are verified against the discovered JWKS with `aud = <origin>/mcp`, client/org allowlists, and per-token-type claim mapping (`OIDC_CLAIMS.idToken` vs `OIDC_CLAIMS.accessToken`). Access tokens that omit `name` never overwrite the display name stored by browser sign-in.
  - **Device login revalidation:** approving `flamingo login --device` from an OIDC browser session seals the approver's upstream refresh token onto the device login. Every device-login refresh runs strictly one at a time per login in `OrgDO` and revalidates the upstream grant with the provider: losing access ends the device login immediately, while an unreachable provider fails the refresh (`503`) without ending the login.
  - **Console capabilities:** the Console reads the provider's display name, issuer, and capability flags (`manageOrgs`, `manageClients`, `temporaryAccounts`, `impersonation`) and hides Bouncer-only management panels automatically.
- **Temporary ("burner") workspaces for AI agents:** Flamingo opts into Bouncer's `temporary_accounts` policy (`temporaryAccounts: true`, `deviceReturnUris: ["<origin>/"]`, configurable via `BOUNCER_TEMPORARY_ACCOUNTS` and `BOUNCER_TEMPORARY_ACCOUNT_TTL_SEC`, default 60 minutes). An unauthenticated CLI or coding agent solves a Bouncer SHA-256 Proof-of-Work challenge (`npx @semistrict/flamingo login --temporary` or `createTemporaryAccount()` from `@bouncer/client/device`) and receives working OAuth 2.1 tokens for a temporary Bouncer organization plus a single-use **Claim URL**. While unclaimed, Flamingo marks the `OrgDO` as temporary (`plan: "temporary"`, capped at 10,000 ops, 50 MiB storage, 5 databases, and no Bouncer org/client management). When a human (new or existing Bouncer user) claims the workspace at the Claim URL, Bouncer adds them as `admin` of that **exact same `org_id`** and clears the `temporary` claim: Flamingo promotes the `OrgDO` in-place (lifting limits and syncing any renamed workspace title with zero data migration). Unclaimed temporary workspaces are verified against Bouncer (`GET /api/v1/orgs/:orgId`) after expiry and purged by `OrgDO.alarm()` only once Bouncer confirms 404.

### 2. First-Class Agents (`agt_...`)
- Registered inside `OrgDO` and assigned a `MemberDO` (`mem:<orgId>:<agt_id>`).
- Authenticate via OAuth 2.1 tokens (required on `/mcp`; also valid on `/rpc` and WebSockets) or prefix-routed API keys (`flg_<orgId>_<keyId>_<secret>`).
- Carry explicit roles, site grants, scopes (`site:manage`, `rules:read`, `rules:write`, `data:read`, `data:write`, `assets:write`, `billing:read`), and per-agent quota caps.

### 3. First-Class Agent Sessions (`ses_...`)
An `AgentSession` represents a stateful execution or collaboration context owned by a `DatabaseDO` (stored in `_sessions/<ses_id>`) with **zero or more human participants**:

| Mode | `participants` | Typical Use Case |
| :--- | :--- | :--- |
| **Autonomous** | `[]` (0 humans) | Background worker agent, cron researcher, eval runner |
| **Copilot** | `["usr_alice"]` (1 human) | Interactive coding or assistant session |
| **Multiplayer** | `["usr_alice", "usr_bob"]` (N humans) | Shared workspace where multiple humans & agents collaborate over LiveQuery |

- Requests may bind a session via `X-Flamingo-Session: ses_...`, Cap'n Web `site(siteId, { sessionId })`, or OAuth token `ses` claim.
- `DatabaseDO` verifies the caller is either the session's `agentId` or listed in `session.participants` before populating `auth.session`.
- Adding/removing human participants mutates `_sessions/<ses_id>` atomically and triggers LiveQuery re-evaluation for subscribed clients.
- **Unforgeable `$identity` Tokens & Provenance (`createdBy` / `updatedBy`):** Every record automatically receives server-minted, unforgeable `createdBy` (immutable) and `updatedBy` identity stamps. Within an active `AgentSession`, writers may also stamp arbitrary `$identity` fields via `{ "$identity": true }` (`op.identity()`). Each stamp is AES-256-GCM sealed (per-DB key, AAD bound to `orgId|databaseId|recordPath|fieldPath`) + Ed25519 signed (per-session keypair), refreshes live session `participants` on read, and rejects forged, modified, or transplanted tokens with `IDENTITY_FORGERY` (`403`).

---

### External agent threads

An external agent registers its current thread with `pnpm dlx @semistrict/flamingo session start`. The CLI passes a digest of the host variable and its value in `X-Flamingo-Thread` on MCP requests and realtime subscriptions. The database resolves it against the verified principal. Registration reuses the active session for that pair. Closing a session drops the association. Thread context grants no additional permissions.

Database operations use the active session for attribution and Security Rules. Work can live in any collection. The CLI's `pnpm dlx @semistrict/flamingo poll tasks` calls `records_watch` under the caller's normal permissions. Poll with a filter for pending work to recover outstanding records after a disconnect, or pass the previous `lastSeq` as `--after-seq` to follow changes within the change log retention window.

### Page viewing sessions

Each `view_open` in a registered thread creates a single-use link scoped to its database, opening route and agent session. Keep the link private. Opening it within five minutes with normal site access immediately connects that tab. The shell strips the fragment before framing the page and redeems it on the tab’s socket. The sharing indicator identifies the session and offers **Stop sharing**. Multiple tabs under one login remain independent. The optional view name selects among the current session’s shared tabs.

The database holds the binding on a dedicated hibernatable WebSocket. Reads and pointing actions go to that socket, and replies are correlated on it. The browser samples scroll position and document selection on demand. No selection or scroll history is written to records, presence broadcasts or the change log. The page bridge answers only the trusted shell. Closing the socket or ending the session ends access.

The tab’s page bridge builds an ARIA tree on demand for `view_snapshot` and holds the element references locally. A reference selects an element only within a connected view. The browser remembers the exact node for a `view_edit` operation, so updates need no selector. Navigation invalidates references and cancels the pending edit. A viewer can disable automatic scrolling. Text previews run entirely inside the sandbox and never publish a page or write database records.

### Page control

Control is a separate, opt-in grant at invitation creation. Database ownership and the additional `data:write` scope are checked both at creation and on every click or evaluation. Older links and ordinary shares never grant control. A control link opened by another principal stays pending until the viewer allows it in the trusted shell. Same-account links connect immediately. The Page control indicator and stop button are outside the sandbox.

The controlled tab uses the same socket and page bridge. A click dispatches a DOM event. JavaScript runs in the hosted page's opaque frame with the same powers as the page's own scripts, including access to inputs and operations available through the site client. Only bounded JSON values cross back. The shell and Worker never evaluate the expression. Stopping sharing prevents further requests but cannot cancel page code already running.

### Pages inside another app

A hosted page at `<its address>?flamingo_embed=1` may be framed by any app (`packages/protocol/src/embed.ts` is the contract). That document is the same for everyone and ignores cookies: a frame may be same-site with Flamingo (`d7.semistrict.com`), where the browser would send them, and a session must not reach a page an arbitrary app frames. Nobody signs in to Flamingo in it, ever. The app says who is looking, through a [trusted issuer](#trusted-issuers), and the shell (`src/browser/embed.ts`) goes by an **embed grant** made for that:

1. The app answers the frame's `ready` message; the frame takes the app's origin from that message's `event.origin`, never from a parameter.
2. The frame asks for an assertion about its viewer (`identity-request`), as a member of the organization that owns the page. Flamingo's document names that organization, from the page's address. An address with a slug names none: only organizations from Bouncer have slugs, so nobody could vouch for a member, and the answer is `no-access` without asking.
3. `POST /v1/embed/grant` (`{ organization, origin, assertion }`) checks the assertion, refuses one for another organization (`ORG_MISMATCH`), and returns `{ grant, expiresIn, uid }`: sealed by the Worker, bound to member, organization and origin, 15 minutes.
4. The frame keeps the grant in memory only, and asks for the next one 5 minutes before it ends, or at once when it is refused (`src/browser/embed/viewer.ts`). An open page goes on with it as it is: `EmbeddedSiteCapability.renew()` for its RPC connection and what the page holds from it, an `auth` frame for its live queries.

While the app or Flamingo can't say who is looking, an open page stays until its grant ends, and is then hidden (not unloaded) until there is one again.

The frame sends the grant with the origin it sees now (`X-Flamingo-Embed`, `root.embeddedSite()`, or a socket's `auth` frame). `resolveEmbedAuth` (`src/embed/grants.ts`) checks the seal, expiry, origin and organization, and reads the member's roles as they are now. Nothing but the hosted-site data plane and asset uploads accepts it. Grants are not stored, so there is nothing to revoke: access ends with the last one, at most 15 minutes after the app stops vouching, plus the 5 its last assertion may still be exchanged in. Page files load from addresses with a token of their own (12 hours, as in the normal shell), which reads that page's files and nothing else. The origin in the credential is only as good as the frame that reports it: it keeps one app's grant from working in another app's frame, and is no defense against whoever steals the grant from the browser itself.

## Trusted Issuers

An app can vouch for its own users, who then see and make Flamingo pages without an account here. `TRUSTED_ISSUERS` lists such apps by origin (comma-separated; https, or http on loopback for development). An issuer publishes Ed25519 keys at `<origin>/.well-known/jwks.json` (`kty: "OKP"`, `alg: "EdDSA"`, `kid`) and signs **assertions** (`src/trusted-issuers/`):

```json
{
  "iss": "https://d7.semistrict.com",
  "aud": "https://flamingo.semistrict.com/v1/embed",
  "sub": "gh:123",
  "name": "Ada L",
  "org": { "id": "gh_org_42", "name": "Acme", "role": "admin" },
  "iat": 1798000000, "nbf": 1798000000, "exp": 1798000300, "jti": "..."
}
```

- **Header:** `{ "alg": "EdDSA", "typ": "JWT", "kid": "..." }`. No other algorithm is accepted.
- **`iss`** is the listed origin exactly, without a trailing slash. Keys are only ever fetched for a listed issuer.
- **`aud`** is one string, the use it is made for: `<Flamingo's origin>/v1/embed` for a panel, `<Flamingo's origin>/oauth/token` for an agent. Each is refused in place of the other.
- **`org.role`** is `admin` or `member`. `name` and `org.name` are optional, and shown to colleagues. Never send an email address.
- **Time:** good for 5 minutes from `iat`, whatever `exp` says, with 60 seconds of tolerance between clocks. `jti` is not checked: an assertion can be used again in that time, for the same use.

**Ids** are derived from the issuer, so an issuer can only name organizations and users of its own, never one from Bouncer or from another issuer. Issuers compute the organization's id too, so this is part of the contract:

| | Formula | For the issuer `https://d7.semistrict.com` |
| :--- | :--- | :--- |
| Organization | `org_` + first 20 hex digits of SHA-256(`<iss>\|org\|<org.id>`) | `gh_org_42` → `org_720a7b4e152f8ed98f18` |
| User | `usr_` + first 24 hex digits of SHA-256(`<iss>\|<sub>`) | `gh:123` → `usr_881ff47b00f8dac05655c4fe` |

**Agents** exchange theirs for an access token (RFC 7523): `POST /oauth/token`, form-encoded, `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=...`. The answer is an opaque bearer token for `/mcp`, acting as the user, with the default MCP scopes (never `org:manage` or `connections:manage`), for 15 minutes and without a refresh token: the next assertion is one.

**Provisioning:** each exchange creates the organization, user and member if they are new, and otherwise follows changed names and roles. Of two assertions about one member the later `iat` counts, so an old one can't bring back a role that was taken away. Roles are read on every request, so a lowered one applies to grants and tokens given before. One person's assertions are taken 120 times a minute (`RATE_LIMITED`). Flamingo never hears of a member who left: they lose access when their last grant or token ends, and stay in the member list.

**What they can't do:** whatever takes a browser signed in to Flamingo: the Console, a page opened outside the app, connecting outside accounts, entering secrets. They can't approve access for a client either (`/oauth/authorize`, `/oauth/device/approve`): it would outlast their app's word for them. Commands that lead there fail with `FORBIDDEN_SCOPE` and say so (`requireFlamingoSignIn`). Bouncer is never asked about these organizations and people. They have no slug, so their addresses stay `/sites/<orgId>/<databaseId>/`.

**Locally:** `TRUSTED_ISSUERS=http://localhost:8790 pnpm dev:cf` serves Flamingo on `http://localhost:8787`, trusting an issuer on port 8790. `pnpm embed:demo` starts Flamingo with an issuer and an app of its own (`tests/e2e/README.md`).

## Authorization Model (Security Rules)

Every site stores one active rules source deployed via Git (`flamingo.rules`: top-level `function` and `match` blocks). `DatabaseDO` evaluates it synchronously on every get, list, create, update, delete, query, API/binding invocation, and LiveQuery push via the in-house lexer, parser, and tree-walking interpreter in `packages/core/src/rules/` (**zero `eval`/`new Function`, zero third-party expression runtime**). Author rules in `flamingo.rules`, test with `flamingo dev` / `rules_inspect({ action: "test" })`, and deploy via `flamingo deploy` / `git push`.

### Language & Semantics

- **Structure:** top-level `function` declarations and `match` blocks; nothing else. There is no header or wrapper: match paths are database-relative (`match /users/{userId}`).
- **OR semantics:** a request is allowed when **any** `allow` statement in **any** matching `match` block evaluates to `true`. If none does it is denied, unless the rules do not decide about it and the [default rules](#default-rules) allow it.
- **No cascading:** `match /users/{userId}` does not cover `users/u1/notes/n1`; nest a `match` or use a recursive wildcard. A top-level `match /{document=**}` covers every document.
- **Namespaced collections:** a collection segment may be `namespace:name` (`match /crm:contacts/{contactId}`, `get(/crm:owners/$(request.auth.uid))`). Reserved `flamingo:` paths cover `flamingo:comments/{commentId}`, `flamingo:apis/{api}`, and `flamingo:bindings/{name}`.
- **Wildcards:** `{name}` binds one segment. `{name=**}` binds zero or more segments as a `path`, may appear mid-path (`match /{path=**}/comments/{id}` for collection-group queries), at most one per `match`.
- **Methods:** `read` = `get` + `list`; `write` = `create` + `update` + `delete`.
- **Functions** with `let` bindings; `get()`, `exists()`, `getAfter()`, `existsAfter()` take database-relative document paths — `get(/rooms/$(roomId)).data.members`, `exists(/admins/$(request.auth.uid))` — at most 10 distinct documents per request (a query's documents share one budget; reading the same document again is free). A non-document path (odd segment count) is an evaluation error: `'/admins' is not a document path (/collection/docId/...)`.
- **Limits:** 1000 evaluated expressions, function call depth 20, rules source 256 KiB (a JSON AST counts as its printed source), 1000 ways to match one path (nested `{name=**}` wildcards); past a limit the request is denied.
- **Errors deny**, except that `||`/`&&` absorb errors (`error || true` is `true`, `error && false` is `false`).
- **Standard library:** strings (`size`, `matches`, `lower`, `upper`, `trim`, `split`, `replace`, indexing/ranges), lists (`size`, `hasAll`, `hasAny`, `hasOnly`, `join`, `toSet`, `concat`, `removeAll`, `in`, `+`), maps (`keys`, `values`, `size`, `get(key|path, default)`, `diff()` → `affectedKeys`/`addedKeys`/`removedKeys`/`changedKeys`/`unchangedKeys`), sets, `int` vs `float`, `is` type checks, timestamps/durations (`request.time`, `timestamp.date`, `timestamp.value`, `duration.value(n, 'd')`, `duration.time`), `math.*`, `int()`/`float()`/`string()`/`path()`/`debug()`, and path literals with `$(expr)`. `matches` (whole-string), `split` and `replace` (all matches; `$&`, `$1`… in the replacement) use linear-time regular expressions: literals, `.`, classes (`[a-z]`, `[^…]`, `\d \w \s` and negations), `^ $ \A \z \b \B`, groups `( )` / `(?: )`, `|`, and greedy or lazy `* + ? {n,m}`; no backreferences, lookaround or flags. Patterns are at most 1024 characters with repeat counts up to 1000, and comparing `NaN` is an error.

### Rules Are Not Filters

A query (`records_query`, `query()`, collection-group and recursive subtree queries, full-text `search` and `vector` queries, LiveQuery subscribe including `subscribeTree` and `afterSeq` replays) is **statically proven** from the caller's `request.auth`, `request.query` (`limit`, `orderBy`), and exact equality constraints in `where` (`field: value`, `$eq`, bounded `$in`, dotted paths, `$and`/`$or`, and system fields such as `ownerId`, `sessionId`, and `id`) **before** inspecting stored documents. Any field not pinned by an exact equality constraint (including range, prefix, or array operators such as `$gt`, `$startsWith`, `$contains`, as well as full-text `search` and `vector` candidates) is unknown during static proving, so an `allow list` rule referencing it denies unless another `||` branch holds unconditionally (for example, `resource.data.public == true || request.query.limit <= 10` with `limit: 5`). Because static proving runs regardless of how many documents exist or match, query authorization never leaks the existence or field values of hidden documents (zero allow/deny oracle). After the static proof passes, every matched document is also verified against `allow list` as defense-in-depth; any failure returns `RULE_DENIED` whose `details.path` names only the queried collection, collection-group id, or subtree prefix, never the denied document, and whose evaluations omit `error` text, with a hint to constrain the query (e.g. `where('ownerId', '==', uid)`). Collection-group and subtree queries must satisfy `allow list` across every overlapping rule path in the queried span. LiveQuery event delivery re-checks `allow list` per subscriber, so a document that stops satisfying the rules produces a `leave` event. `leave` and `delete` carry the last image the listener could read in `record`; `previous` is sent only on `update`.

### Flamingo Variables

| Variable | Value |
| :--- | :--- |
| `request.auth` | `{ uid, token }` for the signed-in organization member |
| `request.auth.token` | Verified IdP / OAuth 2.1 claims, plus `flamingo` (server-controlled; a caller-supplied `flamingo` claim is always overridden) |
| `request.auth.token.flamingo` | `{ principal_type: 'user' \| 'agent' \| 'service', org_id, org_member: bool, roles: [effective org + database roles], is_owner: bool, display_name: string \| null, surface: string \| null, binding: string \| null, agent: null \| { id, kind, scopes, name, handle, named }, actor_agent: null \| { id, name, handle, kind, named }, session: null \| { id, agent_id, participants, status } }` |
| `resource` | Stored document: `{ data, id, __name__ (database-relative path, e.g. /users/usr_1), flamingo: { owner_id, session_id, version, create_time, update_time } }`. `flamingo.*` is server-stamped and unforgeable |
| `request.resource` | Same shape, for the document **after** a create/update |
| `request.method` / `request.path` / `request.time` | `get`/`list`/`create`/`update`/`delete`, the database-relative document path (e.g. `/users/usr_1`), server time |
| `request.query` | On `list`: `{ limit, offset, orderBy }` |

`{ "$ts": ... }` values in document data appear as rules `timestamp`s.

### Privileged Bypass

Callers holding `owner` (site `_db_roles`) or `admin` (org `MemberDO`) and service principals **bypass rules** (trusted server access). Whoever creates a site is its owner, so the creator can always read, write, and deploy via Git.

### Default Rules

Access is decided in two steps. First, who can open the site at all: signed-in members of its organization, and guests with a grant to it. `isAuthenticatedOrgMember` and the grant checks (`assertDatabaseGrant`, `assertGuestGrant`) turn everyone else away before any rule is evaluated, and no rule can let them in: there is no public access. Then Security Rules narrow what those people do. So `if true` means everyone who can open the site, and a rule never has to check `request.auth != null` or `org_member`.

`DEFAULT_RULES_SOURCE` (`packages/core/src/rules/defaults.ts`) holds where a site's rules say nothing, and so everywhere in a site without `flamingo.rules`:

```rules
// Everyone who can open the site reads every document, and uses its outside APIs and bindings.
// The site's editors write. So do its owners, who bypass Security Rules.
match /{document=**} {
  allow read, invoke: if true;
  allow write: if 'editor' in request.auth.token.flamingo.roles;
}
```

- **Rules replace the default where they decide.** An `allow` for reading (`get`, `list`) in a `match` that covers a document, or a document above it, ends the read default there; one for writing (`create`, `update`, `delete`) ends the write default, and one for `invoke` the invoke default. The three are independent, and what a site's rules leave out of one they decide is denied: `allow create` alone leaves updates and deletes to the owners.
- **Deciding reaches down, granting does not.** Rules about `/rooms/{room}` close `rooms/r1/messages/m1` until a `match` of its own opens it, so a private document has no public subcollections. A site closes all it does not mention with `match /{document=**} { allow read, write: if false; }`.
- **Queries over several collections** (collection groups, subtrees) are proven for each path they may reach, those that follow the default included. One closed path in the span refuses the query, even if nothing is stored there: with `match /keys/{id} { allow read: if false; }`, the collection group `threads` needs `match /{path=**}/threads/{t} { allow read: if ...; }`.
- **`invoke` is apart from reading and writing.** Whoever can open the site uses its outside APIs (`apis/*.jsonc`) and stored bindings (`bindings/*.ts`), shared credentials included, unless a rule says who may: `match /flamingo:apis/{api} { allow invoke: if ...; }`, `match /flamingo:bindings/<NAME> { allow invoke: if ...; }`. `read`/`write` neither grant nor close it. The built-in rules for `flamingo:comments` have no defaults. Owners bypass as usual.
- Hosted sites act as their signed-in org-member viewer: unauthenticated visitors are redirected to `/auth/login`, and users signed in to another organization are denied. Hosted pages are always served with private caching. The files of a page (its HTML, scripts and images) are served to whoever has the sealed address of its frame, without asking who they are ([architecture.md](architecture.md#site-builds)); everything else, data included, goes through the shell as the viewer.
- An evaluation that comes from the default has `default: true` in `details.evaluations`, and no line.

**Rules from before the defaults.** The default used to hold only in sites without `flamingo.rules`, and gave editors no writes, so older rules leave closed what they do not mention and may rely on it. The default for `invoke` came later still: before it, only owners used an outside API or a binding without a rule. A stored bundle says which defaults it has (`defaults`, and `invokeDefault` for `invoke`); one without a field was stored before that default and loads as `false`. It stays so when a push stores the same rules again, and ends when a push changes them. Until then the audit warns of what would open: `rules.before_defaults`, unless a rule decides who reads everything, and `rules.before_invoke_default` for each API and binding that no rule is about. A site without `flamingo.rules` has an old default stored as its rules, which its next push changes.

### Writing Rules: Only What Differs

Most sites need rules for what people and agents who are not editors may write, and for what not everyone may read:

```rules
function hasRole(role) {
  return role in request.auth.token.flamingo.roles;
}

// CRM: editors and listed account owners maintain contacts. No rule is about reading, so everyone reads them.
match /crm:contacts/{contactId} {
  allow write: if hasRole('editor') || exists(/crm:owners/$(request.auth.uid));

  // Everyone may add notes; authors edit their own.
  match /crm:notes/{noteId} {
    allow create: if true;
    allow update, delete: if resource.flamingo.owner_id == request.auth.uid;
  }
}

// Only moderators read or write their notes.
match /mod:notes/{noteId} {
  allow read, write: if hasRole('moderator');
}
```

Rules only grant: no `allow` takes away what another `allow` grants. A `match /{document=**}` that grants reads to everyone can therefore not be narrowed by a collection's own rules. Leave it out: the default already does this, and gives way.

### Private by User, Session, or Member List

Collections whose rules say who reads them are private to those people:

```rules
function hasRole(role) {
  return role in request.auth.token.flamingo.roles;
}
// Caller is the agent or a human participant of AgentSession `sessionId`.
function inSession(sessionId) {
  let session = request.auth.token.flamingo.session;
  return session != null && session.id == sessionId;
}

// Private per-user documents.
match /users/{userId}/notes/{noteId} {
  allow read, write: if request.auth.uid == userId;
}

// Session-scoped tasks: participants work on them, only moderators may set `approved`.
match /sessions/{sessionId}/tasks/{taskId} {
  allow read, create: if inSession(sessionId);
  allow update: if (inSession(sessionId)
      || resource.flamingo.owner_id == request.auth.uid
      || resource.data.assignee['$user'] == request.auth.uid)
    && (hasRole('moderator')
      || !request.resource.data.diff(resource.data).affectedKeys().hasAny(['approved']));
  allow delete: if resource.flamingo.owner_id == request.auth.uid;
}

// Shared projects: membership lives in the document itself.
match /projects/{projectId} {
  allow read: if request.auth.uid in resource.data.members;
  allow create: if request.auth.uid in request.resource.data.members;
  allow update, delete: if resource.data.ownerId == request.auth.uid;

  // Subcollections do not inherit: look the parent up with get().
  match /files/{fileId} {
    allow read, write: if request.auth.uid in get(/projects/$(projectId)).data.members;
  }
}

// Collection-group queries over every `comments` subcollection.
match /{path=**}/comments/{commentId} {
  allow read: if true;
}

// Admins are listed in their own collection.
match /audit/{entryId} {
  allow read: if exists(/admins/$(request.auth.uid));
}
```

### Common Patterns

| Need | Rules expression |
| :--- | :--- |
| Everyone who can open the site | `true` |
| Record creator | `resource.flamingo.owner_id == request.auth.uid` |
| Person in a field (`$user`) | `resource.data.assignee['$user'] == request.auth.uid` |
| Role | `'editor' in request.auth.token.flamingo.roles` |
| AgentSession from path `{sessionId}` | `request.auth.token.flamingo.session.id == sessionId` |
| Caller's own subtree `{userId}` | `request.auth.uid == userId` |
| Per-document access list | Store `members`/`ownerId` in the document and check `request.auth.uid in resource.data.members`, or `get()` a membership document |
| Write-protected fields | `!request.resource.data.diff(resource.data).affectedKeys().hasAny(['approved'])` or `.hasOnly(['title', 'done'])` |
| Hidden (read-protected) fields | Move them to a separate document or subcollection with stricter rules — rules allow or deny whole documents and cannot hide individual fields |

### Rules Bundle, JSON AST & Indexes

- A rules bundle is `{ rules, indexes, indexedFields, fullTextFields, vectorFields }`. `rules` is the source text **or** its JSON AST (`RulesetAst` = `{ functions, matches }`, schema in `packages/protocol/src/rules-ast.ts`). A JSON AST is printed to canonical source and stored as text; comments survive only when you submit text.
- `indexedFields` opts fields into equality indexes (nothing is indexed otherwise): `[{ "match": "tasks/{taskId}", "fields": ["status"] }]`; see [data-model.md](data-model.md).
- `fullTextFields` opts string fields into full-text search (see [data-model.md](data-model.md)).
- `rules_inspect({ action: "get" })` returns `{ version, rules: <source>, ast: <JSON AST>, indexes, indexedFields, fullTextFields, vectorFields }`.
- Invalid `flamingo.rules` or index specs in `flamingo.jsonc` reject the Git push (`INVALID_RULES`, `details.diagnostics`) before activation.
- CLI: `npx @semistrict/flamingo rules fmt flamingo.rules [--ast]` (offline), `npx @semistrict/flamingo rules status`, `npx @semistrict/flamingo rules test <method> <path> [--rules flamingo.rules]`, `npx @semistrict/flamingo rules audit`, and `npx @semistrict/flamingo deploy` (or `git push`) to deploy rules and indexes atomically.

---

## Superadmins

Flamingo's Bouncer policy (organizations, roles) is sealed to Bouncer inside `/.well-known/bouncer.json`, so only Bouncer can read it. Flamingo publishes no admin email list (`admins: []`), so Bouncer sets `app_role: "admin"` exclusively for Bouncer's own superadmins, whatever organization the token is for. Flamingo treats those users as **superadmins** (agent tokens never are). `/auth/me` reports `user.superadmin`.

The superadmin API works across every organization. It accepts a Bouncer browser session, or `Authorization: Bearer <token>` with a Bouncer user **ID token** (audience `<origin>`) or access token (resource `<origin>/mcp`). CLIs and agents get such a token through device login under Flamingo's own client ID: `client_id = https://flamingo.semistrict.com` (Flamingo's policy allows native clients), for example with `@bouncer/client`:

```ts
const cli = new BouncerClient({ origin: "https://flamingo.semistrict.com" });
const device = await cli.startDeviceLogin();
console.log(`Visit ${device.verification_uri} and enter ${device.user_code}`);
const { idToken } = await cli.pollDeviceLogin({ deviceCode: device.device_code, intervalSec: device.interval });
```

| Route | Purpose |
| :--- | :--- |
| `GET /v1/superadmin/me` | `{ superadmin: true, userId }` (403 otherwise) |
| `GET /v1/superadmin/bouncer/orgs` | List every Bouncer organization in Flamingo (including `domains` and `auto_join_domains`) |
| `POST /v1/superadmin/bouncer/orgs` | Create a Bouncer organization (`{ name, slug?, domains?, auto_join_domains? }`) |
| `PATCH /v1/superadmin/bouncer/orgs/:orgId` | Update any Bouncer organization (`{ name?, slug?, domains?, auto_join_domains? }`) |
| `GET /v1/superadmin/bouncer/orgs/:orgId/members` | List members of any Bouncer organization (pairwise `user_sub` + Flamingo `displayName`) |
| `GET /auth/impersonate` / `POST /auth/impersonate/stop` | Bouncer-native admin impersonation (`impersonation_supported: true` in `bouncer.json`): re-authenticates & confirms at Bouncer, issues RFC 8693 `act` tokens, and stops/revokes via `/auth/impersonate/stop` |
| `GET /v1/superadmin/sites` | Sites across all organizations |
| `GET /v1/superadmin/orgs/:orgId/sites` | Sites of any organization |
| `POST /v1/superadmin/orgs/:orgId/sites/:siteId/sql` | `{ statements: [{ sql, params? }] }` run in one transaction against that `DatabaseDO`'s SQLite; returns each statement's rows. For manual maintenance. |

## Agent Verification Tools (No Silent Failures)

Unlike Postgres RLS (which silently returns `[]` on denied access), Flamingo gives explicit diagnostics:

- **`RULE_DENIED` (`403`):** `details: { path, method, evaluations }` — each evaluation is `{ match, methods, line, column, result, error? }` with a database-relative `match` such as `/sessions/{sessionId}/tasks/{taskId}`. Message, e.g. `Operation 'get' on 'things/t1' denied by rules: no 'allow get' condition evaluated to true.`
- **`rules_inspect({ action: "test" })` (RPC, MCP & Inspector Rules Playground; owners only, since it reads real documents for any simulated caller):** `{ method, path, rules?, auth?, resource?, requestData? }` → `{ allowed, bypass: 'owner' | null, evaluations, diagnostics }`. `rules` tests a draft source instead of the active rules. `{ principalType, uid, roles, claims, session }` simulates a signed-in org member; omitted means the caller. `resource: { data, ownerId?, sessionId? } | null` is the stored document.
- **`rules_inspect({ action: "audit" })` (RPC, Inspector & MCP):** Audit of the rules source. Fails on compile errors; warns on `match /{document=**}` with writes for everyone, which opens collections added later too, and on rules from before a [default](#default-rules). Each check carries its `line`.
