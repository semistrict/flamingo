# Database Tools (`flamingo:tools`)

A **tool** is a server-side function that belongs to one database. Database owners and developers write it; agents (MCP `tools_call`), hosted pages (`db.tools.call`) and clients call it by name. Use tools when callers should be able to do something without being allowed to do its parts:

- Let members vote once in a poll, when they may not write the vote count themselves.
- Give an agent one `create_ticket(title, priority)` instead of a sequence of raw writes it could get wrong.
- Keep a multi-document change consistent: a `mutation`'s writes apply together, and only if nothing it read changed.
- Call an outside API, store what it returned, and keep the credential out of every page.

Each tool runs in an isolate of its own, with no network and no access to anything except its `ctx`. It always **acts as its caller**: every read and write is checked by Security Rules, which see the running tool as `request.auth.token.flamingo.tool`.

## A Tool

Each document in `flamingo:tools` is one tool, named by its document ID:

```json
{
  "description": "Vote once in a poll.",
  "kind": "mutation",
  "input": {
    "type": "object",
    "properties": { "poll": { "type": "string" } },
    "required": ["poll"]
  },
  "source": "export default async (input, ctx) => { ... }"
}
```

| Field | Description |
| :--- | :--- |
| `description` | What the tool does (agents read it). |
| `kind` | `query`, `mutation` or `action` (below). |
| `input` | JSON Schema of the input object (default: any object). Invalid input fails with `INVALID_QUERY` before the tool runs. |
| `output` | Optional JSON Schema of the result, checked after it returns. |
| `visibility` | `public` (default) or `internal`: only other tools may call an internal tool. |
| `source` | One ES module (at most 256 KiB) whose default export is `async (input, ctx) => result`. It cannot import other modules. |

Install one with MCP `tools_manage({ action: "install", databaseId, name, tool })`, `flamingo sync` (below), or any write to `flamingo:tools`. Only owners and developers can install or remove tools. Flamingo validates every definition and loads its source before saving it, so a tool that does not parse, or has no default export function, is refused.

```js
// tools/vote.js
export default async (input, ctx) => {
  const poll = await ctx.db.get(`polls/${input.poll}`);
  if (!poll) throw new Error("no such poll");
  if (poll.data.voters.includes(ctx.auth.uid)) throw new Error("already voted");
  await ctx.db.update(poll.path, { votes: { $inc: 1 }, voters: { $addUnique: [ctx.auth.uid] } });
  return { votes: poll.data.votes + 1 };
};
```

## Kinds

| Kind | May | Consistency |
| :--- | :--- | :--- |
| `query` | Read. | Each read sees the database as it is then. |
| `mutation` | Read and write. No outside APIs. | Its writes apply **together, once it returns**, and only if nothing it read changed meanwhile. Otherwise Flamingo runs it again (up to 5 times), then fails with `VERSION_CONFLICT`. |
| `action` | Read, write (each write applies at once), call outside APIs. | None beyond each call. An action is never run again. |

A mutation can run more than once, so it must have no other effects: it cannot call outside APIs. Its writes return `{ pending: true, path }` because nothing is written until it returns. It reads the database as it was before its own writes, so reading a document after writing it (or querying where it wrote) fails. Read first, then write.

Calling a query needs the `data:read` scope; mutations and actions need `data:write`.

## `ctx`

