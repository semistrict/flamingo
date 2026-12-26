# Outside APIs & Connections Hub (`apis/*.jsonc`)

Hosted pages ([Live Sites](hosted-sites.md)) cannot reach the network themselves. To let a site call GitHub, Google Workspace, Notion, Slack, Linear, Stripe, Discord, Jira, Figma, OpenAI, Anthropic, Cloudflare, AWS, or your own HTTPS service, a site owner **declares** the API in Git (`apis/<id>.jsonc` or inline under `"apis"` in `flamingo.jsonc`) and deploys via `flamingo deploy` / `git push`. Pages then call it with `site.apis.open(name).fetch()` (or `site.fetch()`), and Flamingo forwards each request with the credential added. **Pages never see API keys, client secrets, or tokens.**

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { site } = await createSiteClient();
const github = site.apis.open("github");
const res = await github.fetch("https://api.github.com/user/repos?per_page=10");
const repos = await res.json();
```

## Connections Hub

Flamingo ships a built-in **Connections Hub** covering 13 popular providers plus **Custom API** for any HTTPS host. Organization maintainers register an OAuth client, service key, or AWS role or access key once, right where a site asks for it, in **Settings → Connections**, or via `connections_manage`, and databases request access with an explicit `flamingo:apis` declaration — never touching raw credentials.

| Provider (`preset`) | Hosts | Auth Modes |
| :--- | :--- | :--- |
| **GitHub** (`github`) | `api.github.com` | OAuth, API Key (PAT) |
| **Google Workspace** (`google-workspace` / `google`) | `www.googleapis.com`, `gmail.googleapis.com`, `docs.googleapis.com`, `sheets.googleapis.com`, `people.googleapis.com`, `calendarmcp.googleapis.com` | OAuth |
| **Notion** (`notion`) | `api.notion.com` | OAuth, API Key (Internal token) |
| **Slack** (`slack`) | `slack.com` | OAuth, API Key (Bot/user token) |
| **Linear** (`linear`) | `api.linear.app` | OAuth, API Key |
| **Stripe** (`stripe`) | `api.stripe.com` | OAuth, API Key |
| **Discord** (`discord`) | `discord.com` | OAuth, API Key (Bot token) |
| **Jira / Atlassian** (`jira`) | `api.atlassian.com` | OAuth, API Key (Basic `email:token`) |
| **Figma** (`figma`) | `api.figma.com` | OAuth, API Key (`X-Figma-Token`) |
| **OpenAI** (`openai`) | `api.openai.com` | API Key |
| **Anthropic** (`anthropic`) | `api.anthropic.com` | API Key (`x-api-key`) |
| **Cloudflare** (`cloudflare`) | `api.cloudflare.com` | OAuth, API Key (`cfat_` / `cfut_`) |
| **AWS** (`aws`) | Regional AWS service endpoints (`lambda`, `ec2`, `s3`, `monitoring`, `logs`, `ce`, `dynamodb`, `ecs`, `sqs`) | Keyless OIDC (`aws_oidc`), Access Key (`aws_access_key`) |
| **Custom API** (`custom`) | Any exact HTTPS host(s) | OAuth, Header, Query |

Provider presets automatically supply standard API headers (such as GitHub's `X-GitHub-Api-Version`, Notion's `Notion-Version`, and Anthropic's `anthropic-version`), credential prefixes (`Bearer `, `Bot `, `Basic `), OAuth endpoints (with PKCE and identity probes where supported), and safe connectivity probes.

### AWS: Role or Access Key

An AWS connection signs requests with SigV4 for the AWS services of one region. What they may do is up to IAM, and to the hosts and paths each site declares. It gets its credentials in one of two ways:

- **Keyless OIDC (`aws_oidc`, recommended):** Flamingo assumes an IAM role that trusts it. No AWS key is stored, and the credentials it gets expire by themselves.
- **Access key (`aws_access_key`):** Flamingo stores the Access Key ID and Secret Access Key of an IAM user, encrypted. The key works until someone deactivates it in AWS, so give the user only the permissions your sites need, and replace the key now and then (**Replace secret** in Settings, or `rotate`). Temporary keys (`ASIA…`) are refused, because they expire.

From the CLI or MCP, AWS takes a `registration` with its region, instead of `preset` and `authMode`. Pipe the two parts of a key joined by a colon, or leave out the secret to get a private link for entering it:

```sh
printf '%s' "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" | npx @semistrict/flamingo connections create \
  --name aws \
  --registration '{"preset":"aws","kind":"aws_access_key","region":"us-east-1"}' \
  --secret-stdin
