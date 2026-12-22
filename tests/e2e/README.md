# End-to-end tests

Playwright tests against the real built Worker, through public interfaces only: HTTP, `/mcp`,
`@flamingo/client`, signed file URLs and hosted sites in Chromium.

```bash
pnpm test:e2e                                   # everything
pnpm test:e2e -- src/files.spec.ts              # one file
FLAMINGO_E2E_SKIP_BUILD=1 pnpm test:e2e         # reuse the Worker build already there
```

## How it runs

- **Build once.** Global setup (`src/support/global-setup.ts`) builds `apps/cloudflare` in the `e2e`
  build mode, which declares the test-only bindings (`PLATFORM_ADMIN_SECRET` for
  `/_admin/bootstrap`, `AWS_ENDPOINT_OVERRIDE`; see `apps/cloudflare/cloudflare.config.ts`).
- **Workers.** `src/support/worker-process.ts` serves a build with `vite preview` on a free port, with
  its own state directory (`FLAMINGO_STATE_DIR`, read by `apps/cloudflare/vite.config.ts`), and
  stops, kills or restarts it on that same state. The `flamingo` fixture gives each Playwright
  worker one such Worker; tests that restart a Worker, need other bindings or serve another version
  start their own. Every process is stopped by the test that started it. State and logs are kept
  under `test-results/` for inspection.
- **Independent tests.** Each test creates its own organization (`bootstrapOrg`) and databases.
- **No fixed sleeps.** Waits poll a condition with a deadline (`eventually`); retryable errors such
  as `INDEX_REBUILDING` are retried with backoff (`retryWhile`), as a client would.

## Trying an embed by hand

`pnpm embed:demo` builds and serves Flamingo on `http://127.0.0.1:8787` with a side panel, a sample host app on `http://localhost:8788` and the issuer that vouches for the app's users on `http://localhost:8789`, and prints their addresses. Choose in the sample app who is signed in to it. An app under development can frame the printed page address. `FLAMINGO_PORT`, `HOST_PORT` and `ISSUER_PORT` change the ports; `FLAMINGO_E2E_SKIP_BUILD=1` reuses the last build.

## Specs

| Spec | What it proves |
| :--- | :--- |
| `flamingo.spec.ts` | An agent builds a hosted `flamingo:pages` app over `/mcp`; live updates reach Chromium; the docs site |
| `device-login.spec.ts` | `login --device` on a Worker without Bouncer: the CLI waits, a browser elsewhere approves with an API key, then the session works and `logout` ends it |
| `embed.spec.ts` | Hosted pages as another site's side panels: an app that vouches for its viewers, access renewed and lost while a page is open, the app's look, WebMCP tools, prompts, copies, reload on push, outsiders and signed-out viewers |
| `views.spec.ts` | Single-use links, concurrent shared tabs, scroll and selection reads, transient highlighting, ARIA refs, live text previews, and ending access |
| `sessions.spec.ts` | CLI session registration and filtered collection polling across a Worker restart |
| `bindings.spec.ts` | A hosted page (`db.env()` through its shell), an agent's client (its own WebSocket) and `code_execute` use the same stored binding; the page's `env.DB` enforces Security Rules when viewing as a member |
| `code.spec.ts` | `code_execute` code's `env.DB` is the caller's database, as a page's is: it writes and reads as the agent, `flamingo:` writes are refused as `FlamingoError`s the code can catch (or that fail the run with Flamingo's own code), and a read-only token reads but cannot write |
| `examples.spec.ts` | `examples/polls` and `examples/issue-tracker`, installed with the real CLI (`npx @semistrict/flamingo sync --seed`), used through their pages, which write only through their bindings (`db.env()`): voting, changing a vote, opening and closing polls; filing (a minted identifier), editing, moving, commenting on and deleting issues, and the binding's refusal to let a non-lead close someone else's issue |
| `encrypted-by-default.spec.ts` | A new database is encrypted under the platform key; reads, indexed equality queries and scans work |
| `scan-limit.spec.ts` | `SCAN_LIMIT_EXCEEDED` with its documented `details`; the suggested `indexedFields` makes the query answer |
| `full-text-search.spec.ts` | Only `unencrypted: true` entries are accepted and searchable; uncovered searches fail with `INVALID_QUERY` |
| `files.spec.ts` | Single-`PUT` and multipart uploads (a real > 32 MiB file), `Range` downloads, abort, `@flamingo/client` uploads |
| `customer-managed-key.spec.ts` | A customer KMS key (fake STS/KMS over HTTP) wraps and rewraps databases; revocation and recovery; removal |
| `upgrade.spec.ts` | A database populated by the last version that stored plaintext re-encrypts itself (alarm-driven, across a Worker crash) and keeps working |

## The upgrade test

`upgrade.spec.ts` builds the last version that stored plaintext in a temporary `git worktree` (installs and builds
it there: a few minutes), populates a database through that Worker, then serves this checkout's
build over the same state directory.

- `FLAMINGO_E2E_OLD_REF`: the old version (default: the last commit that stored data in plaintext,
  `LAST_PLAINTEXT_COMMIT` in `src/support/old-version.ts`).
- `FLAMINGO_E2E_KEEP_OLD_BUILD=1`: keep the worktree and its build, and reuse it on the next run for
  the same commit.

## The customer-managed key test

`customer-managed-key.spec.ts` serves `@flamingo/fake-aws` (`tests/fake-aws`, shared with the
Worker unit tests) over HTTP. The Worker, built in `e2e` mode, sends its STS and KMS requests there
(`AWS_ENDPOINT_OVERRIDE`, read only in `apps/cloudflare/src/aws-endpoint.ts`, compiled out of every
other build). STS verifies each token against the JWKS the Worker publishes, as AWS does. Instead
of waiting out the 5-minute key revalidation window, the test restarts the Worker, which drops
every key held in memory.
