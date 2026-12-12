# Flamingo

Agent-native, reactive document backend-as-a-service on Cloudflare Workers, SQLite-backed Durable
Objects, and R2.

- **Agents are first-class.** `Agent` and `AgentSession` (with `0..N` human participants) are
  primitives in auth, Security Rules (`request.auth.token.flamingo`), accounting, and audit logs.
- **MCP built in.** `/mcp` speaks OAuth 2.1, so a stock coding agent can create databases, write
  Security Rules, mutate records, and upload assets with no backend code.
- **Security Rules.** Declarative `match` / `allow` rules with database-relative paths, run by an
  in-house lexer, parser, and tree-walking interpreter (no `eval`). Ships with `rules_inspect`
  simulation (`test`) and security auditing (`audit`).
- **Schemaless nested data.** Collections of JSON documents, atomic ops (`$inc`, `$addUnique`,
  `$remove`, `$unset`, `$serverTimestamp`, `$identity`), `$ref` links with referential actions,
  opt-in equality indexes, a query scan cap (5000 documents, 16 MiB), and idempotent writes.
- **Realtime.** Hibernating LiveQuery WebSockets with 5-event delivery (`create`, `update`,
  `delete`, `enter`, `leave`).
- **Encryption.** Every database is encrypted with its own data key: documents, index, logs and
  files (full-text search only for fields its rules allowlist). Flamingo's platform key wraps the
  data keys by default; an organization can use its own AWS KMS key instead.
- **Assets.** Uploads and downloads through Worker-signed URLs (in parts above 32 MiB), small
  proxy uploads, atomic find/replace text edits, and ref-counted garbage collection.
- **Hosted pages.** Every database has a `flamingo:pages` collection served as a live site.
  Pages run in an opaque-origin, network-less sandbox and reach data only as the viewer, through
  `createSiteClient()`. Outside APIs go through `flamingo:apis` with write-only `$secret`
  credentials and Flamingo-run OAuth.
- **Self-healing errors.** Every HTTP and MCP failure returns `{ code, message, details, hint }`
  (see [docs/errors.md](docs/errors.md)).

## Run the CLI

With Node.js 22 or newer, run these commands from your project directory.

```sh
npx @semistrict/flamingo --help
npx @semistrict/flamingo login --server https://flamingo.semistrict.com
npx @semistrict/flamingo docs cli
```

## Layout

| Path | Package | Purpose |
| --- | --- | --- |
| `packages/protocol` | `@flamingo/protocol` | Wire schemas, query AST, error envelopes, IDs, limits |
| `packages/core` | `@flamingo/core` | Runtime-agnostic engine: Security Rules, query matching, assets, secrets, adapter interfaces |
| `packages/commands` | `@flamingo/commands` | Every Flamingo command, defined once (input schema, scopes, annotations) |
| `packages/mcp` | `@flamingo/mcp` | `/mcp` server: one MCP tool per command |
| `packages/client` | `@flamingo/client` | TypeScript SDK (Cap'n Web RPC, realtime, `createSiteClient()`) |
| `packages/cli` | `@flamingo/cli` | MCP client and local project tools published as `@semistrict/flamingo` |
| `apps/cloudflare` | `@flamingo/cloudflare` | Worker, Durable Objects (`OrgDO`, `UserDO`, `MemberDO`, `DatabaseDO`), console UI, `/mcp` |
| `tests/e2e` | `@flamingo/e2e` | Playwright end-to-end suite |
| `examples/agent-board` | — | Source of the Agent Board template |

`@flamingo/core` stays runtime-agnostic behind `StorageAdapter`, `RealtimeBus`, `AssetStore`, and
`MeterSink` so a Node + Postgres runtime can plug in later.

## Development

Requires Node.js 24+ and pnpm 10 (`corepack enable`).

```bash
pnpm install
pnpm typecheck
pnpm test        # unit + Worker tests (vitest, workerd)
pnpm test:e2e    # Playwright end-to-end
pnpm dev:cf      # local Worker at http://127.0.0.1:8787
```

`@bouncer/client` installs from Bouncer's own registry, configured in [`.npmrc`](.npmrc).

## Deploying your own instance

[`apps/cloudflare/cloudflare.config.ts`](apps/cloudflare/cloudflare.config.ts) configures the
hosted instance for the [`cf` CLI](https://developers.cloudflare.com/cf/). To run your own, change
`domains`, the text bindings (`BOUNCER_ISSUER`, `FEATURED_TEMPLATES`), and the R2
bucket name. Secrets are declared there with `bindings.secret()`; declare any optional one you use:

| Secret | Purpose |
| --- | --- |
| `SESSION_SECRET` | Required. Seals hosted-site sandbox tokens, outside-API OAuth state, and the signed URLs every file is uploaded and downloaded through |
| `SECRETS_KEY` | Required. Master secret of the `platform` key provider (databases cannot be created without it): it wraps each database's data key (unless the organization uses its own KMS key), which encrypts all of the database's data |
| `WORKLOAD_IDENTITY_KEY` | RS256 private key (PKCS#8 PEM, e.g. `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048`) for customer-managed encryption keys: Flamingo signs short-lived OIDC tokens with it and publishes its public key at `/.well-known/jwks.json` (optional) |
| `BOUNCER_ORIGIN_SEED` | Required. ML-DSA-65 origin key seed (`bqs_...`, from `generateOriginKeyPair()` in `@bouncer/client`): Flamingo's identity to Bouncer. Its public key and Flamingo's sealed policy are served at `/.well-known/bouncer.json`; it signs every Bouncer token request and seals the sign-in session cookie |

For local development put them in `apps/cloudflare/.dev.vars`. To deploy, sign in with
`cf auth login`, then supply secrets on the first deploy with a `.env`-format file:

```bash
pnpm --filter @flamingo/cloudflare run deploy --secrets-file .env.secrets   # apps/cloudflare/.env.secrets, git-ignored
```

## Documentation

- User-facing guides (served at `/docs`): [`apps/cloudflare/src/docs`](apps/cloudflare/src/docs)
- Design docs: [architecture](docs/architecture.md), [data model](docs/data-model.md),
  [auth and sessions](docs/auth-and-sessions.md), [assets](docs/assets.md),
  [realtime](docs/realtime.md), [accounting](docs/accounting.md), [MCP](docs/mcp.md),
  [client SDK](docs/client-sdk.md), [errors](docs/errors.md)
- Agent index: [`llms.txt`](llms.txt); contributor guidance for coding agents: [`AGENTS.md`](AGENTS.md)

## Security

See [SECURITY.md](SECURITY.md).

## License

[BSD 3-Clause](LICENSE)
