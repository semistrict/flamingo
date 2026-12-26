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
description: Build and operate Flamingo sites (built-in Git repo + sandboxed live app + isolated database), Security Rules, outside APIs (apis/*.jsonc), stored bindings (bindings/*.ts), binary assets, and realtime subscriptions using npx @semistrict/flamingo.
---

# Flamingo Agent Skill

Run the CLI with \`npx @semistrict/flamingo\` on Node.js 22 or newer. Sign in with \`npx @semistrict/flamingo login --server https://flamingo.semistrict.com\` (add \`--device\` when the browser is on another machine: with \`--no-wait\` it prints a link and code to give the user, and running it again without \`--no-wait\` finishes signing in), or add \`--temporary\` for a new workspace without a browser. The package includes all guides and agent skills.

## 0. Discover Context & Embedded Docs (Offline)

- Check current server/site/auth: \`npx @semistrict/flamingo status\`
- Save default server & site once: \`npx @semistrict/flamingo use --server <url> --site <siteId>\` (pass \`--local\` to write \`.flamingo.json\`)
- List all embedded guides offline: \`npx @semistrict/flamingo docs\`
- Read any guide offline: \`npx @semistrict/flamingo docs <slug>\` (e.g. \`hosted-sites\`, \`page-apis\`, \`auth-and-permissions\`, \`data-model\`, \`realtime\`, \`assets\`, \`errors\`, \`templates\`, \`cli\`)
- Search every guide offline: \`npx @semistrict/flamingo docs search "<query>"\`
- Print other built-in skills: \`npx @semistrict/flamingo skill --list\`

## 1. Core Operating Checklist

1. Discover or create a site: \`npx @semistrict/flamingo org inspect\` or \`npx @semistrict/flamingo site create <name>\`.
2. Capture a checkpoint before bulk writes or migrations: \`npx @semistrict/flamingo site checkpoint pre-migration\`.
3. Every command prints JSON to stdout (except raw markdown in \`docs\` / \`skill\`, and human text in \`logs\`) and canonical errors \`{ code, message, hint }\` to stderr with exit code \`1\`.
4. Pass \`--site <id>\`, configure it once with \`npx @semistrict/flamingo use --site <id>\` / \`FLAMINGO_SITE_ID\`, or run inside a cloned site Git repo (inferred automatically from \`origin\`).

## 2. Data Model, Atomic Ops & Optimistic Concurrency

- Nested paths alternate \`collection/docId/subcollection/subDocId\` (e.g. \`channels/dev/threads/t_101/replies/r_1\`).
- Namespaced collections like \`crm:contacts\` are allowed; \`flamingo:\` is reserved (\`flamingo:comments\` for runtime comments; \`flamingo:apis/<id>\` and \`flamingo:bindings/<NAME>\` for \`allow invoke\` rules).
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
  - \`{ "$user": "usr_..." }\` or \`{ "$user": "caller" }\`: a person of the organization, such as an assignee. Store people so, not as names: Flamingo adds the name, filters go by the ID, and rules read \`resource.data.assignee['$user']\`. \`org inspect members\` lists them
  - \`{ "$ref": "collection/id" }\` / \`{ "$siteRef": "site_id/collection/id" }\`
  - \`{ "$asset": "ast_..." }\` (auto-expands to signed download URL on read)
  - \`{ "$secret": "<plaintext>" }\` (write-only encrypted secret; reads back only as \`{ "$secret": true, "hint": "..." }\`)
- Use \`--if-version <n>\` (or \`ifVersion\` in \`records mutate\`) for race-safe compare-and-swap (e.g. task claims/leases). Competing writers get \`VERSION_CONFLICT\`.

## 3. Security Rules (Default: Everyone Reads, Editors Write)

- Rules only judge people who can open the site (its organization; there is no public access). So \`if true\` means all of them: never check \`request.auth != null\` or membership.
- Where no rule speaks, the default holds: everyone reads, everyone invokes outside APIs and bindings, the site's \`editor\`s write. Owners bypass rules. Never write a rule that only repeats this.
- To let everyone write a collection: \`match /tasks/{id} { allow write: if true; }\`.
- An \`allow\` for reading in a \`match\` that covers a document, or one above it, replaces the read default there; one for writing replaces the write default. What those rules leave out is denied (with only \`allow create\`, just owners update).
- To make a collection private, say who reads it: \`match /private/{id} { allow read: if resource.flamingo.owner_id == request.auth.uid; }\`.
- **Rules are not filters:** queries and subscriptions fail with \`RULE_DENIED\` if ANY matching document fails \`allow list\`. Always constrain \`--where\` to match the rule predicate.
- Local rules workflow (rules and indexes live in Git and activate atomically on \`deploy\` / \`git push\`):
  - \`npx @semistrict/flamingo rules fmt flamingo.rules [--ast]\` (offline canonical format)
  - \`npx @semistrict/flamingo rules status\` (inspect active rules & index config)
  - \`npx @semistrict/flamingo rules test <method> <path> [--rules flamingo.rules] [--auth '<json>'] [--resource '<json>']\` (simulate any caller/auth/resource)
  - \`npx @semistrict/flamingo rules audit\` (exits \`1\` if audit fails)
  - \`npx @semistrict/flamingo roles <list|set|revoke>\` (manage site-scoped roles)

## 4. Git-Backed Site Projects (\`flamingo.jsonc\`) & Hosted Live Web Apps

Every Flamingo Site has a built-in Git repository, a sandboxed live web app, and an isolated Database (\`site.db\` / \`env.DB\`). Define your site in a Git-friendly JSONC project directory (\`flamingo.jsonc\`, \`flamingo.rules\`, \`pages/\`, \`apis/*.jsonc\`, \`bindings/*.ts\`, optional \`seed.jsonc\`). Each is found by its name: \`flamingo.jsonc\` needs only a \`name\`, and says nothing of pages or bindings:

- \`npx @semistrict/flamingo init my-app\` — scaffold \`flamingo.jsonc\`, \`flamingo.rules\`, and \`pages/\`, two pages in React and TypeScript. For a document or report that stores nothing, add \`--template page\`; \`init --list-templates\` lists the rest
- \`npx @semistrict/flamingo clone <site> ./my-app\` — clone a live site's Git repository and link \`.flamingo.json\`
- \`npx @semistrict/flamingo dev [dir]\` — run the local SQLite Flamingo emulator, which shows the site straight from disk with multi-user testing
- \`npx @semistrict/flamingo dev preview [dir] --out page.png\` — screenshot a local page with the Chrome on this machine (\`--route\`, \`--device mobile\`, \`--color-scheme light\`, \`--actions\`)
- **Look before you deploy:** use \`dev\` and \`dev preview\` until the page is right, on desktop and mobile. Deploying puts it in front of the whole organization.
- \`npx @semistrict/flamingo deploy [dir]\` — push Git source (activating rules/indexes/APIs/bindings/schedules/triggers), then run \`site.build\` if there is one, store its output as a build and make it live (\`--create\`, \`--seed\`, \`--dry-run\`)
- **Git holds only source:** never commit build output. Without \`site.build\`, a plain \`git push\` to \`main\` puts the site live by itself. With it, only \`deploy\` changes the pages.
- \`npx @semistrict/flamingo site inspect builds\` — list the stored builds; \`npx @semistrict/flamingo site publish-build --build-id bld_...\` — go back to one without building again
- In \`apis/*.jsonc\`, set secret fields to \`null\` (preserves the encrypted secret on the live site) or \`{ "$secretEnv": "ENV_VAR" }\` (reads from local env at deploy time).

Every site serves a live sandboxed app at \`/sites/<orgId>/<siteId>/\`.

- Checking the deployed site:
  - \`npx @semistrict/flamingo site check --site <siteId>\` / \`--all\` (runs \`site_preview\` + error-level \`logs_read\`, exits \`1\` on runtime errors)
  - \`npx @semistrict/flamingo open [--console [--tab <tab>]]\` — open the live site or Console Inspector in your browser
- After deploying, check what only the deployed site has (its data, stored bindings, outside APIs), in a real signed-in browser or with \`site_preview\` / \`npx @semistrict/flamingo site preview\`:
  - After \`deploy\` publishes changes, open the printed \`siteUrl\` in a real signed-in browser, exercise the workflow end-to-end, and check console and network requests for errors.
  - \`npx @semistrict/flamingo site preview --route / --out preview.png\` (renders the live site in headless Chromium with its data and Security Rules; returns PNG + \`contentHeight\` + \`console\` + \`pageErrors\` + \`failedRequests\`)
  - \`npx @semistrict/flamingo site preview --route / --device mobile --out mobile.png\` (emulates phone \`390x844\`, 2x DPR, touch, mobile UA; presets: \`desktop\`, \`mobile\`, \`mobile-landscape\`, \`tablet\`, \`tablet-landscape\`; defaults to \`--color-scheme dark\`, pass \`--color-scheme light\` for light mode)
  - Preview unsaved draft HTML before writing: \`npx @semistrict/flamingo site preview --html '<!doctype html>...' --out draft.png\` (with \`--site\` to run inside that site's sandbox, or standalone without \`--site\`)
- **Give the site its preview image** on the Console's home page, after each deploy that changes how it looks: \`npx @semistrict/flamingo dev preview --out preview.png\`, look at it, then \`npx @semistrict/flamingo site set-preview preview.png\`. Everyone who can open the site sees it, so show no private data.
- **Local dev & Git deploy:** Edit \`pages/\`, \`flamingo.rules\`, \`flamingo.jsonc\`, \`apis/*.jsonc\`, and \`bindings/*.ts\` locally, test against the SQLite emulator with \`npx @semistrict/flamingo dev\`, and commit + run \`npx @semistrict/flamingo deploy\`, which builds the site, pushes, and activates both atomically. A plain \`git push\` of a site in React needs the hook that \`init\`, \`clone\` and \`deploy\` install; \`npx @semistrict/flamingo git install-hook\` adds it to any other clone.
- **Media & large binaries belong in \`$asset\`, never Git:** Git enforces a **2 MiB per-file limit** (source code, HTML/CSS/JS, config, and small static UI assets only). Upload videos, audio, PDFs, large images, and user files with \`npx @semistrict/flamingo assets put\` (or \`assets_write\` / \`Asset.fromFile()\`), store \`{ "$asset": "ast_..." }\` on a record, and pass the expanded \`record.data.<field>.url\` directly to \`<video src>\`, \`<audio src>\`, or \`<img src>\` — download URLs live on Flamingo's own origin (\`/v1/assets/get/...\`, allowed by sandbox CSP \`'self'\`) and support full HTTP \`Range\` (\`206\`) scrubbing up to 5 GiB.
- Inside a hosted page:
  - Sandboxed opaque origin: NO direct \`fetch()\`, NO cookies, NO \`localStorage\`/\`IndexedDB\`.
  - **Write it in React and TypeScript** as \`pages/index.tsx\`, with what it is made of in \`components/\` and \`lib/\`, imported as \`@/components/task-row\`: no \`package.json\`, nothing to install, no build to set up. It may import \`react\`, \`flamingo/react\`, \`flamingo/charts\`, \`flamingo/icons/<name>\`, the other packages below, and its own files. \`dev\` and \`deploy\` build it, on this machine, and report mistakes with file and line. \`deploy\` also checks the types, and pushes nothing if something is wrong. See \`npx @semistrict/flamingo docs react\`.
  - \`useSite()\` gives \`db\` and \`site\` as the current viewer; \`useLive("tasks", { orderBy, limit })\` gives records that stay up to date; \`useAction(fn)\` runs a write and shows its failure.
  - Use the components of \`flamingo/react\` (\`Page\`, \`Stack\`, \`Card\`, \`Button\`, \`Field\`, \`Input\`, \`Select\`, \`Dialog\`, \`DropdownMenu\`, \`Tabs\`, \`Table\`, \`Badge\`, \`Markdown\`, \`Code\`, \`Diagram\`, \`toast()\`, \`confirm()\`) before writing your own. Their parts and props are those of shadcn/ui's Base UI components (\`CardHeader\`, \`DialogContent\`, \`onValueChange\`, \`render={<Button />}\`).
  - For layout and looks of your own, use Tailwind's utilities (\`className="grid gap-3 sm:grid-cols-2"\`), with the theme's colors (\`bg-card\`, \`text-muted-foreground\`, \`bg-primary\`). They work without any setup: write no stylesheet. \`animate-rise\` (with \`stagger\` in a list), \`animate-pop\` and \`animate-fade\` are for what appears, sparingly.
  - Each file in \`pages/\` is a page, with \`flamingo/router\` (TanStack Router): \`index.tsx\` is \`/\`, and \`tasks.$id.tsx\` (\`export const Route = createFileRoute("/tasks/$id")({ component: Task })\`, which reads \`Route.useParams()\`) is \`/tasks/42\`. Link with \`<Link to="/tasks/$id" params={{ id }}>\`. Nothing has to be registered or generated. Only pages that share something, such as a sidebar, need a \`__root.tsx\` (\`createRootRoute({ component: Layout })\`, whose \`Layout\` renders \`<Outlet />\`).
  - People: \`<UserPicker value={task.data.assignee} onValueChange={(assignee) => save({ assignee })} />\` from \`flamingo/combobox\` chooses someone of the organization. From \`flamingo/react\`, \`<User of={task.data.assignee} none="Unassigned" />\` shows them, \`<WhoIsHere />\` who else has the page open, and \`usePeople()\` lists them. Comments are \`<Comment by={data.author} at={createdAt}>{data.body}</Comment>\` and \`<CommentForm onSend={(body) => …} />\`.
  - Also there: \`PageHeader\`, \`Alert\`, \`<LiveStatus of={tasks} />\`, \`Sidebar\` (a panel on phones), \`useApi("github")\` with \`<ConnectApi api={github} />\` for outside APIs, and the class \`fl-muted\` for secondary text.
  - Charts come from \`flamingo/charts\` (\`<Chart type="line" data={rows} x="month" y="total" series="team" aria-label="…" />\`; also \`bar\`, \`area\`, \`donut\`, \`Sparkline\`), and icons from \`flamingo/icons/<name>\` (\`import Rocket from "flamingo/icons/rocket"\`, named as on lucide.dev/icons). Do not draw either by hand.
  - Records to sort, search, filter, select or export go in \`<DataTable data={records} columns={[{ accessorKey: "data.name", header: "Name" }]} search exportAs="names.csv" />\` from \`flamingo/table\`. CSV files are read and written by \`flamingo/csv\` (\`parseCsv(text)\`, \`toCsv(rows)\`).
  - \`flamingo/command\` is a command palette and \`flamingo/combobox\` a choice among many, found by typing, with the parts of shadcn/ui. \`flamingo/calendar\` has \`<DatePicker value="2026-03-05" onChange={(day) => …} />\` and \`Calendar\`. A page loads only the packages it imports.
  - Text that people format is written in \`<Editor value={notes} onChange={setNotes} />\` from \`flamingo/editor\`. It takes and gives Markdown: store that, and show it with \`<Markdown>\`. Plain text needs only \`Textarea\`.
  - What people drag is \`flamingo/sortable\`: \`<Board columns items columnOf onMove>\` for cards in columns, \`<SortableList items onMove>\` for a list, and \`rankBetween(previous?.data.rank, next?.data.rank)\` for the field to store and to sort by. Do not write drag and drop yourself.
  - 3D is \`flamingo/3d\`: \`<Scene aria-label="…"><Model src={chair} /></Scene>\` with \`import chair from "./chair.glb"\` (or \`src={record.data.model}\` for an \`$asset\`), or shapes such as \`<mesh>\` in place of \`<Model>\`. Light, camera and turning are built in.
  - A guide, a report or another long text is a document in MDX, Markdown with your components in it: \`guide.mdx\` beside \`pages/\`, which a page imports (\`import Guide from "@/guide.mdx"\`, then \`<Guide />\`). \`flamingo/mdx\` gives documents their look by itself.
  - A static page can be plain \`index.html\` with \`/__flamingo/ui.css\` and its \`fl-\` classes. A script there connects with \`import { createSiteClient } from "/__flamingo/client.js"; const { db, site } = await createSiteClient();\`
  - For other npm packages, \`npx @semistrict/flamingo eject\` turns the site into a Vite project; the code stays as it is.
  - Outside React, prefer \`db.collection("...").live(opts)\` / \`db.collectionGroup("...").live(opts)\` / \`db.liveTree(prefix, opts)\` for reactive UIs. All queries multiplex over 1 WebSocket, hydrate instantly from the shell's scoped IndexedDB cache on reload (\`afterSeq\` delta resume), auto-resync on overflow, and apply 0ms optimistic mutations with automatic rollback.
  - **Theme & layout:** Flamingo injects the org's \`:root\` CSS variables, any org \`customCss\`, and a base sheet setting page background, text, and font. Run \`npx @semistrict/flamingo org inspect theme\` first; leave \`html\`, \`body\`, and outer wrappers with a transparent/unset background (no page background color or outer card/border) so pages fit custom org styles. Use \`:root\` theme variables instead of fixed colors, fluid responsive widths (desktop & ~390px mobile), \`16px\` padding + \`var(--radius)\` corners on inner boxes that need a surface (\`var(--card)\`/\`var(--muted)\`), fixed pixel heights for charts, and content-driven height (avoid \`vh\` or \`height: 100%\` on \`html\`/\`body\`).
  - Use Google Fonts from Flamingo's own origin: \`<link rel="stylesheet" href="/fonts/css2?family=Inter:wght@400;700&display=swap" />\`
  - Link internal files with relative URLs (\`./app.js\`, \`./styles.css\`). Save files via \`site.download(data, filename)\`, and read the bytes of the site's own files and of assets with \`site.readFile(url)\`.
  - Side panels: an app can show the page next to an agent's conversation (\`?flamingo_embed=1\`). Keep state in the database, lay out for 320-480 px, leave the background unset, register tools with \`document.modelContext.registerTool({ name, description, inputSchema, execute })\`, and offer prompts from a click with \`site.host.suggestPrompt(text, { label })\` (all harmless when opened normally). See "Side Panels" in \`npx @semistrict/flamingo docs hosted-sites\`.
  - Every site, API, and database requires a signed-in member of the organization (non-members are always denied before Security Rules run).

## 5. Outside APIs (\`apis/*.jsonc\`) & Secrets

- Pages reach external APIs via \`site.fetch("https://api.github.com/...")\` — Flamingo injects credentials server-side; pages never see keys or tokens.
- Declare each API in \`apis/<id>.jsonc\` (or under \`"apis"\` in \`flamingo.jsonc\`) with \`auth.type: "none" | "connection" | "headers" | "oauth2"\`, commit, and run \`npx @semistrict/flamingo deploy\`.
- **Never commit secrets to Git or ask for secrets in chat:** set site-local secret fields to \`null\` in \`apis/<id>.jsonc\`, deploy, then call \`npx @semistrict/flamingo apis request-secret flamingo:apis/<id> <fieldPath>\` and give the one-time URL to a site owner.
- Everyone who can open the site may call its APIs, through a shared credential too. When only some should, say who in \`flamingo.rules\`: \`match /flamingo:apis/<id> { allow invoke: if ...; }\`.
- Inspect or test deployed APIs from the CLI: \`npx @semistrict/flamingo apis list\` and \`npx @semistrict/flamingo apis fetch --url https://...\`.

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

Every failure prints \`CODE: message\`, concise \`Details:\` (when present), and \`Hint: ...\` to stderr — or pass \`--json-errors\` to emit the full canonical \`{ error: { code, message, retryable, details, hint } }\` JSON envelope on stderr. Follow the hint (e.g. \`SCAN_LIMIT_EXCEEDED\` gives \`details.suggestedIndex\` for \`indexes\` and \`details.suggestedIndexedFields\` for \`indexedFields\`, \`RULE_DENIED\` lists every evaluated allow statement and line number, \`VERSION_CONFLICT\` tells you to re-read and retry with the new version, \`UNAUTHENTICATED\` tells you to run \`npx @semistrict/flamingo login\`). Run \`npx @semistrict/flamingo docs errors\` for the full error catalog.
`;

function extractAgentBoardSkill(): string {
  const boardDoc = findEmbeddedDoc("build-an-agent-board")?.markdown ?? "";
  const match = /```markdown\n(---\nname: flamingo-board[\s\S]*?)```/.exec(boardDoc);
  if (match) return `${match[1]!.trimEnd()}\n`;
  return boardDoc;
}

const HOSTED_SITES_SKILL = `---
name: flamingo-hosted-sites
description: Build, run locally, and deploy sandboxed live sites in Flamingo via Git (init/clone/dev/deploy) and connect them to outside APIs (apis/*.jsonc).
---

# Flamingo Hosted Sites & Outside APIs Skill

## Publishing & Iterating Locally
- Scaffold a new site project: \`npx @semistrict/flamingo init my-app\` (\`--template page\` for a page that stores nothing; \`init --list-templates\` for the rest)
- Clone an existing site repo: \`npx @semistrict/flamingo clone <site> ./my-app\`
- Run locally: \`npx @semistrict/flamingo dev\`
- **Look at the page before you deploy it**, until it is right on desktop and mobile. Open the address \`dev\` prints in a browser, or take screenshots with the Chrome on this machine:
  - \`npx @semistrict/flamingo dev preview --out page.png\`
  - \`npx @semistrict/flamingo dev preview --route / --device mobile --color-scheme light --out mobile.png\`
- Then deploy: \`npx @semistrict/flamingo deploy\` pushes the source, runs \`site.build\` if there is one and stores its output as a build. Never commit build output to Git.
- Went wrong? \`npx @semistrict/flamingo site inspect builds\` lists the stored builds and \`npx @semistrict/flamingo site publish-build --build-id bld_...\` goes back to one. A site without \`site.build\` goes back with \`git revert\` and a push.
- After deploying, check the live site's data, bindings and APIs before you share it:
  - After \`deploy\` publishes changes, open the printed \`siteUrl\` in a real signed-in browser, exercise the workflow end-to-end, and check console/network for errors.
  - \`npx @semistrict/flamingo site preview --route / --out preview.png\`
  - \`npx @semistrict/flamingo site preview --route / --device mobile --out mobile.png\`
  - \`npx @semistrict/flamingo site preview --route / --color-scheme light --out light.png\`
  - \`npx @semistrict/flamingo site preview --html '<!doctype html>...' --out draft.png\` (preview draft HTML before saving)
  Inspect the rendered PNG screenshot plus \`contentHeight\`, \`console\`, \`pageErrors\`, and \`failedRequests\` alongside your real-browser check before handing the site URL to the user.
- Give the site its preview image on the Console's home page, after each deploy that changes how it looks: \`npx @semistrict/flamingo dev preview --out preview.png\`, then \`npx @semistrict/flamingo site set-preview preview.png\`. It must show no private data.

## Sandbox Rules Inside Pages
- Pages run in an opaque-origin, network-less sandbox (no \`fetch()\`, no cookies, no \`localStorage\`/\`IndexedDB\`).
- Write pages in React, TypeScript and Tailwind, each a file in \`pages/\`: no \`package.json\`, no build to set up. They read and write the database as the viewer, and live queries show changes at once:
  \`\`\`tsx
  // pages/index.tsx, the page at /
  import { Button, Card, CardAction, CardHeader, CardTitle, Page, useAction, useLive, useSite } from "flamingo/react";
  import { createFileRoute, Link } from "flamingo/router";

  export const Route = createFileRoute("/")({ component: Tasks });

  function Tasks() {
    const { db } = useSite();
    const tasks = useLive<{ title: string; done?: boolean }>("tasks", { orderBy: [{ field: "createdAt", dir: "desc" }] });
    const finish = useAction((id: string) => db.collection("tasks").update(id, { done: true }));
    return (
      <Page className="flex max-w-176 flex-col gap-3">
        <title>Tasks</title>
        {tasks.records.map((task) => (
          <Card key={task.id} className="animate-rise">
            <CardHeader>
              <CardTitle><Link to="/tasks/$id" params={{ id: task.id }}>{task.data.title}</Link></CardTitle>
              <CardAction><Button onClick={() => finish.run(task.id)}>Finish</Button></CardAction>
            </CardHeader>
          </Card>
        ))}
      </Page>
    );
  }
  \`\`\`
- \`pages/tasks.$id.tsx\` is then \`/tasks/42\`, with \`createFileRoute("/tasks/$id")\` and \`Route.useParams()\`. What pages are made of goes in \`components/\` and \`lib/\`: \`import { TaskRow } from "@/components/task-row"\`.
- It may import \`react\`, \`flamingo/react\`, \`flamingo/router\` for several pages (TanStack Router), \`flamingo/charts\` for charts, \`flamingo/icons/<name>\` for icons (named as on lucide.dev/icons), \`flamingo/table\` for records to sort, search and export, \`flamingo/csv\`, \`flamingo/command\` (command palette), \`flamingo/combobox\`, \`flamingo/calendar\` (\`DatePicker\`), \`flamingo/editor\` (formatted text, as Markdown), \`flamingo/sortable\` (boards and lists to drag), \`flamingo/3d\` (\`Scene\`, \`Model\`), and the site's own files. For other npm packages, run \`npx @semistrict/flamingo eject\`. All hooks and components: \`npx @semistrict/flamingo docs react\`.
- React Compiler compiles the page: write plain values, and inline objects and functions, never \`useMemo\`, \`useCallback\` or \`memo\`.
- Write a guide, a report or another long text as a document in MDX, Markdown with your components in it: \`guide.mdx\` beside \`pages/\`, which a page imports (\`import Guide from "@/guide.mdx"\`). \`flamingo/mdx\` gives it its look by itself.
- Load Google Fonts from \`/fonts/css2?family=Inter:wght@400;700&display=swap\`.
- Always use relative links (\`./app.js\`, \`./styles.css\`). Trigger file downloads with \`site.download(data, filename)\`.
- Access is strictly org-members only: unauthenticated callers and users from other organizations are always denied before rules run.
- Side panels: an app can show the page next to an agent's conversation (\`?flamingo_embed=1\`). Keep state in the database, lay out for 320-480 px, leave the background unset, register tools with \`document.modelContext.registerTool({ name, description, inputSchema, execute })\`, and offer prompts from a click with \`site.host.suggestPrompt(text, { label })\` (all harmless when opened normally). See "Side Panels" in \`npx @semistrict/flamingo docs hosted-sites\`.

## Theme & Layout
- Flamingo automatically injects the org's \`:root\` CSS variables (\`--background\`, \`--foreground\`, \`--card\`, \`--popover\`, \`--primary\`, \`--secondary\`, \`--muted\`, \`--accent\`, \`--destructive\`, \`--warning\`, \`--success\`, \`--info\`, \`--code-background\` + matching \`-foreground\`, \`--border\`, \`--input\`, \`--ring\`, \`--accent-surface\`, \`--warning-surface\`, \`--destructive-surface\`, \`--success-surface\`, \`--info-surface\`, \`--chart-1..6\`, \`--radius\`, \`--font-sans\`, \`--font-mono\`), any org \`customCss\`, and a base sheet setting page background, text, and font. Run \`npx @semistrict/flamingo org inspect theme\` before building UI.
- Leave \`html\`, \`body\`, and outer page wrappers with a transparent/unset background (no page background color and no unnecessary outer card or border) so pages blend seamlessly with custom org styles (gradients, patterns, textures, light/dark modes).
- Use fluid responsive widths across desktop and mobile (~390px). Give inner boxes that need their own background semantic tokens (\`var(--card)\`, \`var(--muted)\`, \`var(--popover)\`), \`1px solid var(--border)\`, \`16px\` padding, and \`var(--radius)\` corners.
- Give charts and diagrams fixed pixel heights and let content set the document height; avoid \`vh\` units or \`height: 100%\` on \`html\` or \`body\` (they clip scrolled content or distort full-page previews and mobile layouts).

## Outside APIs (\`apis/*.jsonc\`)
- Declare each API in \`apis/<id>.jsonc\` (\`hosts\`, \`paths\`, \`methods\`, \`auth\`), commit, and run \`npx @semistrict/flamingo deploy\`.
- Never commit secrets or ask users to paste secrets into chat: leave site-local secret fields \`null\`, deploy, and call \`npx @semistrict/flamingo apis request-secret flamingo:apis/<id> <field>\`.
- Everyone who can open the site may call its APIs, through a shared credential too. When only some should, say who in \`flamingo.rules\`: \`match /flamingo:apis/<id> { allow invoke: if 'finance' in request.auth.token.flamingo.roles; }\`.
- Call from a page: \`const res = await site.fetch("https://api.example.com/...");\`.
- For viewer OAuth APIs: check \`await site.apis.list()\` and call \`await site.apis.connect("<id>")\` inside a click handler.

For full reference, run \`npx @semistrict/flamingo docs hosted-sites\` and \`npx @semistrict/flamingo docs page-apis\`.
`;

const SECURITY_RULES_SKILL = `---
name: flamingo-security-rules
description: Author, format, test, deploy via Git, and audit Flamingo Security Rules and indexes safely using the Flamingo CLI.
---

# Flamingo Security Rules Skill

## Rules Semantics
- Top-level \`function\` and \`match\` blocks with database-relative paths (\`match /tasks/{taskId}\`, \`match /{document=**}\`) in \`flamingo.rules\`.
- Rules only judge people who can open the site (its organization; there is no public access). So \`if true\` means all of them: never check \`request.auth != null\` or membership.
- Where no rule speaks, the default holds: everyone reads, everyone invokes outside APIs and bindings, the site's \`editor\`s write. Owners bypass rules. Write only what differs.
- An \`allow\` for reading in a \`match\` that covers a document, or one above it, replaces the read default there; one for writing replaces the write default, and \`allow invoke\` the one for that API or binding. What those rules leave out is denied.
- Restrict a collection by saying who reads it: \`match /secret/{id} { allow read: if false; }\`. Rules are OR-ed: no \`allow\` takes away what another grants.
- **Rules are not filters:** queries and live subscriptions fail with \`RULE_DENIED\` if ANY matching document fails \`allow list\`.
- Identity lives at \`request.auth.uid\` and \`request.auth.token.flamingo\` (\`principal_type\`, \`roles\`, \`agent\`, \`session\`).
- Unforgeable doc metadata lives at \`resource.flamingo\` (\`owner_id\`, \`session_id\`, \`version\`, \`create_time\`, \`update_time\`).
- Lock specific fields on update: \`!request.resource.data.diff(resource.data).affectedKeys().hasAny(['approved'])\`.
- Outside API and stored binding invocation is decided by \`allow invoke:\`, apart from reading and writing, on \`match /flamingo:apis/{api}\` and \`match /flamingo:bindings/<NAME>\`.

## Safe Git & CLI Workflow
1. Edit \`flamingo.rules\` (and \`indexedFields\`/\`fullTextFields\`/\`vectorFields\` in \`flamingo.jsonc\`) in your cloned site repo.
2. \`npx @semistrict/flamingo rules fmt flamingo.rules\` — canonical formatting (offline; \`--ast\` for JSON AST).
3. \`npx @semistrict/flamingo dev\` — test live locally against isolated \`@owner\`, \`@member\`, and \`@viewer\` sessions.
4. \`npx @semistrict/flamingo rules test <method> <path> [--rules flamingo.rules] [--auth '<json>']\` — simulate \`get\`/\`list\`/\`create\`/\`update\`/\`delete\`/\`invoke\` as any organization user, agent, role, or session.
5. \`git add flamingo.rules flamingo.jsonc && git commit -m "Update rules" && npx @semistrict/flamingo deploy\` — activate atomically on Git push.
6. \`npx @semistrict/flamingo rules audit\` — warns of writes opened for everything, and of what an older site's next rules change would open (exits \`1\` on fail).

For full reference, run \`npx @semistrict/flamingo docs auth-and-permissions\`.
`;

const REALTIME_SKILL = `---
name: flamingo-realtime
description: Subscribe to Flamingo LiveQuery streams and recursive subtrees from the CLI (long-polling, bounded windows, gapless resume) or @semistrict/flamingo-client.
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
    description: "Everything an agent needs: Git-backed site workflows (init/clone/dev/deploy), data model, Security Rules, outside APIs, realtime watch, assets, and error recovery.",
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
    title: "Hosted Sites & Outside APIs Skill",
    description: "Build, run locally (flamingo dev), and deploy sandboxed live sites via Git: pages in React with nothing to install, site.fetch(), and write-only $secrets.",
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
