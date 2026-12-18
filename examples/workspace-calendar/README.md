# Week ahead

Show the signed-in viewer's next seven days using the [Google Calendar MCP server](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server). The page calls [list_events](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/list_events) through the named `agenda` capability. It displays dates, times and titles in the browser without writing event data to Flamingo records.

## Deploy the project

Use a CLI built from this checkout, sign in and select your organization. From this directory run

```sh
flamingo sync . --create
flamingo org inspect connections
```

Open the site and select **Set up Google Calendar** to launch Flamingo's trusted in-place access modal (or open the connections URL from `flamingo org inspect connections`). The site explains setup until its request is approved, and once connected lets you pick or switch the scoped Google Calendar without leaving the page. The project contains no credentials. An agent can install it without access to anyone's calendar.

## Register once per organization

1. Click **Set up Google Calendar** directly on the site (or open **Settings → Connections** and find your database under **Database requests**). The example supplies the connection name and API host.
2. Follow [Google’s Calendar MCP setup](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server) to enable the Calendar API and MCP service. Create a **Web application** OAuth client for the AI-powered agent. Configure the consent screen and add test users when required. Copy the redirect URI from Flamingo. Enter the client ID and secret directly in Settings, then select **Create and review access**.
3. Verify the exact path `/mcp/v1`, POST method, `list_events` tool and `calendar.events.readonly` scope. Choose **Approve access**. If the registration already exists, its maintainer can skip setup and choose **Review access**. Use **Maintainers** to add another member by name.
4. On the site, select **Connect Google Calendar** (or **Check again**). Flamingo's Shell modal guides you through signing in with your own Google account and optionally picking a specific calendar (`kind: "calendar"`). Once connected, use **Switch calendar** in the header to change the scoped calendar at any time. Flamingo also requests OpenID and email to identify the selected account. Workspace administrators may need to enable MCP or approve the OAuth application.

The application asks for a seven-day window. The grant permits the tool's other supported arguments too. Treat the database owners as trusted with event details returned by this tool. Review the page and rules before authorizing.

## Use the CLI or MCP

Sign in with `flamingo login --connections` or request `connections:manage` from your interactive MCP client. Use `connections_inspect` to get the callback URL. Register the Google web client with that redirect URI, then run

```sh
flamingo connections manage create --name workspace-calendar \
  --registration '{"kind":"oauth2","preset":"google","host":"calendarmcp.googleapis.com","clientId":"YOUR_CLIENT_ID"}'
flamingo connections inspect
```

Follow the private link to supply the secret before inspecting. Review the request for this database. Save the request’s `approval` object as `approval.json` outside the project and run `flamingo connections manage --input @approval.json`, or pass the object directly to `connections_manage`. Run `flamingo connections connect --api agenda --db "$DB"` or open the link from `connections_connect({databaseId,api:"agenda"})`. Each viewer authorizes their own Google account.

## Try a second database

Sync the example into a second fresh database in the same organization. Approve its request under the same registration. A viewer whose Google authorization is still valid can approve this second database within Flamingo. **Disconnect here** affects just that database. The connection manager can disconnect the account across the organization.
