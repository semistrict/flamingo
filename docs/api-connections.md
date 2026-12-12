# Sharing outside APIs across databases

The [page API guide](../apps/cloudflare/src/docs/page-apis.md) documents the shipped path. See [Workspace calendar](../examples/workspace-calendar/README.md) for OAuth and [charts](../examples/charts/README.md) for a credential-free project.

## Implementation boundary

The current release supports named human maintainers, a single header or query credential, Google and GitHub OAuth registrations, one account per member per registration, and per-installation grants. Grants pin the full declaration and a server-assigned generation. A write to that declaration requires a new grant. A database rollback clears grants before restoring. Existing database-local declarations continue to work separately. Migrate by re-registering credentials and reconnecting viewers.

The remaining design below includes future options. Organization-wide grants, shared provider accounts, automatic member departure handling, provider-side revocation, agent delegation and automatic migration are deferred. Administrators can suspend access. Remove departing maintainers while another maintainer still has access. Revoke superseded credentials with the provider.

## What is shared?

Suppose a sales dashboard and a support tool both need the same provider. Register the OAuth application once. If Alice connects her account to the dashboard, opening the support tool should still show a request for Alice's approval. If the provider needs no additional scopes, she can approve inside Flamingo without repeating the provider's sign-in. The support tool cannot borrow her authorization just because the same person owns both databases.

| Resource | Controlled by | What a database gets |
| --- | --- | --- |
| Public API, e.g. USGS | Anyone can use the published endpoint. A maintainer can publish a reusable description. | An explicit outbound route, with no credential or connection to create. |
| Service key | One or more named maintainers | A revocable grant to use specific operations with that key. |
| OAuth application | A designated maintainer, often an org admin | Permission to offer sign-in through that application. No provider account access yet. |
| Personal OAuth account | The user who authorized it | Consent scoped to this database, account and operations, effective only while acting as that user. |
| Shared OAuth account | The account holder who explicitly shares it | A separate grant like a service key, with an audience and permitted operations. Never the default for a personal sign-in. |

The organization provides discovery, storage and administrative suspension. The creator of a database has no automatic claim on any of these credentials. An org can require approval before publishing a connection or allowing public endpoints. Keep the database's ability to make outbound requests separate from whether a provider requires authentication.

## Grants and local rules

1. A maintainer publishes the allowed destinations and operations. Secret-bearing connections start private. A grant can target a specific database or, by explicit choice, all databases in the org. Show the maintainer that a database grant delegates use to its owners, who control page code and rules. For sensitive connections, also cap the audience independently of database roles.
2. A database owner binds the grant to a local name and can narrow it further. A project declares the required operations. Sync can show a missing grant and request access, but cannot grant itself access. A public route needs no grant from a credential owner.
3. On every call, intersect the provider policy, current grant, local binding, database Security Rules and caller's consent. An owner bypass of local rules never bypasses the provider policy, grant or consent. Keep charging the calling database. For a public API, the endpoint can be available to every viewer while the page itself still requires sign-in.
4. Use the actual authenticated actor for personal accounts. An agent, a session participant, a simulated viewer or a binding cannot assume a person's account. An explicit delegation would need its own audience, expiry, operations and revocation. Show which account will be used before the first request.

Local applications should receive a bound capability. A name resolves within an authorized directory. It never proves authority. For example, a proposed management flow could look like this:

```ts
const app = await org.connections.open("analytics");
const grant = await app.grantTo(dashboard, { operations: ["reports.read"] });
const reports = await dashboard.apis.bind("reports", grant);
await reports.disconnect(); // Detach only this local binding.
```

The page receives only the permitted operations on a bound API. Keep `site.fetch(url)` for unambiguous destinations. Two accounts for the same host require explicit selection through the named binding. Never silently pick one or fall back to a more privileged account. A named operation can constrain a path, query fields and request body when a method and path prefix alone are too broad.

## Lifetime and storage

- **OrgDO** holds connection metadata, encrypted client and service credentials, ownership, grant policy and revisions. **MemberDO** holds a user's encrypted account tokens, provider identity and consent per binding. Keep these isolated per org, including when the same person belongs to several orgs. **DatabaseDO** holds local declarations, rules, usage and opaque references. A database backup contains no shared authority.
- Keep the existing network-less page sandbox. The trusted request broker validates the destination and authorization and adds credentials only to the outbound request. No page, agent, binding or management response gets raw credentials. Redact sensitive headers, query values and tokens from logs. Record the real actor, account owner, binding, operation and decision.
- Show the user the consuming database, account, requested operations and additional scopes. Store consent against the grant and binding generations. Expanding access requires new consent. An OAuth callback must still match the original user, app, binding and policy revisions. Reject stale callbacks. Serialize refresh per account and discard a refresh result if that account changed or was revoked during the exchange.
- **Disconnect here** removes one consent. **Disconnect account** removes all of that user's consents for the account and revokes the provider token where supported. **Revoke grant** blocks one consumer. **Suspend app** blocks all consumers. Only the credential owner can replace its value. An administrator may suspend access or arrange an audited handover without ever reading the secret.
- A rotation that preserves the provider, client identity and destinations can keep grants. A change of provider, client identity or credential destination requires a fresh trust decision. Removing a member suspends their personal access and any credentials they solely control pending transfer or replacement. A credential survives a maintainer leaving if another active maintainer remains.
- The broker must consult current authority before dispatch, including after a refresh. Revocation blocks future requests. Already dispatched requests cannot be recalled. Deleting and recreating a binding with the same name never restores consent. A copied project, rollback or restored database must reconcile references against live grants before use.

## Migration and acceptance tests

1. Keep credential-free declarations portable and usable as they are. A shared catalog can supply reusable endpoint descriptions without putting every request through an org-wide credential service.
2. Introduce owner-managed service credentials first. Migrate an existing secret only when a designated owner claims it. Start with one grant to the original database. Do not infer an owner from whoever happens to own the database today.
3. Move OAuth client registrations separately. Keep existing account authorizations limited to their original database. Require fresh consent before another consumer can use an account. Never merge accounts by provider hostname, display name or email.
4. Test two databases, two users and a delegated agent. Verify separate consent, denial after revocation during refresh, stale callbacks, independent disconnection, owner departure, rotation, copy and restore. Verify that adding a second binding to the same host cannot silently change which account pays for or authorizes a request.

The first release should treat a database as the unit of trust because its owners can edit every hosted page. A narrower per-page grant would require an independently approved code revision. A mutable route alone cannot provide that boundary.
