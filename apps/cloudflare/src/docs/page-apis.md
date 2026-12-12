# Outside APIs for Pages (`flamingo:apis`)

Hosted pages ([`flamingo:pages`](hosted-sites.md)) cannot reach the network themselves. To let a page call GitHub, Slack, Google, Stripe, or your own service, a database owner **installs** the API in the database's `flamingo:apis` collection. Pages then call it with `site.fetch()`, and Flamingo forwards each request with the credential added. **Pages never see API keys, client secrets, or tokens.**

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { site } = await createSiteClient();
const res = await site.fetch("https://api.github.com/user/repos?per_page=10");
const repos = await res.json();
```

## Reuse credentials across databases

For an endpoint that needs no credential, use `auth: { "type": "none" }`. A public provider such as USGS needs no connection, maintainer or sign-in with the provider. The site still requires normal Flamingo access and the database's `allow invoke` rules.

For service keys and personal OAuth, use **Settings → Connections** or the [connection commands](#manage-connections-from-mcp-or-the-cli). The CLI command `flamingo org inspect connections` and MCP `org_inspect({ section: "connections" })` return the signed-in manager URL. Give the link to the person who will supply the credential.

1. **A maintainer registers the credential.** Choose a unique connection name and one exact API hostname. For a service key, select Header or Query and enter the field name and full value. For OAuth, enter the client ID and client secret with custom endpoints or a provider preset. Register the displayed callback URL with the provider. Use **Maintainers** to search for members by name. Each can approve grants, replace the secret and change maintainers. You can also start from a pending database request. Flamingo fills in the connection name and host for you.
2. **A database owner declares the request.** Use a project manifest or `apis_manage` to install the local API. For example, this project fragment requests a read-only Calendar MCP tool.

```json
{
  "apis": {
    "agenda": {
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

3. **A maintainer reviews the request** under **Database requests** by choosing **Review access** next to the database name. Database owners see requests for their own databases. Maintainers see requests for connections they manage. Check the database, exact paths, methods, scopes and tools. Each grant applies only to this installation. Changing or reinstalling a declaration requires fresh approval. A copy needs its own grant. Rolling back a database clears its organization connection grants.
4. **Each OAuth viewer approves the database.** A second database needs separate approval. If the same registration already has a usable authorization covering the requested scopes, the viewer can approve locally. Additional scopes require a provider trip. Each member can connect one provider account per registration. Google sign-in includes OpenID and email for account matching.

```ts
const agenda = site.apis.open("agenda");
connectButton.onclick = () => agenda.connect();
disconnectButton.onclick = () => agenda.disconnect();
const response = await agenda.fetch("https://calendarmcp.googleapis.com/mcp/v1", {
  method: "POST",
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "list_events", arguments: { pageSize: 10 } }
  })
});
```

Call fetch after approval. Use `site.apis.list()` to check `connected` or `needsGrant`. The latter means the connection is unavailable in this context, including a missing or suspended grant. The manager can revoke one database grant, suspend a connection or rotate a credential. An org admin can suspend access. Database owners have no automatic control over a registration.

For service keys, omit scopes and tools for standard HTTP endpoints. By default only personal browser sessions may use a grant. When approving a service key, a maintainer may also allow automation, including bearer clients, agents and trusted stored bindings. Personal OAuth access requires the viewer's own signed-in browser. Preview and simulated users cannot use it. Database rules and normal owner bypass still apply locally. A grant delegates use to the database's owners, who control its pages, rules and handling of responses.

Shared connections require **exact paths**. Without a tools list, the caller controls the query and body. A nonempty tools list accepts a single JSON-RPC `tools/call` POST without query parameters and restricts tool names. It does not constrain the arguments of an allowed tool. Two shared connections may use one host. Choose explicitly using `site.apis.open(name)`, the `api` field of `apis_fetch`, or the HTTP proxy's `X-Flamingo-Api` header. URL-only calls fail on ambiguity.

**Disconnect here** removes the viewer's consent for one grant. **Disconnect from all databases** in the manager forgets the account's tokens and consents in this organization. To remove the provider's own authorization, also revoke the app in the provider's account settings.

Existing database-local API documents keep their original behavior. To migrate, have a designated maintainer register the credential again, replace the local declaration with a connection request, and approve it. Reconnect personal accounts. No secret or installer identity is inferred from database ownership. Historical database backups may still contain legacy credentials. Retire obsolete service keys and OAuth apps at the provider.

### Manage connections from MCP or the CLI

Use a permanent user login with the explicit `connections:manage` OAuth scope. For the CLI, run `flamingo login --connections`. For another MCP client, request that scope alongside your usual scopes and reconnect. The scope lets the client act as you on registrations you manage, including granting service-key access to automation. Only delegate it to a client you trust. Neither a database owner role nor a headless agent credential gives this permission. A normal CLI login omits it.

| MCP tool | CLI | Purpose |
| --- | --- | --- |
| `connections_inspect({})` | `flamingo connections inspect` | See registrations, requests, grants, your account labels and the redirect URI. |
| `connections_inspect({section:"members"})` | `flamingo connections inspect members` | Find members for the maintainer list, subject to organization directory access. |
| `connections_manage` | `flamingo connections manage <action>` | Change a registration, grant or account. |
| `connections_connect({databaseId,api})` | `flamingo connections connect --db "$DB" --api agenda` | Open the browser for personal consent. MCP returns a link. CLI users can pass `--print` for the link. Requires `data:write`. |

For example, install the Calendar declaration above with `apis_manage` or project sync. Then register an OAuth application with a non-secret client ID. The following MCP input also works as a JSON file passed to `flamingo connections manage --input @registration.json`.

```json
{
  "action": "create",
  "name": "workspace-calendar",
  "registration": {
    "kind": "oauth2",
    "host": "calendarmcp.googleapis.com",
    "clientId": "YOUR_CLIENT_ID",
    "preset": "google"
  }
}
```

1. Omit `secret` from `create` or `rotate` to receive an `awaiting_secret` link valid for 15 minutes. Open it as the requesting user, verify the destination and enter the secret. Nothing changes until you submit. For trusted automation with access to a credential store, use the write-only `secret` field or pipe the value to `--secret-stdin`. Keep secrets out of chat, manifests and command arguments.
2. Inspect again. Find the request by database name and alias. Review its host, methods, paths, scopes and tools. To approve it, pass that request’s `approval` object to `connections_manage` or save it as JSON and run `flamingo connections manage --input @approval.json`. The registration revision and installation generation protect against intervening edits. If either changes, inspect and review again. Add `automated: true` only to grant automation access to a service key.
3. For OAuth, call `connections_connect` and have the viewer follow the link. Only the signed-in viewer can approve their account or sign in at the provider. This gives no agent access to the viewer’s OAuth tokens. Each additional database needs its own grant and viewer approval.
4. For subsequent changes, supply `name` and the latest `revision`. Use `rotate` to replace the secret, `maintainers` with the complete `members` array, `revoke` with `grant` set to the returned `grant_key`, or `suspend` and `resume`. A non-maintaining admin can suspend. To remove your own access, use `disconnect_here` with `name`, `databaseId` and `api`, or `disconnect` with only `name` for all databases.

For service credentials choose `kind: "header"` or `"query"`. Set `field` to the header or query parameter name. For OAuth choose `kind: "oauth2"` and set `clientId` to the OAuth client ID. The optional Google and GitHub presets pin provider endpoints. Custom providers use authorization code with PKCE, a client secret sent in the token form and a bearer access token. Supply `authorizeUrl` and `tokenUrl` on the exact HTTPS API origin without query parameters. You can also supply `userInfoUrl` on that origin and the top-level identity fields `subjectField` and `labelField` (defaults `sub` and `email`). Without user info, disconnect the account before a fresh authorization so previous consents cannot transfer to a different account.

## Database-local API credentials

Each document in `flamingo:apis` describes one API. Only database owners can install, change, or remove APIs; agents use the MCP tool `apis_manage({ action: "install", ... })`.

```json
{
  "name": "Stripe",
  "hosts": ["api.stripe.com"],
  "paths": ["/v1/customers", "/v1/charges"],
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
| `paths` | Allowed path prefixes (default `["/"]`). |
| `methods` | Allowed HTTP methods (default: GET, HEAD, POST, PUT, PATCH, DELETE). |
| `auth` | Use `none`, `connection` (above), `headers` or `oauth2` (below). |

Requests outside `hosts`, `paths`, or `methods` fail with `FORBIDDEN_SCOPE`. Flamingo never forwards the viewer's cookies or method-override headers (`X-HTTP-Method-Override` and similar), and passes back only content headers (`Content-Type`, `ETag`, `Location`, `Retry-After`, `Link`, `X-*`, …), never `Set-Cookie`.

Credentials are bound to the API's `hosts` and OAuth client: changing those requires entering its secrets again, and drops every OAuth connection, so editing an API can never send existing credentials somewhere new.

### Static Keys (`type: "headers"`)

`headers` and `query` map names to values added to every request: plain strings, or `$secret` values for anything sensitive.

```json
"auth": { "type": "headers", "headers": {}, "query": { "appid": { "$secret": "…" } } }
```

### OAuth (`type: "oauth2"`)

Flamingo runs the whole OAuth sign-in and keeps the tokens (refreshing them before they expire). Pages only learn whether a viewer is connected.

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

- `preset`: `github`, `google`, or `slack` fills in the provider's URLs and parameters. For other providers, set `authorizeUrl` and `tokenUrl` (and, if needed, `scopeParam`, `scopeSeparator`, `authorizeParams`, `tokenResponsePath`).
- `tokens: "viewer"`: every signed-in viewer connects their own account. `tokens: "installer"`: a database owner connects one shared account that every allowed viewer uses.
- Register Flamingo's callback URL with the provider's OAuth app: `https://flamingo.semistrict.com/oauth/apis/callback` (`apis_manage` `install` and `list` return it).

In the page, connect from a click handler (Flamingo opens the provider's sign-in in a popup):

```ts
const apis = await site.apis.list();
const github = apis.find((a) => a.id === "github");

connectButton.onclick = async () => {
  const status = await site.apis.connect("github");
  if (status.connected) loadRepos();
};

// Later: site.apis.disconnect("github")
```

Calling an OAuth API that is not connected fails with `API_NOT_CONNECTED`.

## Secrets (`$secret`)

Any document field can hold a write-only secret. Write the plaintext as `{ "$secret": "<value>" }`; Flamingo encrypts it and every read afterwards (RPC, MCP, live queries, the Inspector) shows only a marker:

```json
{ "$secret": true, "hint": "…f3a9", "setAt": "2026-12-05T10:00:00.000Z" }
```

Writing the marker back unchanged keeps the stored value, so updating other fields of a document is safe. Secrets shorter than 12 characters get no hint. Keys on the path to a secret cannot contain `.`, `[` or `]`. Nobody can read a secret back, including owners and agents. Flamingo uses it only to call the API. Secrets are not copied with [templates](templates.md): copies have `null` there until an owner sets them again.

### Letting a Person Type the Secret

An agent should not handle secrets it does not already hold. Instead it calls `apis_manage({ action: "request_secret", ... })` and gives the returned one-time link to a database owner, who types the value into a Flamingo page:

1. `apis_manage({ action: "install", ... })` with the secret field set to `null`.
2. `apis_manage({ action: "request_secret", databaseId, path: "flamingo:apis/stripe", field: "auth.headers.Authorization" })` returns a link valid for one hour.
3. The owner opens the link (signed in) and saves the value; `apis_manage({ action: "list", databaseId })` then shows `{ "$secret": true }`. Each link works once.

## Who Can Call an API

By default only database owners can call an installed API. Allow others with the `invoke` method in Security Rules:

```rules
match /flamingo:apis/{api} {
  allow invoke: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
```

`invoke` is separate from `read` and `write`: readers of the database do not automatically get to spend your API credentials. To allow some APIs and not others, name each in the path (`match /flamingo:apis/weather { ... }`). Rules see the API document as `resource`, with secrets as markers.

## Agents and Servers

Agents and servers can call installed APIs too, as themselves:

- MCP: `apis_fetch({ databaseId, url, method, headers, body })`.
- HTTP: `ANY /v1/orgs/:orgId/dbs/:databaseId/apis/proxy/<host>/<path>` with `Authorization: Bearer <token>` (the token needs the `data:write` scope).

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `apis_manage` (`action: "install"`) | Install or replace an API (`id`, `api`). Returns unset secret fields and the OAuth callback URL. |
| `apis_manage` (`action: "list"`) | Installed APIs (secrets as markers) and whether each OAuth API is connected for you. |
| `apis_manage` (`action: "remove"`) | Uninstall an API, deleting its secrets and every OAuth connection. |
| `apis_fetch` | Call an installed API as yourself. |
| `apis_manage` (`action: "request_secret"`) | One-time link for a person to type a secret into a document field. |

Each call through an API counts one `api.call` operation.
