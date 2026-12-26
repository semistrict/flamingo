# Flamingo CLI

Run the CLI with Node.js 22 or newer. `npx` fetches the package on first use and caches it. No global installation or PATH changes are needed.

```sh
npx @semistrict/flamingo --help
```

For unattended runs, use `npx --yes @semistrict/flamingo` to skip the package prompt. Once cached, `npx --offline @semistrict/flamingo docs` reads the bundled guides without network access.

The CLI exposes every MCP command and adds local Git, emulator, and realtime workflows for people and agents:

- **Git-backed site projects (`flamingo.jsonc`):** define the site's pages (`pages/`, or `site/` for static files), Security Rules (`flamingo.rules`), index & schedule specs, outside API manifests (`apis/*.jsonc`), and stored bindings (`bindings/*.ts`) in a standard Git repository (`npx @semistrict/flamingo init`, `npx @semistrict/flamingo clone`, `npx @semistrict/flamingo deploy`, `npx @semistrict/flamingo seed`).
- **Local SQLite emulator (`npx @semistrict/flamingo dev`):** run the exact Flamingo runtime locally on `node:sqlite` + local disk storage, building `pages/` as you save, serving `site/` straight from disk (or proxying `--upstream` for Vite/framework HMR), auto-reloading config files in-process, and isolating multiple emulated users (`@owner`, `@member`, `@viewer`, or custom `dev.users`).
- **Screenshots before deploying (`npx @semistrict/flamingo dev preview`):** render a page of the local project with the Chrome on your machine, on desktop or mobile, in light or dark, and after each step of an interaction.
- **Live site verification & files:** inspect screenshots of the deployed site (`site preview`), verify live site health in one command (`site check`), open the site or Console Inspector (`open`), upload or download arbitrary binary assets (`assets put` / `assets download`), and import or export database records (`records import` / `records export`).
- **Realtime LiveQuery & long-polling:** subscribe to collections, collection-groups, or recursive subtrees (`npx @semistrict/flamingo watch`), with bounded `--timeout`, return-on-first-data `--once` long-polling, and gapless `--after-seq` resume.
- **Unified logs:** query recent logs (`npx @semistrict/flamingo logs`) or follow live (`npx @semistrict/flamingo logs -f`).
- **Offline embedded docs & skills:** every Flamingo guide and agent skill ships with the CLI (`npx @semistrict/flamingo docs`, `npx @semistrict/flamingo docs search`, `npx @semistrict/flamingo skill`) — zero network calls or source downloads required.
- **Project & user defaults:** save your server, organization, and site once with `npx @semistrict/flamingo use` (or let `.flamingo.json` / your Git `origin` remote infer `--site` automatically).
- **Flat MCP command parity:** every MCP tool is exposed as idiomatic flat subcommands — action-dispatched tools expand directly into subcommands with no `manage` or `--action` flag (e.g. `npx @semistrict/flamingo site create app`, `npx @semistrict/flamingo rules audit`, `npx @semistrict/flamingo connections rotate`), and section-dispatched inspect tools accept a positional section (e.g. `npx @semistrict/flamingo org inspect theme`, `npx @semistrict/flamingo site inspect git`).

## How commands stay current

With CLI 0.5.0 or later, deploying a new MCP command, flag, or action makes it available on the next invocation. Set the server once with `flamingo use --server https://flamingo.semistrict.com`, or select it per invocation with `--server`.

```sh
flamingo --help
flamingo connections --help
flamingo connections inspect --help
```

The CLI reads public JSON schemas from the selected server before parsing server commands. Help works before sign-in and can list commands your account cannot use. Execution still goes through authenticated MCP, where the server checks access and validates the input. The CLI never installs code from a command description.

A tool named `reports_run_daily` would appear as `flamingo reports run-daily`. A field named `maxRows` becomes `--max-rows`. Use inline JSON for complex values or pass the entire input with `--input @file.json` or `--input -`. Local workflows take precedence when names overlap.

If discovery is unavailable, the CLI falls back to the commands bundled with your installation. Use `FLAMINGO_DISCOVERY=0 flamingo --help` to see that snapshot without a network request. The `docs` and `skill` commands always work offline. Changes to local behavior such as file transfers, browser sign-in, the local emulator, or the embedded guides still require a CLI upgrade.

### Updating the CLI

`npx @semistrict/flamingo status` and `npx @semistrict/flamingo doctor` say when a newer version is out. Set `NO_UPDATE_NOTIFIER=1` to stop them asking the npm registry.

```sh
npm install -g @semistrict/flamingo@latest   # a global install
npx @semistrict/flamingo@latest --version    # npx, which otherwise keeps using the version it has cached
```

The CLI sends its version with every request. A server that no longer supports it answers `CLIENT_VERSION_MISMATCH`, with the version it needs and how to update.

## Setup & Context

```sh
# 1. Sign in with OAuth 2.1 in your browser (requires explicit base URL and saves it)
npx @semistrict/flamingo login --server https://flamingo.semistrict.com

# Or, when your browser is on another machine (SSH, a container, a remote agent): approve a code there
npx @semistrict/flamingo login --device --server https://flamingo.semistrict.com

# Or, for AI coding agents without a browser: provision an instant temporary workspace
# (lives 60 minutes, prints a single-use Claim URL, and saves the server URL)
npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com --workspace-name "Scratch App"

# 2. Save default site (user config, or --local for .flamingo.json)
npx @semistrict/flamingo use --site site_your_site

# 3. Inspect active context and sign-in status (including temporary Claim URL / expiry, and whether a newer CLI is out)
npx @semistrict/flamingo status
```

