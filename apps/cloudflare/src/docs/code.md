# Code & Stored Bindings (`code_execute`, `flamingo:bindings`)

Agents work with a database by **writing code** against the database's **stored bindings**. These are server-side objects its owners and developers write, and they are the only way that code reaches data. `code_execute` runs one JavaScript module, as you, in an isolate of its own:

```js
export default async function (env) {
  const overdue = await env.Tasks.overdue("2026-12-07");
  for (const task of overdue) await env.Tasks.close(task.path, "overdue");
  console.log("closed", overdue.length);
  return overdue.length;
}
```

The return value (JSON) is the result, and `console.*` output comes back as `logs`. One run can make many binding calls, where separate tool calls would take one round trip each.

## `env`

| Entry | What it is |
| :--- | :--- |
| `env.CALLER` | Who the code acts as (read only): `{ uid, principalType, name, roles, agent, session, binding }`. |
| `env.<NAME>` | Each stored binding you may use: `await env.Tasks.close("tasks/t1", "done")`. |

That's all. `code_execute` code has **no `env.DB` and no network**: reading, writing and outside API calls happen inside bindings, which decide what callers can do. Call `code_describe({ databaseId })` to see what `env` holds (each binding's description and methods), and `code_describe({ databaseId, name })` for its TypeScript declarations, before writing code. Errors from `env` are `FlamingoError`s with `code`, `message`, `details` and `hint`.

## Stored Bindings

A stored binding is a document in `flamingo:bindings`, named by its ID, whose source exports a class. Its methods become `env.<NAME>.<method>()` in `code_execute` code and in other bindings. Owners and developers install them; the source must load and export a class with at least one method, or Flamingo refuses to save it.

```js
// flamingo:bindings/Votes, field "source"
export default class Votes {
  /** Vote once in a poll, as whoever calls. */
  async cast(poll) {
    const doc = await this.env.DB.get(`polls/${poll}`);
    if (!doc) throw new Error("no such poll");
    const voter = this.env.CALLER.uid;
    if (doc.data.voters.includes(voter)) throw new Error("already voted");
    await this.env.DB.update(doc.path, { votes: { $inc: 1 }, voters: { $addUnique: [voter] } });
    return doc.data.votes + 1;
  }

  async tally(poll) {
    return (await this.env.DB.get(`polls/${poll}`)).data.votes;
  }
}
```

Inside a binding, `this.env` holds:

| Entry | What it is |
| :--- | :--- |
| `this.env.DB` | The database, as the caller: `get(path)`, `query(query)`, `create(collection, data, { id })`, `update(path, patch, { ifVersion })`, `delete(path, { ifVersion })`, `batch(operations)`. Security Rules and the credential's scopes check every call. `code_describe({ name: "DB" })` gives its TypeScript declarations. |
| `this.env.CALLER` | As above, with `binding` set to this binding's name. |
| `this.env.<NAME>` | The other bindings the caller may use. |

Plain `fetch(url)` in a binding reaches the [outside APIs](page-apis.md) installed in `flamingo:apis`, with Flamingo adding the credential; anything else fails.

| Field | Description |
| :--- | :--- |
| `description` | What it offers (shown by `code_describe`). |
| `source` | One ES module (at most 256 KiB) whose default export is a class. Its methods, except those starting with `_`, are its API. It cannot import other modules. |
| `types` | Optional TypeScript declarations of its API, shown by `code_describe({ name })`. |

Each call runs in the binding's own isolate, reused between calls in the same database. Module-level variables survive between calls, so never keep caller data in them. A binding always **acts as its caller**: its `this.env.DB` is the caller's database, with `request.auth.token.flamingo.binding` set to the binding's name. Arguments and results travel as JSON. Bindings call bindings at most 8 deep, and one `code_execute` run makes at most 64 binding calls and 50 outside API calls.

## Who Can Use a Binding, and Locking Data Down

`env.<NAME>` is in your `env` only if `allow invoke` admits you, which by default means owners and developers:

```rules
match /flamingo:bindings/{binding} {
  allow invoke: if request.auth != null && binding in ["Votes"];
}
```

To let a binding do what its callers cannot, grant it in rules by name:

```rules
match /polls/{poll} {
  allow read: if request.auth != null;
  allow update: if request.auth.token.flamingo.binding == "Votes";
}
```

With these rules, members can't edit `polls` themselves, but they can vote, once each, through `env.Votes.cast(...)`. A credential without `data:write` cannot write, even through a binding. To make bindings the **only** way to reach a collection, from any client and not just code, allow it only when a binding is acting: `allow read, write: if request.auth.token.flamingo.binding != null;`.

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `code_execute` | Run a module (`export default async function (env) { ... }`) as yourself; returns `{ result, logs }`. Needs `data:read`; bindings' writes need `data:write`. |
| `code_describe` | What `env` holds for you, or one entry in full (`name`): TypeScript declarations, and a binding's source when Security Rules let you read its document. |
| `bindings_manage` (`action: "get"`) | One binding's document. |
| `bindings_manage` (`action: "install"`) | Install or replace a binding (`name`, `binding`; `db:manage`). |
| `bindings_manage` (`action: "remove"`) | Uninstall a binding (`db:manage`). |

## Logs, Limits and Accounting

- Console output (up to 100 lines per run) and failures of code and bindings go to the database log as `source: "code"`, with the binding's name (or `code_execute`) as `route` (`logs_read({ sources: ["code"] })`). The output of your own code also comes back in the result; a binding's output stays in the log.
- Each run and each binding call may take 60 s and use 30 s of CPU time; after that it fails with `CODE_TIMEOUT`, and its `env` stops working. Code that throws fails with `CODE_ERROR` (`details.stack`, and `details.binding` when it was a binding). A Flamingo error that code lets through (such as `RULE_DENIED`) reaches you unchanged.
- Each run counts one `code.execute` operation, and each binding call one `binding.call`, besides the reads and writes bindings make.
- Installing and removing bindings is recorded in the audit log (`bindings.install`, `bindings.remove`).
