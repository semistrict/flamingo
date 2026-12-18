# Sharing Outside APIs Across Databases (Connections Hub)

The [Outside APIs & Connections Hub guide](../apps/cloudflare/src/docs/page-apis.md) documents the user- and agent-facing workflow. See [Workspace calendar](../examples/workspace-calendar/README.md) for OAuth and [charts](../examples/charts/README.md) for a credential-free project.

## Shipped Implementation Boundary

The **11-Provider Connections Hub** (`packages/protocol/src/provider-catalog.ts`, `apps/cloudflare/src/sites/connections.ts`, `apps/cloudflare/src/dos/connections.ts`, `apps/cloudflare/src/dos/provider-accounts.ts`, and `apps/cloudflare/src/components/provider-picker.tsx`) ships:

- **11 curated provider presets + Custom API:** GitHub, Google Workspace (multi-host: Calendar, Gmail, Drive, Docs, Sheets, Calendar MCP), Notion, Slack, Linear, Stripe, Discord, Jira / Atlassian, Figma, OpenAI, and Anthropic, plus Custom API (`custom`) for any HTTPS host.
- **Discovery (`connections_catalog`):** Exposes every provider's hosts, supported auth modes (`oauth2` / `service`), scope bundles, default headers, and developer-portal setup links.
- **Preset + bundle declarations (`apis_manage`):** Database owners can install a shared API with `{ action: "install", id, preset, bundles, connectionName?, authMode? }` (`expandPresetBundles`), expanding cleanly to portable `auth: { type: "connection", name, scopes, tools }` declarations with zero secrets on disk.
- **Segment-aware wildcard path matching (`matchApiPath`):** Supports exact paths (`/user`, `/mcp/v1`), terminal prefix wildcards (`/repos/*` including `/repos`), and interior single-segment wildcards (`/repos/*/*/issues/*`, `/orgs/*/repos`, `/ex/jira/*/rest/api/3/*`), while rejecting path traversal (`..`, `//`, `\`, encoded slashes/dots).
- **Full connection lifecycle (`connections_manage`):** `create` (supporting `preset` + `authMode` + `clientId` or explicit `registration`), `test` (safe built-in provider probes), `rotate`, `delete`, `maintainers`, `grant` (with optional `automated: true` for service keys), `revoke`, `suspend`, `resume`, `disconnect`, and `disconnect_here`.
- **Guided Console Provider Picker (`Settings → Connections`):** Searchable category-filtered provider cards, OAuth/API Key badges, provider-specific setup checklists, redirect URI copy, human-readable bundle labels during grant review, and one-click connection testing and deletion.
- **Per-installation pinned grants & personal accounts:** Named human maintainers, one account per member per registration, and per-installation grants pinned to the full declaration and server-assigned generation. Any edit to a declaration requires a new grant; database rollback clears grants before restoring. Existing database-local declarations (`headers` / `oauth2`) continue to work independently.

Deferred items remain: organization-wide auto-grants, shared OAuth accounts, automatic member departure transfers, provider-side token revocation, and delegated user-OAuth agent sessions. Org admins can always suspend access; remove departing maintainers while another maintainer remains active, and revoke superseded credentials at the provider.

## What Is Shared?

Suppose a sales dashboard and a support tool both need the same provider. Register the OAuth application once in the Connections Hub. If Alice connects her account to the dashboard, opening the support tool still asks for Alice's approval. If the provider needs no additional scopes, she can approve inside Flamingo without repeating the provider's sign-in. The support tool cannot borrow her authorization just because the same person owns both databases.

| Resource | Controlled by | What a database gets |
| :--- | :--- | :--- |
| Public API (e.g. USGS) | Anyone using the endpoint | An explicit outbound route (`auth.type = "none"`), with no credential or connection to create. |
| Service key | One or more named maintainers | A revocable grant to call allowed hosts, wildcard path patterns, and HTTP methods with that key (and optional `automated: true` for agents/bindings). |
| OAuth application | Designated maintainers (often org admins) | Permission to offer viewer sign-in through that application. No provider account access yet. |
| Personal OAuth account | The user who authorized it | Consent scoped to this database, account, scopes, and paths — effective only while acting as that signed-in user. |
| Shared OAuth account *(deferred)* | The account holder who explicitly shares it | Would require a separate explicit grant with an audience and permitted operations; never the default for a personal sign-in. |

The organization provides discovery, encrypted storage, connectivity probing, and administrative suspension. The creator of a database has no automatic claim on any shared credential.

## Grants, Wildcards, and Local Rules

1. **Private by default:** Maintainers register credentials in `OrgDO` (`connections.ts`). A database owner declares required preset bundles (or explicit `hosts`, `paths`, `methods`, `scopes`, `tools`) in `flamingo:apis`. Syncing a project can surface a pending request, never grant itself access.
2. **Intersection on every call:** Every outbound call intersects the provider registration policy, active maintainer grant, local `flamingo:apis` declaration (hosts, `matchApiPath` wildcards, methods, and optional JSON-RPC `tools`), database Security Rules (`allow invoke`), and (for OAuth) the viewer's consent. Database owner bypass of local rules never bypasses a registration, grant, suspension, or user consent. Usage (`api.call`) is always charged to the calling database.
3. **Real actor enforcement:** Personal OAuth tokens are usable only by the signed-in human browser session that consented. Agents, preview browsers, simulated roles (`asRoles`), and stored bindings cannot assume a person's OAuth account.
4. **Explicit disambiguation:** Two shared connections may target the same host. Pages select explicitly with `site.apis.open(name)` (or `apis_fetch({ api })` / `X-Flamingo-Api`); ambiguous URL-only calls fail cleanly rather than picking an arbitrary credential.

## Lifetime and Storage

- **`OrgDO` (`apps/cloudflare/src/dos/connections.ts`):** Holds connection metadata, sealed client/service credentials, maintainer lists, grant policies, and monotonic revisions. Supports safe connectivity probes (`test`) and clean retirement (`delete`).
- **`MemberDO` (`apps/cloudflare/src/dos/provider-accounts.ts`):** Holds each user's encrypted provider account tokens, probed provider identity (`subjectPath` / `labelPath`), and per-database consent records — strictly isolated per organization.
- **`DatabaseDO` (`apps/cloudflare/src/dos/page-apis.ts`):** Holds local `flamingo:apis` declarations, `allow invoke` Security Rules, usage accounting, and generation-pinned grant references. A database backup or clone never contains shared org credentials or grants.
- **Broker isolation (`apps/cloudflare/src/sites/connections.ts` & `apps/cloudflare/src/sites/apis.ts`):** Hosted pages remain in an opaque-origin, network-less sandbox. The broker validates host, wildcard path (`matchApiPath`), method, grant revision, and consent, injects provider default headers and credentials only on the outbound Worker fetch, and redacts sensitive headers/tokens from logs.
- **Lifecycle controls:**
  - `test` runs the provider's safe read-only probe endpoint (e.g. `GET https://api.github.com/user`, `POST https://slack.com/api/auth.test`) without exposing credentials.
  - `rotate` replaces the secret while preserving compatible grants when host/client identity is unchanged.
  - `revoke` blocks one database grant; `suspend` / `resume` halts or restores all consumers (org admins may always suspend).
  - `disconnect_here` removes a viewer's consent for one database; `disconnect` clears all consents and stored tokens for that registration.
  - `delete` retires the connection registration, clearing stored secrets and invalidating all grants.
  - Token refreshes serialize per account and discard results if consent or grants were revoked mid-exchange.
