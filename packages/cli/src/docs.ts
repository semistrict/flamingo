import { FlamingoError } from "@flamingo/protocol";
import embeddedDocs from "./docs/embedded.json" with { type: "json" };

export interface EmbeddedDoc {
  slug: string;
  title: string;
  section: string;
  description: string;
  markdown: string;
}

export interface EmbeddedSkill {
  name: string;
  title: string;
  description: string;
  markdown: string;
}

export interface DocSearchHit {
  slug: string;
  title: string;
  heading: string | null;
  line: number;
  snippet: string;
  score: number;
}

export const EMBEDDED_DOCS: readonly EmbeddedDoc[] = embeddedDocs as readonly EmbeddedDoc[];

const DOCS_BY_SLUG = new Map<string, EmbeddedDoc>(EMBEDDED_DOCS.map((doc) => [doc.slug, doc]));

export function findEmbeddedDoc(slug: string): EmbeddedDoc | undefined {
  const clean = slug.trim().replace(/\.md$/i, "").replace(/^\/+|\/+$/g, "");
  return DOCS_BY_SLUG.get(clean);
}

export function requireEmbeddedDoc(slug: string): EmbeddedDoc {
  const doc = findEmbeddedDoc(slug);
  if (!doc) {
    throw new FlamingoError("NOT_FOUND", `Documentation slug '${slug}' not found.`, {
      details: { availableSlugs: EMBEDDED_DOCS.map((d) => d.slug) },
      hint: `Run 'npx @semistrict/flamingo docs' to list all ${EMBEDDED_DOCS.length} embedded guides, or 'npx @semistrict/flamingo docs search <query>'.`,
    });
  }
  return doc;
}

export function formatDocsIndex(docs: readonly EmbeddedDoc[] = EMBEDDED_DOCS): string {
  const sections = new Map<string, EmbeddedDoc[]>();
  for (const doc of docs) {
    const list = sections.get(doc.section) ?? [];
    list.push(doc);
    sections.set(doc.section, list);
  }
  const width = Math.max(...docs.map((d) => d.slug.length));
  const lines: string[] = [
    `Flamingo Embedded Documentation (${docs.length} guides, available offline)`,
    "",
  ];
  for (const [section, items] of sections) {
    lines.push(`${section}:`);
    for (const item of items) {
      lines.push(`  ${item.slug.padEnd(width)}  ${item.title}`);
      lines.push(`  ${"".padEnd(width)}  ${item.description}`);
    }
    lines.push("");
  }
  lines.push("Read a guide:  npx @semistrict/flamingo docs <slug>");
  lines.push("Search guides: npx @semistrict/flamingo docs search <query>");
  lines.push("Agent skill:   npx @semistrict/flamingo skill [--list | <name>]");
  return lines.join("\n");
}

/**
 * Offline full-text search across every embedded guide.
 * Scores slug/title/heading matches above body matches and returns concise snippets.
 */
