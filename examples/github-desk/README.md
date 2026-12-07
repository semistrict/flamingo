# GitHub Desk

A hosted page (`flamingo:pages`, route `/`) that works with GitHub through an outside API
installed in `flamingo:apis` — the page never sees the token.

- **Inbox:** pull requests waiting for your review, your open pull requests, issues assigned to you.
- **Repositories:** README (rendered with `marked` + `dompurify` from `/npm/`), commit activity,
  open pull requests and issues, recent commits, and a form that opens a GitHub issue.
- **Pins and notes:** pinned repositories and private notes on pull requests and issues, stored in
  this database's `pins` and `notes` collections and synced live.

Install the API (an owner; or MCP `apis_manage({ action: "install" })`), with a token from e.g. `gh auth token`:

```json
{
  "name": "GitHub",
  "hosts": ["api.github.com"],
  "auth": { "type": "headers", "headers": { "Authorization": { "$secret": "Bearer <token>" } } }
}
```

Only database owners and developers can call it until the rules allow others
(`match /flamingo:apis/{api} { allow invoke: if ...; }`).
