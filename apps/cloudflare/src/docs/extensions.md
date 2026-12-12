# Site Extensions (`ext:<id>`)

Flamingo's **Site Extension System** lets you mount interactive overlays, sidebars, popovers, and workflows onto any hosted site (`flamingo:pages`) — with **zero distinction between built-in extensions and user-built extensions**.

Every extension (including Flamingo's own `comments` and `approvals` extensions) is packaged as a deployable `.tar.gz` artifact, unpacked into R2 by content SHA-256, served in an **opaque-origin sandbox**, and wired to the database and page via **Cap'n Web** object capabilities.

## Mutual-Distrust Security Model

Hosted page code and extension code are **mutually distrustful**:

- **Opaque-origin sandboxes:** Both the hosted page (`/sandbox/<token>/...`) and every extension UI (`/sandbox-ext/<token>/...`) run under `sandbox allow-scripts allow-forms allow-modals` and `connect-src 'none'` (never `allow-same-origin`, zero cookies, zero direct network).
- **Database namespace isolation (`ext:<id>`):**
  - Page code (`SiteDatabaseCapability`) can **never** write to `ext:*` (or `flamingo:*`).
  - Extension code (`ExtensionDatabaseCapability`) can only write to its own `ext:<id>/*` namespace (plus optional read-only access to app collections if `db:read` is declared), and stamps `request.auth.token.flamingo.extension = "<id>"`.
- **Strict extension Security Rules (`rules.flg`):** Every top-level `match` block in an extension's `rules.flg` is verified at install time to start with `/ext:<id>/...`. Extension rules evaluate strictly (`bypassOwners: false`) so org-wide policies hold even for database owners.
- **Unforgeable `{ "$actor": "caller" }` stamping:** Any record write containing `{ "$actor": "caller" }` is resolved server-side into `{ id, name, handle, type, isOwner, agentName?, agentHandle? }` before Security Rules run.
- **Zero-auth Page Bridge:** The shell injects `/__flamingo/page-bridge.js` into hosted pages whenever an installed extension declares `page:*` permissions, mediating text selection actions, diagram hover pins, non-destructive CSS Custom Highlight API highlights, markers, and smooth `scrollTo` over Cap'n Web `MessagePort` — without ever giving the extension direct DOM access to the page or giving the page any extension capability.

## Artifact Layout (`.tar.gz`)

```text
my-extension/
  manifest.json        # Extension ID, surfaces, permissions, rulesFile, agentGuideFile
  rules.flg            # Optional Security Rules scoped strictly to /ext:<id>/...
  agent-guide.md       # Optional markdown instructions returned to MCP/CLI agents
  dist/
    sidebar.html       # Entry HTML for sidebar surface
    sidebar.js         # Extension bundle (imports /__flamingo/extension-sdk.js or @flamingo/extension-sdk)
    popover.html       # Optional floating popover entry
```

### `manifest.json`

```json
{
  "id": "approvals",
  "name": "Approvals",
  "version": "1.0.0",
  "description": "Live per-page sign-offs and change requests.",
  "surfaces": {
    "topbar": { "label": "Approvals", "icon": "check", "badge": true },
    "sidebar": { "entry": "sidebar.html", "width": 340, "pushOnDesktop": true, "eager": true }
  },
  "permissions": ["db:namespace", "viewer:identity", "page:scroll"],
  "rulesFile": "rules.flg",
  "agentGuideFile": "agent-guide.md"
}
```

Available permissions:
- `db:namespace` — read/write/subscribe inside `ext:<id>/*`
- `db:read` — read-only queries/subscriptions on regular app collections
- `viewer:identity` — read viewer `uid`, `name`, `handle`, `isOwner`
- `actors:read` — list database agents for `@mention` autocomplete
- `presence:read` — observe active site viewers
- `page:selection` — register actions on the unified text selection toolbar
- `page:visual-pin` — register actions on the diagram/visual hover bar and place pins
- `page:highlights` — render CSS Custom Highlight API ranges on the page
- `page:markers` — render anchored floating markers on diagrams/visuals
- `page:scroll` — smooth-scroll to anchors and listen to route changes

## Extension SDK (Cap'n Web)

Import `connectExtensionHost` from `/__flamingo/extension-sdk.js` (zero-build) or `@flamingo/extension-sdk` (bundled):

```ts
import { connectExtensionHost } from "/__flamingo/extension-sdk.js";

const ext = await connectExtensionHost();
const info = await ext.info();          // { extensionId, namespace, viewer, ... }
const db = ext.database();              // Attenuated ExtensionDatabaseRpcApi (ext:<id>)
const ui = ext.ui();                    // setBadge, openSidebar, openPopover
const page = ext.page();                // selection/visual actions, highlights, markers, scrollTo
const cache = ext.cache();              // Scoped IndexedDB cache isolated per (org, db, viewer, ext:<id>)

await ext.subscribe(
  { op: "subscribe", subId: "main", collection: info.namespace, recursive: true, includeInitial: true },
  (frame) => { /* snapshot & live events */ },
);
```

Extension HTML automatically receives the organization's `:root` theme CSS variables (`--background`, `--foreground`, `--card`, `--popover`, `--primary`, `--border`, `--input`, `--ring`, `--radius`, `--font-sans`) and live dark/light appearance updates.

## Authoring, Packing & Installing

```sh
# 1. Scaffold a runnable zero-build extension
npx @semistrict/flamingo extensions init ./my-ext --id my-ext --name "My Ext"

# 2. Push directly to a database (with live reload on save)
npx @semistrict/flamingo extensions push ./my-ext --db <databaseId> --watch

# 3. Or install org-wide across every database in the organization (org admin)
npx @semistrict/flamingo extensions push ./my-ext --org-wide

# 4. Pack a release tarball for GitHub Releases / sharing
npx @semistrict/flamingo extensions pack ./my-ext --out my-ext-v1.0.0.tar.gz
```

Install from a GitHub Release URL or featured slug via MCP (`extensions_manage({ action: "install" })`), `flamingo.jsonc` (`"extensions": ["comments"]`), the Database Inspector's **Extensions** dialog, or **Org Settings → Extensions**.
