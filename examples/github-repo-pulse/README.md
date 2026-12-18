# GitHub Repo Pulse

Track open pull requests, triage issues, and releases for any GitHub repository — with **zero credentials in browser pages**, direct GitHub OAuth via `flamingo:apis`, and a Day-1 sample snapshot.

## Quickstart

```sh
npx @semistrict/flamingo sync examples/github-repo-pulse --create --seed
```

1. **Explore immediately on Day 1:** The dashboard opens with a realistic sample snapshot (`acme/edge-runtime`) so your team can inspect the layout right away.
2. **Connect GitHub in-place:** Click **Connect GitHub** in the header. Flamingo's access modal (`site.apis.open("github").requestAccess({ reason: "..." })`) walks through approving the `github` connection for this database and signing in with your GitHub account.
3. **Switch repositories and refresh live data:** Type any `owner/repo` in the repo switcher (or pick one of your accessible repositories from the dropdown) to fetch live repository metadata, open PRs, triage issues, and releases directly via `site.apis.open("github").fetch(...)`.

## Project Files

- **`flamingo.jsonc`**: Built-in starter metadata (`slug: "github-repo-pulse"`), Security Rules, hosted site config, inline `apis.github` declaration (`api.github.com` with `repo` and `read:user` scopes), and Day-1 seed data.
- **`flamingo.rules`**: Signed-in organization members can read snapshots and invoke `flamingo:apis/github`; database owners and organization admins can write snapshots.
- **`seed.jsonc`**: Realistic Day-1 sample PRs, issues, and releases.
- **`pages/index.html` + `pages/app.js`**: Theme-inheriting dashboard built on `/__flamingo/ui.css`, `/__flamingo/ui.js`, and `site.apis.open("github")`.