`npx @semistrict/flamingo login` (including `--temporary`) always requires an explicit server base URL (`--server <url>`, positional `<url>`, or `FLAMINGO_URL`) and saves it to `~/.config/flamingo/config.json` on success so subsequent commands use it automatically.

### Signing in from a remote machine

Plain `login` receives the sign-in on `127.0.0.1`, so its browser must run on the same machine as the CLI (with or without `--no-browser`). Everywhere else, use `login --device`:

1. The CLI prints a link and a code, then waits.
2. Open the link in a browser on any machine, sign in, enter the code and approve. The code is never part of a link: enter only one that you or your agent asked for.
3. The CLI stores the sign-in and exits. It refreshes itself for up to 90 days; then sign in again. `flamingo logout` ends it at once, on the server too.

A code is valid for 15 minutes. If the command is interrupted, run it again to keep waiting for the same code.

**Agents** whose output reaches the user only after a command ends should not wait in the first command:

```sh
npx @semistrict/flamingo login --device --no-wait --server https://flamingo.semistrict.com   # prints { verificationUrl, userCode, ... }
# Give the user verificationUrl and userCode. Then finish the same login:
npx @semistrict/flamingo login --device --server https://flamingo.semistrict.com
```

The device gets the permissions of the person who approves it, in the organization they are signed in to. `connections:manage` is not included: manage API connections with `login --connections` or in the Console. You approve with however you sign in to that Flamingo site; an API key or an OIDC ID token works too.

When a human opens the **Claim URL** printed by `npx @semistrict/flamingo login --temporary` and signs in, the temporary workspace is promoted in-place to a permanent organization with the exact same `orgId` and sites (lifting temporary bounds: 10,000 ops, 50 MiB storage, 5 sites). `npx @semistrict/flamingo login --temporary` refuses to overwrite an existing login unless `--force` is passed.

Headless runtimes and CI pass an OAuth 2.1 access token via `--token` or `FLAMINGO_TOKEN` instead of running `npx @semistrict/flamingo login`.

Configuration precedence (highest to lowest):

1. CLI flags (`--server`, `--site`, `--org`, `--token`)
2. Environment variables (`FLAMINGO_URL`, `FLAMINGO_SITE_ID`, `FLAMINGO_ORG_ID`, `FLAMINGO_TOKEN`)
3. Nearest `.flamingo.json` walking upward from the current directory (or inferred automatically from `git remote get-url origin` inside a cloned site repo)
4. User defaults in `~/.config/flamingo/config.json` (written by `npx @semistrict/flamingo login` and `npx @semistrict/flamingo use`)

There is no implicit default server URL; online commands fail until a server URL is configured or passed explicitly.

### Machine-Readable Errors (`--json-errors`)

By default, failures write `CODE: message`, concise actionable `Details:` (such as `suggestedIndexedFields`, validation paths, `expectedVersion` / `actualVersion`, or `cliVersion`), `Retryable: true` when retryable, and `Hint: ...` to stderr.

For scripts, CI, and AI agents, pass the global `--json-errors` flag to emit the full canonical JSON error envelope on stderr so callers never have to parse prose:

```sh
npx @semistrict/flamingo records query --collection tasks --json-errors
# stderr:
# {"error":{"code":"SCAN_LIMIT_EXCEEDED","message":"...","retryable":false,"details":{"suggestedIndexedFields":[...]},"hint":"..."}}
```

`--json-errors` covers server errors, unknown commands, invalid flags, and local validation failures with the same `{ error: { code, message, retryable, details, hint } }` structure.

## Local Dev Emulator (`npx @semistrict/flamingo dev`)

Run a complete local Flamingo instance in-process on Node.js (`node:sqlite` + local disk asset storage) using the exact same Durable Objects, Security Rules interpreter, LiveQuery WebSockets, Cap'n Web `/rpc`, `/mcp`, and sandboxed `/sites/*` shell as production:

```sh
# Start local emulator for the project in the current directory (default http://127.0.0.1:8787)
npx @semistrict/flamingo dev

# Seed initial records on startup, or wipe local state first
npx @semistrict/flamingo dev --seed
npx @semistrict/flamingo dev --reset

# Proxy a local frontend dev server (e.g. Vite HMR) inside the sandboxed site shell
npx @semistrict/flamingo dev --upstream http://localhost:5173

# Look at a page before deploying it: a screenshot from the Chrome on this machine
npx @semistrict/flamingo dev preview --out page.png
npx @semistrict/flamingo dev preview --route /report --device mobile --color-scheme light --out mobile.png
```

