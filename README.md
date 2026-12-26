# Flamingo

Flamingo is a shared backend for apps and agents with real-time documents, file storage, and hosted sites.

- **Agents are first-class.** `Agent` and `AgentSession` (with `0..N` human participants) are
  primitives in auth, Security Rules (`request.auth.token.flamingo`), accounting, and audit logs.
- **MCP built in.** `/mcp` speaks OAuth 2.1, so a stock coding agent can create databases, write
  Security Rules, mutate records, and upload assets with no backend code.
- **Security Rules.** Declarative `match` / `allow` rules with database-relative paths, run by an
  in-house lexer, parser, and tree-walking interpreter (no `eval`). Ships with `rules_inspect`
  simulation (`test`) and security auditing (`audit`).
- **Schemaless nested data.** Collections of JSON documents, atomic ops (`$inc`, `$addUnique`,
  `$remove`, `$unset`, `$serverTimestamp`, `$identity`), `$ref` links with referential actions,
  opt-in equality and ordered indexes, a query scan cap (5000 documents, 16 MiB), and idempotent writes.
- **Realtime.** Hibernating LiveQuery WebSockets with 5-event delivery (`create`, `update`,
  `delete`, `enter`, `leave`).
- **Storage & encryption.** R2 assets (files, hosted page assets, and site previews) are encrypted at
  rest under per-object SSE-C keys derived from a platform-wrapped database data key, and write-only
  `$secret` values (plus outside-API OAuth tokens and `$identity` keys) are sealed with AES-256-GCM.
  SQLite documents, indexes, logs, change history, and checkpoints are stored in plain text (see
  [security.md](apps/cloudflare/src/docs/security.md) and [privacy.md](apps/cloudflare/src/docs/privacy.md)).
- **Assets.** Uploads and downloads through Worker-signed URLs (in parts above 32 MiB), small
  proxy uploads, atomic find/replace text edits, and ref-counted garbage collection.
- **Site-first & Git-backed.** Every Flamingo **Site** (`site_...`) has a built-in Git Smart HTTP
  repository, a sandboxed live app served from its `main` branch or a stored build, and an
  isolated reactive document database (`site.db` / `env.DB`). Pages run
  in an opaque-origin, network-less sandbox and reach data only as the viewer, through
  `createSiteClient()`. Security Rules (`flamingo.rules`), indexes, outside APIs (`apis/*.jsonc`),
  stored bindings (`bindings/*.ts`), and schedules live in Git and activate atomically on push;
  runtime secrets stay in SQLite (`_secrets`) with write-only `$secret` credentials and
  Flamingo-run OAuth.
- **Local dev emulator (`flamingo dev`).** `@flamingo/emulator` runs the exact Worker & Durable
  Object runtime locally on `node:sqlite` + local disk R2, serving static files from disk (or
  proxying `--upstream` for HMR) with isolated multi-user testing.
- **Self-healing errors.** Every HTTP and MCP failure returns `{ code, message, details, hint }`
  (see [docs/errors.md](docs/errors.md)).

## Run the CLI

With Node.js 22 or newer, run these commands from your project directory.

```sh
npx @semistrict/flamingo --help
npx @semistrict/flamingo login --server https://flamingo.semistrict.com
npx @semistrict/flamingo docs cli
```

## Deploy your own

Two ways to run an instance. Each takes a couple of minutes.

### Cloudflare Workers

You need a Cloudflare account, Node.js 22.18 or newer and pnpm 10 (`corepack enable`).

1. In [`apps/cloudflare/cloudflare.config.ts`](apps/cloudflare/cloudflare.config.ts), set `domains`
   and `PUBLIC_ORIGIN` to your domain and give the R2 bucket a name of your own. Set
   `IMPORT_TEMPLATES` to `"false"` there to keep the template sites out of new organizations.
2. Generate the three secrets into `apps/cloudflare/.env.secrets` (git-ignored):

   ```bash
   cd apps/cloudflare
   {
     echo "SESSION_SECRET=$(openssl rand -hex 32)"
     echo "SECRETS_KEY=$(openssl rand -hex 32)"
     echo "BOUNCER_ORIGIN_SEED=bqs_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
   } > .env.secrets
   ```

3. Deploy:

   ```bash
   pnpm install
   pnpm exec cf auth login
   pnpm run deploy --secrets-file .env.secrets
   ```

Later deploys keep the secrets: leave `--secrets-file` out. Back `.env.secrets` up somewhere safe.

| Secret | Purpose |
| --- | --- |
| `SESSION_SECRET` | Seals hosted-site sandbox tokens, outside-API OAuth state, and the signed URLs every file is uploaded and downloaded through |
| `SECRETS_KEY` | Master secret that wraps each database's data key, which derives per-object R2 SSE-C keys for assets and seals `$secret` values, outside-API OAuth tokens, and `$identity` keys. Never rotate or lose it |
| `BOUNCER_ORIGIN_SEED` | ML-DSA-65 origin key seed (`bqs_` and 32 random bytes in base64url, as `generateOriginKeyPair()` in `@bouncer/client` returns): Flamingo's identity to Bouncer. Its public key and Flamingo's sealed policy are served at `/.well-known/bouncer.json`; it signs every Bouncer token request and seals the sign-in session cookie |

