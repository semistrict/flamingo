# GitHub Repo Pulse

Track open pull requests, triage issues, and releases for a **single approved GitHub repository** — with zero credentials in the page and server-enforced repository isolation.

## Quickstart

```sh
npx @semistrict/flamingo sync examples/github-repo-pulse --create --seed
```

1. **Explore immediately on Day 1:** The dashboard opens with a realistic sample snapshot (`acme/edge-runtime`) so your team can inspect the layout right away.
2. **Pick one GitHub repository in-place:** Click **Pick GitHub Repository** in the header. Flamingo's trusted Shell modal (`site.apis.open("github").requestAccess({ resource: { kind: "repo", label: "GitHub Repository" } })`) lets you connect GitHub, approve this database's grant, and pick a single repository without exposing your full repository list to the sandboxed page.
3. **Refresh live data under strict isolation:** Once approved, the header shows a **`Scoped to <owner>/<repo>`** badge and enables **Refresh live from GitHub** to fetch `/repos/<owner>/<repo>/pulls`, `/issues`, and `/releases`. Any request outside that repository is blocked server-side by Flamingo's connection broker.
4. **Use scoped capabilities from agents (`code_execute`):** The `GITHUB` Gatekeeper binding hands out a single-repository `RepoHandle` (`RpcTarget`) backed by strict fail-closed `require("repo", fullName)` checks on creation and before every GitHub fetch. `GITHUB.openRepo(fullName)` requires an explicit repository grant (exact case match) and fails closed with `FORBIDDEN_SCOPE` whenever no repository has been approved:

```ts
export default async function (env) {
  const approved = await env.GITHUB.listApprovedRepos();
  const repo = await env.GITHUB.openRepo("owner/repo");
  return {
    approved,
    info: await repo.info(),
    pulls: await repo.pullRequests("open"),
  };
}
```

## Project Files

- **`flamingo.jsonc`**: Built-in starter metadata (`slug: "github-repo-pulse"`), rules, hosted site config, API directory (`apis/`), `GITHUB` binding, and Day-1 seed data.
- **`apis/github.json`**: Declares the read-only `github` connection (`GET https://api.github.com/repos/*/*`).
- **`bindings/GITHUB.ts`**: Gatekeeper binding exposing `listApprovedRepos()` and `openRepo("owner/repo")` (`RepoHandle` with `info()` and `pullRequests(state?)`) backed by `this.env.APIS.open("github")`.
- **`flamingo.rules`**: Organization members can read snapshots and invoke `flamingo:bindings/GITHUB` and `flamingo:apis/github`; owners and org admins can update cached records.
- **`seed.jsonc`**: Realistic Day-1 sample PRs, issues, and releases.
- **`pages/index.html` + `pages/app.js`**: Theme-inheriting dashboard built on `/__flamingo/ui.css` + `/__flamingo/ui.js`.
