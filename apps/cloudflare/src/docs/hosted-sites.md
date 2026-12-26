# Agent-Built Live Sites

Every Flamingo **Site** (`site_...`) has a built-in Git repository, a sandboxed live web app served from its `main` branch or from a [build](#builds), and an isolated reactive document database (`site.db` / `env.DB`):

```text
https://<org>.<base>/<app>/               # Org subdomain (when SITE_SUBDOMAIN_BASE is set)
https://<host>/s/<org>/<app>/             # Zero-config short path (automatic fallback)
https://<host>/sites/<orgId>/<siteId>/    # Immutable canonical URL (never breaks)
```

This lets a **stock agent or developer with zero external hosting setup** ship an interactive dashboard, approval queue, internal tool, or customer portal right next to the data it operates on.

## Site URLs & Editable Slugs

Flamingo resolves every hosted site across a **3-tier URL hierarchy** so links stay short for people and permanent for scripts:

1. **Org subdomain (`https://<org>.<base>/<app>/`):** Used automatically whenever the deployment sets `SITE_SUBDOMAIN_BASE` (for example `https://acme.flamingo.semistrict.com/issue-tracker/`) and both the organization and site have valid slugs.
2. **Short path fallback (`https://<host>/s/<org>/<app>/`):** Works out of the box with zero wildcard DNS/TLS setup (including `localhost` and self-hosted `workerd` instances where `SITE_SUBDOMAIN_BASE` is unset).
3. **Immutable canonical URL (`https://<host>/sites/<orgId>/<siteId>/`):** Always reachable by opaque IDs, even if an organization or site slug is later renamed.

- **Editable site slugs:** Every site receives a DNS-safe URL slug (lowercase letters, digits, hyphens) automatically and owners can change it anytime in the **Site Inspector** (`/console/sites/:siteId`), via MCP (`site_manage({ action: "update", siteId, slug: "my-app" })`), or from the CLI:

  ```sh
  npx @semistrict/flamingo site set-slug my-app --site <siteId>
  ```

- **Permanent redirects on slug changes:** Flamingo records every prior site slug and automatically responds with **`308 Permanent Redirect`** to the current slug (preserving subpaths and query strings), so bookmarks and shared links never break.

## How a Site Runs

A site's own code never runs with your Flamingo account. Opening a site URL loads a small Flamingo **shell** page, which frames your site in a **sandbox**:

- The sandboxed page has no cookies and no network access of its own: `fetch()`, `XMLHttpRequest`, and WebSockets are blocked, and `localStorage` / `document.cookie` are unavailable.
- It reaches its database only through the shell, with `createSiteClient()`. The shell acts **as the person viewing the page**, within this one site: the site's Security Rules decide what each viewer may read and write.
- A page cannot administer its site (rules, roles, checkpoints) or write the reserved `flamingo:` collections, even when its viewer is the site owner.
- Only signed-in members of the site's organization can open the site or call its database. Unauthenticated visitors are redirected to `/auth/login`, and visitors signed in to another organization are denied.

So publishing a site never hands your session to its code, and a page from one site cannot touch your other sites.

## Accessible to Your Organization Only

Every hosted site, database document, realtime stream, and installed API requires a signed-in member of the site's organization:

- Unauthenticated browsers opening a site URL are redirected to `/auth/login` and returned to the app once signed in.
- Users signed in to a different organization are denied before Security Rules run.
- Hosted pages are always served with private caching (`public` caching is never permitted): browsers check for a newer page on every visit, and keep its scripts, styles and images until you deploy again.

See [Auth, Permissions & Security Rules](auth-and-permissions.md) for the default rules and how to restrict data access further within your organization.

### The `flamingo:` Namespace

The reserved `flamingo:` namespace holds:
- **`flamingo:comments`**: the only reserved runtime data collection, storing built-in hosted-page comment threads, replies, and reactions.
- **`flamingo:apis/<id>`** and **`flamingo:bindings/<NAME>`**: Git-deployed outside APIs (`apis/*.jsonc`) and stored bindings (`bindings/*.ts`), referenced in Security Rules (`allow invoke`).

Writing to any other `flamingo:` collection, or nesting a built-in collection, fails with `INVALID_QUERY`. Your own collections can use any other namespace (see [Data, Nested Collections & Queries](data-model.md)).

## How to Build, Run Locally & Deploy a Site

### 1. Scaffold or Clone a Git-Backed Site Project

All site code and configuration live in Git. Create a new project or clone an existing site:

```sh
# New Git-backed site (creates flamingo.jsonc, flamingo.rules, pages/index.tsx, and runs git init)
npx @semistrict/flamingo init my-app
cd my-app

# Or start from a page that stores nothing, or from a whole app
npx @semistrict/flamingo init --list-templates
npx @semistrict/flamingo init my-doc --template explainer-doc

# Or clone an existing live site
npx @semistrict/flamingo clone site_your_site ./my-app
```

Each file in `pages/` is a page, written in [React](react.md) with TypeScript and Tailwind, which come with Flamingo: there is nothing to install and no build to set up.
For a site without React, delete `pages/` and write `site/index.html`.

Neither directory has to be named in `flamingo.jsonc`. What it can say about serving, if you want something else, is under `"site"`:

```jsonc
{
  "name": "team-queue",
  "site": {
    // "dir": "dist",         // the site's files, if not in pages/ or site/
    // "build": "pnpm build", // only with a build of your own, which writes to `dir`: `deploy` runs it
    "spa": true,             // only with an index.html: it answers addresses that no file does
    "hideChrome": false,     // set true for white-label apps (hides Flamingo top bar & comments)
    "theme": "inherit",      // "inherit" | "flamingo" | "none"
    "cacheControl": "private, no-cache",
  },
}
```

Link between pages and files with **relative** URLs (`./app.js`, `../styles.css`): the sandbox serves your site from its own path.

> **Git vs. `$asset` for media & binaries:** Keep Git for code, HTML/CSS/JS, config, and small static UI assets (Git rejects single files over **2 MiB**). Store videos, audio, PDFs, large images, and user uploads as `{ "$asset": "ast_..." }` fields on records (`npx @semistrict/flamingo assets put`, `assets_write`, or `Asset.fromFile()`). Expanded `$asset.url` links are served on Flamingo's own origin (`/v1/assets/get/...`), so they work directly in `<video src>`, `<audio src>`, and `<img src>` inside the sandbox (`'self'` in CSP) with full HTTP `Range` (`206`) scrubbing up to **5 GiB**. See [Files & Atomic Partial Edits](assets.md).

### 2. Iterate Locally with `npx @semistrict/flamingo dev`

Start the local SQLite emulator in your project directory:

```sh
npx @semistrict/flamingo dev
# Or proxy a Vite/framework dev server for HMR:
npx @semistrict/flamingo dev --upstream http://localhost:5173
```

`flamingo dev` serves `site/` straight from disk, and builds a site in [React](react.md) as you save. It reloads open pages when you save, reloads `flamingo.rules` / `flamingo.jsonc` / `apis/*` in-process on save, and prints isolated multi-user browser URLs (`@owner`, `@member`, `@viewer`) so you can verify Security Rules and UI changes locally in seconds.

**Look at the page here, before you deploy it.** Nobody else can see it yet, it needs no sign-in, and a change shows on the next reload.
Open the printed address in a browser, or have the Chrome already on your machine take a screenshot:

```sh
npx @semistrict/flamingo dev preview --out page.png
npx @semistrict/flamingo dev preview --route /report --device mobile --color-scheme light --out mobile.png

# A screenshot after each step, too: steps-1.png, then steps.png at the end
npx @semistrict/flamingo dev preview --out steps.png \
  --actions '[{"op":"click","selector":"#add"},{"op":"screenshot"},{"op":"click","selector":"#done"}]'
```

`dev preview` uses the `flamingo dev` that is running for the project, or starts one for this screenshot alone on a copy of its data.
It takes the options of `site preview`, and reports the page's height, console output, uncaught errors and failed requests with the screenshot.
Your own browser tools work on the printed address as well. `flamingo dev --no-bar` leaves the bar that switches users out of their screenshots (`dev preview` always does).

### 3. Deploy Atomically from Git (`npx @semistrict/flamingo deploy`)

Commit your changes and deploy:

```sh
git add -A && git commit -m "Build team queue"
npx @semistrict/flamingo deploy --create   # omit --create on subsequent deploys
```

`deploy` does three things, and ends at the first that fails:

1. It builds the site on your machine: one in [React](react.md) by itself, and one with `site.build` by running that command. Pages of plain HTML need no build.
2. It uploads the [build](#builds), which nobody sees yet.
3. It pushes your commit to the site's Git repository. The push puts everything live in one step: the pages, `flamingo.rules`, indexes, `apis/*.jsonc`, `bindings/*.ts` and schedules.

Nobody sees half of a deploy, and if it fails, the old version stays.

**Plain `git push`** does the same in a project that `flamingo init`, `clone` or `deploy` has set up: a hook, `.git/hooks/pre-push`, builds the commit first, unless the site has a build of it already.
`npx @semistrict/flamingo git install-hook` writes it anywhere else.
Without it, a push to `main` of a site that has to be built is refused, and changes nothing.
A repository without a `main` branch is served from its default branch.

#### Builds

A build is a stored set of the files a site serves, made from one commit.
Builds are kept outside Git, so Git holds only your source. Add the output directory (such as `dist/`) to `.gitignore`.

For pages of plain HTML too, `deploy` stores a build when the site's `main` does not hold exactly the files to serve:

- you pushed to another branch (`--branch`) or did not push (`--no-push`),
- the project is not at the top of its Git repository,
- `site.dir` or `flamingo.jsonc` differs from the commit, because Git ignores a file or you passed `--allow-dirty`, or
- `main` already has the commit, but something else is live.

Only contents the site does not have yet are uploaded. A file may be at most **2 MiB**, as in Git; larger ones belong in [`$asset` fields](assets.md).

Flamingo keeps the live build and the 5 others that were live last. List them, and go back to one without building again:

```sh
npx @semistrict/flamingo site inspect builds
npx @semistrict/flamingo site publish-build --build-id bld_...
```

Over MCP these are `site_inspect({ siteId, section: "builds" })` and `site_manage({ action: "publish_build", siteId, buildId })`.
Going back changes only the pages. Rules, indexes, APIs, bindings and schedules stay as last pushed; to undo those, `git revert` and push.
The next `deploy` works as usual afterwards.
In the list, `liveBuildId: null` means the live files come from Git as they are. Go back to an earlier version of those with `git revert` and a push.

If someone deployed a commit yours does not contain, `deploy` fails with `VERSION_CONFLICT`. Run `git pull --rebase` and deploy again, or pass `--force` to replace their version.
With `--no-push` it also fails when the site does not have your commit. Push it first.

### 4. Verify the Deployed Site (`site_preview`)

Once the page looks right locally, check what only the deployed site has: its real data, stored bindings, outside APIs and members. `site_preview` renders a deployed route, or draft HTML, in headless Chromium. It is also the way to see a page from MCP, with no project on your machine:

- **One-shot visual preview (`site_preview`):** `site_preview({ siteId, route: "/", device: "desktop", colorScheme: "dark" })` opens the real hosted site in headless Chromium (with its data and Security Rules active) and returns a PNG screenshot (as an MCP `image` block), `contentHeight`, `console` logs, `pageErrors`, and `failedRequests`. Pass `device: "mobile"` (`390x844`, 2x Retina, touch & mobile UA), `"mobile-landscape"`, `"tablet"`, or `"tablet-landscape"` (with optional `width`, `height`, `deviceScaleFactor`, `isMobile`, `hasTouch`, `userAgent` overrides), or `colorScheme: "light"` to preview light mode (defaults to `"dark"`). Pass `{ siteId, html }` for draft HTML before committing, or `{ html }` for standalone HTML.
- **Test as another user or role (site owners only):** By default, `site_preview` renders as the logged-in user. Site owners can pass `asRoles` (e.g. `["member"]`, `["viewer"]`, `["editor"]`) and optional `asUser` (`{ uid, displayName, principalType }`) to verify Security Rules and viewer UI as a regular end user.
- **Automated health check (`site check`):** Run `npx @semistrict/flamingo site check --site site_...` (or `--all` across every site in your organization) to run `site_preview` and error-level `logs_read`, print `{ ok, checked, failures }`, and exit non-zero on runtime errors.

From the CLI, pass `--out preview.png` to save screenshots to disk: `npx @semistrict/flamingo site preview --site site_... --route / --out preview.png` (and `--device mobile`). After deploying, also open the live `siteUrl` (`npx @semistrict/flamingo open`) in a real signed-in browser, exercise the workflow end-to-end, and check console and network requests for errors.

Once people use the site, its console output and uncaught errors are recorded in the site's [log](/docs/logs) along with failed requests: check `logs_read` (or `npx @semistrict/flamingo logs -f`) when something breaks for a viewer.

#### Give the site its preview image

The Console's home page shows an image of every site. The best one is a screenshot you took and looked at, so submit one after you deploy, and again after a deploy that changes how the site looks:

```sh
npx @semistrict/flamingo dev preview --out preview.png
npx @semistrict/flamingo site set-preview preview.png
```

- **It comes first.** The submitted image is shown until the site or the organization's theme changes. Then a server with a browser renders one of its own, as a plain member, until you submit another. A server without a browser keeps showing the last one, and a site nobody submitted an image for has none.
- **Everyone who can open the site sees it.** It must show no private data. `dev preview` uses the project's local sample data. For a page that is only worth seeing with real data, use `site preview --as-roles '["member"]' --out preview.png`.
- **The image** is a PNG of at most 2 MiB, at least 320x200. The Console shows its top in 16:10, so a desktop screenshot (1280 pixels wide) fits. Any browser tool can take it.
- **Who can submit it:** the site's owners, with the `site:manage` scope. Over MCP or HTTP it is `site_manage({ action: "set_preview", siteId, contentBase64 })`.

### 5. Connect to the Site's Database Inside the App

In a page written in React, `useSite()` and `useLive()` from `flamingo/react` do this: see [Sites in React](react.md#data).

In a plain HTML page, import the client SDK from Flamingo itself and call `createSiteClient()`: no IDs, tokens, or configuration.

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { db, site } = await createSiteClient(); // site.db === db

site.viewer; // { uid, name, principalType } — signed-in member of this organization

// Managed reactive live query: multiplexed over 1 WebSocket, hydrated from the shell's
// scoped IndexedDB cache on reload, with 0ms optimistic updates and auto-reconnect.
const openTasks = db.collection("tasks").live({
  where: { status: { $eq: "open" } },
  orderBy: [{ field: "createdAt", dir: "desc" }],
  limit: 50, // default 50, max 1000. Check state.truncated if more matches exist
});

openTasks.subscribe(({ records, status, truncated, hasPending }) => render(records, status, truncated, hasPending));

// Reflects immediately in openTasks at 0ms and rolls back automatically on error
await db.collection("tasks").create({ title: "Review PR", status: "open" });
```

`db` (also accessible as `site.db`) is a regular `FlamingoClient` (queries, writes, batches, `live()` / `liveTree()`, assets) scoped to this site's database. Organization-level calls (`db.org.*`) and `db.admin.*` are not available to pages. LiveQuery subscriptions accept an integer `limit` in `1..1000` (default `50`). When `state.truncated` is true, narrow `where` or paginate with `collection.query({ limit: 100, cursor: page.nextCursor })`. Paginated queries accept `1..100` records per page (default `25`).

### 6. Choose How to Write the Page

- **React, without a build** (`pages/index.tsx`) is the way for anything people interact with, and for documents with source code or diagrams. Hooks for live data and components in your organization's theme come with it. See [Sites in React](react.md).
- **Plain HTML** (`site/index.html`) is enough for a static page. Use the CSS classes [below](#8-css-classes-for-plain-html).
- **A build of your own** (Vite, Svelte and so on), for other npm packages. Set `site.build` and `site.dir` (such as `"dist"`) in `flamingo.jsonc`, and use `flamingo dev --upstream http://localhost:5173` during development. A site in React gets there with [`flamingo eject`](react.md#growing-out-of-it).

### 7. Use Google Fonts

Flamingo serves Google Fonts from its own origin under `/fonts/`. Take the embed link Google Fonts gives you and replace `https://fonts.googleapis.com` with `/fonts` (the `preconnect` links are not needed):

```html
<link rel="stylesheet" href="/fonts/css2?family=Inter:wght@400;700&family=JetBrains+Mono&display=swap" />
<style>
  body { font-family: "Inter", sans-serif; }
</style>
```

The stylesheet's font files load from `/fonts/s/...` automatically. Viewers' browsers never contact Google.

### 8. CSS Classes for Plain HTML

Pages written in [React](react.md#components) use components instead, and have this stylesheet already.
A plain HTML page links it:

```html
<link rel="stylesheet" href="/__flamingo/ui.css" />
```

The classes read the theme's `:root` variables and leave outer page wrappers transparent, so an organization's theme shines through:

- **Layout & surfaces:** `.fl-page`, `.fl-stack` (`.fl-stack-xs`, `.fl-stack-sm`, `.fl-stack-lg`), `.fl-row` (`.fl-row-sm`, `.fl-row-between`, `.fl-row-nowrap`), `.fl-grid`, `.fl-card` (`.fl-card-header`, `.fl-card-body`, `.fl-card-footer`, `.fl-card-title`, `.fl-card-description`), `.fl-kpi` (`.fl-kpi-label`, `.fl-kpi-value`, `.fl-kpi-delta`), `.fl-empty`, `.fl-page-header` (`.fl-page-title`, `.fl-page-description`, `.fl-page-action`).
- **Controls:** `.fl-btn` (`.fl-btn-primary`, `.fl-btn-secondary`, `.fl-btn-ghost`, `.fl-btn-destructive`, `.fl-btn-sm`, `.fl-btn-lg`, `.fl-btn-icon`), `.fl-input` (`.fl-input-sm`), `.fl-textarea`, `.fl-label`, `.fl-field` (`.fl-field-hint`, `.fl-field-error`).
- **Display:** `.fl-muted` for secondary text, `.fl-alert` (`.fl-alert-success`, `.fl-alert-warning`, `.fl-alert-info`, `.fl-alert-destructive`), `.fl-badge` (`.fl-badge-primary`, `.fl-badge-success`, `.fl-badge-warning`, `.fl-badge-info`, `.fl-badge-destructive`), `.fl-table` (inside `.fl-table-wrap`), `.fl-divider`, `.fl-kbd`, `.fl-skeleton`.

### 9. Consistent Styling & Organization Themes

Every hosted HTML page automatically receives a `<style id="flamingo-theme">` block at the top of `<head>` with `:root` CSS variables and a minimal zero-specificity (`:where(...)`) base sheet (`html` background, text color, `font-family`, `font-size: 14px`, transparent `body`, monospace `code`/`pre`, and focus ring):

- **Default across orgs:** If an organization has not customized its theme, Flamingo injects its native styling (matching the Flamingo Console).
- **Custom per org (admin-only):** Organization admins can customize appearance (`dark`, `light`, or `system`), `:root` colors, fonts (including Google Fonts loaded via `/fonts/css2`), `--radius`, optional `customCss`, and Markdown `guidelines` in **Settings → Appearance** (`/console/settings/appearance`), via `org_manage({ action: "set_theme", theme })` (`theme: null` resets to Flamingo default), or from a local directory (`theme.jsonc`, `theme.css`, `guidelines.md`) via `npx @semistrict/flamingo org theme push <dir>` / `npx @semistrict/flamingo org theme pull <dir>`. The shell top bar and overlays inherit the org's theme tokens too.
- **Page styling & layout recommendations (for agents & apps):**
  - **Transparent page background:** Leave `html`, `body`, and outer page wrappers with no background color (transparent) and avoid wrapping the whole page in an outer card or border. The injected base sheet and any org `customCss` already provide the canvas, text color, and typography — keeping outer elements transparent lets custom org backgrounds (gradients, patterns, textures, and dark/light modes) shine through cleanly.
  - **Use `:root` theme variables instead of fixed colors:** `--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--warning`, `--success`, `--info`, `--code-background` (each with a matching `-foreground`), `--border`, `--input`, `--ring`, `--accent-surface`, `--warning-surface`, `--destructive-surface`, `--success-surface`, `--info-surface`, `--chart-1` to `--chart-6`, `--radius`, `--font-sans`, `--font-mono`. Call `org_inspect({ section: "theme" })` before building a UI to inspect the org's active theme, appearance, and `guidelines`.
  - **Style inner surfaces consistently:** When an inner card, panel, or callout genuinely needs its own background, use semantic surface tokens (`var(--card)` / `var(--card-foreground)`, `var(--muted)`, `var(--popover)`), `1px solid var(--border)`, `16px` padding, and `var(--radius)` corners.
  - **Fluid widths & content-driven height:** Use fluid responsive widths that work from desktop (`1280px`) down to mobile (`390px`) without horizontal overflow. Give charts and diagrams explicit fixed pixel heights and let content set the document height — avoid `vh` units or `height: 100%` on `html` or `body`, which can clip scrolled containers or distort `site_preview` full-page captures and mobile scrolling.
- **Per-site opt-out:** Set `"site": { "theme": "none" }` in `flamingo.jsonc` to skip theme injection for a fully bespoke app, or `"theme": "flamingo"` to pin a site to native Flamingo defaults.

### 10. Call Outside APIs

Pages call outside APIs (GitHub, Slack, Google, your own services) with `site.fetch()` (or `site.apis.open(name).fetch()`). A site owner declares each API in `apis/<id>.jsonc` (or `flamingo.jsonc`) and deploys via Git; credentials stay in SQLite `_secrets` or the org's Connections Hub, which pages never see. See [Outside APIs for Sites](page-apis.md).

```ts
const res = await site.fetch("https://api.github.com/user/repos");
```

### 11. URL State, Routing & Browser Back/Forward History

Hosted pages share real browser Back/Forward history managed by the Flamingo shell — without leaving the sandbox or breaking relative assets:

- **Standard Web APIs work out of the box:** `history.pushState()`, `history.replaceState()`, `history.back()`, `history.forward()`, `history.go()`, `history.state`, `popstate`, `hashchange`, and root-relative links (`<a href="/about">`, `<a href="/tasks/42?tab=details">`) resolve strictly inside your site (never leaking `/sandbox/<token>`, clamping `history.go()` to the current site's history entries, and throwing `SecurityError` for URLs outside your site).
- **Avoid direct `location.href` / `location.assign()` / `location.replace()` assignments:** Direct `window.location` mutations cannot be uniformly intercepted across all browsers inside an opaque-origin sandbox (and do not sync cleanly with shell-owned history in Safari/Firefox). Always navigate between routes using `<a href="/...">`, `history.pushState()` / `history.replaceState()`, or `site.navigate(to, { replace, state, reload })` instead.
- **First-class `site` navigation API:** Use `site.location` (`path`, `search`, `hash`, `params`, `href`, `state`), `site.navigate(to, { replace, state, reload })`, `site.back()`, `site.forward()`, `site.go(delta)`, and `site.onNavigate(listener)` for clean site-relative routing across all browsers (including Safari and Firefox):

```ts
import { createSiteClient } from "/__flamingo/client.js";

const { site } = await createSiteClient();

function renderRoute(loc = site.location) {
  const filter = loc.params.get("filter") ?? "all";
  // Render view for loc.path, filter, loc.hash, loc.state ...
}

site.onNavigate(renderRoute);
renderRoute();

// Push SPA URL state with real Back/Forward + reload persistence (set site.spa: true in flamingo.jsonc)
site.navigate("/tasks/42?filter=open#notes", { state: { from: "list" } });
// Or replace the current entry without adding a history step
site.navigate("?filter=closed", { replace: true });
```

## Site Manifest (`site` in `flamingo.jsonc`) Reference

| Field | Type | Description |
| :--- | :--- | :--- |
| `dir` | `string` | Directory of the page's files (default `"site"`). With `build`, the directory it writes to. |
| `build` | `string` | Command of a build of your own, which generates `site.dir`. `deploy` runs it and stores the result as a [build](#builds); `dev` runs it too, without `--upstream`. A site in [React](react.md) needs none. |
| `spa` | `boolean` | When `true`, serves `/index.html` for addresses that no file answers. An app in React always answers those itself. |
| `hideChrome` | `boolean` | Set `true` to hide the Flamingo top bar (site link, live presence, comments) above HTML pages. |
| `comments` | `boolean` | Set `false` to disable built-in Comments on HTML pages (enabled by default whenever `hideChrome` is not `true`). |
| `presence` | `boolean` | Set `false` to disable built-in live collaboration overlays (cursors, follow mode, cursor chat, reactions, live selection) on HTML pages (enabled by default whenever `hideChrome` is not `true`). |
| `theme` | `"inherit" \| "flamingo" \| "none"` | Theme injection mode (default `"inherit"` uses the org's theme or native Flamingo styling; `"none"` disables theme injection). |
| `cacheControl` | `string` | Set `no-store` to have browsers keep none of the site's files. With anything else, and by default, they check for a newer page on every visit and keep its scripts, styles and images until you deploy again. Caching is always `private`. |
| `ignore` | `string[]` | Files in `dir` that are not served: a name, a path within `dir`, or `*.ext`. Dotfiles and `node_modules` are never served. |

## Built-In Live Collaboration (Multiplayer Presence)

Every hosted page with Flamingo chrome enabled automatically includes zero-code multiplayer collaboration powered by ephemeral WebSocket presence rooms (zero SQLite writes, zero cursor/scroll history stored):

- **Live multiplayer cursors:** When two or more colleagues are on the same route, each viewer sees smooth, interpolated colored pointers with name badges, click ripples, and automatic idle fade-out.
- **Follow / Spotlight mode:** Open the presence bar and click **Follow** next to any teammate to mirror their route navigation and viewport scrolling (with a colored viewport frame and **Following** pill). Manual scrolling, clicking, or pressing `Escape` exits Follow mode immediately.
- **Cursor chat & quick reactions:** Press `/` (outside text inputs) or click **Cursor chat** in the presence popover to type a live speech bubble attached to your cursor (`Enter` pins it briefly, `Escape` closes). Press `E` or click **React** to send ephemeral emoji bursts (`👍`, `🔥`, `🎉`, `❤️`, `👀`, `👏`).
- **Live selection & active focus highlights:** Text selections and focused non-password elements are highlighted in each teammate's color so colleagues can see what others are reading or editing.
- **Agent participation with verified attribution:** Both interactive coding agents (passing `agentName` on `createClient()` or `X-Flamingo-Agent-Name` / `op: "auth"`) and headless runtime agents can join `flamingo:shell` or custom `db.presence()` rooms. Flamingo stamps server-verified `agent` and `controlledBy` metadata directly from `AuthContext` (never spoofable by clients): participating agents render with distinct rounded-square avatars, `AGENT` badges on cursors/highlights/reactions, explicit `Controlled by <Name>` (or `Autonomous agent`) labels in the presence popover and Follow banners, and never collapse into their controller's own browser tabs.
- **Controls & opt-out:** Viewers can toggle **Live cursors** on/off anytime from the presence popover (persisted per browser). Site authors can opt out by setting `"site": { "presence": false }` (or `"hideChrome": true`) in `flamingo.jsonc`, or build custom multiplayer rooms with `db.presence("my-room")`.

## Built-In Comments (`flamingo:comments`)

Hosted pages come with **native built-in Comments** rendered directly inside the trusted Flamingo shell (zero setup, zero third-party bundles):

- **Rich page anchors:** Viewers can highlight any text on a page to drop a text-anchored comment, hover diagrams/charts/images to drop a visual pin, or post general page comments — with one-level replies, emoji reactions, `@mentions`, and live updates.
- **Mutual distrust:** Comment data lives in the reserved `flamingo:comments` collection (`flamingo:comments/{threadId}`, `.../replies/{replyId}`, `.../reactions/{uid}`) governed by Flamingo's built-in Security Rules:
  - Hosted page scripts (`createSiteClient()`) cannot write to `flamingo:comments` (or any `flamingo:*` collection).
  - Only the trusted Flamingo Shell Comments surface (`request.auth.token.flamingo.surface == "comments"`) OR a named MCP/CLI agent (`actor_agent.named == true`) may write.
  - Org members can read threads; authors and site owners can edit/delete their comments; any authorized writer can resolve/reopen threads and toggle their own per-user reaction (`reactions/{uid}`).
- **Agent & CLI interoperability (`comments_manage`):** Use the first-class `comments_manage` MCP tool (or `npx @semistrict/flamingo comments <list|get|post|reply|resolve|reopen|delete>`) to list open/resolved threads (filter by `route`, `status`, `@mention`, or `mine` for the threads you started or replied to; leave out `siteId`, or pass `--all-sites`, for every site you can open), inspect a thread with replies and aggregated reactions, post new threads or replies, resolve/reopen, or delete threads and replies in one call — `author` and `resolvedBy` are stamped automatically by Flamingo. Pass `--agent "Your Name"` / `FLAMINGO_AGENT_NAME` / `X-Flamingo-Agent-Name` when writing as a named agent, or use `records_watch` (`collection: "flamingo:comments"`, `recursive: true`) to long-poll for new mentions in real time.
- **Opt-out:** Set `"site": { "comments": false }` (or `"hideChrome": true`) in `flamingo.jsonc` to disable the built-in Comments UI.

## Side Panels: Pages Inside Another App

An app can show a hosted site next to its own content, for example as a side panel of a conversation with an agent. The page is the same page, at the same address with `?flamingo_embed=1`: no Flamingo top bar or comments, a transparent background, and the app's light or dark look. Everything on this page still applies, and a page written for a panel also works opened on its own.

What changes for the page is that somebody is around it, and an agent may be working with whoever looks at it:

```html
<script type="module">
  import { createSiteClient } from "/__flamingo/client.js";
  const { db, site } = await createSiteClient();
  const items = db.collection("items");

  // 1. State lives in the database: every viewer, and the agent, sees the same thing live.
  items.live({ orderBy: [{ field: "createdAt", dir: "asc" }] }).subscribe(({ records }) => render(records));

  // 2. Tools the app's agent can call (WebMCP).
  document.modelContext.registerTool({
    name: "add_item",
    description: "Add an item to the checklist",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async ({ text }) => (await items.create({ text })).id,
  });

  // 3. A prompt for the agent, which the person sends (or not) with a click in the app.
  askButton.hidden = !site.host.embedded;
  askButton.onclick = () => site.host.suggestPrompt("Finish the checklist", { label: "Finish it" });
</script>
```

- **`site.host`** is the app around the page. `embedded` says whether there is one; `context` is `{ threadId, title }` (`null` outside an app); `appearance` is `"dark"` or `"light"` (`null` outside); `onChange(listener)` reports changes and returns a function that stops it; `suggestPrompt(text, { label })` offers up to 8,000 characters of text and returns whether it was passed on. A suggestion is never sent by itself, so call it from a click. Outside an app all of it is there and does nothing.
- **`context` comes from the app, not from Flamingo.** Use it to label things. Never decide what someone may do by it: `site.viewer` and Security Rules do that.
- **Tools** follow WebMCP: `document.modelContext.registerTool({ name, description, inputSchema, annotations, execute })` (also on `navigator.modelContext`). It returns `{ unregister() }` and takes `{ signal }` to go with an `AbortSignal`. Up to 64 tools; arguments and results are JSON of at most 1 MiB. What `execute` returns is the result, and what it throws is the error the agent reads. A call that takes over a minute fails. Tools act as the person looking at the page, under Security Rules. Set `annotations: { readOnlyHint: true }` on tools that change nothing.
- **Prefer data to tools.** An agent with access to the site can already read and write its records over MCP, whether or not anyone has the page open. Register a tool for what only the open page can do, or to spare the agent from learning your schema.
- **Who may use it:** with the default Security Rules, colleagues see the panel and only the site's editors and owners change it, so show others a page they can read, without inputs that fail. To take input from several people, allow it in `flamingo.rules`; each record's `createdBy` / `updatedBy`, stamped by Flamingo, says whose it is.
- **Panels are narrow:** often 320 to 480 px. Lay out in one column, let the page scroll, and don't use `position: fixed` bars. Leave the background unset, and take colors from the theme's CSS variables, which carry the app's values here.
- **Changes appear by themselves:** an open panel reloads, where it was, shortly after a new version goes live. Keep what must survive that in the database or in the URL.

**No sign-in:** the app tells Flamingo who is looking, so a panel never asks anyone to sign in to Flamingo. That works for apps the Flamingo deployment trusts, and for organizations that come from those apps; a page of any other organization shows that the viewer has no access. The app never holds a key to the page, and the browser's own Flamingo session is not used. When someone signs out of the app or leaves the organization there, their panels close within about 20 minutes. Because these viewers have no Flamingo sign-in, a page in a panel can't have them connect accounts to [outside APIs](page-apis.md) or enter secrets (`site.apis.connect()` rejects with `FORBIDDEN_SCOPE`); stored bindings and APIs with the organization's own credential work.

**Building an app that shows pages:** the messages between the app and the frame are defined in `packages/protocol/src/embed.ts` in Flamingo's source, which has no dependencies and can be copied; how the app vouches for its users is under "Trusted Issuers" in `docs/auth-and-sessions.md` there. Give the frame `allow="clipboard-write; fullscreen"` and the same `color-scheme` as the app's current look (otherwise browsers paint an opaque background behind it), and if it has a `sandbox` attribute, include `allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms`.

## Browser Details

- **Address bar & history:** client-side routing (`history.pushState`/`replaceState`, `site.navigate`, hash changes, root-relative `<a href="/...">`) and the page title are backed by real shell-owned browser history, so Back/Forward, reloads, and deep links work (set `"spa": true` under `"site"` in `flamingo.jsonc`).
- **Allowed in pages:** inline and module scripts, `eval`, WebAssembly, forms with JavaScript submit handlers, `alert`/`confirm`, and links between the site's own pages.
- **Leaving the page:** pages cannot open windows, navigate the browser tab, or start downloads, since any of those could carry data elsewhere. Call `site.open(url)` (or click `http://` / `https://` links to other sites) to show a Flamingo prompt with the full URL, opening in a new tab only when the viewer clicks **Open**. Non-HTTP schemes such as `mailto:` and `tel:` are not opened by the shell prompt and remain blocked by the sandbox. Save files with `site.download(data, filename)`.
- **Not available in pages:** network requests (use the database, `site.fetch()` for outside APIs, and `site.readFile(url)` for the bytes of the site's own files and of assets), cookies, `localStorage`/`IndexedDB`/service workers (store per-user state in the database instead), and embedding other sites in frames.
- **Framing:** only Flamingo frames a page at its normal address. Other apps show it [as a side panel](#side-panels-pages-inside-another-app).
- **Who the page acts as:** everything a page reads, writes or calls is checked against the viewer's current membership, so removing someone from the organization or site ends their access to its data immediately, and they can no longer open the site. A page they had open may still load the files (HTML, scripts, images) of the version they saw, so keep what must stay private in the database, not in the site's files.
- **Security headers:** the shell and the page are each served with a strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, and a no-leak `Referrer-Policy`.
