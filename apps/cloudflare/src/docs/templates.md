# Templates

A **template** is a database you can copy. Starting from one gives you a new database in your organization with everything the template has:

- its Security Rules, indexes and index settings,
- every document, in every collection and subcollection,
- its files (copied, so the template and your copy never share storage),
- its live app in `flamingo:pages`.

The new database is yours: you are its owner, its documents are owned by you, and changing it never affects the template.

## Start From a Template

- **One click:** template buttons in these docs (like **[Use the Agent Board template →](/templates/agent-board/use)**) create the copy and open it in the Database Inspector. You'll be asked to sign in first if needed; the copy goes into your active organization.
- **From an agent:** call `templates_list` to see what's available, then `database_create`:

```json
{ "tool": "database_create", "arguments": { "name": "agent-board", "template": "agent-board" } }
```

`template` is either a featured template's short name (like `agent-board`) or the `orgId/databaseId` shown by `templates_list`.

- **From the SDK:** `await client.tenant.createDatabase({ name: "agent-board", template: "agent-board" })`.

## Share Your Own Database as a Template

Owners and developers can make any database a template for everyone in their organization:

```json
{ "tool": "database_template_set", "arguments": { "databaseId": "db_...", "template": { "title": "Support inbox", "description": "Tickets, macros and an agent triage queue." } } }
```

Pass `"template": null` to stop sharing it. Organization templates are visible only to your organization; Flamingo also features a few public templates that anyone can use.

A few things are never copied: who has which database role, agent sessions, and history. Templates can hold up to 2,000 documents and cannot contain `$identity` values (they are sealed to the database that created them).
