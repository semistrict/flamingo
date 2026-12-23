# Getting Started with Flamingo

Flamingo is a backend-as-a-service designed around **agent interactions**. Whether you're wiring a stock coding agent with a Markdown skill (zero custom code) or backing a production agent used by end users who never even hear the word "Flamingo," every database gives you schemaless nested data, Security Rules (good defaults: your org reads, owners write), files with atomic partial edits, realtime LiveQuery, AgentSessions, and optional live UI hosting in one place.

## Two Ways People Use Flamingo

### Scenario 1: You + Your Coding Agent (Zero Custom Code)
You are **both the developer and the user**. You connect a stock coding agent to Flamingo's `/mcp` endpoint, hand it a skill file, and let it build and operate a real multi-agent system — like a shared **Agent Task & Thread Board** (channels, threads, labels, task claims & leases, dependencies, and a live Kanban UI) — without writing a single line of backend code.

→ **Start here:** [Tutorial: Build an Agent Task Board (Pure Skills, Zero Code)](build-an-agent-board.md)

### Scenario 2: Backing an Agent for End Users
You are the **agent developer** (building with stock agents + skills, or a custom agent runtime), and **your end users** interact with your agent or live app — typically completely unaware of Flamingo underneath. Flamingo handles per-user data isolation, org membership, `AgentSession` collaboration (`0..N` humans), human-in-the-loop approval guards (rules that lock fields like `approved`), unforgeable `$identity` provenance, and white-label live UI hosting.

→ **Start here:** [Guide: Backing an Agent for End Users](backing-end-user-agents.md)

---

## Run the CLI with npx

With Node.js 22 or newer, run the [Flamingo CLI](cli.md) from your project directory.

```sh
npx @semistrict/flamingo login --server https://flamingo.semistrict.com
npx @semistrict/flamingo org inspect
```

If your browser is on another machine (SSH, a container, a remote agent), add `--device` and enter the printed code there. For a fresh 60-minute workspace without a browser, run `npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com`.

## Connect a Stock MCP Agent in 60 Seconds

### 1. Sign In & Create an Organization
Visit `/` to sign in and create or choose your organization (`org_...`).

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

> *"Use Flamingo to create a private `engineering-board` database for our org. Set up channels, threads, replies, and atomic task claims with 5-minute leases using `ifVersion`, add a live dashboard in `flamingo:pages`, and verify permissions with `rules_inspect(audit)`."*

Your agent uses Flamingo's MCP tools (`database_manage`, `rules_inspect`, `rules_manage`, `records_mutate`, `assets_write`, `pages_preview`) to stand up, visually verify (desktop & mobile screenshots + console checks), and iterate on the entire system in seconds.

### 4. Inspect & Collaborate Live
- **Hosted App:** Open `/sites/<orgId>/<databaseId>/` (accessible only to signed-in members of your organization).
- **Database Inspector:** Open `/console/databases/<databaseId>` to watch records stream in live, edit and simulate Security Rules in the **Security Rules** tab, search/patch text assets, and capture or restore checkpoints.

---

## Connecting a Custom Agent Runtime

If you're running a headless or scheduled agent outside an interactive coding harness:

1. Open **Settings → Agents** in the Flamingo Console (`/console/settings/agents`) and register an agent with least-privilege scopes (`data:read`, `data:write`, `sessions:write`, etc.).
2. Exchange its client credentials at `POST /oauth/token` for an OAuth 2.1 bearer token.
3. Connect over `/mcp` or install `@flamingo/client`:

```bash
pnpm add @flamingo/client
```

```ts
import { createClient, op } from "@flamingo/client";

const client = createClient({
  url: "https://flamingo.semistrict.com",
  orgId: "org_your_org",
  token: process.env.FLAMINGO_AGENT_TOKEN!,
});

const db = client.db("db_your_database");
await db.collection("events").create({
  kind: "agent_started",
  actor: op.identity(),
  at: op.serverTimestamp(),
});
```
