# Code & Stored Bindings (`code_execute`, `bindings/*.ts`)

Agents work with a site by **writing code**, as themselves, against its database (`env.DB`, under Security Rules) and its **stored bindings**: live server-side objects the site's owners deploy via Git (`bindings/*.ts`). `code_execute` runs one TypeScript or JavaScript module as you in a fresh sandbox:

```ts
export default async function (env) {
  const overdue = await env.TASKS.overdue("2026-12-07");   // Task objects, not data to pass back
  await Promise.all(overdue.map((task) => task.close("overdue")));
  await env.TASKS.get("t42").assign("ada");                // pipelined: one round trip
  const { records } = await env.DB.query({ collection: "notes" });   // as you: Security Rules apply
  console.log("closed", overdue.length, "notes", records.length);
  return overdue.length;
}
```

Bindings are objects, not endpoints. Their methods can return other objects (an `RpcTarget` or a function), and those come back **by reference**: you call their methods directly, pass them back as arguments, and a call on a result you haven't awaited yet is pipelined into the same round trip. Plain values (records, numbers, arrays of them) come back as copies. The run owns every object you get, and lets go of them all when it ends, so you never dispose anything. The return value of your module (JSON) is the result, and `console.*` output comes back as `logs`.

Hosted sites and clients use the same bindings through `db.env()` (see [Pages and Clients](#pages-and-clients-dbenv)). The `issue-tracker` [template](templates.md) is a whole site built this way: its `TRACKER` binding hands agents teams, cycles, and issues as objects.

## `env`

| Entry | What it is |
| :--- | :--- |
| `env.CALLER` | Who the code runs for (read only): `{ uid, principalType, name, roles, teams, team_leads, is_guest, agent, session }`. |
| `env.DB` | The site's database as you, **Security Rules enforced** (`get`, `query`, `create`, `update`, `delete`, `batch`), exactly as a page's `env.DB`: your token's scopes apply, and the reserved `flamingo:` collections are read-only. |
| `env.<NAME>` | Each Git-deployed stored binding you may use: one live instance of its class for this run. |

That's all: `env` is the same one a page gets for the same person ([Pages and Clients](#pages-and-clients-dbenv)). Code has **no network**: outside API calls happen inside bindings, which also read and write past Security Rules and decide what callers can do. Call `code_describe({ siteId })` to see what `env` holds (each binding's description and methods), and `code_describe({ siteId, name })` for its TypeScript declarations, before writing code. Every member of a binding is reached over RPC, so where a declaration says `get title(): string` or `summary(): IssueSummary`, you `await` it. Errors from `env` are `FlamingoError`s with `code`, `message`, `details`, and `hint`.

Flamingo erases types and never checks them: a type error is no error, and code runs as the JavaScript it amounts to. Code that does not parse fails with `CODE_ERROR`, naming the line and column.

## Pages and Clients: `db.env()`

Hosted pages and apps get the same `env`, as whoever is signed in, over the connection they already have: bindings are passed to them as the objects they are, so a page calls the same methods an agent's code does, and the calls go straight to the binding.

```js
// Inside a hosted site page
import { createSiteClient } from "/__flamingo/client.js";
const { db } = await createSiteClient();
const env = await db.env();
await env.TRACKER.issue("ENG-104").move("done");    // pipelined: one round trip
console.log(env.CALLER.name);                        // the viewer
await env.DB.query({ collection: "notes" });         // the viewer's database: Security Rules apply
```

| Entry | What it is |
| :--- | :--- |
| `env.CALLER` | The page's viewer, or the client's credential's principal: `{ uid, principalType, name, roles, teams, team_leads, is_guest, agent, session }`. |
| `env.DB` | The database as them, **Security Rules enforced** (`get`, `query`, `create`, `update`, `delete`, `batch`); a page still can't write the `flamingo:` collections. |
| `env.<NAME>` | Each stored binding `allow invoke` admits them to: the binding's own object, trusted server code like any binding. |

- **Clients:** `createClient({ url, orgId, siteId, getToken }).env()` opens a WebSocket of its own; `env.close()` closes it. Its credential needs `data:read`.
- **One instance per connection.** Each binding is started the first time the connection uses it and shared by every call after, until the page goes away, `env.close()`, or the connection breaks (then call `db.env()` again). There is no run deadline; each call keeps its 30 s of CPU time. An instance can stop whenever its connection does, so keep what matters in the database, not in its fields.
- **TypeScript:** `db.env<{ TRACKER: Tracker }>()`, with the declarations `code_describe` shows.
- **Errors:** a failed call on `env` rejects with an `Error`; `toFlamingoError(err)` (from the client) gives its `code`, `message`, `details`, and `hint`. A binding's own refusal (`throw new Error("already voted")`) is `CODE_ERROR` with its message unchanged; a Flamingo error it lets through (say `INVALID_QUERY` from its `this.env.DB`) keeps its code.
- The same `allow invoke` rule decides which bindings are in `env`, with the viewer (or the credential) as `request.auth`; owners get every binding, as they bypass every rule.

## Stored Bindings (Deployed via Git)

A stored binding is a TypeScript module in your site's Git repository (`bindings/*.ts`) whose default export is a class. Its name comes from the file (`bindings/guest-list.ts` is `env.GUEST_LIST`) and its description from the comment on the class: nothing has to be declared. Site owners commit and push them (`npx @semistrict/flamingo deploy` or `git push`); each module must compile, load, and export a class with at least one method, or the Git push is rejected before activation.

```ts
// bindings/tasks.ts
import { RpcTarget } from "cloudflare:workers";

class Task extends RpcTarget {
  #db: FlamingoDatabase;
  #record: FlamingoRecord;
  constructor(db: FlamingoDatabase, record: FlamingoRecord) {
    super();
    this.#db = db;
    this.#record = record;
  }
  get title(): string {
    return String(this.#record.data.title);
  }
  /** Close it, saying why. */
  async close(reason: string): Promise<void> {
    await this.#db.update(this.#record.path, { status: "closed", reason });
  }
  async assign(uid: string): Promise<void> {
    await this.#db.update(this.#record.path, { assignee: uid });
  }
}

/** Tasks, as objects. */
export default class Tasks {
  declare private env: BindingEnv;

  /** Open tasks due before `today` (YYYY-MM-DD). */
  async overdue(today: string): Promise<Task[]> {
    const { records } = await this.env.DB.query({ collection: "tasks", where: { status: "open", due: { $lt: today } } });
    return records.map((record) => new Task(this.env.DB, record));
  }

  async get(id: string): Promise<Task> {
    const record = await this.env.DB.get(`tasks/${id}`);
    if (!record) throw new Error(`no task ${id}`);
    // Bindings decide for themselves what their caller may do.
    if (!this.env.CALLER.roles.includes("editor") && record.data.owner !== this.env.CALLER.uid) throw new Error("not your task");
    return new Task(this.env.DB, record);
  }
}
```

What calls a binding without a page or an agent is declared in `flamingo.jsonc`:

```jsonc
{
  // Optional declarative cron schedules for binding methods (reconciled atomically on Git push)
  "schedules": [
    { "name": "close-overdue", "bindingName": "TASKS", "method": "sweep", "schedule": "0 3 * * *" },
  ],
  // Optional calls because of documents (see Triggers below)
  "triggers": [
    { "name": "task-done", "match": "tasks/{task}", "on": ["update"], "bindingName": "TASKS", "method": "onTaskChange" },
    { "name": "reminders", "match": "tasks/{task}", "at": "remindAt", "bindingName": "TASKS", "method": "onReminder" },
  ],
}
```

**Its declarations are its documentation.** `code_describe({ siteId, name: "TASKS" })` (or `npx @semistrict/flamingo code types TASKS`) shows agents the declarations Flamingo extracts from the source: the exported class, the classes and types its methods return, and their doc comments, never private state or helpers. Each module is read on its own, without checking, so annotate the parameter and return types of what agents call: where one is missing, the declaration shows what Flamingo can infer, or `unknown`. `BindingEnv`, `FlamingoDatabase`, `FlamingoRecord`, and `FlamingoCaller` are the declarations `code_describe({ siteId, name: "DB" })` gives.

Code reaches the class's methods, except those starting with `_`; of the objects it returns, everything on their prototype (keep helpers in `#private` fields and methods). It never reaches an instance's fields, `this.env` included. Inside a binding, `this.env` (also the constructor's argument) holds:

| Entry | What it is |
| :--- | :--- |
| `this.env.DB` | The site's database, with **no Security Rules**: `get(path)`, `query(query)`, `create(collection, data, { id })`, `update(path, patch, { ifVersion })`, `delete(path, { ifVersion })`, `batch(operations)`, `transaction(attempt)` (see [Transactions](#transactions-read-then-write)), and `watch(query, onChange)` (see [Pushing Changes](#pushing-changes-no-polling)). `code_describe({ siteId, name: "DB" })` gives its TypeScript declarations. |
| `this.env.CALLER` | Who the run is for, as above. |
| `this.env.<NAME>` | Every other stored binding (`allow invoke` applies to callers, not to bindings). |

Plain `fetch(url, init)` in a binding reaches the [outside APIs](page-apis.md) declared in `apis/*.jsonc`, with Flamingo adding the credential; anything else fails. Pass `{ headers: { "X-Flamingo-Api": "<apiId>" } }` to target a specific API explicitly (see the `cloudflare-ops` template's `bindings/cloudflare.ts` and `templates/aws-ops/bindings/aws-ops.ts`).

| Field | Description |
| :--- | :--- |
| `description` | What it offers (shown by `code_describe`). |
| `source` | Relative path in Git to one TypeScript (or JavaScript) module, at most 256 KiB, whose default export is a class. It can import `cloudflare:workers` (for `RpcTarget`), nothing else. |

Each binding you use gets **one instance per run** (per connection, for pages and clients), started the first time the run touches it, and shared by your code and the other bindings. Its fields last for the run, and nothing outlives it: once the run ends, the instance and every object it handed out stop working.

## Transactions: Read, Then Write

When what a binding writes depends on what it read, someone else may write in between. `this.env.DB.transaction(attempt)` makes the two one step:

```ts
async take(seat: string): Promise<void> {
  const { uid } = this.env.CALLER;
  await this.env.DB.transaction(async (tx) => {
    const [record, mine] = await Promise.all([tx.get(`seats/${seat}`), tx.get(`takers/${uid}`)]);
    if (!record || record.data.by) throw new Error("that seat is not free");
    if (mine) throw new Error("you have a seat already");
    tx.update(record.path, { by: uid });
    tx.create("takers", { seat }, { id: uid! });
  });
}
```

- `tx` has `get`, `query`, `create`, `update`, `delete` and `batch`. Its writes (up to 500) are applied together once `attempt` returns; if it throws, none is.
- **If a document it read has changed by then, nothing is written and `attempt` runs again**, up to 8 times before the `VERSION_CONFLICT` is yours. That goes for documents that were not there, too: of two callers who both find `takers/{uid}` missing, one creates it and the other starts over. So `attempt` should do nothing else that lasts, such as a `fetch`.
- A query's results count as read; a document that only starts to match later does not. Where there may be only one of something, put what makes it unique in its path and `get` that.
- Read before you write: `tx` refuses to `get` a document it wrote, or to `query` after any write. Use `tx`, not `this.env.DB`, for all of it.
- When a write needs no reading (`{ $inc: 1 }`, `{ $addUnique: [...] }`), `update` or `batch` alone does it, and never has to start over.

## Pushing Changes (No Polling)

A page or app never needs to ask a binding again and again whether something changed: the binding tells it. Functions cross by reference, so a caller hands a binding a callback, and the binding calls it whenever something changes. A binding learns of changes with `this.env.DB.watch(query, onChange)`, which follows a live query on the database's own live query engine, with no Security Rules, like the rest of `this.env.DB`:

```ts
// In the binding
async follow(onTotal: (total: number) => void): Promise<void> {
  const votes = new Map<string, FlamingoRecord>();
  await this.env.DB.watch({ collection: "votes" }, async (event) => {
    if (event.type === "snapshot") {
      votes.clear();
      for (const record of event.records) votes.set(record.path, record);
    } else if (event.type === "delete" || event.type === "leave") votes.delete(event.record.path);
    else if (event.type !== "error") votes.set(event.record.path, event.record);
    await onTotal([...votes.values()].reduce((sum, r) => sum + Number(r.data.n), 0));
  });
}

// In the page
const env = await db.env();
await env.TALLY.follow((total) => render(total));   // now, and after every change, whoever makes it
```

- `onChange` gets a `snapshot` (the records matching now), then each change in order (`create`, `update` with its `previous`, `delete`, `enter`, `leave`), one at a time: the next waits until the previous `onChange` settled. When the engine can't catch up, or the connection to it drops for good, the watch starts over with a fresh `snapshot`, or ends with an `error` event.
- A watch lasts until its `close()`, or until the binding instance stops: when the page goes away or the client's `env.close()` (a connection's instance), or when the run ends (`code_execute`). Callbacks a caller passes stay usable for as long as the instance does, whether a method of the binding or of an object it returned (an `RpcTarget`) got them: there is nothing to dispose.
- Pass on what the caller may see, not the raw records: the binding decides, as for everything else. The `polls` template pushes each viewer their own poll list, never a ballot.

## Triggers: Calls Because of Documents

A trigger, declared in `flamingo.jsonc`, calls a binding's method with nobody connected and nothing kept open:

```jsonc
"triggers": [
  // After documents are written: any of create, update, delete
  { "name": "notify", "match": "tasks/{task}", "on": ["create", "update"], "bindingName": "TASKS", "method": "onTaskChange" },
  // When the time in a field comes
  { "name": "reminders", "match": "tasks/{task}", "at": "remindAt", "bindingName": "TASKS", "method": "onReminder" },
]
```

```ts
// In the binding
async onReminder({ params, record }: FlamingoTriggerEvent): Promise<void> {
  if (this.env.CALLER.principalType !== "service") throw new Error("not yours to call");
  await this.env.DB.create("notices", { task: params.task, text: record!.data.title });
}
```

- **One-off wake-ups are data.** `at` names a field (dots reach into maps) holding an ISO 8601 date and time or a server timestamp. Write the field to be called then, change it to be called at another time instead, clear it (or delete the document) to call it off. The method may set the next time itself. For something that recurs whatever the documents say, use `schedules`.
- **The method gets** `{ trigger, type, path, params, seq, attempt, record }`, with the document as it is when the call is made (`null` once deleted). `type` is `create`, `update`, `delete` or `due`. Writes to one document in quick succession become one call that tells what came of them.
- **At least once.** A call is owed from the very transaction of the write, and made within moments. If the method throws, it is called again after 15 seconds, then after ever longer waits, 8 times in all, before Flamingo gives up and tells the site's owners. So make a repeat harmless: check the state you are about to change, or keep `seq` with what you write.
- **No loops.** What a write trigger's own call writes sets off no write triggers. It does set times, and what a time trigger's call writes sets off write triggers.
- **On deploy,** a new `at` trigger also minds the times documents already hold, those past included; a new `on` trigger starts with the next write. Rolling back to a checkpoint does the same.
- **Methods are public.** Whoever may invoke the binding can call them too, with any event: close it to them (`match /flamingo:bindings/NIGHTLY { allow invoke: if false; }`), check `this.env.CALLER.principalType === "service"` as above, or do only what the database says is due, as the `board` template does.

For calls from outside services (a push, a payment, a message), give the API a [webhook](page-apis.md#webhooks-when-the-service-calls-you): Flamingo checks who sent each one, then calls the binding's method.

A site has at most 20 triggers. `bindings_manage({ siteId, action: "triggers" })` and the Console's Bindings tab show what each still owes and its last error; the failures are in the site log.

## Trust: Bindings Are Server Code

Security Rules govern **direct access from outside**: clients, pages, agents calling `records_*`, and `env.DB` in code and pages. A binding is server code the site's owners deployed via Git, so, like a service key, its `this.env.DB` reads and writes with no rules at all, whatever its caller's credential allows. The binding is where access is enforced, from `this.env.CALLER`.

Who may **use** a binding is up to `flamingo.rules`, since that is outside access: `env.<NAME>` is in your `env` only if `allow invoke` admits you. Without a rule about the binding, everyone who can open the site may use it.

```rules
// Only editors may use this binding.
match /flamingo:bindings/IMPORT {
  allow invoke: if 'editor' in request.auth.token.flamingo.roles;
}

// Nobody reaches polls directly: only through bindings, such as VOTES, which everyone may use.
match /polls/{poll} {
  allow read, write: if false;
}
```

With these rules, people can't read or edit `polls` at all, but they can vote through `env.VOTES`, which decides who may vote and how often. Locking collections down like this makes bindings the only way to them, for every client: pages, apps, and agent code alike.

## MCP Tools & CLI

| Tool | CLI | Purpose |
| :--- | :--- | :--- |
| `code_execute` | `flamingo code run <file>` | Run a TypeScript module (`export default async function (env) { ... }`) for yourself; returns `{ result, logs }`. Needs `data:read`. |
| `code_describe` | `flamingo code types [NAME]` | What `env` holds for you, or one entry in full (`name`): TypeScript declarations (a binding's, extracted from its source), and a binding's source when Security Rules let you read it. |
| `bindings_manage` (`action: "list"`) | `flamingo bindings list` | Read-only list of every Git-deployed binding's definition. |
| `bindings_manage` (`action: "get"`) | `flamingo bindings list` / MCP | One deployed binding's definition and source. |
| `bindings_manage` (`action: "triggers"`) | `flamingo bindings triggers` | The site's triggers, and how they are doing (owners). |

## Logs, Limits and Accounting

- Console output (up to 100 lines) and failures go to the site log as `source: "code"`: your code's under `route: "code_execute"`, each binding instance's under its name, when the run (or a page's or client's connection) ends (`logs_read({ sources: ["code"] })`). The output of your own code also comes back in the result; a binding's stays in the log.
- A run may take 60 s, bindings' work included, and each call to your code or a binding may use 30 s of CPU time. After that it fails with `CODE_TIMEOUT`, and its `env` stops working. Code that throws fails with `CODE_ERROR` (`details.stack`; `details.binding` when a binding failed to start). A Flamingo error that code lets through (such as `INVALID_QUERY` from `this.env.DB`) reaches you unchanged.
- The bindings of one run may call outside APIs at most 50 times (a connection's, as many as quota allows: each call counts).
- Each run counts one `code.execute` operation, and each binding instance it starts one `binding.open`, besides the reads and writes bindings make. A page's or client's `env` counts only its binding instances (`binding.open`) and what they do.
- A watch counts like any live query: `rt.event` for each event delivered, `rt.conn_sec` while it lasts.
- Git pushes that update bindings are recorded in the site's audit log.
