# Sharing Outside APIs Across Databases (Connections Hub)

The [Outside APIs & Connections Hub guide](../apps/cloudflare/src/docs/page-apis.md) documents the user- and agent-facing workflow. See [GitHub Repo Pulse](../templates/github-repo-pulse/README.md) for direct GitHub OAuth, [Workspace calendar](../templates/workspace-calendar/README.md) for Google Calendar MCP with per-database OAuth, [Cloudflare Ops](../templates/cloudflare-ops/README.md) and [AWS Ops](../templates/aws-ops/README.md) for stored bindings calling external APIs via native `fetch()`, and [charts](../templates/charts/README.md) for a credential-free project.

## Shipped Implementation Boundary

The **Connections Hub** (`packages/protocol/src/provider-catalog.ts`, `apps/cloudflare/src/sites/connections.ts`, `apps/cloudflare/src/dos/connections.ts`, `apps/cloudflare/src/dos/provider-accounts.ts`, and `apps/cloudflare/src/components/provider-picker.tsx`) ships:

- **13 curated provider presets + Custom API:** GitHub, Google Workspace (multi-host: Calendar, Gmail, Drive, Docs, Sheets, Calendar MCP), Notion, Slack, Linear, Stripe, Discord, Jira / Atlassian, Figma, OpenAI, Anthropic, Cloudflare, and AWS (a keyless OIDC role or an IAM access key), plus Custom API (`custom`) for any HTTPS host.
- **Discovery (`connections_catalog`):** Exposes every provider's hosts, supported auth modes (`oauth2`, `service`, `aws_oidc`, `aws_access_key`), default headers, and developer-portal setup links.
- **Explicit API declarations (`apis_manage` / `flamingo.jsonc`):** Database owners declare exact `hosts`, optional `paths`/`methods` allowlists, and `auth: { type: "connection", name, scopes?, tools? }` with zero secrets on disk.
- **Segment-aware wildcard path matching (`matchApiPath`):** Supports exact paths (`/user`, `/mcp/v1`), terminal prefix wildcards (`/repos/*` including `/repos`), and interior single-segment wildcards (`/repos/*/*/issues/*`, `/orgs/*/repos`, `/ex/jira/*/rest/api/3/*`), while rejecting path traversal (`..`, `//`, `\`, encoded slashes/dots).
- **Full connection lifecycle (`connections_manage`):** `create` (supporting `preset` + `authMode` + `clientId` or explicit `registration`), `discover` (OIDC/OAuth metadata), `test` (safe built-in provider probes), `rotate`, `delete`, `maintainers`, `grant` (with optional `automated: true` for service keys and AWS connections), `revoke`, `suspend`, `resume`, `disconnect`, and `disconnect_here`.
- **Guided Console Provider Picker (`Settings → Connections`):** Provider cards, setup checklists, redirect URI copy, grant review, and one-click connection testing and deletion.
- **Per-database OAuth consent & pinned grants:** Named human maintainers, per-installation grants pinned to the full declaration and server-assigned generation, and per-database OAuth consent where each database runs its own provider OAuth flow so Google, GitHub, Notion, and other providers own consent and scoping directly. Any edit to a declaration requires a new grant; database rollback clears grants before restoring. Existing database-local declarations (`headers` / `oauth2`) continue to work independently.
- **In-place Shell access modal (`requestAccess`):** Hosted pages call `site.apis.open(name).requestAccess({ reason })` to set up connections, connect providers, approve grants, or ask an admin inside Flamingo's trusted Shell modal without navigating away from the page.
- **Setup in that modal:** For a connection that does not exist yet, the modal frames the Console's own form (`/console/connect/:siteId/:apiId`, `src/components/connections/site-connection-setup.tsx`), so credentials go from Flamingo's page straight to Flamingo. The page's `frame-ancestors` lets only Flamingo's own origins frame it, and the two exchange only the messages of `src/lib/connection-setup-frame.ts`.

Deferred items remain: organization-wide auto-grants, shared OAuth accounts, automatic member departure transfers, provider-side token revocation, and delegated user-OAuth agent sessions. Org admins can always suspend access; remove departing maintainers while another maintainer remains active, and revoke superseded credentials at the provider.

## What Is Shared?

Suppose a sales dashboard and a support tool both need GitHub or Google Calendar. Register the OAuth application once in **Settings → Connections** so client IDs and secrets are never duplicated. When Alice uses the sales dashboard, she completes the provider's OAuth flow for that database. Opening the support tool runs its own OAuth consent flow with the provider — the support tool never silently borrows the sales dashboard's token.

| Resource | Controlled by | What a database gets |
| :--- | :--- | :--- |
| Public API (e.g. USGS) | Anyone using the endpoint | An explicit outbound route (`auth.type = "none"`), with no credential or connection to create. |
| Service key / AWS role or access key | One or more named maintainers | A revocable grant to call allowed hosts, wildcard path patterns, and HTTP methods (plus optional `automated: true` for agents and stored bindings). |
| OAuth application | Designated maintainers (often org admins) | Permission to offer viewer sign-in through that registered OAuth client. No provider account access yet. |
| Personal OAuth token | The user who authorized that database | A token scoped to this database's OAuth flow, effective only while acting as that signed-in user. |
| Shared OAuth account *(deferred)* | The account holder who explicitly shares it | Would require a separate explicit grant with an audience and permitted operations; never the default for a personal sign-in. |

The organization provides discovery, encrypted storage, connectivity probing, and administrative suspension. The creator of a database has no automatic claim on any shared credential.

## Grants, Wildcards, and Local Rules

1. **Private by default:** Maintainers register credentials in `OrgDO` (`connections.ts`). A site owner declares explicit `hosts`, `paths`, `methods`, `scopes`, and `tools` in Git (`apis/*.jsonc` or `flamingo.jsonc`). Deploying a project can surface a pending request, never grant itself access.
2. **Intersection on every call:** Every outbound call intersects the provider registration policy, active maintainer grant, Git-deployed API declaration (hosts, `matchApiPath` wildcards, methods, and optional JSON-RPC `tools`), site Security Rules (`allow invoke` on `flamingo:apis/{api}`), and (for OAuth) the viewer's per-site token. Site owner bypass of local rules never bypasses a registration, grant, suspension, or user consent. Usage (`api.call`) is always charged to the calling site.
3. **Real actor enforcement:** Personal OAuth tokens are usable only by the signed-in human browser session that consented. Agents, preview browsers, simulated roles (`asRoles`), and stored bindings cannot assume a person's OAuth account. Stored bindings call service-key and AWS APIs via native `fetch(url, { headers: { "X-Flamingo-Api": "<apiId>" } })` when the grant enables `automated: true`.
4. **Explicit disambiguation:** Two shared connections may target the same host. Pages select explicitly with `site.apis.open(name)` (or `apis_fetch({ api })` / `X-Flamingo-Api`); ambiguous URL-only calls fail cleanly rather than picking an arbitrary credential.

## Lifetime and Storage

- **`OrgDO` (`apps/cloudflare/src/dos/connections.ts`):** Holds connection metadata, sealed client/service credentials, maintainer lists, grant policies, and monotonic revisions. Supports safe connectivity probes (`test`) and clean retirement (`delete`).
- **`MemberDO` (`apps/cloudflare/src/dos/provider-accounts.ts`):** Holds each user's encrypted per-site OAuth tokens and probed provider identity (`subjectPath` / `labelPath`) — strictly isolated per organization.
- **`DatabaseDO` (`apps/cloudflare/src/dos/page-apis.ts`):** Holds Git-activated outside API declarations, `allow invoke` Security Rules, usage accounting, and generation-pinned grant references. A Git repo never contains shared org credentials or grants.
- **Broker isolation (`apps/cloudflare/src/sites/connections.ts` & `apps/cloudflare/src/sites/apis.ts`):** Hosted pages remain in an opaque-origin, network-less sandbox. The broker validates host, wildcard path (`matchApiPath`), method, grant revision, and per-database token, injects provider default headers and credentials only on the outbound Worker fetch, and redacts sensitive headers/tokens from logs.
- **Lifecycle controls:**
  - `test` runs the provider's safe read-only probe endpoint (e.g. `GET https://api.github.com/user`, `POST https://slack.com/api/auth.test`) without exposing credentials.
  - `rotate` replaces the secret while preserving compatible grants when host/client identity is unchanged.
  - `revoke` blocks one database grant; `suspend` / `resume` halts or restores all consumers (org admins may always suspend).
  - `disconnect_here` removes a viewer's token for one database; `disconnect` clears all tokens for that registration across the organization.
  - `delete` retires the connection registration, clearing stored secrets and invalidating all grants.
  - Token refreshes serialize per account and discard results if consent or grants were revoked mid-exchange.