```

### Browse Providers (`connections_catalog`)

Inspect the catalog of presets, hosts, auth modes, and provider developer-portal setup URLs at any time (requires only `org:read`):

```sh
npx @semistrict/flamingo connections catalog
```

Or over MCP:

```json
{ "tool": "connections_catalog", "arguments": {} }
```

### Guided Console Provider Picker (`Settings → Connections`)

In the Flamingo Console, **Settings → Connections** provides a guided **Provider Picker** for registering and managing shared credentials:

- **Provider cards & setup checklists:** Pick a provider (or Custom API) to see tailored setup steps, a direct link to the provider's developer portal, and one-click copy of Flamingo's OAuth redirect URI.
- **Database request review:** Pending **Database requests** show the exact hosts, path patterns, HTTP methods, OAuth scopes, and MCP tools before a maintainer clicks **Approve**.
- **Self-service testing & lifecycle:** Maintainers can run a safe provider **Test** probe, **Rotate** secrets, manage **Maintainers**, **Suspend/Resume**, **Revoke** individual database grants, or **Delete** retired connections directly in the hub.

Use `npx @semistrict/flamingo org inspect connections` (or MCP `org_inspect({ section: "connections" })`) to get the direct signed-in URL to **Settings → Connections** for the person supplying credentials.

## Reuse Credentials Across Databases

For an endpoint that needs no credential (such as a public dataset like USGS), use `auth: { "type": "none" }`. No organization connection, maintainer, or provider sign-in is required — normal Flamingo access and the database's `allow invoke` rules still apply.

For shared OAuth clients, service keys, and AWS roles and access keys across databases:

1. **A maintainer registers the connection once** in the dialog of a site that asks for it, in **Settings → Connections**, or via `connections_manage`. Choose a preset (or `custom`), auth mode (`oauth2`, `service`, `aws_oidc`, or `aws_access_key`), and connection name. For OAuth, register the displayed redirect URI with the provider and supply the Client ID and Client Secret. Use **Maintainers** to delegate approval and rotation to other org members.
2. **A site owner declares the API explicitly in Git** (`apis/<id>.jsonc` or under `"apis"` in `flamingo.jsonc`) and deploys via `flamingo deploy` / `git push`:

```jsonc
// apis/github.jsonc
{
  "name": "GitHub",
  "hosts": ["api.github.com"],
  "auth": {
    "type": "connection",
    "name": "github",
    "scopes": ["repo", "read:user"]
  }
}
```

Or in `flamingo.jsonc` (for example, a read-only Google Calendar MCP tool):

```json
{
  "apis": {
    "agenda": {
      "name": "Google Calendar",
      "hosts": ["calendarmcp.googleapis.com"],
      "paths": ["/mcp/v1"],
      "methods": ["POST"],
      "auth": {
        "type": "connection",
        "name": "workspace-calendar",
        "scopes": ["https://www.googleapis.com/auth/calendar.events.readonly"],
        "tools": ["list_events"]
      }
    }
  }
}
```

3. **A maintainer reviews and grants the request** under **Database requests** (or via `connections_manage({ action: "grant", ... })`). Review the database, hosts, path patterns, methods, scopes, and tools. Each grant pins the exact declaration and server-assigned generation: editing or reinstalling a declaration requires a fresh grant, clones need their own grant, and rolling back a database clears its organization connection grants.
4. **Each OAuth viewer connects per database.** Registering an OAuth client once per organization avoids duplicating client IDs and secrets across databases, while each database runs its own OAuth consent flow with the provider. That way Google, GitHub, Notion, and other providers own consent and scoping directly for each database — one database never silently reuses another database's OAuth token.

Check `site.apis.list()` (or `site.apis.open(name).status()`) to inspect `provider`, `connected`, `needsGrant`, and `grantState` (`"ready"`, `"needs_setup"`, `"needs_grant"`, `"needs_connect"`). For service keys and AWS connections, only signed-in human browser sessions may use a grant by default; a maintainer may opt in with `automated: true` when approving a grant to allow bearer clients, agents, and stored bindings. Personal OAuth access always requires the viewer's own signed-in browser (previews and simulated users cannot use it).

### In-Place Access Flow (`requestAccess`)

Hosted pages should never send users away to `/console/settings/connections` just to connect or approve an API. In React, `useApi("github")` and `<ConnectApi api={github} />` [do all of this](react.md#outside-apis). Elsewhere, call `site.apis.open(name).requestAccess({ reason })` from a click handler:

```ts
const github = site.apis.open("github");

