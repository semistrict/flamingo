# Code & Stored Bindings (`code_execute`, `flamingo:bindings`)

Agents work with a database by **writing code**, as themselves, against the database (`env.DB`, under Security Rules) and its **stored bindings**: live server-side objects its owners write. `code_execute` runs one TypeScript or JavaScript module as you in a fresh sandbox:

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

Pages and apps use the same bindings through `db.env()` (see [Pages and Clients](#pages-and-clients-dbenv)). `examples/issue-tracker` is a whole database built this way: its `TRACKER` binding hands agents teams, cycles and issues as objects.

## `env`

| Entry | What it is |
| :--- | :--- |
| `env.CALLER` | Who the code runs for (read only): `{ uid, principalType, name, roles, agent, session }`. |
| `env.DB` | The database as you, **Security Rules enforced** (`get`, `query`, `create`, `update`, `delete`, `batch`), exactly as a page's `env.DB`: your token's scopes apply, and the `flamingo:` collections are read-only (manage pages, bindings and APIs with their MCP tools). |
| `env.<NAME>` | Each stored binding you may use: one live instance of its class for this run. |

That's all: `env` is the same one a page gets for the same person ([Pages and Clients](#pages-and-clients-dbenv)). Code has **no network**: outside API calls happen inside bindings, which also read and write past Security Rules and decide what callers can do. Call `code_describe({ databaseId })` to see what `env` holds (each binding's description and methods), and `code_describe({ databaseId, name })` for its TypeScript declarations, before writing code. Every member of a binding is reached over RPC, so where a declaration says `get title(): string` or `summary(): IssueSummary`, you `await` it. Errors from `env` are `FlamingoError`s with `code`, `message`, `details` and `hint`.

Flamingo erases types and never checks them: a type error is no error, and code runs as the JavaScript it amounts to. Code that does not parse fails with `CODE_ERROR`, naming the line and column.

## Pages and Clients: `db.env()`

Hosted pages and apps get the same `env`, as whoever is signed in, over the connection they already have: bindings are passed to them as the objects they are, so a page calls the same methods an agent's code does, and the calls go straight to the binding.

```js
// A hosted page (flamingo:pages)
import { createSiteClient } from "/__flamingo/client.js";
const { db } = await createSiteClient();
const env = await db.env();
await env.TRACKER.issue("ENG-104").move("done");    // pipelined: one round trip
console.log(env.CALLER.name);                        // the viewer
await env.DB.query({ collection: "notes" });         // the viewer's database: Security Rules apply
```

| Entry | What it is |
| :--- | :--- |
| `env.CALLER` | The page's viewer, or the client's credential's principal: `{ uid, principalType, name, roles, agent, session }`. |
| `env.DB` | The database as them, **Security Rules enforced** (`get`, `query`, `create`, `update`, `delete`, `batch`); a page still can't write the `flamingo:` collections. |
| `env.<NAME>` | Each stored binding `allow invoke` admits them to: the binding's own object, trusted server code like any binding. |

- **Clients:** `createClient({ url, orgId, databaseId, getToken }).env()` opens a WebSocket of its own; `env.close()` closes it. Its credential needs `data:read`.
- **One instance per connection.** Each binding is started the first time the connection uses it and shared by every call after, until the page goes away, `env.close()`, or the connection breaks (then call `db.env()` again). There is no run deadline; each call keeps its 30 s of CPU time. An instance can stop whenever its connection does, so keep what matters in the database, not in its fields.
- **TypeScript:** `db.env<{ TRACKER: Tracker }>()`, with the declarations `code_describe` shows.
- **Errors:** a failed call on `env` rejects with an `Error`; `toFlamingoError(err)` (from the client) gives its `code`, `message`, `details` and `hint`. A binding's own refusal (`throw new Error("already voted")`) is `CODE_ERROR` with its message unchanged; a Flamingo error it lets through (say `INVALID_QUERY` from its `this.env.DB`) keeps its code.
- The same `allow invoke` rule decides which bindings are in `env`, with the viewer (or the credential) as `request.auth`; owners get every binding, as they bypass every rule.

## Stored Bindings

A stored binding is a document in `flamingo:bindings`, named by its ID, whose source is a TypeScript module exporting a class. Owners install them; the source must compile, load and export a class with at least one method, or Flamingo refuses to save it.

```ts
// flamingo:bindings/TASKS, field "source"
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

**Its declarations are its documentation.** `code_describe({ name: "TASKS" })` shows agents the declarations Flamingo extracts from the source: the exported class, the classes and types its methods return, and their doc comments, never private state or helpers. Each module is read on its own, without checking, so annotate the parameter and return types of what agents call: where one is missing, the declaration shows what Flamingo can infer, or `unknown`, and `bindings_manage` install says so in `typeWarnings`. `BindingEnv`, `FlamingoDatabase`, `FlamingoRecord` and `FlamingoCaller` are the declarations `code_describe({ name: "DB" })` gives.

Code reaches the class's methods, except those starting with `_`; of the objects it returns, everything on their prototype (keep helpers in `#private` fields and methods). It never reaches an instance's fields, `this.env` included. Inside a binding, `this.env` (also the constructor's argument) holds:

| Entry | What it is |
| :--- | :--- |
| `this.env.DB` | The database, with **no Security Rules**: `get(path)`, `query(query)`, `create(collection, data, { id })`, `update(path, patch, { ifVersion })`, `delete(path, { ifVersion })`, `batch(operations)`, and `watch(query, onChange)` (see [Pushing Changes](#pushing-changes-no-polling)). `code_describe({ name: "DB" })` gives its TypeScript declarations. |
| `this.env.CALLER` | Who the run is for, as above. |
| `this.env.APIS` | Trusted binding helper for installed outside APIs (`flamingo:apis`, bindings only — never in `code_execute` code): `this.env.APIS.open(apiId)` returns a capability handle with `state()`, `grants(kindOrOptions?)`, `require(kind, id)`, `assertAllowed(kind, id)`, and `fetch(url, init?)` (pre-setting `X-Flamingo-Api`). |
| `this.env.<NAME>` | Every other stored binding (`allow invoke` applies to code, not to bindings). |

Plain `fetch(url)` in a binding reaches the [outside APIs](page-apis.md) installed in `flamingo:apis`, with Flamingo adding the credential; anything else fails.

| Field | Description |
| :--- | :--- |
| `description` | What it offers (shown by `code_describe`). |
| `source` | One TypeScript (or JavaScript) module, at most 256 KiB, whose default export is a class. It can import `cloudflare:workers` (for `RpcTarget`), nothing else. |

In a [project directory](cli.md#database-project-format-flamingojsonc), `flamingo.jsonc` names each binding with its description and module (`"bindings": { "TASKS": { "description": "...", "source": "bindings/tasks.ts" } }`); `npx @semistrict/flamingo sync` installs the ones that changed (`--prune` removes the rest), and `npx @semistrict/flamingo pull` writes them back.

Each binding you use gets **one instance per run** (per connection, for pages and clients), started the first time the run touches it, and shared by your code and the other bindings. Its fields last for the run, and nothing outlives it: once the run ends, the instance and every object it handed out stop working.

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
- A watch lasts until its `close()`, or until the binding instance stops: when the page goes away or the client's `env.close()` (a connection's instance), or when the run ends (`code_execute`). Callbacks a caller passes in stay usable for as long as the instance does: there is nothing to dispose.
- Pass on what the caller may see, not the raw records: the binding decides, as for everything else. `examples/polls` pushes each viewer their own poll list, never a ballot.

## Trust: Bindings Are Server Code

Security Rules govern **direct access from outside**: clients, pages, agents calling `records_*`, and `env.DB` in code and pages. A binding is server code the database's owners installed, so, like a service key, its `this.env.DB` reads and writes with no rules at all, whatever its caller's credential allows. The binding is where access is enforced, from `this.env.CALLER`.

Who may **use** a binding is a rule, since that is outside access: `env.<NAME>` is in your `env` only if `allow invoke` admits you, which by default means owners.

```rules
// Name each binding in the path: one match per binding members may use.
match /flamingo:bindings/TASKS {
  allow invoke: if request.auth.token.flamingo.org_member == true;
}
match /flamingo:bindings/VOTES {
  allow invoke: if request.auth.token.flamingo.org_member == true;
}

// Nobody reaches polls directly: only through bindings.
match /polls/{poll} {
  allow read, write: if false;
}
```

With these rules, members can't read or edit `polls` at all, but they can vote through `env.VOTES`, which decides who may vote and how often. Locking collections down like this makes bindings the only way to them, for every client: pages, apps and agent code alike.

## Gatekeeper Bindings (Pluggable Resource Discovery & Scoped Capabilities)

A stored binding can act as a **Gatekeeper** for any outside API in `flamingo:apis`—supplying domain-specific sub-account resource pickers and typed, scoped `RpcTarget` capabilities with zero provider-specific code in Flamingo's core:

1. **Declare `gatekeeperBinding` and `resourceTypes` on the `flamingo:apis` document:**

```json
{
  "name": "AWS Read-Only Ops",
  "hosts": ["lambda.us-east-1.amazonaws.com", "ec2.us-east-1.amazonaws.com"],
  "auth": { "type": "connection", "name": "aws" },
  "gatekeeperBinding": "AWS_OPS",
  "resourceTypes": [
    {
      "kind": "lambda_function",
      "label": "Lambda Function",
      "pluralLabel": "Lambda Functions",
      "description": "Functions visible to this app.",
      "idPattern": "^[a-zA-Z0-9_-]{1,64}$"
    }
  ]
}
```

2. **Expose `listResources(kind)` and scoped capability methods on the binding:**

```ts
import { RpcTarget } from "cloudflare:workers";

export class ScopedFunction extends RpcTarget {
  #name: string;
  constructor(name: string) {
    super();
    this.#name = name;
  }
  async metrics(): Promise<{ name: string; invocations: number }> {
    return { name: this.#name, invocations: 0 };
  }
}

export default class AwsOps {
  declare private env: BindingEnv;

  async listResources(kind: string): Promise<Array<{ id: string; label: string; subtitle?: string }>> {
    if (kind !== "lambda_function") return [];
    const { records } = await this.env.DB.query({ collection: "aws_lambdas", limit: 100 });
    return records.map((r) => ({
      id: String(r.data.functionName ?? r.id),
      label: String(r.data.functionName ?? r.id),
      subtitle: `${String(r.data.runtime ?? "unknown")} · ${Number(r.data.memoryMb ?? 0)} MB`,
    }));
  }

  /** Hand out a scoped capability only for an approved function. */
  async openFunction(name: string): Promise<ScopedFunction> {
    await this.env.APIS.open("aws").assertAllowed("lambda_function", name);
    return new ScopedFunction(name);
  }
}
```

3. **Enforce custom `resourceTypes` inside your binding via `this.env.APIS.open(apiId)`:**

Stored bindings (never `code_execute` code) receive `this.env.APIS`, a trusted binding helper that opens a handle for any installed API in `flamingo:apis`. Bindings themselves are trusted server code that can also call `fetch()` directly; `this.env.APIS.open(apiId)` inspects the installed API as the binding (so Gatekeeper bindings still work even when `flamingo:apis/<id>` restricts direct member `allow invoke`), while evaluating connection grant state, org ceiling, viewer narrowing, and `canResolve` strictly for `this.env.CALLER`. Each `open(apiId)` handle caches its grant snapshot for the handle's lifetime so multiple checks share one host round trip:

| Method | Behavior |
| :--- | :--- |
| `api.state()` | Returns the caller's grant resolution state: `"ready"`, `"needs_grant"`, `"suspended"`, `"not_connection"`, or `"cannot_resolve"`. |
| `api.grants(kindOrOptions?)` | Accepts an optional `kind` string or `{ kind?: string; scope?: "caller" \| "org" }`. With default `scope: "caller"`, returns the caller's effective granted resources (org ceiling intersected with any viewer narrowing) when `state === "ready"`, or `[]` otherwise. With `{ scope: "org" }`, returns the org grant ceiling (useful for shared background syncs so one operator's personal narrowing never shrinks shared inventory). |
| `api.require(kind, id)` | **Strict fail-closed check:** requires `state === "ready"` AND `(kind, id)` explicitly present in the caller's grants, returning the granted resource; throws `FlamingoError("FORBIDDEN_SCOPE")` whenever `state !== "ready"` or `(kind, id)` is not granted. |
| `api.assertAllowed(kind, id)` | **Ceiling-aware fail-closed check:** requires `state === "ready"` (always throws `FlamingoError("FORBIDDEN_SCOPE")` when `suspended`, `needs_grant`, `cannot_resolve`, or `not_connection`); when `state === "ready"`, allows if no grants exist for `kind` (unscoped) or if `id` is in the caller's grants for `kind`, otherwise throws `FlamingoError("FORBIDDEN_SCOPE")`. |
| `api.fetch(url, init?)` | Calls the installed API with `X-Flamingo-Api` pre-set to its ID so Flamingo routes and attaches credentials cleanly. |

- **Resource picker & enforcement semantics:** `GET /v1/orgs/:t/dbs/:d/apis/:apiId/access` (and `GET /apis` `availableResourceTypes`) merges custom `resourceTypes` alongside any built-in provider catalog resource types (deduplicated by `kind`, with catalog types taking precedence). Built-in catalog `resourceTypes` with `enforced: true` are strictly enforced by the Flamingo HTTP proxy on every proxied request, whereas custom `resourceTypes` have `enforced: false` at the HTTP proxy layer—enforce them inside your Gatekeeper binding with `this.env.APIS.open(apiId).assertAllowed(kind, id)` or `.require(kind, id)` before handing out scoped `RpcTarget` capabilities or calling `api.fetch(...)`.
- **Sandboxed discovery:** `GET /v1/orgs/:t/dbs/:d/apis/:apiId/resources?kind=<kind>` requires non-catalog `kind`s to be declared in `resourceTypes` and invokes `binding.listResources(kind)` directly over a bounded binding connection (`15 s` timeout) as the signed-in caller (`allow invoke` applies; `X-Flamingo-Shared-View` is always blocked). Returned entries are sanitized (max 200 items, valid IDs without `..` or control characters, labels/subtitles capped at 256 characters).
- **Validation & persistence:** `PUT /v1/orgs/:t/dbs/:d/apis/:apiId/resources` validates custom resource IDs against `idPattern` (max 128 characters, rejecting catastrophic-backtracking patterns and backreferences) and ID safety checks (rejecting `..`, control characters, and IDs over 256 characters), persists the selection on the connection grant, and surfaces it in `GET /apis` (`PageApiStatus.resources` and `PageApiStatus.availableResourceTypes`).
- See `examples/aws-ops/bindings/AWS_OPS.ts` for a complete reference Gatekeeper binding supporting `"lambda_function"` and `"ec2_instance"` with `openLambda(functionName)` scoped capabilities.

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `code_execute` | Run a TypeScript module (`export default async function (env) { ... }`) for yourself; returns `{ result, logs }`. Needs `data:read`. |
| `code_describe` | What `env` holds for you, or one entry in full (`name`): TypeScript declarations (a binding's, extracted from its source), and a binding's source when Security Rules let you read its document. |
| `bindings_manage` (`action: "list"`) | Every installed binding's definition (what `npx @semistrict/flamingo pull` writes to `bindings/`). |
| `bindings_manage` (`action: "get"`) | One binding's document. |
| `bindings_manage` (`action: "install"`) | Install or replace a binding (`name`, `binding`; `db:manage`); `typeWarnings` lists what its declarations could not express exactly. |
| `bindings_manage` (`action: "remove"`) | Uninstall a binding (`db:manage`). |

## Logs, Limits and Accounting

- Console output (up to 100 lines) and failures go to the database log as `source: "code"`: your code's under `route: "code_execute"`, each binding instance's under its name, when the run (or a page's or client's connection) ends (`logs_read({ sources: ["code"] })`). The output of your own code also comes back in the result; a binding's stays in the log.
- A run may take 60 s, bindings' work included, and each call to your code or a binding may use 30 s of CPU time. After that it fails with `CODE_TIMEOUT`, and its `env` stops working. Code that throws fails with `CODE_ERROR` (`details.stack`; `details.binding` when a binding failed to start). A Flamingo error that code lets through (such as `INVALID_QUERY` from `this.env.DB`) reaches you unchanged.
- The bindings of one run may call outside APIs at most 50 times (a connection's, as many as quota allows: each call counts).
- Each run counts one `code.execute` operation, and each binding instance it starts one `binding.open`, besides the reads and writes bindings make. A page's or client's `env` counts only its binding instances (`binding.open`) and what they do.
- A watch counts like any live query: `rt.event` for each event delivered, `rt.conn_sec` while it lasts.
- Installing and removing bindings is recorded in the audit log (`bindings.install`, `bindings.remove`).
