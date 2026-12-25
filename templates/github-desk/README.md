# GitHub Desk

A hosted page that works with GitHub through an outside API declared in `apis/github.jsonc`: the page never sees the token.

- **Inbox:** pull requests waiting for your review, your open pull requests, issues assigned to you.
- **Repositories:** README (rendered with `<Markdown>`), commit activity, open pull requests and issues, recent commits, and a dialog that files a GitHub issue, written with `flamingo/editor`.
- **Pins and notes:** pinned repositories and notes on pull requests and issues, stored in this site's `pins` and `notes` collections and synced live.

The page is written in React (`pages/app.jsx`), which Flamingo compiles itself: no `package.json`, no build. `inbox.jsx` and `repository.jsx` are its two views, `github.js` calls GitHub, and `pins.jsx` and `notes.jsx` keep what this site stores.

Deploy it, then give it a token (e.g. `gh auth token`) as `Bearer <token>`. It is stored in the site's secrets, never in Git:

```bash
npx @semistrict/flamingo init my-desk --template github-desk
cd my-desk
npx @semistrict/flamingo dev                      # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create
npx @semistrict/flamingo apis request-secret
```

Everyone it lets in acts through that one token, so `flamingo.rules` lets only the site's owners and organization admins use it. For per-viewer sign-in with a reusable OAuth client and exact operations, see the `workspace-calendar` and `github-repo-pulse` templates.
