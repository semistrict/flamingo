# GitHub Repo Pulse

Track open pull requests, triage issues, and releases for any GitHub repository — with **zero credentials in browser pages**, direct GitHub OAuth, and a Day-1 sample snapshot.

## Quickstart

```sh
npx @semistrict/flamingo init my-github-repo-pulse --template github-repo-pulse
cd my-github-repo-pulse
npx @semistrict/flamingo dev --seed               # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```

1. **Explore immediately on Day 1:** The dashboard opens with a realistic sample snapshot (`acme/edge-runtime`) so your team can inspect the layout right away.
2. **Connect GitHub in-place:** Click **Connect GitHub** on the page. Flamingo's access modal (`site.apis.open("github").requestAccess({ reason: "..." })`) walks through approving the `github` connection for this site and signing in with your GitHub account.
3. **Switch repositories:** Pick one of your repositories in the header, or type any `owner/repo`, to see its commits by week, open pull requests, issues, and releases, fetched via `site.apis.open("github").fetch(...)`. **Reload from GitHub** asks again: GitHub is outside Flamingo, so its changes do not appear by themselves, as those of the site's own records do.

## Project Files

- **`flamingo.jsonc`**: Site manifest configuring Security Rules, hosted site routes, inline `apis.github` declaration (`api.github.com` with `repo` and `read:user` scopes), and Day-1 seed data.
- **`flamingo.rules`**: Signed-in organization members may invoke `flamingo:apis/github`. Snapshots need no rule: members read them, and the site's editors and owners write them.
- **`seed.jsonc`**: Realistic Day-1 sample PRs, issues, and releases.
- **`pages/`**: The dashboard, a React app on `flamingo/react` that Flamingo compiles when you deploy. `github.js` asks GitHub, `charts.jsx` draws what it answers, and `sections.jsx` says what each tab lists.
