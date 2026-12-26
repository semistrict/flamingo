# Pure-`curl` HTTP API & Temporary Access

You can use Flamingo's command API — creating sites, writing and querying records, testing and auditing Security Rules, uploading and patching record assets, previewing live sites, reading logs, and managing checkpoints/sessions — using **pure `curl`**, with **no CLI** and **no MCP client**. Site code and configuration (`site/`, `flamingo.rules`, `flamingo.jsonc`, `apis/*.jsonc`, `bindings/*.ts`) deploy via standard Git Smart HTTP (`git push` or `npx @semistrict/flamingo deploy`).

---

## 1. Instant Temporary Sign-In (One `curl` Call)

Provision a 60-minute temporary workspace in a single HTTP request (no browser, no CLI, no PoW script):

```bash
curl -s -X POST https://flamingo.semistrict.com/auth/temporary \
  -H 'Content-Type: application/json' \
  -d '{"workspace_name":"my-workspace","agent_name":"my-agent"}'
```

Response (`201 Created`):

```json
{
  "access_token": "7K3M9P2Q4R8V",
  "token_type": "Bearer",
  "expires_in": 3600,
  "expires_at": "2026-12-08T22:00:00.000Z",
  "claim_url": "https://bouncer.semistrict.com/claim?token=3H8W2N5X9C4P",
  "org_id": "org_...",
  "temporary": true,
  "next": "Use 'Authorization: Bearer 7K3M9P2Q4R8V' with POST https://flamingo.semistrict.com/v1/commands/<command> ..."
}
```

- **Short 12-character Crockford Base32 token (`access_token`)**: stored server-side on Bouncer (60 bits of entropy, case-insensitive, hyphens optional, `I`/`L`→`1`, `O`→`0`), so agents can reliably carry it across shell commands without truncating or corrupting characters.
- **Short Claim URL (`claim_url`)**: share this single-use link with a human before `expires_at` so they can sign in and claim the exact same workspace (`org_id`, sites, data, and Git repos) permanently with zero migration.
- **Temporary workspace bounds**: up to 5 sites, 10,000 ops, and 50 MiB storage while unclaimed; automatically upgraded to full limits when claimed, or automatically purged after expiration if unclaimed.

---

## 2. Discover Commands (`GET /v1/commands`)

Every Flamingo operation — the exact same catalog exposed over `/mcp` and the CLI — is available at `/v1/commands/<name>`:

```bash
# Compact list of all commands (pass Authorization header to filter by your scopes)
curl -s https://flamingo.semistrict.com/v1/commands

# Full description + JSON Schema for one command
curl -s https://flamingo.semistrict.com/v1/commands/site_manage

# Include all JSON Schemas in one response
curl -s 'https://flamingo.semistrict.com/v1/commands?schemas=1'
```

---

## 3. Run Any Command (`POST /v1/commands/<name>`)

Pass `Authorization: Bearer <token>` and a JSON body matching `GET /v1/commands/<name>` (commands with no required fields accept an empty body). Optional headers:
- `X-Flamingo-Agent-Name`: display name recorded in site/org audit logs.
- `X-Flamingo-Session`: active `AgentSession` ID.

### Inspect your workspace & quotas

```bash
TOK="7K3M9P2Q4R8V"

curl -s -X POST https://flamingo.semistrict.com/v1/commands/org_inspect \
  -H "Authorization: Bearer $TOK"

# Also check current identity & temporary status
curl -s https://flamingo.semistrict.com/auth/me \
  -H "Authorization: Bearer $TOK"
```

### Create a site

```bash
curl -s -X POST https://flamingo.semistrict.com/v1/commands/site_manage \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d '{"action":"create","name":"my-app"}'
```

### Write, update (`ifVersion`), query, and watch records

```bash
SITE="site_..."

# Create records atomically
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_mutate \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"operations\":[{\"op\":\"create\",\"collection\":\"tasks\",\"data\":{\"title\":\"Launch API\",\"status\":\"open\"}}]}"

# Query records
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_query \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"collection\":\"tasks\",\"where\":{\"status\":\"open\"}}"

# Long-poll for live changes (no WebSocket required)
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_watch \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"collection\":\"tasks\",\"timeoutMs\":10000}"
```

### Inspect, test & audit Security Rules

Security Rules (`flamingo.rules`) and index specs (`flamingo.jsonc`) are deployed via Git push. You can inspect active rules, simulate draft rules, and audit permissions over HTTP at any time:

```bash
# Inspect active rules & index config
curl -s -X POST https://flamingo.semistrict.com/v1/commands/rules_inspect \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"action\":\"get\"}"

# Simulate a draft rule against a path before committing & pushing
curl -s -X POST https://flamingo.semistrict.com/v1/commands/rules_inspect \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"action\":\"test\",\"method\":\"create\",\"path\":\"tasks/t_1\",\"rules\":\"match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }\\nmatch /tasks/{id} { allow write: if request.auth != null && request.auth.token.flamingo.org_member == true; }\"}"

# Audit active rules
curl -s -X POST https://flamingo.semistrict.com/v1/commands/rules_inspect \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"action\":\"audit\"}"
```

### Deploy site code, rules, APIs & bindings via Git

Every site exposes a standard Git Smart HTTP endpoint at `/v1/orgs/$ORG/sites/$SITE/git` (discoverable via `site_inspect({ siteId, section: "git" })`):

```bash
# 1. Clone an existing site repo (or `npx @semistrict/flamingo init my-app` for a new one)
npx @semistrict/flamingo clone "$SITE" ./my-app

# 2. Develop locally against the exact SQLite emulator
npx @semistrict/flamingo dev ./my-app

# 3. Commit and deploy: pushes Git source (activates rules, indexes, APIs, bindings & schedules atomically),
#    then runs site.build if there is one and stores its output as a build
git -C ./my-app add -A && git -C ./my-app commit -m "Update site"
npx @semistrict/flamingo deploy ./my-app
```

