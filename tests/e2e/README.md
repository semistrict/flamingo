# End-to-end tests

Playwright tests against the real built Worker, through public interfaces only: HTTP, `/mcp`,
`@flamingo/client`, signed file URLs and hosted sites in Chromium.

```bash
pnpm test:e2e                                   # everything
pnpm test:e2e -- src/files.spec.ts              # one file
FLAMINGO_E2E_SKIP_BUILD=1 pnpm test:e2e         # reuse the Worker build already there
```

## How it runs

- **Before every deploy.** The CI workflow (`.github/workflows/ci.yml`) runs the suite on every pull
  request and before each deploy of `main`. A failure stops the deploy; its logs are the run's
  `e2e-logs` artifact.
- **Build once.** Global setup (`src/support/global-setup.ts`) builds `apps/cloudflare` in the `e2e`
  build mode, which declares the test-only bindings (`PLATFORM_ADMIN_SECRET` for
  `/_admin/bootstrap`, `TRUSTED_ISSUERS`, an OpenID Connect provider to sign in with; see `apps/cloudflare/cloudflare.config.ts`), and the CLI as
  it is published. Specs run that CLI with `runCli` (`src/support/cli.ts`).
- **Workers.** `src/support/worker-process.ts` serves a build with `vite preview` on a free port, with
  its own state directory (`FLAMINGO_STATE_DIR`, read by `apps/cloudflare/vite.config.ts`), and
  stops, kills or restarts it on that same state. The `flamingo` fixture gives each Playwright
  worker one such Worker; tests that restart a Worker, need other bindings or serve another version
  start their own. Every process is stopped by the test that started it. State and logs are kept
  under `test-results/` for inspection.
- **Independent tests.** Each test creates its own organization (`bootstrapOrg`) and databases.
- **No reliance on other sites.** Addresses that pages only open are answered in the browser
  (`context.route`). A check that needs an outside service is left out, with an annotation, while
  that service is down.
- **No fixed sleeps.** Waits poll a condition with a deadline (`eventually`); retryable errors such
  as `INDEX_REBUILDING` are retried with backoff (`retryWhile`), as a client would.

## Trying an embed by hand

`pnpm embed:demo` builds and serves Flamingo on `http://127.0.0.1:8787` with a side panel, a sample host app on `http://localhost:8788` and the issuer that vouches for the app's users on `http://localhost:8789`, and prints their addresses. Choose in the sample app who is signed in to it. An app under development can frame the printed page address. `FLAMINGO_PORT`, `HOST_PORT` and `ISSUER_PORT` change the ports; `FLAMINGO_E2E_SKIP_BUILD=1` reuses the last build.

## Specs

| Spec | What it proves |
| :--- | :--- |
| `flamingo.spec.ts` | An agent creates a site over `/mcp`, deploys rules, APIs and HTML/JS via Git, mints secret links, and streams live updates to Chromium; the docs site |
| `device-login.spec.ts` | `login --device` on a Worker without Bouncer: the CLI waits, a browser elsewhere approves with an API key, then the session works and `logout` ends it |
| `embed.spec.ts` | Hosted pages as another site's side panels: an app that vouches for its viewers, access renewed and lost while a page is open, the app's look, WebMCP tools, prompts, reload on push, outsiders and signed-out viewers |
| `views.spec.ts` | Single-use links, concurrent shared tabs, scroll and selection reads, transient highlighting, ARIA refs, live text previews, and ending access |
| `sessions.spec.ts` | CLI session registration and filtered collection polling across a Worker restart |
| `bindings.spec.ts` | A Git-deployed hosted page (`db.env()` through its shell), an agent's client (its own WebSocket) and `code_execute` use the same stored binding; the page's `env.DB` enforces Security Rules when viewing as a member |
| `code.spec.ts` | `code_execute` code's `env.DB` is the caller's database, as a page's is: it writes and reads as the agent, `flamingo:` writes are refused as `FlamingoError`s the code can catch (or that fail the run with Flamingo's own code), and a read-only token reads but cannot write |
| `templates.spec.ts` | `templates/polls`, `templates/board`, `templates/issue-tracker`, `templates/charts`, and `templates/workspace-calendar`, deployed with the real CLI (`npx @semistrict/flamingo deploy --create` + `seed`), used through their pages and bindings (`db.env()`) |
| `console-source.spec.ts` | The Console's Source tab, signed in through an OpenID Connect provider (`support/fake-identity-provider.ts`): files and their languages' colors, file trees, commits, diffs, branches, addresses that survive a reload, and pushes showing up live |
| `console-home.spec.ts` | The Console's home screen: a site's name opens its live pages, with its Console a second link; before anything is published, its Console |
| `connection-setup.spec.ts` | An admin sets up the connections a site asks for in the site's own access dialog, without Settings: AWS by access key and by role, GitHub and a custom API by token; then the site may use them |
| `console-logs.spec.ts` | The Console's Logs tab: a page's errors and the site's audit log in one list, live, filtered by source, level and text; people who don't own the site see its audit log only |
| `presence-collab.spec.ts` | Live multiplayer cursors, cursor chat, reactions, focus highlights, follow mode, and SDK `db.presence()` |
| `site-history.spec.ts` | Real browser Back/Forward history, URL state, multi-page links, and URL confinement in hosted sites |
| `ui-kit-colors.spec.ts` | UI kit `color-mix` neutral tint preservation across light and dark themes |
| `scan-limit.spec.ts` | `SCAN_LIMIT_EXCEEDED` with its documented `details`; the suggested `indexedFields` makes the query answer |
| `full-text-search.spec.ts` | Full-text search indexes declared `fullTextFields` via Git-deployed `flamingo.jsonc` |
| `files.spec.ts` | Single-`PUT` and multipart uploads (a real > 32 MiB file), `Range` downloads, abort, `@flamingo/client` uploads |