- **Direct disk serving:** Static files in `site/` (or `site.dir` in `flamingo.jsonc`) are served directly from disk on every reload — zero push step needed during local iteration.
- **Instant config reload:** Editing `flamingo.rules`, `flamingo.jsonc`, or `apis/*.jsonc` reloads rules, indexes, and APIs into the local emulator automatically (disable with `--no-watch`).
- **Screenshots (`dev preview`):** Uses the `flamingo dev` running for the project, or starts one for this screenshot alone on a copy of its data. It takes the options of `site preview`. A `{"op":"screenshot"}` among its `--actions` saves the page as the steps before it left it: `--out steps.png` writes `steps-1.png` and so on, and `steps.png` at the end. It needs Chrome, Chromium, Edge or Brave; `CHROME_PATH` names another one. Chrome does not start inside the sandbox that some coding agents run commands in: run this command outside it.
- **The user bar:** The bar that switches users is left out of `dev preview`'s screenshots. For those of your own browser tools, start with `flamingo dev --no-bar`.
- **Not in the emulator:** It cannot run code, so it does not offer `code_execute`, `code_describe` or `bindings_manage`, and leaves out your stored bindings (`bindings/*.ts`), schedules, triggers and APIs' webhooks (`dev` names them on startup). Deploy to test those. `site_preview` is there when the machine has a Chrome.
- **Multi-user testing:** `dev` prints isolated browser URLs (`http://<handle>.localhost:<port>/...`) and bearer tokens for `@owner`, `@member`, `@viewer` (and any custom `dev.users` in `flamingo.jsonc`), plus `cliEnv` (`FLAMINGO_URL`, `FLAMINGO_ORG_ID`, `FLAMINGO_SITE_ID`, `FLAMINGO_TOKEN`) so you can run CLI commands against your local emulator.
- **Persistent state:** Local SQLite and asset files persist under `~/.flamingo/emulator/<project>/` (override with `--data-dir <dir>`).

## Git-Backed Site Projects (`flamingo.jsonc`)

Every Flamingo Site has a built-in Git Smart HTTP repository. All site code and configuration — static site files, Security Rules, index and schedule specs, outside API manifests, and stored bindings — live in Git and activate atomically on push:

```text
my-app/
├── flamingo.jsonc      # The site's name, and what the files do not say (comments + trailing commas allowed)
├── flamingo.rules      # Plain-text Flamingo Security Rules
├── pages/              # Each file is a page, in React
│   ├── index.tsx       # /
│   └── tasks.$id.tsx   # /tasks/42
├── components/         # What the pages import, as "@/components/task-row"
├── lib/
├── apis/               # Optional: one <id>.jsonc file per outside API -> matched as flamingo:apis/<id>
│   └── github.jsonc
├── bindings/           # Optional: stored bindings' TypeScript modules -> matched as flamingo:bindings/<NAME>
│   └── tasks.ts
├── seed.jsonc          # Optional: initial records (ONLY applied when --seed is passed)
└── .flamingo.json      # Local target binding ({ server, org, site }) — git-excluded automatically
```

**Everything in its usual place needs no configuration.** Flamingo finds `pages/` (or `site/`, for plain HTML and other files), `flamingo.rules`, `apis/`, `seed.jsonc`, and each binding in `bindings/`: `guest-list.ts` is `env.GUEST_LIST`, described by the comment on its class. So a whole manifest is often this:

```jsonc
{ "name": "agent-board", "description": "What our agents are working on." }
```

What else it can say:

```jsonc
{
  "name": "agent-board",
  // Ordered indexes: with one, a list of any length is read only a page at a time.
  "indexes": [
    { "name": "latest", "collection": "channels/{channelId}/threads", "fields": [{ "field": "createdAt", "dir": "desc" }] },
  ],
  // Equality-indexed fields: nothing is indexed unless declared, and a query reads at most 5000 documents (16 MiB).
  "indexedFields": [
    { "match": "channels/{channelId}/threads/{threadId}", "fields": ["state"] },
  ],
  // Full-text search fields (documents and indexes are stored in plain text; R2 assets use per-object SSE-C keys and $secret values are sealed).
  "fullTextFields": [
    { "match": "channels/{channelId}/threads/{threadId}", "fields": ["title"] },
  ],
  "site": {
    // Only with a build of your own: the command that `deploy` runs, and the directory it writes to
    // "build": "pnpm build",
    // "dir": "dist",
    "hideChrome": false,
    "theme": "inherit", // "inherit" | "flamingo" | "none"
  },
  // Optional declarative cron schedules for stored bindings
  // "schedules": [{ "name": "nightly", "bindingName": "TASKS", "method": "sweep", "schedule": "0 3 * * *" }],
  // Optional calls to stored bindings when documents are written, or when a time they hold comes
  // "triggers": [{ "name": "reminders", "match": "tasks/{task}", "at": "remindAt", "bindingName": "TASKS", "method": "onReminder" }],
  // Optional local dev overrides (ignored by production `deploy`)
  "dev": {
    // A dev server that serves the pages, and the command that starts it (`dev` also stops it)
    // "command": "vite --port 5173 --strictPort",
    // "upstream": "http://localhost:5173",
    "users": [
      { "handle": "alice", "name": "Alice", "siteRoles": ["editor"] },
    ],
  },
}
```

Example `seed.jsonc` (`dev --seed` and `deploy --seed` add the records that are missing):

```jsonc
{
  // A collection, with its records by ID
  "channels": {
    "dev": {
      "title": "Development",
      // A collection inside the record starts with "/": this one is channels/dev/threads
      "/threads": {
        "t_1": { "title": "Paint the fence", "state": "open" },
      },
    },
  },
  // Records that need no ID of their own can be a list
  "notes": [{ "text": "Buy paint" }],
}
```

Workflow commands:

