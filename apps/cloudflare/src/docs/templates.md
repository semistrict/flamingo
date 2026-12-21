# Templates & Clones

A **template** is a database you can copy. Starting from one gives you a new database in your organization with everything the template has:

- its Security Rules, indexes and index settings,
- every document, in every collection and subcollection,
- its files (copied, so the template and your copy never share storage),
- its live app in `flamingo:pages`.

The new database is yours: you are its owner, its documents are owned by you, and changing it never affects the template.

## Start From a Template

- **One click:** template buttons in these docs (like **[Use the Agent Board template →](/templates/agent-board/use)**) show what you'll get; **Create my copy** creates it and opens it in the Database Inspector. You'll be asked to sign in first if needed; the copy goes into your active organization.
- **From the console:** under **Databases**, pick a template in **Start from** before you create the database. The name defaults to the template's title.
- **From an agent:** call `org_inspect({ section: "templates" })` to see what's available, then `database_manage`:

```json
{ "tool": "database_manage", "arguments": { "action": "create", "name": "agent-board", "template": "agent-board" } }
```

`template` is either a featured template's short name (like `agent-board`) or the `orgId/databaseId` shown by `org_inspect({ section: "templates" })`; `name` is optional and defaults to the template's title. To retry safely, pass your own `id`: if that database already exists you get it back unchanged.

- **From the SDK:** `await client.org.createDatabase({ name: "agent-board", template: "agent-board" })`.

## Share Your Own Database as a Template

Owners can make any database a template for everyone in their organization. In the console, open the database and use its **Template** tab: give it a title and description, then **Share with organization**. Databases you share show a **Template** badge in your database list.

From an agent:

```json
{ "tool": "database_manage", "arguments": { "action": "update", "databaseId": "db_...", "template": { "title": "Support inbox", "description": "Tickets, macros and an agent triage queue." } } }
```

Pass `"template": null` (or **Stop sharing**) to stop sharing it. Organization templates are visible only to your organization; Flamingo also features a few public templates that anyone can use. Editing a public template's title or description keeps it public.

A few things are never copied: who has which database role, agent sessions, history, and `$secret` values. Templates can hold up to 2,000 documents (8 MiB of JSON; files are copied separately and don't count), cannot contain `$identity` values (they are sealed to the database that created them), and are self-contained: a `$dbRef` to the template itself points at each copy, and one to any other database blocks copying. For a larger copy within your organization, [clone the database](#clone-a-database-in-your-organization) instead.

## Clone a Database in Your Organization

To duplicate a database (a staging copy, an experiment, a fresh start for another team, your own copy of a colleague's side panel) without sharing it as a template, clone it. A clone is a new database in the same organization with the source's Security Rules and index settings, every document, its files, and its live app. You own the clone; the source is untouched.

- **From the console:** under **Databases**, use **Clone** on the database and name the copy.
- **From an agent:**

```json
{ "tool": "database_manage", "arguments": { "action": "clone", "databaseId": "db_...", "name": "billing (staging)" } }
```

`name` defaults to `<source name> (copy)` and `folderId` to the source's folder (`null` puts it in Unfiled). To retry safely, pass your own `id`: if that database already exists you get it back unchanged.

- **From the SDK:** `const { database, copied } = await client.org.cloneDatabase({ databaseId: "db_..." })`.
- **From the CLI:** `npx @semistrict/flamingo database clone "billing (staging)" --db db_...`.
- **From an app that shows a page as its side panel:** see [Side Panels](hosted-sites.md#side-panels-pages-inside-another-app).

**What you get depends on what you may read.** An owner's clone has every document. Any other member can clone a database too, and gets the documents and files its Security Rules let them read, one by one and as part of their collection (`allow get` and `allow list`). The result says `partial: true` when something was left out, without saying what. The clone also has the source's rules and pages. A member who may read none of it gets `RULE_DENIED`. The source's audit log records each clone (`database.clone`). Clones have no size cap and keep `$dbRef`s to your organization's other databases; a `$dbRef` to the source itself points at the clone. Like templates, clones never copy database roles, agent sessions, checkpoints, history, or `$secret` values (re-enter them with `apis_manage({ action: "request_secret" })`), and `$identity` values are left out (set to `null`, counted in `copied.clearedIdentities`) because they are sealed to the database that created them.
