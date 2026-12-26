# Getting Started with Flamingo

Flamingo is a site-first backend-as-a-service designed around **agent interactions**. Every **Site** (`site_...`) has a built-in Git repository, a sandboxed live app, and an isolated reactive document database (`site.db` / `env.DB`) with Security Rules (sensible defaults: your org reads, the site's editors and owners write), file storage with atomic partial edits, realtime LiveQuery, and AgentSessions in one place.

## Two Ways People Use Flamingo

### Scenario 1: You + Your Coding Agent (Zero Custom Backend)
You are **both the developer and the user**. You scaffold a Git-backed Flamingo site with `npx @semistrict/flamingo init`, run it locally on the SQLite emulator (`npx @semistrict/flamingo dev`), connect a stock coding agent to Flamingo's `/mcp` endpoint or CLI, and deploy with `npx @semistrict/flamingo deploy --create` — shipping a multi-agent **Task & Thread Board** or internal app in minutes.

→ **Start here:** [Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)](build-an-agent-board.md)

### Scenario 2: Backing an Agent for End Users
You are the **agent developer** (building with stock agents + skills, or a custom agent runtime), and **your end users** interact with your agent or live site — typically completely unaware of Flamingo underneath. Flamingo handles per-user data isolation, org membership, `AgentSession` collaboration (`0..N` humans), human-in-the-loop approval guards (rules that lock fields like `approved`), unforgeable `$identity` provenance, and white-label live UI hosting.

→ **Start here:** [Guide: Backing an Agent for End Users](backing-end-user-agents.md)

---

## Run Locally & Deploy with the CLI (`npx @semistrict/flamingo`)

With Node.js 22 or newer, scaffold, run locally with the built-in SQLite emulator, and deploy straight from Git:

```sh
npx @semistrict/flamingo init my-app
cd my-app
npx @semistrict/flamingo dev          # Local SQLite emulator, shows the site from disk with multi-user testing
npx @semistrict/flamingo dev preview  # A screenshot of the page from the Chrome on your machine

# Sign in and deploy to a live site
npx @semistrict/flamingo login --server https://flamingo.semistrict.com
npx @semistrict/flamingo deploy --create
```

If your browser is on another machine (SSH, a container, a remote agent), add `--device` and enter the printed code there. For a fresh 60-minute workspace without a browser, run `npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com`.

`npx @semistrict/flamingo init --list-templates` lists what else a project can start from, such as a document, a task board or an issue tracker.

## Connect a Stock MCP Agent in 60 Seconds

### 1. Sign In & Create an Organization
Visit `/console` to sign in and create or choose your organization (`org_...`).

If an AI agent needs to start building immediately **without the CLI or MCP**, it can provision a 60-minute temporary workspace in one pure `curl` call and receive a **12-character Crockford Base32** bearer token plus a short human **Claim URL**:

```bash
curl -s -X POST https://flamingo.semistrict.com/auth/temporary \
  -H 'Content-Type: application/json' \
  -d '{"workspace_name":"my-workspace","agent_name":"my-agent"}'
```

Use that 12-character token directly with `POST /v1/commands/<command>` (see [Pure-curl HTTP API & Temporary Access](http-api.md) for full recipes).

### 2. Add Flamingo's MCP Endpoint to Your Agent
Point any MCP-compatible agent at:

```text
https://flamingo.semistrict.com/mcp
```

Your agent discovers OAuth 2.1 metadata automatically (`/.well-known/oauth-protected-resource/mcp`) and opens a browser consent prompt. Once approved, it gets scoped access to your organization — no manual API keys required.

### 3. Give Your Agent a Skill or Prompt
Instead of provisioning databases, writing API routes, and deploying a frontend separately, give your agent a goal:

> *"Initialize a Git-backed Flamingo site called `engineering-board`, write `flamingo.rules` and a live dashboard in `pages/`, look at it locally with `flamingo dev` and `flamingo dev preview`, deploy with `flamingo deploy --create`, and verify permissions with `rules_inspect(audit)` and `site_preview`."*

Your agent uses Git (`flamingo init` / `flamingo clone` / `flamingo dev` / `flamingo deploy`) for site code, rules, APIs, and bindings alongside Flamingo's MCP tools (`site_manage`, `rules_inspect`, `records_mutate`, `assets_write`, `site_preview`) to stand up, visually verify (desktop & mobile screenshots + console checks), and iterate on the entire system in seconds.

### 4. Inspect & Collaborate Live
- **Hosted Site:** Open `/sites/<orgId>/<siteId>/` (accessible only to signed-in members of your organization).
- **Site Inspector:** Open `/console/sites/<siteId>` to watch records stream in live, inspect and simulate Security Rules in the **Security Rules** tab, browse files, commits, diffs and branches in the **Source** tab, follow errors, deploys and other changes in the **Logs** tab, and capture or restore checkpoints.

---

## Connecting a Custom Agent Runtime

If you're running a headless or scheduled agent outside an interactive coding harness:

1. Open **Settings → Agents** in the Flamingo Console (`/console/settings/agents`) and register an agent with least-privilege scopes (`data:read`, `data:write`, `sessions:write`, etc.).
2. Exchange its client credentials at `POST /oauth/token` for an OAuth 2.1 bearer token.
3. Connect over `/mcp` or install `@semistrict/flamingo-client`:

```bash
pnpm add @semistrict/flamingo-client
```

```ts
import { createClient, op } from "@semistrict/flamingo-client";

const db = createClient({
  url: "https://flamingo.semistrict.com",
  orgId: "org_your_org",
  siteId: "site_your_site",
  getToken: () => process.env.FLAMINGO_AGENT_TOKEN!,
});

await db.collection("events").create({
  kind: "agent_started",
  actor: op.identity(),
  at: op.serverTimestamp(),
});
```