| Member | Description |
| :--- | :--- |
| `ctx.auth` | The caller: `{ uid, principalType, name, roles, agent, session, tool }`. |
| `ctx.db.get(path)` | One document, or `null`. |
| `ctx.db.query(query)` | Same query shape as `records_query`: `{ collection, where, orderBy, limit, cursor, search, vector, ... }`. |
| `ctx.db.create(collection, data, { id })` | Create a document. |
| `ctx.db.update(path, patch, { ifVersion })` | Patch a document (with `$inc`, `$addUnique`, `$remove`, `$unset`, `$serverTimestamp`). |
| `ctx.db.delete(path, { ifVersion })` | Delete a document. |
| `ctx.db.batch(operations)` | Several operations at once (`records_mutate`'s shape, preconditions included). |
| `ctx.tools.call(name, input)` | Call another tool, as the same caller. |
| `ctx.fetch(url, init)` | Actions only: call an outside API installed in [`flamingo:apis`](page-apis.md). Plain `fetch()` does the same. |

Errors from `ctx` are `FlamingoError`s with `code`, `message`, `details` and `hint`. If a tool lets one propagate, its caller gets that error unchanged (for example `RULE_DENIED`). Anything else the tool throws reaches its caller as `TOOL_ERROR`, with `details.stack`.

Tools never write the `flamingo:` collections (so a tool cannot rewrite tools, pages or API credentials) or extension namespaces (`ext:*`), whoever calls them.

Queries call only queries. Mutations call queries and mutations, which join the calling mutation: their reads are checked and their writes applied when it commits. If a call inside a mutation fails, nothing it (or any call it made) wrote is applied, even when the caller catches the error. Await every `ctx` call (use `Promise.allSettled` rather than `Promise.all`, which stops waiting at the first failure): a mutation that returns while a tool it called is still running commits nothing (`INVALID_QUERY`), and a write made after its mutation returned, or by a call inside one that failed, is refused. Actions call any tool. Tools call tools at most 8 deep, and one call may make at most 64 nested tool calls and 50 outside API calls.

Module-level variables are kept between calls of the same tool in the same database. Never keep caller data there.

## Who Can Call a Tool

By default only owners and developers can call tools. Allow others with the `invoke` method in Security Rules, which sees the tool's document as `resource`:

```rules
match /flamingo:tools/{tool} {
  allow invoke: if request.auth != null && tool in ["vote", "results"];
}
```

To let a tool do what its callers cannot, grant it in rules by name:

```rules
match /polls/{poll} {
  allow read: if request.auth != null;
  allow update: if request.auth.token.flamingo.tool == "vote";
}
```

`tools_manage({ action: "list" })`, `db.tools.list()` and `listTools()` return only the tools the caller may call.

## Calling Tools

- **MCP / CLI:** `tools_call({ databaseId, name, args })` (`flamingo tools call --name vote --args '{"poll":"p1"}'`) returns `{ result }`, plus `logs` (the tool's console output) for owners and developers.
- **Hosted pages and clients:** `@flamingo/client`:

  ```ts
  const { db } = await createSiteClient(); // or createClient({ ... })
  const { votes } = await db.tools.call("vote", { poll: "p1" });
  const tools = await db.tools.list();
  ```

- **Cap'n Web RPC:** `database.callTool(name, input)` and `database.listTools()`.

## Running Code (`tools_run`)

`tools_run({ databaseId, code, args })` runs `code`, the body of `async (input, ctx) => { ... }`, in a fresh isolate, as you (`args` is its `input`). It acts like an action without a name: every read and write is checked as yours, writes apply at once, and outside APIs go through `ctx.fetch`. Its `return` value is the result. Agents use it to do many reads, writes and tool calls in one step instead of one MCP call each:

```js
const { records } = await ctx.db.query({ collection: "tasks", where: { status: "open" }, limit: 100 });
for (const task of records) {
  if (task.data.due < input.today) await ctx.db.update(task.path, { status: "overdue" });
}
return records.length;
```

It needs the `data:write` scope.

## Projects (`flamingo sync` / `flamingo pull`)

In a project directory, each tool is a pair of files in `tools/`: `<name>.js` (the source) and `<name>.jsonc` (the rest of the definition):

```jsonc
// tools/vote.jsonc
{
  "description": "Vote once in a poll.",
  "kind": "mutation",
  "input": { "type": "object", "properties": { "poll": { "type": "string" } }, "required": ["poll"] }
}
```

`flamingo sync` installs the tools that differ from the database's; with `--prune` it also removes tools the project does not have. `flamingo pull` writes the database's tools into `tools/`.

## Logs, Limits and Accounting

- A tool's `console.*` output (up to 50 lines per run) and its failures go to the database log as `source: "tool"`, with the tool's name as `route` (`logs_read({ sources: ["tool"] })`).
- Time: 10 s per run for queries and mutations (per attempt), 60 s for actions and `tools_run`, then `TOOL_TIMEOUT`. CPU time: 5 s for queries and mutations, 30 s for actions.
- A mutation that writes may read at most 100 documents and queries.
- Each call counts one `tool.call` operation, besides the reads and writes the tool makes.
- Installing and removing tools is recorded in the audit log (`tools.install`, `tools.remove`).

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `tools_manage` (`action: "list"`) | Tools you may call, with kinds and input schemas. |
| `tools_manage` (`action: "get"`) | One tool's whole definition, source included. |
| `tools_manage` (`action: "install"`) | Install or replace a tool (`name`, `tool`). |
| `tools_manage` (`action: "remove"`) | Uninstall a tool. |
| `tools_call` | Call a tool as yourself. |
| `tools_run` | Run code against the database as yourself. |
