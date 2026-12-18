# GitHub Repo Pulse

Track open pull requests, triage issues, and releases for a **single approved GitHub repository** — with zero credentials in the page and server-enforced repository isolation.

## Quickstart

```sh
npx @semistrict/flamingo sync examples/github-repo-pulse --create --seed
```

1. **Explore immediately on Day 1:** The dashboard opens with a realistic sample snapshot (`acme/edge-runtime`) so your team can inspect the layout right away.
2. **Pick one GitHub repository in-place:** Click **Pick GitHub Repository** in the header. Flamingo's trusted Shell modal (`site.apis.open("github").requestAccess({ resource: { kind: "repo", label: "Repository" } })`) lets an operator connect GitHub, approve this database's grant, and pick a single repository without exposing your full repository list to the sandboxed page.
3. **Refresh live data through the `GITHUB` Gatekeeper binding:** Once approved, the dashboard discovers approved repositories via `env.GITHUB.listApprovedRepos()` and fetches live repository metadata, open PRs, triage issues, and releases exclusively through `const repo = await env.GITHUB.openRepo(fullName)`. Direct browser access to `flamingo:apis/github` is locked to operators in `flamingo.rules`; every org member goes through the `GITHUB` binding's fail-closed `RepoHandle`.
4. **Use the exact same scoped capabilities from agents (`code_execute`):** The `GITHUB` Gatekeeper binding hands out a single-repository `RepoHandle` (`RpcTarget`) backed by strict fail-closed `require("repo", fullName)` checks on creation and before every GitHub fetch. `GITHUB.openRepo(fullName)` requires an explicit repository grant (exact case match) and fails closed with `FORBIDDEN_SCOPE` whenever no repository has been approved:

```ts
export default async function (env) {
  const approved = await env.GITHUB.listApprovedRepos();
  const repo = await env.GITHUB.openRepo("owner/repo");
  return {
    approved,
    info: await repo.info(),
    pulls: await repo.pullRequests("open"),
    issues: await repo.issues("open"),
    releases: await repo.releases(10),
  };
}
```

## Project Files

- **`flamingo.jsonc`**: Built-in starter metadata (`slug: "github-repo-pulse"`), rules, hosted site config, API directory (`apis/`), `GITHUB` binding, and Day-1 seed data.
- **`apis/github.json`**: Declares the read-only `github` connection (`GET https://api.github.com/repos/*/*`).
- **`bindings/GITHUB.ts`**: Gatekeeper binding exposing `listApprovedRepos()` and `openRepo("owner/repo")` (`RepoHandle` with `info()`, `pullRequests(state?)`, `issues(state?)`, and `releases(limit?)`) backed by `this.env.APIS.open("github")`.
- **`flamingo.rules`**: Organization members can read snapshots and invoke `flamingo:bindings/GITHUB`; direct `flamingo:apis/github` invoke and record writes are restricted to database owners and org admins.
- **`seed.jsonc`**: Realistic Day-1 sample PRs, issues, and releases.
- **`pages/index.html` + `pages/app.js`**: Theme-inheriting dashboard built on `/__flamingo/ui.css`, `/__flamingo/ui.js`, and `db.env()` (`env.GITHUB`).