```sh
# 1. Scaffold a new Git-backed site project (runs `git init -b main`)
npx @semistrict/flamingo init my-app

# Or start from a template: a page that stores nothing, or a whole app such as a document or an issue tracker
npx @semistrict/flamingo init --list-templates
npx @semistrict/flamingo init my-doc --template explainer-doc

# Or clone an existing live site's built-in Git repository (wires credential helper + .flamingo.json)
npx @semistrict/flamingo clone site_your_site ./my-app

# 2. Develop & test locally against the exact SQLite emulator, and look at the page before you deploy it
npx @semistrict/flamingo dev ./my-app
npx @semistrict/flamingo dev preview ./my-app --out page.png

# 3. Commit changes, then deploy: it builds the site here, uploads the build and pushes the commit,
#    which puts the pages, rules, indexes, APIs, bindings and schedules live together
git -C ./my-app add -A && git -C ./my-app commit -m "Initial site"
npx @semistrict/flamingo deploy ./my-app --create --seed

# Dry-run validation without pushing
npx @semistrict/flamingo deploy ./my-app --dry-run

# Seed missing records from seed.jsonc into a live site anytime
npx @semistrict/flamingo seed ./my-app [--dry-run]
```

- **Standard Git works directly:** `flamingo clone` and `flamingo deploy` configure `origin` and `credential.<url>.helper` (`!npx @semistrict/flamingo git-credential`, in place of any helper set for every host, such as a keychain, which would answer with expired tokens), so plain `git push`, `git pull`, branches, tags, and code review work natively. Non-fast-forward pushes are rejected with `VERSION_CONFLICT` so concurrent edits are never silently overwritten.
- **What goes live:** the commit on `main`, with its build. `deploy` makes that first, and so does plain `git push`, through the hook that `init`, `clone` and `deploy` write (`git install-hook` does it by hand), unless the site has a build of the commit already. A push without a build that the site needs is refused. `site inspect builds` lists the builds and `site publish-build` goes back to one. See [Builds](hosted-sites.md#builds).
- **What `deploy` prints:** JSON with `build` (`{ id, fileCount, uploadedFiles, … }`) when it stored one. Without `build`, the pushed files themselves are live.
- **Who can open it:** `deploy` ends by saying who can open the site: anyone signed in to your organization. `npx @semistrict/flamingo org members` lists them.
- **Browse the repository in the Console:** The Site Inspector's **Source** tab (`/console/sites/<siteId>/source`, or `flamingo open --console --tab source`) shows files, the commit log, what each commit changed, and every branch and tag, and marks the deployed commit. Whoever may clone the site may browse it.
- **Secrets stay out of Git:** In `apis/*.jsonc`, set secret fields to `null` (preserves whatever encrypted secret is already stored in SQLite `_secrets` on the live site) or use `npx @semistrict/flamingo apis request-secret flamingo:apis/<id> <field>` to generate a one-time secret entry link for a site owner.
- **Organization connections & 13-provider catalog:** Run `flamingo connections catalog` to inspect built-in presets (GitHub, Google Workspace, Notion, Slack, Linear, Stripe, Discord, Jira, Figma, OpenAI, Anthropic, Cloudflare, AWS) and declare `auth: { "type": "connection", "name": "reports" }` in `apis/<id>.jsonc`. Run `flamingo login --connections` and `flamingo connections inspect` to review pending site requests, `flamingo connections test --name <name>` to verify credentials, `flamingo connections grant` to approve, or `flamingo connections delete --name <name> --revision <rev>` to retire a connection. Each viewer can run `flamingo connections connect --api agenda` to open the personal OAuth consent page. See [outside APIs](/docs/page-apis).

### Using npm packages: `eject`

A site in built-in React can import its own files and the [packages Flamingo has](react.md#more-built-in-packages).
Each `dev` and `deploy` writes out a whole Vite project in a temporary directory, builds it, and takes it away again.
When the site needs an npm package, `eject` writes the same project into your directory, to keep:

```sh
npx @semistrict/flamingo eject --dry-run   # list what it would write
npx @semistrict/flamingo eject
pnpm install
pnpm add date-fns                          # any package you like
npx @semistrict/flamingo dev               # starts Vite too
git add -A && git commit -m "Eject"
npx @semistrict/flamingo deploy            # runs that build from now on
```

- **There is no way back but Git.** `eject` refuses to run with uncommitted changes, without an app, and when the project already has a `package.json` or a `site.build`.
- **Your code stays as it is.** `flamingo/react` is now an npm package, with the same imports.
- **What it writes:** `package.json`, `vite.config.js`, `tsconfig.json`, `tailwind.css`, an `index.html`, and `app.tsx` and `main.tsx`, which start the app. `pnpm dev` and `pnpm build` (Vite, then TypeScript) are its scripts. It sets `site.dir`, `site.build` and `dev` in `flamingo.jsonc`, and adds `node_modules/` and `dist/` to `.gitignore`. It installs and commits nothing.
- **Other package managers** work too: change `site.build` and `dev.command` in `flamingo.jsonc`.
- **Other files in `pages/` or `site/`** keep their addresses: images, and pages of plain HTML such as `pages/report.html`.
- **Plain `git push`** still builds first, in your working directory: it has to hold the commit as it is.
- **Updates are yours now.** The project keeps its versions of React and `flamingo/react` until you change them in `package.json`.
- **Vite's port** is 5173. If something else uses it, change it in both `dev.command` and `dev.upstream`.

## Live Site Preview, Verification & Opening

These look at the deployed site. While you are still writing a page, use `flamingo dev` and `flamingo dev preview`.

Every site hosts its sandboxed live app at `/sites/<orgId>/<siteId>/` (and `/s/<orgSlug>/<siteSlug>/` or org subdomains). Before writing any HTML, run `npx @semistrict/flamingo org inspect theme` and follow the org guidelines.

```sh
# Open the live site or Console Inspector in your default browser
npx @semistrict/flamingo open
npx @semistrict/flamingo open --console [--tab source|records|rules|logs]

# Visually preview a deployed site route (dark mode default; supports desktop/mobile/tablet & light mode)
npx @semistrict/flamingo site preview --route / --out preview.png
npx @semistrict/flamingo site preview --route / --device mobile --out mobile.png
npx @semistrict/flamingo site preview --route / --color-scheme light --out light.png

# Preview unsaved draft HTML inside the site's live sandbox before committing
npx @semistrict/flamingo site preview --html '<!doctype html><h1>Draft</h1>' --out draft.png

# Make a screenshot the site's preview image on the Console's home page (do this after each deploy that changes its look)
npx @semistrict/flamingo dev preview --out preview.png
npx @semistrict/flamingo site set-preview preview.png

# Verify live site health (preview runtime errors + error-level logs) for one site or all org sites
npx @semistrict/flamingo site check --site site_your_site
npx @semistrict/flamingo site check --all --device mobile

# Diagnose the CLI's version, local environment, auth, server connectivity, and Git remote health
npx @semistrict/flamingo doctor
```

`site check` runs `site_preview` (route `/` or `--route`) and `logs_read` (recent `error`-level entries) against a single site (`--site`) or every site in the current organization (`--all`). It prints a structured JSON report `{ ok, checked, failures: [{ siteId, name, siteUrl, pageErrors, consoleErrors, failedRequests, recentLogErrors }] }` and exits `1` if any site has runtime errors — ideal for agent self-verification and CI gates.

Write a page as `pages/index.tsx` in [React](react.md), which needs no `package.json` and no build of yours. Google Fonts load from `/fonts/css2?family=...`. Call outside APIs with `site.fetch(url)`. Read `npx @semistrict/flamingo docs react`, `npx @semistrict/flamingo docs hosted-sites` and `npx @semistrict/flamingo docs page-apis` for the full reference.

## Agent sessions

An external agent can register the current thread with a site. Session commands require `sessions:write`. The CLI detects `T3CODE_THREAD_ID` before checking nested runtimes. To override detection or use a different host, set `FLAMINGO_SESSION` to a stable value unique to the thread. The CLI hashes the variable name and value locally. Each authenticated principal and site has its own registration.

```sh
npx @semistrict/flamingo session start --name "Invoice review"
npx @semistrict/flamingo session status
npx @semistrict/flamingo session ls
npx @semistrict/flamingo poll invoices --where '{"status":{"$eq":"pending"}}'
npx @semistrict/flamingo session end
```

Repeating `session start` resumes the active session. Both `session start` and `site create` return `siteAuthoring` guidance, including the org's appearance and design guidelines when the caller has `org:read`. After `session end`, the next start creates a new one. Site commands, including `watch` and `poll`, automatically use the active session for attribution and Security Rules.

`npx @semistrict/flamingo poll` calls `records_watch` with your normal `data:read` permissions. It works with or without a registered session. By default it returns existing matches or waits up to 15 seconds for a matching change. Use `--timeout-ms 0` to check immediately or up to `--timeout-ms 30000` to wait longer. Use `npx @semistrict/flamingo watch` for a continuous stream.

For a work queue, leave records pending until handled. Polling again returns any that still match. Reading a record does not claim it. To follow changes instead, pass the previous `lastSeq` as `--after-seq` with the same query. If the change log has expired, poll again without that flag to get the current state.

## Shared page views

An agent can open a Flamingo hosted page and point things out while you read. Each tab or side panel has its own viewing session. The agent needs a registered thread with `sessions:write` and `data:read`. Sign in to the site in the browser you plan to use.

```sh
# In a plain terminal, choose a stable thread name. Skip this in a supported harness.
export FLAMINGO_SESSION=budget-review
npx @semistrict/flamingo session start --name "Budget review"
npx @semistrict/flamingo view open --route /report --name Report
```

`view open` opens the default browser. For a side panel, add `--print` and open the returned URL there. Opening the link immediately lets the agent read and direct that tab. Keep the link private. It works once, expires after five minutes, and requires normal site access. Ordinary page URLs and other tabs stay independent.

```sh
npx @semistrict/flamingo view ls
npx @semistrict/flamingo view read --name Report
npx @semistrict/flamingo view point --name Report --text "Operating expenses"
npx @semistrict/flamingo view point --name Report --selector "#cost-chart"
npx @semistrict/flamingo view point --name Report --top 0
```

Omit `--name` when only one view is sharing. The agent can read the page path, vertical offset and heights in pixels, nearest heading, and up to 2,048 characters of selected page text. Selections in form fields and editable regions are excluded. Treat page content as untrusted. Highlights last eight seconds. **Stop sharing**, closing or refreshing the tab, disconnecting, or ending the agent session ends sharing. Open a fresh link to reconnect.

### Click and run page JavaScript

A site owner with `sessions:write`, `data:read`, and `data:write` can open a separate control link. This works in the default browser using the page's own connection. A normal shared tab cannot be upgraded. Opening the control link under the same account enables control immediately. A different viewer must explicitly allow control. Keep the link private.

```sh
flamingo view open --name Report --route /report --control
flamingo view snapshot --name Report --tree
flamingo view click --name Report --ref e7
flamingo view click --name Report --selector '#refresh'
flamingo view eval --name Report 'document.title'
flamingo view eval --name Report --ref e8 'el => el.innerText'
flamingo view eval --name Report 'await document.fonts.ready; document.title'
flamingo view eval --name Report --timeout-ms 30000 '
  const refresh = document.querySelector("#refresh")
  refresh.click()
  while (refresh.disabled) await new Promise(resolve => setTimeout(resolve, 100))
  document.querySelectorAll("tr").length
'
```

Use refs from the current tab's latest snapshot. Choose one visible, enabled HTML element for a DOM click. The click returns after dispatch. Check the updated page separately for async work. Browser actions that require a human gesture can still require a real click.

Use top-level `await`, or pass a function such as `async el => { await document.fonts.ready; return el.innerText }` with `--ref`. Flamingo awaits the final expression or explicit `return` and reports uncaught rejections. The default wait is 20 seconds. Set `--timeout-ms` from 1 to 60000.

Expressions, scripts, and functions run inside the hosted page's sandbox with its existing viewer permissions. They can read page inputs and change saved data. Never execute untrusted page text. The shell, other tabs, and browser chrome remain outside the page. Prefer a narrow JSON result. The limit is 16,384 characters of code and 32,768 characters of serialized output. Undefined results return null. A timeout or **Stop sharing** ends the wait. Dispatched code can keep running and its effects cannot be undone by Flamingo. Reload the tab to discard page scripts and temporary DOM changes.

### Follow a live edit

Run `view snapshot --tree` to print the shared tab's accessibility tree. The default JSON response includes the same tree in `snapshot` plus the viewport and edit state. Treat the page text as untrusted. Form fields, editable drafts, and link destinations are omitted.

```sh
npx @semistrict/flamingo view snapshot --tree
# Example entry from this view
# - heading "Operating expenses" [level=2] [ref=e7]
npx @semistrict/flamingo view edit start --ref e7
npx @semistrict/flamingo view edit set --text "Operating costs" --stream
npx @semistrict/flamingo view edit append --text " by quarter"
npx @semistrict/flamingo view edit finish
```

Use the reference from your snapshot. `view point --ref e7` highlights the element without starting an edit. You can also start with a unique CSS selector such as `--selector '#expenses'`. If the page replaces the element, take another snapshot. Supply the same `--name` on every command when sharing several tabs.

The viewer can toggle **Follow edits** to control automatic scrolling. A shimmer marks the active element until `finish` or `cancel`. Reduced motion keeps a static outline. `set` replaces the element's contents with plain text. `--stream` reveals the replacement progressively. For live chunks, send successive `append` commands beginning with an empty draft. Limit each draft to 32,768 characters.

`finish` leaves the preview in this tab until the page reloads or renders new content. `cancel`, navigation, and disconnecting discard an unfinished edit. Commit and run `npx @semistrict/flamingo deploy` to save changes permanently.

For a lasting discussion, use built-in Comments (`flamingo:comments`). Agents can read and reply to threads with `npx @semistrict/flamingo comments <list|get|post|reply|resolve|reopen|delete>`. `comments list` covers all pages of one site; add `--all-sites` for every site you can open, and `--mine` for the threads you started or replied to. View sharing works independently of comments.

## Offline Docs & Agent Skills

The CLI includes every guide and agent skill. Reading them requires no sign-in or source checkout.

```sh
npx @semistrict/flamingo skill                           # Print the complete Flamingo agent SKILL.md
npx @semistrict/flamingo skill --list                    # List embedded skills (flamingo, agent-board, ...)
npx @semistrict/flamingo skill agent-board               # Print the Agent Task Board skill
npx @semistrict/flamingo skill --write SKILL.md          # Write the skill straight to a file

npx @semistrict/flamingo docs                            # List all embedded guides
npx @semistrict/flamingo docs hosted-sites               # Read a guide as Markdown (offline)
npx @semistrict/flamingo docs search "site.fetch"        # Search across every embedded guide
npx @semistrict/flamingo docs --all                      # Dump every guide concatenated
```

## Realtime Watch & Long-Polling (`npx @semistrict/flamingo watch`)

Watch live changes over the site's LiveQuery WebSocket — supporting single collections, collection groups (`--collection-group`), and **recursive subtrees** (`--recursive`):

```sh
# Stream every change in a collection as NDJSON (Ctrl-C to stop)
npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}'

# Watch an entire nested subtree recursively (e.g. a channel, all its threads & replies)
npx @semistrict/flamingo watch channels/dev --recursive

# Watch the whole site database recursively for 10 seconds and print one JSON summary
npx @semistrict/flamingo watch '*' --recursive --timeout 10s --collect

# Long-polling for agents: return immediately if open tasks exist, otherwise wait up to 30s
npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}' --timeout 30s --once --collect

# Wait for NEW changes only (skip initial snapshot) and return on the first event
npx @semistrict/flamingo watch channels/dev/threads/t_101 --recursive --changes-only --timeout 60s --once --collect

# Gapless resume between tool calls using lastSeq from the previous watch/query
npx @semistrict/flamingo watch channels/dev --recursive --after-seq 42 --timeout 30s --once --collect

# Watch across all subcollections named "threads" for create/enter events only
npx @semistrict/flamingo watch threads --collection-group --events create,enter --timeout 20s
```

Key flags:

| Flag | Purpose |
| :--- | :--- |
| `--recursive` | Subscribe recursively to a document/collection prefix or `*` for the whole database. |
| `--collection-group` | Subscribe across every nested subcollection with this name. |
| `--where <json>` | Filter predicate (inline JSON, `@file`, or `-`). |
| `--timeout <duration>` | Stop cleanly after `<duration>` (`500ms`, `10s`, `2m`, or bare seconds) with exit code `0`. |
| `--once` | Long-poll: return immediately if the initial snapshot is non-empty, else on the first matching event or timeout. |
| `--count <n>` | Stop after receiving `n` matching live events. |
| `--changes-only` | Omit the initial snapshot; emit only new live events. |
| `--after-seq <n>` | Replay missed changes since sequence `n` without fetching a full snapshot. |
| `--events <list>` | Comma-separated event filter (`create,update,delete,enter,leave`). |
| `--collect` | Print one aggregated JSON summary `{ lastSeq, snapshot, events, overflow, timedOut, reason }` at exit instead of NDJSON lines. |

`watch` and `poll` accept an integer `--limit` in `1..1000` (default `50`). If more records match, the initial snapshot reports `truncated: true`. Narrow `--where` or paginate with `records query --limit 100 --cursor <nextCursor>`. Paginated queries accept `1..100` records per page (default `25`).

## Logs (`npx @semistrict/flamingo logs`)

Query or follow a site's [log](/docs/logs) — its hosted pages' console output and uncaught errors, failed requests, outside API failures, and code output:

```sh
npx @semistrict/flamingo logs                                       # Recent 50 entries
npx @semistrict/flamingo logs --level error --search "TypeError"    # Filter errors matching text
npx @semistrict/flamingo logs --json                                # Raw JSON response (with nextBeforeSeq & lastSeq)
npx @semistrict/flamingo logs -f                                    # Last 20 entries, then follow (Ctrl-C to stop)
npx @semistrict/flamingo logs -f --level warn --source page,api     # Follow warnings/errors from pages and outside APIs
npx @semistrict/flamingo logs -f -n 0 --timeout 2m --json           # Only new entries, as NDJSON, for two minutes
npx @semistrict/flamingo logs -f --after-seq 1234 --timeout 20s     # Resume gaplessly after seq 1234
```

## Local Assets (`npx @semistrict/flamingo assets`)

Upload any local file up to 5 GiB (automatically uses single-step upload `< 1 MiB`, or a 2-phase upload intent `>= 1 MiB`: one `PUT`, or the file in parts when the intent says so, 4 at a time with retries, read from disk part by part) or download a record's `$asset` to disk:

```sh
# Upload a local file and print { assetId, sizeBytes, sha256, ... }
npx @semistrict/flamingo assets put ./diagram.png

# Upload and attach directly to a record field in one step
npx @semistrict/flamingo assets put ./report.pdf --attach reports/r_1 --field attachment

# Download a record's $asset field to a local file (or - for stdout)
npx @semistrict/flamingo assets download reports/r_1 ./report.pdf --field attachment

# Surgical partial reads and edits on text assets attached to records (HTML/JS/CSS/JSON/Markdown)
npx @semistrict/flamingo assets read --path docs/handbook --field file --query "Welcome"
npx @semistrict/flamingo assets edit docs/handbook --field file --edits '[{"target":"Draft","replacement":"Live"}]'
```

## Records & Bulk Import / Export (`npx @semistrict/flamingo records`)

Ergonomic single-record CRUD plus cursor-paginated export and atomic batch import:

```sh
# Single-record operations (JSON inline, @file, or - for stdin)
npx @semistrict/flamingo records get channels/dev/threads/t_101
npx @semistrict/flamingo records create tasks '{"title":"Ship CLI","state":"open"}'
npx @semistrict/flamingo records update tasks/t_1 '{"state":"done"}' --if-version 2
npx @semistrict/flamingo records delete tasks/t_1 --if-version 3

# Query with filters, full-text search, or vector similarity
npx @semistrict/flamingo records query --collection tasks --where '{"state":{"$eq":"open"}}' --limit 20

# Export an entire site database or subtree to NDJSON (or --format json)
npx @semistrict/flamingo records export backup.ndjson
npx @semistrict/flamingo records export threads.ndjson --tree channels/dev

# Import from NDJSON, JSON array, or a seed file (seed.jsonc) with optional checkpoint
npx @semistrict/flamingo records import backup.ndjson --mode upsert --checkpoint
```

### Import CSV

Use **Records → Import CSV** in the Site Inspector to choose a file, preview the first three rows, and create records. For repeatable imports, use the CLI from the project directory.

```sh
flamingo records import sales.csv --collection sales --id-column month --dry-run
flamingo records import sales.csv --collection sales --id-column month --mode upsert
flamingo records import - --format csv --collection contacts --all-text < contacts.csv
```

The first row must contain unique, nonempty column names. The importer handles quoted commas, newlines, and escaped double quotes. It infers a type for each column across the file. Booleans use lowercase `true` and `false`. Decimal numbers become numbers when they round-trip safely. Codes with leading zeros, dates, and mixed columns stay strings. Empty cells become null. Use `--all-text` to preserve all strings, including empty ones.

Each row gets a generated key unless you select a unique `--id-column`. The key remains a string field in the record. CSV upserts require a key and read access to the target collection. Use `--dry-run` to see counts, inferred types, and sample records. Validation runs before writing. Normal rules apply and each batch of up to 100 writes commits independently. Earlier batches remain if a later one fails. Use `--checkpoint` to capture a recovery point.

The `charts` template (`npx @semistrict/flamingo init my-charts --template charts`) has a sample file, a page that checks and imports it, live sales charts, and a public feed of the USGS as a globe and a table.

## Security Rules, Roles, Code & Bindings

Security Rules (`flamingo.rules`), index specs (`flamingo.jsonc`), outside API manifests (`apis/*.jsonc`), and stored bindings (`bindings/*.ts`) live in Git and activate atomically on `flamingo deploy` / `git push`. Use the CLI to format, test, audit, run code, and manage roles or secrets:

```sh
npx @semistrict/flamingo rules fmt flamingo.rules                    # Format canonically offline
npx @semistrict/flamingo rules fmt flamingo.rules --ast              # Print JSON AST offline
npx @semistrict/flamingo rules status                                # Inspect active rules & index config
npx @semistrict/flamingo rules test get tasks/t_1 --auth @auth.json  # Simulate active or draft rules
npx @semistrict/flamingo rules test list tasks --auth @auth.json     # … for a query of a whole collection
npx @semistrict/flamingo rules audit                                 # Exits 1 if audit state is "fail"

npx @semistrict/flamingo roles list                                  # List site-scoped roles
npx @semistrict/flamingo roles set usr_1 editor                      # Grant or replace roles for a principal
npx @semistrict/flamingo roles revoke usr_1                          # Clear roles for a principal

npx @semistrict/flamingo apis list                                   # List Git-deployed outside APIs
npx @semistrict/flamingo apis request-secret flamingo:apis/github auth.clientSecret

npx @semistrict/flamingo bindings list                               # List Git-deployed stored bindings
npx @semistrict/flamingo code types [NAME]                           # Inspect env & binding TypeScript declarations
npx @semistrict/flamingo code run script.ts                          # Run a TypeScript module via code_execute
```

## Organization, Sites, Folders & Themes (`npx @semistrict/flamingo org`, `npx @semistrict/flamingo site`)

Inspect your organization, manage themes, group sites with shared one-level folders, and query the two-tier control-plane audit log:

```sh
npx @semistrict/flamingo org inspect                                                 # List sites and folders
npx @semistrict/flamingo org inspect workspace                                       # Starred/recent sites & unread inbox count
npx @semistrict/flamingo org members                                                 # Who is in the organization, and so can open its sites
npx @semistrict/flamingo org inspect theme                                           # Effective page theme & guidelines
npx @semistrict/flamingo org inspect audit-log --limit 25                            # Top-level organization audit log
npx @semistrict/flamingo org inspect usage                                           # Operation usage & remaining quota
npx @semistrict/flamingo org theme pull ./theme                                      # Write theme.json, theme.css, guidelines.md
npx @semistrict/flamingo org theme push ./theme                                      # Validate & push org theme directory

npx @semistrict/flamingo comments list --all-sites --mine                            # Open comment threads you are in, on every site
npx @semistrict/flamingo inbox list                                                  # List unread inbox events
npx @semistrict/flamingo inbox watch --timeout 25000                                 # Long-poll for new inbox events
npx @semistrict/flamingo inbox notify "Review ready" --site site_...                 # Post an inbox notification
npx @semistrict/flamingo inbox mark-read --all                                       # Mark all unread inbox events read

npx @semistrict/flamingo site inspect --site site_...                                # Inspect collections, routes, APIs & assets
npx @semistrict/flamingo site inspect git --site site_...                            # Inspect Git URL, refs & last deploy SHA
npx @semistrict/flamingo site inspect builds --site site_...                         # List stored builds & which one is live
npx @semistrict/flamingo site publish-build --build-id bld_... --site site_...       # Go back (or forward) to a stored build
npx @semistrict/flamingo site inspect audit-log --site site_...                      # Per-site control-plane audit log
npx @semistrict/flamingo site create "billing" --folder fld_...                      # Create a site inside a folder
npx @semistrict/flamingo site create "Team polls" --template polls                 # Create a site from a template, sample records included
npx @semistrict/flamingo site rename "billing-prod" --site site_...                  # Rename a site
npx @semistrict/flamingo site set-slug billing-prod --site site_...                  # Update URL slug (old slugs 308-redirect)
npx @semistrict/flamingo site set-preview preview.png --site site_...                # Set the site's preview image in the Console
npx @semistrict/flamingo site checkpoint pre-migration --site site_...               # Save a database checkpoint
npx @semistrict/flamingo site rollback chk_... --site site_...                       # Restore database to a checkpoint
npx @semistrict/flamingo site update --site-ids '["site_1","site_2"]' --folder-id fld_... # Batch-move sites
npx @semistrict/flamingo site folder-create --name "Production"                      # Create a shared folder
npx @semistrict/flamingo site folder-rename --folder-id fld_... --name "Core"        # Rename a folder
npx @semistrict/flamingo site folder-delete --folder-id fld_...                      # Delete folder (unfiles its sites)
```