You can also push directly with plain `git push` using HTTP Basic auth (`username=flamingo`, `password=$TOK`).
A push to `main` puts the site live. A site in [React](react.md), or one with `site.build`, needs a build of the commit first: a push without one is refused, and nothing changes.

### Upload a build without the CLI

`flamingo deploy` stores what a site serves as a [build](hosted-sites.md#builds), and then pushes. These are the requests it makes, for tools that cannot use the CLI.
They need the access a `git push` needs.

1. `POST /v1/orgs/$ORG/sites/$SITE/builds` names every file. It answers `201` with `{ buildId, missing }`, where `missing` lists the hashes the site does not have yet.

   ```jsonc
   {
     "sourceCommit": "<40 hex digits>",   // the commit the build was made from
     "forPush": true,                     // that commit is not pushed yet: the push puts the build live
     "clean": true,                       // nothing uncommitted is in it: the hook of `git push` then makes no other
     "force": false,                      // true: go live even if the live commit is not an ancestor
     "settings": { "spa": true },         // spa, hideChrome, comments, presence, theme, cacheControl, redirects
     "files": [{ "path": "assets/app.js", "hash": "<SHA-256, lowercase hex>", "size": 1234 }]
   }
   ```

2. `POST …/builds/$BUILD/files` sends missing contents and answers `{ stored }`. The body is binary: for each file its SHA-256 (32 bytes), its length (4 bytes, big endian) and its contents. A request holds at most 8 MiB. Send as many as you need, in parallel if you like; sending one again is harmless.
3. Push the commit to `main`. The build goes live with it, in one step.

For a commit that the site's branch has already, leave out `forPush` and end with `POST …/builds/$BUILD/publish` in place of the push. It fails with `ASSET_NOT_UPLOADED` while contents are missing, and with `VERSION_CONFLICT` if it would replace a commit `sourceCommit` does not contain.

`GET …/builds?commit=$COMMIT` answers `{ buildId }`: the build that pushing the commit puts live, or `null` when there is none, or none said to be `clean`.
A build has at most 20,000 files of at most 2 MiB each. One that is never published is deleted after a day, or once ten newer ones wait to be published.
List a site's builds with `site_inspect` (`section: "builds"`) and go back to one with `site_manage` (`action: "publish_build"`, `buildId`).

### Preview live sites or draft HTML (`site_preview`)

```bash
# Render & visually inspect your live site (JSON metadata + base64 PNG, or raw PNG with Accept: image/png)
curl -s -X POST https://flamingo.semistrict.com/v1/commands/site_preview \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"siteId\":\"$SITE\",\"route\":\"/\"}"

curl -s -X POST https://flamingo.semistrict.com/v1/commands/site_preview \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -H 'Accept: image/png' \
  -d "{\"siteId\":\"$SITE\",\"route\":\"/\"}" -o preview.png
```

### Set a site's preview image

The Console's home page shows an image of every site. Submit a PNG screenshot (at most 2 MiB) after a deploy that changes how the site looks:

```bash
base64 < preview.png | tr -d '\n' \
  | jq -Rs --arg site "$SITE" '{action: "set_preview", siteId: $site, contentBase64: .}' \
  | curl -s -X POST https://flamingo.semistrict.com/v1/commands/site_manage \
      -H "Authorization: Bearer $TOK" \
      -H 'Content-Type: application/json' \
      -d @-
```

Everyone who can open the site sees the image, so it must show no private data.

### Upload & patch record assets (`<1 MiB` or up to 5 GiB)

- **Inline UTF-8 text (`<1 MiB`) via command:**
  ```bash
  curl -s -X POST https://flamingo.semistrict.com/v1/commands/assets_write \
    -H "Authorization: Bearer $TOK" \
    -H 'Content-Type: application/json' \
    -d "{\"siteId\":\"$SITE\",\"action\":\"upload\",\"filename\":\"notes.md\",\"mimeType\":\"text/markdown\",\"contentText\":\"# Release Notes\\n\"}"
  ```
- **Patch a record's text `$asset` in place:**
  ```bash
  curl -s -X POST https://flamingo.semistrict.com/v1/commands/assets_write \
    -H "Authorization: Bearer $TOK" \
    -H 'Content-Type: application/json' \
    -d "{\"siteId\":\"$SITE\",\"action\":\"edit\",\"path\":\"docs/release\",\"field\":\"file\",\"edits\":[{\"target\":\"Release Notes\",\"replacement\":\"v1.0 Release Notes\"}]}"
  ```
- **Binary under 1 MiB (single step):**
  ```bash
  curl -s -X POST "https://flamingo.semistrict.com/v1/orgs/$ORG/sites/$SITE/assets/upload?filename=logo.png" \
    -H "Authorization: Bearer $TOK" \
    -H 'Content-Type: image/png' \
    --data-binary @logo.png
  ```
- **Up to 5 GiB (2-phase upload intent):** call `POST /v1/commands/assets_write` with `{"siteId":"...","action":"upload","filename":"video.mp4","mimeType":"video/mp4","sizeBytes":12345678}` and `curl -X PUT --data-binary @video.mp4 "$UPLOAD_URL"`.

### Errors & Self-Healing Hints

Every failure returns Flamingo's canonical error envelope `{ "code", "message", "details", "hint" }` with the matching HTTP status (`400`, `401`, `403`, `404`, `409`, `429`, etc.). Follow `hint` and `details.issues` to self-correct immediately.