connectButton.onclick = async () => {
  const status = await github.requestAccess({
    reason: "Fetch live repository metadata, pull requests, issues, and releases.",
  });
  if (status.grantState === "ready") {
    const res = await github.fetch("https://api.github.com/repos/owner/repo/pulls?state=open");
    renderPullRequests(await res.json());
  }
};
```

How the trusted Shell modal works:

- **Zero page navigation:** Calling `site.apis.open(name).requestAccess({ reason })` opens Flamingo's trusted Shell modal (`<flamingo-access-modal>`) directly over the page — no redirect to Settings, no lost UI state.
- **One flow for every state:** Depending on `grantState` and the viewer's role, the modal lets the viewer set up the connection, approve the database's grant, connect their OAuth account with the provider, or ask an admin for approval.
- **Setup without Settings:** When the organization has no such connection yet, whoever may create one fills in the same form as in **Settings → Connections** inside the modal, for every provider and for custom APIs, and then approves the site's access there. The form is a page of Flamingo's own in a frame: the site can neither read nor fill it.
- **Disconnect anytime:** Calling `site.apis.open(name).disconnect()` removes the viewer's OAuth token for this database alone. **Disconnect from all databases** clears the viewer's tokens for that registration across the organization (also revoke the app in the provider's account settings to sever provider-side authorization).

### Wildcard Path Patterns

Shared connections enforce strict path allowlists using segment-aware wildcards:

- **Exact path:** `/user` or `/mcp/v1` matches only that exact path.
- **Terminal prefix wildcard (`/*`):** `/repos/*` matches `/repos` and any deeper path underneath it (`/repos/octocat/hello-world/issues`).
- **Interior single-segment wildcard (`*`):** `/orgs/*/repos`, `/repos/*/*/issues/*`, `/v1/files/*/comments`, or `/ex/jira/*/rest/api/3/*` matches exactly one non-empty path segment per interior `*`.
- **Traversal protection:** Both allowed patterns and incoming request paths are validated before matching — `..`, `//`, `\`, query/fragment characters, control bytes, and percent-encoded slashes/dots (`%2f`, `%5c`, `%2e`, `%25`) are rejected unconditionally.

Without a `tools` list, callers control query parameters and body on allowed paths/methods. A non-empty `tools` list restricts a JSON-RPC endpoint to single `POST` `tools/call` requests without query parameters whose tool name is in `tools`. When two shared connections share a host, select one explicitly with `site.apis.open(name)`, `apis_fetch({ api })`, or the `X-Flamingo-Api` header — ambiguous URL-only calls fail cleanly.

### Manage Connections from MCP or the CLI

Managing organization connections requires a permanent user login with the explicit `connections:manage` OAuth scope:

```sh
npx @semistrict/flamingo login --connections
```

Regular CLI logins, database owner roles, and headless agent credentials do not carry `connections:manage`.

| MCP tool | CLI | Purpose |
| :--- | :--- | :--- |
| `connections_catalog({})` | `flamingo connections catalog` | Browse provider presets, hosts, auth modes, and setup links (`org:read`). |
| `connections_inspect({})` | `flamingo connections inspect` | List registrations, pending database requests, active grants, linked account labels, and the OAuth redirect URI. |
| `connections_inspect({ section: "members" })` | `flamingo connections inspect members` | Find organization members for maintainer lists. |
| `connections_manage` | `flamingo connections <action>` | Create, discover, test, rotate, delete, grant, revoke, suspend, resume, update maintainers, or disconnect accounts. |
| `connections_connect({ siteId, api })` | `flamingo connections connect --site "$DB" --api github` | Open the browser for personal OAuth consent (`--print` prints the URL without opening; requires `data:write`). |

#### Quickstart: Register, Test, Install, Grant & Connect

1. **Create a connection using a preset** (omit `secret` to get a private 15-minute `awaiting_secret` entry link, or pipe a secret to `--secret-stdin` from a credential store — never paste secrets into chat or command arguments):

```sh
# OAuth connection using the GitHub preset (opens private secret-entry link)
npx @semistrict/flamingo connections create \
  --name github \
  --preset github \
  --auth-mode oauth2 \
  --client-id "Iv1.0123456789abcdef"

# Service-key connection using the OpenAI preset (piped from a secret manager)
secret-tool get openai-key | npx @semistrict/flamingo connections create \
  --name openai \
  --preset openai \
  --auth-mode service \
  --secret-stdin
```

2. **Test the connection** with its built-in safe provider probe (for example, `GET https://api.github.com/user`, `POST https://slack.com/api/auth.test`, or `GET https://api.openai.com/v1/models`):

```sh
npx @semistrict/flamingo connections test --name github
```

3. **Declare the API in Git (`apis/github.jsonc`) and deploy:**

```sh
# apis/github.jsonc:
# {"name":"GitHub","hosts":["api.github.com"],"auth":{"type":"connection","name":"github","scopes":["repo","read:user"]}}
git add apis/github.jsonc && git commit -m "Add GitHub API"
npx @semistrict/flamingo deploy
```

4. **Inspect and approve the pending grant** (each request in `connections inspect` includes a ready-to-review `approval` payload pinned to the current `revision` and `generation`; add `--automated` only when granting service-key or AWS access to agents or stored bindings):

```sh
npx @semistrict/flamingo connections inspect
npx @semistrict/flamingo connections grant \
  --name github \
  --revision "$REV" \
  --site "$SITE" \
  --api github \
  --generation "$GEN"
```

5. **Connect personal OAuth accounts** (for OAuth connections):

```sh
npx @semistrict/flamingo connections connect --site "$SITE" --api github
```

6. **Full lifecycle actions** (all mutating operations take `--name` and the latest `--revision` from `connections inspect`):
   - `test`: run the provider's safe read-only connectivity probe against the stored credential.
   - `rotate`: replace the secret via a private link or `--secret-stdin` (preserving compatible grants).
   - `maintainers`: update the complete `members` list of maintainers.
   - `grant` / `revoke`: approve a pending database request or revoke an active `grant_key`.
   - `suspend` / `resume`: immediately halt or restore all traffic through a connection (any org admin can suspend).
   - `disconnect_here` / `disconnect`: remove your personal OAuth token for one database or across all databases.
   - `delete`: permanently delete a retired connection (`connections_manage({ action: "delete", name, revision })`), revoking its remaining grants and clearing stored credentials.

For **Custom API** registrations (`preset: "custom"` or omitted), pass `--registration` with `kind: "header"`, `"bearer"`, `"basic"`, `"headers"`, or `"query"`, or `kind: "oauth2"` with `clientId`, `authorizeUrl`, and `tokenUrl` on the exact HTTPS API or issuer origin (use `connections_manage({ action: "discover", issuer })` to inspect OIDC/OAuth metadata).

## Site-Local API Credentials

Site-local API manifests (`apis/<id>.jsonc`) continue to work for single-site setups. Commit the manifest with secret fields set to `null` (never commit plaintext secrets to Git), deploy via `flamingo deploy` / `git push`, and populate the runtime secret into SQLite `_secrets` via `apis_manage({ action: "request_secret", ... })` (or `npx @semistrict/flamingo apis request-secret`):

```json
{
  "name": "Stripe",
  "hosts": ["api.stripe.com"],
  "paths": ["/v1/customers/*", "/v1/charges/*"],
  "methods": ["GET", "POST"],
  "auth": {
    "type": "headers",
    "headers": { "Authorization": { "$secret": "Bearer sk_live_…" } }
  }
}
```

| Field | Description |
| :--- | :--- |
| `hosts` | Exact hostnames requests may go to. Each host belongs to one API for database-local authentication. |
| `paths` | Allowed path patterns (default `["/"]`). Supports exact paths, terminal `/*`, and interior `*` segments. |
| `methods` | Allowed HTTP methods (default: GET, HEAD, POST, PUT, PATCH, DELETE). |
| `auth` | Use `none`, `connection` (recommended for shared credentials), `headers`, or `oauth2`. |
| `webhook` | The calls the service makes to the site, if any: see [Webhooks](#webhooks-when-the-service-calls-you). |

Requests outside `hosts`, `paths`, or `methods` fail with `FORBIDDEN_SCOPE`. Flamingo never forwards the viewer's cookies or method-override headers (`X-HTTP-Method-Override` and similar), and passes back only safe content headers (`Content-Type`, `ETag`, `Location`, `Retry-After`, `Link`, `X-*`, …), never `Set-Cookie`.

Credentials are bound to the API's `hosts` and OAuth client: changing those requires entering secrets again and drops existing OAuth connections, so editing an API can never redirect credentials to a new host.

### Static Keys (`type: "headers"`)

`headers` and `query` map names to values added to every request: plain strings, or `$secret` values for anything sensitive.

```json
"auth": { "type": "headers", "headers": {}, "query": { "appid": { "$secret": "…" } } }
```

### Database-Local OAuth (`type: "oauth2"`)

Flamingo runs the OAuth sign-in and refreshes tokens server-side. Pages only learn whether a viewer is connected.

```json
"auth": {
  "type": "oauth2",
  "preset": "github",
  "clientId": "Iv1.0123456789abcdef",
  "clientSecret": { "$secret": "…" },
  "scopes": ["repo", "read:user"],
  "tokens": "viewer"
}
```

- `preset`: any OAuth provider preset from `connections_catalog` (`github`, `google-workspace` / `google`, `notion`, `slack`, `linear`, `stripe`, `discord`, `jira`, `figma`, `cloudflare`) fills in the provider's URLs and parameters. For other providers, set `authorizeUrl` and `tokenUrl`.
- `tokens: "viewer"`: every signed-in viewer connects their own account. `tokens: "installer"`: a database owner connects one shared account that every allowed viewer uses.
- Register Flamingo's callback URL with the provider's OAuth app: `https://flamingo.semistrict.com/oauth/apis/callback` (`apis_manage` `install` and `list` return it).

In the page, connect from a click handler (Flamingo opens the provider's sign-in in a popup):

```ts
const github = site.apis.open("github");

connectButton.onclick = async () => {
  const status = await github.connect();
  if (status.connected) loadRepos();
};

// Later: await github.disconnect();
```

Calling an OAuth API that is not connected fails with `API_NOT_CONNECTED`.

## Webhooks: When the Service Calls You

A manifest's `webhook` lets the service call a [stored binding](code.md#stored-bindings-deployed-via-git) of the site, without a server of yours in between:

```jsonc
// apis/github.jsonc
{
  "name": "GitHub",
  "hosts": ["api.github.com"],
  "auth": { "type": "none" },
  "webhook": {
    "bindingName": "TRACKER",
    "method": "onGitHub",
    "verify": { "type": "hmac-sha256", "header": "X-Hub-Signature-256", "prefix": "sha256=" },
    "secret": null
  }
}
```

```ts
// In the binding
async onGitHub({ headers, body }: FlamingoWebhookEvent): Promise<void> {
  if (headers["x-github-event"] !== "pull_request") return;
  const { action, pull_request: pull } = JSON.parse(body);
  await this.env.DB.transaction(async (tx) => {
    const id = headers["x-github-delivery"]!;
    if (await tx.get(`deliveries/${id}`)) return;       // sent twice
    tx.create("deliveries", {}, { id });
    tx.create("news", { text: `${pull.title}: ${action}` });
  });
}
```

1. Deploy the manifest with the binding. `apis_manage({ action: "list", siteId })` (or `flamingo apis list`) shows the webhook's `url`: `POST /webhooks/<orgId>/<siteId>/<apiId>`.
2. Have an owner enter the secret the service signs with: `apis_manage({ action: "request_secret", siteId, path: "flamingo:apis/github", field: "webhook.secret" })`. Until then every call is refused.
3. Give the service the URL.

**Nothing runs for a request that does not prove who sent it** (`401`), and how it does is what `verify` says:

| `verify` | |
| :--- | :--- |
| `type: "hmac-sha256"` | The service signs each request with the secret. |
| `header`, `prefix` | Where the signature is, and what comes before it. The header may hold several, separated by commas or spaces. |
| `encoding` | Of the signature: `hex` (default) or `base64`. |
| `payload` | What is signed, if more than the body: text with `{body}`, `{timestamp}` and `{<header>}` filled in. |
| `timestamp` | Where the signed time is (`header`, `prefix`), in Unix seconds. Requests more than `toleranceSeconds` (300) old are refused, so nobody can send a recorded one again. |
| `secretEncoding` | `base64` when the secret is a key written in base64, with or without a prefix such as `whsec_`. |
| `type: "token"`, `header` | The service sends the secret itself in this header. Use it only if the service does not sign. |

| Service | `verify` |
| :--- | :--- |
| Slack | `{ "type": "hmac-sha256", "header": "X-Slack-Signature", "prefix": "v0=", "payload": "v0:{timestamp}:{body}", "timestamp": { "header": "X-Slack-Request-Timestamp" } }` |
| Stripe | `{ "type": "hmac-sha256", "header": "Stripe-Signature", "prefix": "v1=", "payload": "{timestamp}.{body}", "timestamp": { "header": "Stripe-Signature", "prefix": "t=" } }` |
| Linear | `{ "type": "hmac-sha256", "header": "Linear-Signature" }` |
| [Standard Webhooks](https://www.standardwebhooks.com) | `{ "type": "hmac-sha256", "header": "webhook-signature", "encoding": "base64", "secretEncoding": "base64", "payload": "{webhook-id}.{timestamp}.{body}", "timestamp": { "header": "webhook-timestamp" } }` |

- The method gets `{ api, headers, query, body, receivedAt }`: headers by lowercase name (without cookies and credentials), the body as text, up to 1 MiB. `this.env.CALLER.uid` is `sys_webhook:<apiId>`, so a method that pages can call too can tell.
- It may return `{ status, body }` to answer (a string as plain text, anything else as JSON); without, the answer is an empty `204`. If it throws, the answer is a `500`, for the service to try again, and the reason is in the site's log.
- **Services send some things twice**, and give up on answers that take long (often after 10 seconds). Keep the delivery's ID, as above, and leave slow work to a [trigger](code.md#triggers-calls-because-of-documents) on what you wrote.

## Secrets (`$secret`)

Any document field can hold a write-only secret. Write the plaintext as `{ "$secret": "<value>" }`; Flamingo encrypts it and every read afterwards (RPC, MCP, live queries, the Inspector) shows only a marker:

```json
{ "$secret": true, "hint": "…f3a9", "setAt": "2026-12-05T10:00:00.000Z" }
```

Writing the marker back unchanged keeps the stored value, so updating other fields of a document is safe. Secrets shorter than 12 characters get no hint. Keys on the path to a secret cannot contain `.`, `[` or `]`. Nobody can read a secret back, including owners and agents. Flamingo uses it only to call the API. Secrets are not copied with [templates](templates.md): copies have `null` there until an owner sets them again.

### Letting a Person Type the Secret

An agent should not handle secrets it does not already hold — and secrets never go into Git. Instead, declare the secret field as `null` in `apis/<id>.jsonc`, deploy via Git, and call `apis_manage({ action: "request_secret", ... })` to give a site owner a one-time link to enter the secret into SQLite `_secrets`:

1. Commit `apis/stripe.jsonc` with `"Authorization": null` and run `npx @semistrict/flamingo deploy`.
2. Call `apis_manage({ action: "request_secret", siteId, path: "flamingo:apis/stripe", field: "auth.headers.Authorization" })` (or `npx @semistrict/flamingo apis request-secret flamingo:apis/stripe auth.headers.Authorization`) — returns a link valid for one hour.
3. The owner opens the link (signed in) and saves the value; `apis_manage({ action: "list", siteId })` then shows `{ "$secret": true }`. Each link works once.

## Who Can Call an API

Everyone who can open the site can call its deployed APIs, unless `flamingo.rules` says who may. With a shared credential (`$secret` headers, an organization connection), all of them act through it: when only some should, name them with the `invoke` method.

```rules
match /flamingo:apis/stripe {
  allow invoke: if 'finance' in request.auth.token.flamingo.roles;
}
```

A rule about one API leaves the others as they are; `match /flamingo:apis/{api}` is about all of them. `invoke` is separate from `read` and `write`: closing the database closes no API. Rules see the API manifest as `resource`, with secrets as markers.

## Agents, Stored Bindings, and Servers

Agents, stored bindings, and HTTP clients can call deployed APIs too:

- **Stored bindings (`bindings/*.ts`):** call native `fetch(url, { headers: { "X-Flamingo-Api": "<apiId>" } })` directly (requires `automated: true` on the org connection grant for service-key and AWS connections).
- **MCP:** `apis_fetch({ siteId, url, api, method, headers, body })`.
- **HTTP:** `ANY /v1/orgs/:orgId/sites/:siteId/apis/proxy/<host>/<path>` with `Authorization: Bearer <token>` (the token needs the `data:write` scope; pass `X-Flamingo-Api` when multiple APIs share a host).

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `connections_catalog` | Browse provider presets, hosts, auth modes, and setup links. |
| `connections_inspect` | List org connections, pending site requests, grants, linked accounts, and members. |
| `connections_manage` | `create`, `discover`, `test`, `rotate`, `delete`, `maintainers`, `grant`, `revoke`, `suspend`, `resume`, `disconnect`, `disconnect_here`. |
| `connections_connect` | Mint a browser link for personal OAuth consent on a deployed connection. |
| `apis_manage` (`action: "list"`) | Inspect Git-deployed APIs (secrets as markers) and whether each OAuth API is connected for you. |
| `apis_manage` (`action: "request_secret"`) | Mint a one-time 1-hour link for a site owner to type a secret into SQLite `_secrets` for an API field. |
| `apis_fetch` | Call a deployed API as yourself. |

Each call through an API counts one `api.call` operation.