export function searchEmbeddedDocs(query: string, limit = 15): DocSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const terms = needle.split(/\s+/).filter(Boolean);
  const hits: DocSearchHit[] = [];

  for (const doc of EMBEDDED_DOCS) {
    const lines = doc.markdown.split("\n");
    let currentHeading: string | null = null;
    let inFence = false;
    const slugLower = doc.slug.toLowerCase();
    const titleLower = doc.title.toLowerCase();
    const titleBoost =
      slugLower === needle
        ? 40
        : slugLower.includes(needle) || titleLower.includes(needle)
          ? 20
          : terms.every((t) => `${slugLower} ${titleLower}`.includes(t))
            ? 12
            : 0;

    let docHits = 0;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      if (/^```/.test(raw.trim())) {
        inFence = !inFence;
        continue;
      }
      const headingMatch = !inFence ? /^#{1,4}\s+(.+)$/.exec(raw) : null;
      if (headingMatch) currentHeading = headingMatch[1]!.trim();

      const lower = raw.toLowerCase();
      const exactPhrase = lower.includes(needle);
      const allTerms = exactPhrase || terms.every((t) => lower.includes(t));
      if (!allTerms) continue;

      let score = titleBoost + (exactPhrase ? 10 : 5);
      if (headingMatch) score += 8;
      if (currentHeading && terms.every((t) => currentHeading!.toLowerCase().includes(t))) score += 4;

      const trimmed = raw.trim();
      if (!trimmed) continue;
      const snippet = trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
      hits.push({
        slug: doc.slug,
        title: doc.title,
        heading: currentHeading,
        line: i + 1,
        snippet,
        score,
      });
      docHits++;
      if (docHits >= 4) break;
    }

    // Match purely on title/description if no single line matched all terms
    if (docHits === 0 && titleBoost > 0) {
      hits.push({
        slug: doc.slug,
        title: doc.title,
        heading: null,
        line: 1,
        snippet: doc.description,
        score: titleBoost,
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug) || a.line - b.line);
  return hits.slice(0, Math.max(1, limit));
}

/* ----------------------------- Embedded Agent Skills ----------------------------- */

const FLAMINGO_MAIN_SKILL = `---
name: flamingo
description: Build and operate databases, Security Rules, live hosted apps (flamingo:pages), outside APIs (flamingo:apis), binary assets, and realtime subscriptions using npx @semistrict/flamingo.
---

# Flamingo Agent Skill

Run the CLI with \`npx @semistrict/flamingo\` on Node.js 22 or newer. Sign in with \`npx @semistrict/flamingo login --server https://flamingo.semistrict.com\` (add \`--device\` when the browser is on another machine: with \`--no-wait\` it prints a link and code to give the user, and running it again without \`--no-wait\` finishes signing in), or add \`--temporary\` for a new workspace without a browser. The package includes all guides and agent skills.

## 0. Discover Context & Embedded Docs (Offline)

- Check current server/database/auth: \`npx @semistrict/flamingo status\`
- Save default server & database once: \`npx @semistrict/flamingo use --server <url> --db <databaseId>\` (pass \`--local\` to write \`.flamingo.json\`)
- List all embedded guides offline: \`npx @semistrict/flamingo docs\`
- Read any guide offline: \`npx @semistrict/flamingo docs <slug>\` (e.g. \`hosted-sites\`, \`page-apis\`, \`auth-and-permissions\`, \`data-model\`, \`realtime\`, \`assets\`, \`errors\`, \`templates\`, \`cli\`)
- Search every guide offline: \`npx @semistrict/flamingo docs search "<query>"\`
- Print other built-in skills: \`npx @semistrict/flamingo skill --list\`

## 1. Core Operating Checklist

1. Discover or create a database: \`npx @semistrict/flamingo org inspect\` or \`npx @semistrict/flamingo database create <name> [--template agent-board]\`.
2. Capture a checkpoint before bulk writes or migrations: \`npx @semistrict/flamingo database checkpoint pre-migration\`.
3. Every command prints JSON to stdout (except raw markdown in \`docs\` / \`skill\`, and human text in \`logs\`) and canonical errors \`{ code, message, hint }\` to stderr with exit code \`1\`.
4. Pass \`--db <id>\` or configure it once with \`npx @semistrict/flamingo use --db <id>\` / \`FLAMINGO_DATABASE_ID\`.

## 2. Data Model, Atomic Ops & Optimistic Concurrency

- Nested paths alternate \`collection/docId/subcollection/subDocId\` (e.g. \`channels/dev/threads/t_101/replies/r_1\`).
- Namespaced collections like \`crm:contacts\` are allowed; \`flamingo:\` is reserved (\`flamingo:pages\`, \`flamingo:apis\`, \`flamingo:bindings\`).
- Ergonomic single-record commands (JSON inline, \`@file\`, or \`-\` for stdin):
  - \`npx @semistrict/flamingo records get <path>\`
  - \`npx @semistrict/flamingo records create <collection> '<json>' [--id <id>]\`
  - \`npx @semistrict/flamingo records update <path> '<json>' [--if-version <n>]\`
  - \`npx @semistrict/flamingo records delete <path> [--if-version <n>]\`
  - \`npx @semistrict/flamingo records query --collection <path> [--collection-group] [--recursive] [--where '<json>'] [--order-by '<json>'] [--limit <n>]\`
  - \`npx @semistrict/flamingo records mutate --operations '<json>' [--idempotency-key <key>]\` (1..100 atomic ops)
  - \`npx @semistrict/flamingo records export [file.ndjson] [--tree <prefix> | --collection <path>] [--format ndjson|json]\`
  - \`npx @semistrict/flamingo records import sales.csv --collection sales [--id-column month] [--all-text] [--dry-run]\` (use \`--format csv\` for stdin, choose a key for upserts)
  - \`npx @semistrict/flamingo records import <file> [--mode create|upsert] [--checkpoint] [--dry-run]\`
- Special write markers inside record data:
  - \`{ "$inc": 1 }\`, \`{ "$addUnique": ["tag"] }\`, \`{ "$remove": ["tag"] }\`, \`{ "$unset": true }\`
  - \`{ "$serverTimestamp": true }\` (server timestamp, stored as \`{ "$ts": "..." }\`)
  - \`{ "$identity": true }\` (unforgeable server-minted actor stamp)
  - \`{ "$ref": "collection/id" }\` / \`{ "$dbRef": "db_id/collection/id" }\`
  - \`{ "$asset": "ast_..." }\` (auto-expands to signed download URL on read)
  - \`{ "$secret": "<plaintext>" }\` (write-only encrypted secret; reads back only as \`{ "$secret": true, "hint": "..." }\`)
- Use \`--if-version <n>\` (or \`ifVersion\` in \`records mutate\`) for race-safe compare-and-swap (e.g. task claims/leases). Competing writers get \`VERSION_CONFLICT\`.

## 3. Security Rules (Default Org Read + Owner/Dev Write)

- Default rule on every new database:
  \`match /{document=**} { allow read: if request.auth != null && request.auth.token.flamingo.org_member == true; }\`
- Owners bypass rules; everyone else's writes are denied until allowed.
- Rules are OR-ed and can ONLY grant access. To make one collection more private, narrow the global rule (e.g. \`&& document[0] != 'private'\`) and add a narrower \`match\`.
- **Rules are not filters:** queries and subscriptions fail with \`RULE_DENIED\` if ANY matching document fails \`allow list\`. Always constrain \`--where\` to match the rule predicate.
- Local rules workflow:
  - \`npx @semistrict/flamingo rules pull\` (writes \`flamingo.rules\` + \`flamingo.indexes.json\`)
  - \`npx @semistrict/flamingo rules fmt flamingo.rules [--ast]\` (offline)
  - \`npx @semistrict/flamingo rules push flamingo.rules --dry-run\` (validates with \`rules_inspect(plan)\`)
  - \`npx @semistrict/flamingo rules push flamingo.rules [--indexes flamingo.indexes.json] [--checkpoint]\` (applies)
  - \`npx @semistrict/flamingo rules test <method> <path> [--auth '<json>'] [--resource '<json>']\` (simulate any caller/auth/resource)
  - \`npx @semistrict/flamingo rules audit\` (exits \`1\` if audit fails)

## 4. Declarative Database Projects (\`flamingo.jsonc\`) & Hosted Live Web Apps (\`flamingo:pages\`)

You can define all developer-/agent-configured parts of a database in a portable JSONC project directory (\`flamingo.jsonc\`, \`flamingo.rules\`, \`pages/\`, \`apis/*.jsonc\`, \`bindings/*.ts\`, optional \`seed.jsonc\`) and sync bidirectionally:

- \`npx @semistrict/flamingo init my-app\` — scaffold \`flamingo.jsonc\`, \`flamingo.rules\`, and starter \`pages/\`
- \`npx @semistrict/flamingo pull ./my-app --db <dbId>\` — materialize a live DB's rules, indexes, APIs (secrets redacted to \`null\`), stored bindings, and pages onto disk
- \`npx @semistrict/flamingo diff [dir]\` — validate rules & HTML and preview exact planned changes without mutating (\`--exit-code\` exits \`2\` on drift)
- \`npx @semistrict/flamingo sync [dir]\` — validate, capture an automatic checkpoint (unless \`--no-checkpoint\`), and apply only changed sections (\`--create\`, \`--seed\`, \`--prune\`, \`--watch\`, \`--only rules,pages\`, \`--no-lint\`)
- In \`apis/*.jsonc\`, set secret fields to \`null\` (preserves the encrypted secret on the live DB) or \`{ "$secretEnv": "ENV_VAR" }\` (reads from local env at sync time).

Every database serves a live sandboxed app at \`/sites/<orgId>/<databaseId>/\`.

- Direct site directory workflows:
  - \`npx @semistrict/flamingo pages push ./dist --spa --prune\` (diffs against remote pages; uploads only changed files; binaries & >64 KiB text files become \`$asset\`s automatically)
  - \`npx @semistrict/flamingo pages push ./dist --spa --hide-chrome --watch\` (white-label mode + live republish on save)
  - \`npx @semistrict/flamingo pages pull ./site\` (download existing site locally to inspect/edit/build)
  - \`npx @semistrict/flamingo pages list\` (list routes, storage types, and live \`siteUrl\`)
  - \`npx @semistrict/flamingo sites check --db <dbId>\` / \`--all\` (alias \`pages check\`; runs \`pages_preview\` + error-level \`logs_read\`, exits \`1\` on runtime errors)
- Verify before sharing (real signed-in browser + \`pages_preview\` / \`npx @semistrict/flamingo pages preview\`):
  - After \`pages push\` publishes changes, open the printed \`siteUrl\` in a real signed-in browser, exercise the workflow end-to-end, and check console and network requests for errors (if \`siteUrl\` is omitted because the token lacks \`org:read\`, pass \`--org <orgId>\` or run \`npx @semistrict/flamingo use --org <orgId>\`).
  - \`npx @semistrict/flamingo pages preview --route / --out preview.png\` (renders the live site in headless Chromium with \`createSiteClient()\`, \`/npm/\`, \`/fonts/\`, and Security Rules; returns PNG + \`contentHeight\` + \`console\` + \`pageErrors\` + \`failedRequests\`)
  - \`npx @semistrict/flamingo pages preview --route / --device mobile --out mobile.png\` (emulates phone \`390x844\`, 2x DPR, touch, mobile UA; presets: \`desktop\`, \`mobile\`, \`mobile-landscape\`, \`tablet\`, \`tablet-landscape\`; defaults to \`--color-scheme dark\`, pass \`--color-scheme light\` for light mode)
  - Preview unsaved draft HTML before writing: \`npx @semistrict/flamingo pages preview --html '<!doctype html>...' --out draft.png\` (with \`--db\` to run inside that database's sandbox, or standalone without \`--db\`)
- **Automatic HTML linting & validation:** Every HTML page write (\`sync\`, \`pages push\`, \`records_mutate\`, and partial \`assets_write(edit)\`) is automatically linted for broken/unclosed tags, unclosed \`<script>\`/\`<style>\`, duplicate attributes, external CDN \`<script>\`/\`<link>\` blocked by CSP, and broken root-relative asset paths (\`/app.js\` instead of \`./app.js\`). Override only when intentional via \`--no-lint\` (CLI), \`"pages": { "lint": false }\` (\`flamingo.jsonc\`), or \`ignoreHtmlErrors: true\` (\`records_mutate\` / \`assets_write(edit)\` / SDK).
- Inside a hosted page:
  - Sandboxed opaque origin: NO direct \`fetch()\`, NO cookies, NO \`localStorage\`/\`IndexedDB\`.
  - Connect to the database as the current viewer with zero config:
    \`import { createSiteClient } from "/__flamingo/client.js";\`
    \`const { db, site } = await createSiteClient();\`
  - Prefer \`db.collection("...").live(opts)\` / \`db.collectionGroup("...").live(opts)\` / \`db.liveTree(prefix, opts)\` for reactive UIs: all queries multiplex over 1 WebSocket, hydrate instantly from the shell's scoped IndexedDB cache on reload (\`afterSeq\` delta resume), auto-resync on overflow, and apply 0ms optimistic mutations with automatic rollback.
  - For simple docs/dashboards use vanilla JS + \`collection.live()\` (+ \`/npm/mermaid@11.4.1/+esm\` for diagrams). For rich interactive apps with zero build step, use Preact + \`htm\` (\`/npm/htm@3.1.1/preact/standalone/+esm\`) over a small \`useLiveQuery\` hook.
  - **Theme & layout:** Flamingo injects the org's \`:root\` CSS variables, any org \`stylesheets\`/\`customCss\`, and a base sheet setting page background, text, and font. Run \`npx @semistrict/flamingo org inspect theme\` first; leave \`html\`, \`body\`, and outer wrappers with a transparent/unset background (no page background color or outer card/border) so pages fit custom org styles. Use \`:root\` theme variables instead of fixed colors, fluid responsive widths (desktop & ~390px mobile), \`16px\` padding + \`var(--radius)\` corners on inner boxes that need a surface (\`var(--card)\`/\`var(--muted)\`), fixed pixel heights for charts, and content-driven height (avoid \`vh\` or \`height: 100%\` on \`html\`/\`body\`).
  - Use Google Fonts from Flamingo's own origin: \`<link rel="stylesheet" href="/fonts/css2?family=Inter:wght@400;700&display=swap" />\`
  - Link internal files with relative URLs (\`./app.js\`, \`./styles.css\`). Save files via \`site.download(data, filename)\`.
  - Side panels: an app can show the page next to an agent's conversation (\`?flamingo_embed=1\`). Keep state in the database, lay out for 320-480 px, leave the background unset, register tools with \`document.modelContext.registerTool({ name, description, inputSchema, execute })\`, and offer prompts from a click with \`site.host.suggestPrompt(text, { label })\` (all harmless when opened normally). See "Side Panels" in \`npx @semistrict/flamingo docs hosted-sites\`.
  - Every database, API, and hosted site requires a signed-in member of the organization (non-members are always denied before Security Rules run).
  - For small edits to an existing \`$asset\` page without pulling the whole site, use \`npx @semistrict/flamingo assets read\` + \`npx @semistrict/flamingo assets edit\`.

## 5. Outside APIs for Pages (\`flamingo:apis\`) & Secrets

- Pages reach external APIs via \`site.fetch("https://api.github.com/...")\` — Flamingo injects credentials server-side; pages never see keys or tokens.
- Install an API with \`npx @semistrict/flamingo apis install --id github --api '<json>'\` (\`type: "none" | "headers" | "oauth2"\`).
- **Never ask for or relay secrets you don't hold:** set the secret field to \`null\` during \`apis install\`, then call \`npx @semistrict/flamingo apis request-secret flamingo:apis/<id> <fieldPath>\` and give the one-time URL to a database owner.
- Allow non-owner viewers to invoke an API with \`match /flamingo:apis/{api} { allow invoke: if ...; }\` (\`read\`/\`write\` never grant \`invoke\`).
- Test an installed API from the CLI: \`npx @semistrict/flamingo apis fetch --url https://...\`.

## 6. Realtime Watch & Agent Long-Polling (\`npx @semistrict/flamingo watch\`)

Use \`npx @semistrict/flamingo watch\` for live WebSocket subscriptions (collections, \`--collection-group\`, and \`--recursive\` subtrees):

- Stream changes indefinitely (NDJSON): \`npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}'\`
- Recursive subtree watch (whole channel + threads + replies, or \`*\` for whole DB):
  \`npx @semistrict/flamingo watch channels/dev --recursive\`
- **Long-polling pattern for agents** (block up to 30s, return immediately as soon as data arrives):
  \`npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}' --timeout 30s --once --collect\`
- **Wait for NEW changes only** (skip initial snapshot):
  \`npx @semistrict/flamingo watch channels/dev/threads/t_101 --recursive --changes-only --timeout 60s --once --collect\`
- **Gapless resume across tool calls** using \`lastSeq\` from the previous result:
  \`npx @semistrict/flamingo watch channels/dev --recursive --after-seq 42 --timeout 30s --once --collect\`
- Filter specific transitions with \`--events create,enter\` and stop after N events with \`--count <n>\`.
- Over MCP, call \`records_watch\` with \`timeoutMs\` (up to 30000), \`returnOnFirst: true\`, \`recursive: true\`, and \`afterSeq\` for server-side long-polling without opening a WebSocket.

## 7. Binary & Text Assets (\`npx @semistrict/flamingo assets\`)

- Upload any local file (auto-handles \`<1 MiB\` single-step AND \`>=1 MiB\` upload intents, in parts above 32 MiB):
  \`npx @semistrict/flamingo assets put ./file.png [--attach records/id --field cover]\`
- Download a record's \`$asset\` field to disk (or \`-\` for stdout):
  \`npx @semistrict/flamingo assets download records/id ./out.png [--field cover]\`
- Inspect or patch text \`$asset\`s in place: \`npx @semistrict/flamingo assets read\` / \`npx @semistrict/flamingo assets edit\`.

## 8. Self-Healing Errors

Every failure prints \`CODE: message\`, concise \`Details:\` (when present), and \`Hint: ...\` to stderr — or pass \`--json-errors\` to emit the full canonical \`{ error: { code, message, retryable, details, hint } }\` JSON envelope on stderr. Follow the hint (e.g. \`SCAN_LIMIT_EXCEEDED\` gives \`details.suggestedIndexedFields\` for \`indexedFields\`, \`INDEX_REQUIRED\` is reserved for composite indexes, \`RULE_DENIED\` lists every evaluated allow statement and line number, \`VERSION_CONFLICT\` tells you to re-read and retry with the new version, \`UNAUTHENTICATED\` tells you to run \`npx @semistrict/flamingo login\`). Run \`npx @semistrict/flamingo docs errors\` for the full error catalog.
`;

function extractAgentBoardSkill(): string {
  const boardDoc = findEmbeddedDoc("build-an-agent-board")?.markdown ?? "";
  const match = /```markdown\n(---\nname: flamingo-board[\s\S]*?)```/.exec(boardDoc);
  if (match) return `${match[1]!.trimEnd()}\n`;
  return boardDoc;
}

const HOSTED_SITES_SKILL = `---
name: flamingo-hosted-sites
description: Build, publish, pull, and iterate on sandboxed live web apps in Flamingo (flamingo:pages) and connect them to outside APIs (flamingo:apis).
---

# Flamingo Hosted Sites & Outside APIs Skill

## Publishing & Iterating Locally
- Push directory (diffs unchanged files, uploads binaries as \`$asset\`s):
  \`npx @semistrict/flamingo pages push ./dist --spa --prune\`
- White-label (hide Flamingo top bar) & watch mode:
  \`npx @semistrict/flamingo pages push ./dist --spa --hide-chrome --watch\`
- Pull existing site to local files:
  \`npx @semistrict/flamingo pages pull ./site\`
- List routes & site URL:
  \`npx @semistrict/flamingo pages list\`
- Verify in a real signed-in browser AND visually preview before sharing (desktop & mobile, dark default or light mode):
  - After \`pages push\` publishes changes, open the printed \`siteUrl\` in a real signed-in browser, exercise the workflow end-to-end, and check console/network for errors (pass \`--org <orgId>\` if \`siteUrl\` is unavailable).
  - \`npx @semistrict/flamingo pages preview --route / --out preview.png\`
  - \`npx @semistrict/flamingo pages preview --route / --device mobile --out mobile.png\`
  - \`npx @semistrict/flamingo pages preview --route / --color-scheme light --out light.png\`
  - \`npx @semistrict/flamingo pages preview --html '<!doctype html>...' --out draft.png\` (preview draft HTML before saving)
  Inspect the rendered PNG screenshot plus \`contentHeight\`, \`console\`, \`pageErrors\`, and \`failedRequests\` alongside your real-browser check before handing the site URL to the user.
- Surgical in-place edits on \`$asset\` pages without pulling:
  \`npx @semistrict/flamingo assets read --path flamingo:pages/<id> --query "..."\`
  \`npx @semistrict/flamingo assets edit flamingo:pages/<id> --edits '[{"target":"...","replacement":"..."}]'\`

## Sandbox Rules Inside Pages
- Pages run in an opaque-origin, network-less sandbox (no \`fetch()\`, no cookies, no \`localStorage\`/\`IndexedDB\`).
- Connect to the database as the viewer and subscribe reactively with \`.live()\` / \`liveTree()\` (multiplexed WebSocket, shell IndexedDB cache hydration, auto-reconnect, and 0ms optimistic writes):
  \`\`\`js
  import { createSiteClient } from "/__flamingo/client.js";
  const { db, site } = await createSiteClient();
  // site.viewer = { uid, name, principalType }
  const tasks = db.collection("tasks").live({ orderBy: [{ field: "createdAt", dir: "desc" }] });
  tasks.subscribe(({ records, status, hasPending }) => render(records));
  \`\`\`
- Load npm packages from Flamingo's own origin: \`/npm/<pkg>@<version>/+esm\` (e.g. \`/npm/htm@3.1.1/preact/standalone/+esm\` for zero-build interactive apps, \`/npm/mermaid@11.4.1/+esm\` for diagrams).
- Load Google Fonts from \`/fonts/css2?family=Inter:wght@400;700&display=swap\`.
- Always use relative links (\`./app.js\`, \`./styles.css\`). Trigger file downloads with \`site.download(data, filename)\`.
- Access is strictly org-members only: unauthenticated callers and users from other organizations are always denied before rules run.
- Side panels: an app can show the page next to an agent's conversation (\`?flamingo_embed=1\`). Keep state in the database, lay out for 320-480 px, leave the background unset, register tools with \`document.modelContext.registerTool({ name, description, inputSchema, execute })\`, and offer prompts from a click with \`site.host.suggestPrompt(text, { label })\` (all harmless when opened normally). See "Side Panels" in \`npx @semistrict/flamingo docs hosted-sites\`.

## Theme & Layout
- Flamingo automatically injects the org's \`:root\` CSS variables (\`--background\`, \`--foreground\`, \`--card\`, \`--popover\`, \`--primary\`, \`--secondary\`, \`--muted\`, \`--accent\`, \`--destructive\`, \`--warning\`, \`--success\`, \`--info\`, \`--code-background\` + matching \`-foreground\`, \`--border\`, \`--input\`, \`--ring\`, \`--accent-surface\`, \`--warning-surface\`, \`--destructive-surface\`, \`--success-surface\`, \`--info-surface\`, \`--chart-1..6\`, \`--radius\`, \`--font-sans\`, \`--font-mono\`), any org \`stylesheets\`/\`customCss\`, and a base sheet setting page background, text, and font. Run \`npx @semistrict/flamingo org inspect theme\` before building UI.
- Leave \`html\`, \`body\`, and outer page wrappers with a transparent/unset background (no page background color and no unnecessary outer card or border) so pages blend seamlessly with custom org styles (gradients, patterns, textures, light/dark modes).
- Use fluid responsive widths across desktop and mobile (~390px). Give inner boxes that need their own background semantic tokens (\`var(--card)\`, \`var(--muted)\`, \`var(--popover)\`), \`1px solid var(--border)\`, \`16px\` padding, and \`var(--radius)\` corners.
- Give charts and diagrams fixed pixel heights and let content set the document height; avoid \`vh\` units or \`height: 100%\` on \`html\` or \`body\` (they clip scrolled content or distort full-page previews and mobile layouts).

## Outside APIs (\`flamingo:apis\`)
- Install API: \`npx @semistrict/flamingo apis install --id <id> --api '<json>'\` (\`hosts\`, \`paths\`, \`methods\`, \`auth\`).
- Never ask users to paste secrets into chat: leave secret fields \`null\` and call \`npx @semistrict/flamingo apis request-secret flamingo:apis/<id> <field>\`.
- Allow non-owners to invoke: \`match /flamingo:apis/{api} { allow invoke: if request.auth != null && request.auth.token.flamingo.org_member == true; }\`.
- Call from a page: \`const res = await site.fetch("https://api.example.com/...");\`.
- For viewer OAuth APIs: check \`await site.apis.list()\` and call \`await site.apis.connect("<id>")\` inside a click handler.

For full reference, run \`npx @semistrict/flamingo docs hosted-sites\` and \`npx @semistrict/flamingo docs page-apis\`.
`;

const SECURITY_RULES_SKILL = `---
name: flamingo-security-rules
description: Author, format, test, apply, and audit Flamingo Security Rules and indexes safely using the Flamingo CLI.
---

# Flamingo Security Rules Skill

## Rules Semantics
- Top-level \`function\` and \`match\` blocks with database-relative paths (\`match /tasks/{taskId}\`, \`match /{document=**}\`).
- Default rule on new databases: org members read everything; owners write (they bypass rules); everyone else cannot write.
- Rules are OR-ed and can ONLY grant access. Narrow the global rule (\`&& document[0] != 'secret'\`) to restrict a collection.
- **Rules are not filters:** queries and live subscriptions fail with \`RULE_DENIED\` if ANY matching document fails \`allow list\`.
- Identity lives at \`request.auth.uid\` and \`request.auth.token.flamingo\` (\`principal_type\`, \`org_member\`, \`roles\`, \`agent\`, \`session\`).
- Unforgeable doc metadata lives at \`resource.flamingo\` (\`owner_id\`, \`session_id\`, \`version\`, \`create_time\`, \`update_time\`).
- Lock specific fields on update: \`!request.resource.data.diff(resource.data).affectedKeys().hasAny(['approved'])\`.
- Outside API invocation uses a separate \`allow invoke:\` method on \`match /flamingo:apis/{api}\`.

## Safe CLI Workflow
1. \`npx @semistrict/flamingo rules pull\` — saves \`flamingo.rules\` and \`flamingo.indexes.json\`.
2. \`npx @semistrict/flamingo rules fmt flamingo.rules\` — canonical formatting (offline; \`--ast\` for JSON AST).
3. \`npx @semistrict/flamingo rules push flamingo.rules --dry-run\` — compile & check diagnostics without applying.
4. \`npx @semistrict/flamingo rules test <method> <path> [--auth '<json>']\` — simulate \`get\`/\`list\`/\`create\`/\`update\`/\`delete\`/\`invoke\` as any organization user, agent, role, or session.
5. \`npx @semistrict/flamingo rules push flamingo.rules --checkpoint\` — capture a checkpoint and apply atomically.
6. \`npx @semistrict/flamingo rules audit\` — verify zero open writes or unsafe rules (exits \`1\` on fail).

For full reference, run \`npx @semistrict/flamingo docs auth-and-permissions\`.
`;

const REALTIME_SKILL = `---
name: flamingo-realtime
description: Subscribe to Flamingo LiveQuery streams and recursive subtrees from the CLI (long-polling, bounded windows, gapless resume) or @flamingo/client.
---

# Flamingo Realtime & Watch Skill

## CLI Long-Polling & Streaming (\`npx @semistrict/flamingo watch\`)
- **Long-poll until data arrives (or timeout):**
  \`npx @semistrict/flamingo watch tasks --where '{"state":{"$eq":"open"}}' --timeout 30s --once --collect\`
  Returns immediately if matching records already exist in the initial snapshot; otherwise blocks up to 30s and returns on the first matching event.
- **Wait only for new changes:**
  \`npx @semistrict/flamingo watch channels/dev/threads/t_101 --recursive --changes-only --timeout 60s --once --collect\`
- **Gapless resume between agent turns (zero missed events):**
  Save \`lastSeq\` from each response and pass \`--after-seq <lastSeq>\` on the next call:
  \`npx @semistrict/flamingo watch channels/dev --recursive --after-seq 42 --timeout 30s --once --collect\`
- **Watch an entire database or nested subtree recursively:**
  \`npx @semistrict/flamingo watch '*' --recursive --timeout 10s --collect\`
- **Watch across all nested subcollections with the same name:**
  \`npx @semistrict/flamingo watch threads --collection-group --events create,enter --timeout 20s\`
- **Stream NDJSON continuously:** omit \`--timeout\`, \`--once\`, \`--count\`, and \`--collect\`.

## MCP Long-Polling (\`records_watch\`)
- Agents on \`/mcp\` can long-poll collections, collection groups, and recursive subtrees server-side for up to 30s (\`timeoutMs\`) with \`returnOnFirst: true\`, \`includeInitial: false\`, \`events\`, and gapless \`afterSeq\` catch-up.

## Handling Overflow & Events
- The 5 LiveQuery transitions are \`create\`, \`update\`, \`delete\`, \`enter\`, \`leave\`.
- If an \`overflow\` frame arrives (\`rate_limit\` or \`backlog_expired\`), resync by querying or re-subscribing with the initial snapshot enabled (without \`--after-seq\`).

For full reference, run \`npx @semistrict/flamingo docs realtime\`.
`;

export const EMBEDDED_SKILLS: readonly EmbeddedSkill[] = [
  {
    name: "flamingo",
    title: "Complete Flamingo CLI & Platform Skill",
    description: "Everything an agent needs: CLI workflows, data model, Security Rules, flamingo:pages, flamingo:apis, realtime watch, assets, and error recovery.",
    markdown: FLAMINGO_MAIN_SKILL,
  },
  {
    name: "agent-board",
    title: "Multi-Agent Task & Thread Board Skill",
    description: "Coordinate tasks across channels, threads, replies, labels, dependencies, and race-safe ifVersion leases.",
    markdown: extractAgentBoardSkill(),
  },
  {
    name: "hosted-sites",
    title: "Hosted Sites (flamingo:pages) & Outside APIs Skill",
    description: "Publish/pull sandboxed live apps with createSiteClient(), /npm/, /fonts/, site.fetch(), and write-only $secrets.",
    markdown: HOSTED_SITES_SKILL,
  },
  {
    name: "security-rules",
    title: "Security Rules Authoring & Auditing Skill",
    description: "Write, simulate, format, checkpoint, apply, and audit Flamingo Security Rules safely.",
    markdown: SECURITY_RULES_SKILL,
  },
  {
    name: "realtime",
    title: "Realtime LiveQuery & Watch Long-Polling Skill",
    description: "Stream or long-poll collections, collection groups, and recursive subtrees with --timeout, --once, and --after-seq.",
    markdown: REALTIME_SKILL,
  },
];

const SKILLS_BY_NAME = new Map<string, EmbeddedSkill>(EMBEDDED_SKILLS.map((s) => [s.name, s]));

export function findEmbeddedSkill(name: string): EmbeddedSkill | undefined {
  return SKILLS_BY_NAME.get(name.trim().toLowerCase());
}

export function requireEmbeddedSkill(name: string): EmbeddedSkill {
  const skill = findEmbeddedSkill(name);
  if (!skill) {
    throw new FlamingoError("NOT_FOUND", `Embedded skill '${name}' not found.`, {
      details: { availableSkills: EMBEDDED_SKILLS.map((s) => s.name) },
      hint: "Run 'npx @semistrict/flamingo skill --list' to see available skills, or 'npx @semistrict/flamingo skill' for the main skill.",
    });
  }
  return skill;
}

export function formatSkillsIndex(): string {
  const width = Math.max(...EMBEDDED_SKILLS.map((s) => s.name.length));
  return [
    `Flamingo Embedded Agent Skills (${EMBEDDED_SKILLS.length} skills, available offline)`,
    "",
    ...EMBEDDED_SKILLS.flatMap((s) => [
      `  ${s.name.padEnd(width)}  ${s.title}`,
      `  ${"".padEnd(width)}  ${s.description}`,
    ]),
    "",
    "Print a skill:  npx @semistrict/flamingo skill [name]         (default: flamingo)",
    "Write to file:  npx @semistrict/flamingo skill [name] --write SKILL.md",
  ].join("\n");
}