### Self-hosted with Docker (`workerd`)

You need Docker with Compose and `openssl`. No Cloudflare account, no Node.js.

```bash
cd deploy/workerd
./init.sh                       # writes .env with freshly generated secrets
docker compose up -d --build
```

Open <http://localhost:8787>. This runs one `workerd` node, an S3-compatible object store and a
Caddy proxy, published on loopback only, with no secret that was not generated on your machine.
[`deploy/workerd/README.md`](deploy/workerd/README.md) covers HTTPS, backups, page previews, a
second node with live failover, and running the image without Compose.

## Layout

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/protocol` | `@flamingo/protocol` | Wire schemas, query AST, error envelopes, IDs, limits |
| `packages/core` | `@flamingo/core` | Runtime-agnostic engine: Security Rules, query matching, assets, secrets, code running, the `AssetStore` and `CodeRuntime` interfaces |
| `packages/code-compiler` | `@flamingo/code-compiler` | The compiler isolate's modules: oxc (Rust, built to wasm) turns `code_execute` code and stored bindings into JavaScript; `/node` runs it in Node.js |
| `packages/site-build` | `@flamingo/site-build` | Builds sites written in React, on the client: the Vite project that `flamingo eject` writes, kept out of sight |
| `packages/commands` | `@flamingo/commands` | Every Flamingo command, defined once (input schema, scopes, annotations) |
| `packages/mcp` | `@flamingo/mcp` | `/mcp` server: one MCP tool per command |
| `packages/client` | `@flamingo/client` | TypeScript SDK (Cap'n Web RPC, realtime, `createSiteClient()`), published as `@semistrict/flamingo-client` |
| `packages/declarations` | `@flamingo/declarations` | Bundles the types of the packages that are published |
| `packages/templates` | `@flamingo/templates` | The projects under `templates/`, extracted with `git subtree split` at build time and bundled with the Worker |
| `packages/emulator` | `@flamingo/emulator` | Local SQLite (`node:sqlite`) + disk R2 runtime powering `flamingo dev` |
| `packages/cli` | `@flamingo/cli` | MCP client, local emulator (`dev`), and Git-backed site tools (`init`, `clone`, `deploy`) published as `@semistrict/flamingo` |
| `apps/cloudflare` | `@flamingo/cloudflare` | Worker, Durable Objects (`OrgDO`, `UserDO`, `MemberDO`, `DatabaseDO`), built-in Git Smart HTTP, `/console/*` UI, `/mcp` |
| `deploy/workerd` | — | Self-hosting on `workerd` with Docker Compose: image, entrypoint, `init.sh`, cluster overlay |
| `tests/e2e` | `@flamingo/e2e` | Playwright end-to-end suite |
| `tests/git-compat` | `@flamingo/git-compat` | Site Git server compared with Git's own, with fuzzing |
| `tests/evals` | `@flamingo/evals` | Agent evals: real coding agents doing real jobs with Flamingo |
| `templates/*` | — | Whole apps to start from, as `flamingo init --template`, the New site dialog and every organization's Templates folder offer them (Agent Board, issue tracker, polls, and more) |

`@flamingo/core` uses no Cloudflare APIs: it reaches object storage through `AssetStore` and code sandboxes through `CodeRuntime`.

## Development

Requires Node.js 22.18 or newer (CI runs on 22) and pnpm 10 (`corepack enable`). The code compiler
also needs its pinned Rust toolchain: `packages/code-compiler/scripts/install-toolchain.sh`.

```bash
pnpm install
pnpm typecheck
pnpm test        # unit + Worker tests (vitest, workerd)
pnpm test:git    # the site Git server against real git
pnpm test:e2e    # Playwright end-to-end
pnpm evals       # a real coding agent doing jobs with Flamingo (spends tokens)
pnpm embed:demo  # Flamingo, a side panel and a sample app that shows it
pnpm dev:cf      # local Worker at http://127.0.0.1:8787
```

`@bouncer/client` installs from Bouncer's own registry, configured in [`.npmrc`](.npmrc). For local
development, put the three secrets above in `apps/cloudflare/.dev.vars`. To trust an app under
development to vouch for its users, name it: `TRUSTED_ISSUERS=http://localhost:8790 pnpm dev:cf`
([Trusted Issuers](docs/auth-and-sessions.md#trusted-issuers)).

## Documentation

- User-facing guides (served at `/docs`): [`apps/cloudflare/src/docs`](apps/cloudflare/src/docs)
- Design docs: [architecture](docs/architecture.md), [data model](docs/data-model.md),
  [auth and sessions](docs/auth-and-sessions.md), [assets](docs/assets.md),
  [realtime](docs/realtime.md), [accounting](docs/accounting.md), [MCP](docs/mcp.md),
  [client SDK](docs/client-sdk.md), [errors](docs/errors.md)
- Agent index: [`llms.md`](apps/cloudflare/src/docs/llms.md), served at `/llms.txt`; contributor guidance for coding agents: [`AGENTS.md`](AGENTS.md)

## Security

See [SECURITY.md](SECURITY.md).

## License

[BSD 3-Clause](LICENSE)
