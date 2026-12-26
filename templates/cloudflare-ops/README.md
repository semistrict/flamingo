# Cloudflare Ops Dashboard

A self-contained Flamingo app that inspects your Cloudflare accounts, DNS zones, Workers, D1 databases, R2 buckets, and 24-hour Analytics GraphQL metrics — with **zero API tokens in browser pages**.

## 1-Minute Setup

1. **Create the project and deploy it:**

   ```sh
   npx @semistrict/flamingo init my-cloudflare-ops --template cloudflare-ops
   cd my-cloudflare-ops
   git add -A && git commit -m 'First version'
   npx @semistrict/flamingo deploy --create --seed
   ```

   `npx @semistrict/flamingo dev --seed` shows the page locally with its sample snapshot. Syncing needs the deployed site: the local emulator does not run stored bindings.

2. **Connect Cloudflare in-place:**
   - Open the live site and click **Connect Cloudflare** to open Flamingo's access modal (`site.apis.open("cloudflare").requestAccess({ reason: "..." })`).
   - Connect a Cloudflare API Token (`cfat_…`) or Cloudflare OAuth registration named `cloudflare` and approve this site's grant (with automation enabled for the `CLOUDFLARE` server binding).

3. **Click Sync from Cloudflare (or call `CLOUDFLARE` from an agent):**
   - Cached `cf_*` snapshot collections update across every open browser tab via Flamingo LiveQuery.
   - Site owners and org admins can trigger fresh syncs from the UI or via `code_execute`:

   ```ts
   export default async function (env) {
     const status = await env.CLOUDFLARE.status();
     const accounts = await env.CLOUDFLARE.summary();
     return { status, accounts };
   }
   ```

## Architecture

- **`flamingo.jsonc`**: Declares the `cloudflare` API (`api.cloudflare.com`), indexed collections, hosted site, `CLOUDFLARE` binding, and Day-1 seed snapshot.
- **`flamingo.rules`**: Organization members may invoke `CLOUDFLARE`. The cached `cf_*` snapshots need no rule: members read them, and the site's editors and owners write them. Only owners and organization admins can trigger live syncs.
- **`bindings/CLOUDFLARE.ts`**: Server-side binding calling `https://api.cloudflare.com` via native `fetch()` (`X-Flamingo-Api: cloudflare`) and caching normalized snapshots in `cf_accounts`, `cf_zones`, `cf_workers`, `cf_d1`, `cf_r2`, `cf_telemetry`, and `cf_meta`.
- **`pages/`**: The dashboard, a React app on `flamingo/react` that Flamingo compiles when you deploy. `sections.jsx` says which collection each tab lists and what is in its columns, and `use-cloudflare.js` connects and syncs.
