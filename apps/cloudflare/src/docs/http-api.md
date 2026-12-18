# Pure-`curl` HTTP API & Temporary Access

You can use **100% of Flamingo** — creating real databases, writing and querying records, configuring Security Rules, uploading and patching assets, publishing and previewing live web apps (`flamingo:pages`), installing outside APIs and extensions, reading logs, and managing checkpoints/sessions — using **pure `curl`**, with **no CLI** and **no MCP client**.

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
  "org_id": "tnt_...",
  "temporary": true,
  "next": "Use 'Authorization: Bearer 7K3M9P2Q4R8V' with POST https://flamingo.semistrict.com/v1/commands/<command> ..."
}
```

- **Short 12-character Crockford Base32 token (`access_token`)**: stored server-side on Bouncer (60 bits of entropy, case-insensitive, hyphens optional, `I`/`L`→`1`, `O`→`0`), so agents can reliably carry it across shell commands without truncating or corrupting characters.
- **Short Claim URL (`claim_url`)**: share this single-use link with a human before `expires_at` so they can sign in and claim the exact same workspace (`org_id`, databases, data, and live sites) permanently with zero migration.
- **Temporary workspace bounds**: up to 5 databases, 10,000 ops, and 50 MiB storage while unclaimed; automatically upgraded to full limits when claimed, or automatically purged after expiration if unclaimed.

---

## 2. Discover Commands (`GET /v1/commands`)

Every Flamingo operation — the exact same catalog exposed over `/mcp` and the CLI — is available at `/v1/commands/<name>`:

```bash
# Compact list of all commands (pass Authorization header to filter by your scopes)
curl -s https://flamingo.semistrict.com/v1/commands

# Full description + JSON Schema for one command
curl -s https://flamingo.semistrict.com/v1/commands/database_manage

# Include all JSON Schemas in one response
curl -s 'https://flamingo.semistrict.com/v1/commands?schemas=1'
```

---

## 3. Run Any Command (`POST /v1/commands/<name>`)

Pass `Authorization: Bearer <token>` and a JSON body matching `GET /v1/commands/<name>` (commands with no required fields accept an empty body). Optional headers:
- `X-Flamingo-Agent-Name`: display name recorded in database/org audit logs.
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

### Create a real database

```bash
curl -s -X POST https://flamingo.semistrict.com/v1/commands/database_manage \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d '{"action":"create","name":"my-app"}'
```

### Write, update (`ifVersion`), query, and watch records

```bash
DB="db_..."

# Create records atomically
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_mutate \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"operations\":[{\"op\":\"create\",\"collection\":\"tasks\",\"data\":{\"title\":\"Launch API\",\"status\":\"open\"}}]}"

# Query records
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_query \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"collection\":\"tasks\",\"where\":{\"status\":\"open\"}}"

# Long-poll for live changes (no WebSocket required)
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_watch \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"collection\":\"tasks\",\"timeoutMs\":10000}"
```

### Manage Security Rules (plan, apply, audit, test)

```bash
# Inspect current rules
curl -s -X POST https://flamingo.semistrict.com/v1/commands/rules_inspect \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"action\":\"get\"}"

# Apply updated Security Rules
curl -s -X POST https://flamingo.semistrict.com/v1/commands/rules_manage \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"action\":\"apply\",\"bundle\":{\"rules\":\"match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }\\nmatch /tasks/{id} { allow write: if request.auth != null && request.auth.token.flamingo.org_member == true; }\"}}"
```

### Sync a full project or hosted site with `rsync` / `scp` (no CLI required)

When you have shell access and want normal filesystem editing (recursive grep, line-by-line reads, search-and-replace, local builds, binary assets, Git), call `project_sync` to mint ready-to-run encrypted `rsync` and `scp -r` commands pinned to the server's Ed25519 host key:

```bash
# Mint short-lived download/sync commands (default scope: "project"; or "pages" for ./pages/ only)
SYNC=$(curl -s -X POST https://flamingo.semistrict.com/v1/commands/project_sync \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\"}")

# 1. Download (flamingo.jsonc, flamingo.rules, pages/, apis/, bindings/)
mkdir -p ./my-app && (cd ./my-app && eval "$(printf '%s' "$SYNC" | jq -r '.commands.rsyncPull')")

# 2. Edit locally with your normal file/grep/replace tools

# 3. Validate, auto-checkpoint, and sync back (use .commands.rsyncDryRun to preview or .commands.rsyncPushPrune to delete removed files)
(cd ./my-app && eval "$(printf '%s' "$SYNC" | jq -r '.commands.rsyncPush')")
```

### Upload text/binary assets & publish a live web app (`flamingo:pages`)

```bash
# Upload UTF-8 HTML/JS/CSS/JSON directly (no base64 needed!)
curl -s -X POST https://flamingo.semistrict.com/v1/commands/assets_write \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"action\":\"upload\",\"filename\":\"index.html\",\"mimeType\":\"text/html\",\"contentText\":\"<!doctype html><html><body><h1>Live on Flamingo</h1></body></html>\"}"

# Bind the uploaded assetId to a flamingo:pages route
curl -s -X POST https://flamingo.semistrict.com/v1/commands/records_mutate \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"operations\":[{\"op\":\"create\",\"collection\":\"flamingo:pages\",\"id\":\"home\",\"data\":{\"route\":\"/\",\"contentType\":\"text/html\",\"asset\":{\"\$asset\":\"ast_...\"}}}]}"

# Patch an existing text asset in place without re-uploading the whole file
curl -s -X POST https://flamingo.semistrict.com/v1/commands/assets_write \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"action\":\"edit\",\"path\":\"flamingo:pages/home\",\"edits\":[{\"target\":\"Live on Flamingo\",\"replacement\":\"Live from pure curl\"}]}"

# Render & visually inspect your live app (JSON metadata + base64 PNG, or raw PNG with Accept: image/png)
curl -s -X POST https://flamingo.semistrict.com/v1/commands/pages_preview \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"databaseId\":\"$DB\",\"route\":\"/\"}"

curl -s -X POST https://flamingo.semistrict.com/v1/commands/pages_preview \
  -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -H 'Accept: image/png' \
  -d "{\"databaseId\":\"$DB\",\"route\":\"/\"}" -o preview.png
```

### Binary uploads (`<1 MiB` or up to 5 GiB)

- **Under 1 MiB (single step):**
  ```bash
  curl -s -X POST "https://flamingo.semistrict.com/v1/orgs/$ORG/dbs/$DB/assets/upload?filename=logo.png" \
    -H "Authorization: Bearer $TOK" \
    -H 'Content-Type: image/png' \
    --data-binary @logo.png
  ```
- **Up to 5 GiB (2-phase upload intent):** call `POST /v1/commands/assets_write` with `{"databaseId":"...","action":"upload","filename":"video.mp4","mimeType":"video/mp4","sizeBytes":12345678}` and `curl -X PUT --data-binary @video.mp4 "$UPLOAD_URL"`.

### Errors & Self-Healing Hints

Every failure returns Flamingo's canonical error envelope `{ "code", "message", "details", "hint" }` with the matching HTTP status (`400`, `401`, `403`, `404`, `409`, `429`, etc.). Follow `hint` and `details.issues` to self-correct immediately.
