# Cloudflare Ops Dashboard

A self-contained Flamingo app that inspects your Cloudflare accounts, DNS zones, Workers, Observability telemetry, D1 databases, R2 buckets, and 24-hour Analytics GraphQL metrics — with **zero API tokens in browser pages**.

## 1-Minute Setup

1. **Create and sync the database project:**

   ```sh
   npx @semistrict/flamingo sync examples/cloudflare-ops --create
   ```

2. **Connect and scope your Cloudflare Account in-place:**
   - Open the live site and click **Connect Cloudflare** to open Flamingo's trusted Shell access modal (`site.apis.open("cloudflare").requestAccess(...)`).
   - Connect a least-privilege Account API Token (`cfat_…`) or Cloudflare OAuth registration named `cloudflare`, approve this database's least-privilege bundles (`accounts-zones-read`, `workers-read`, `workers-observability`, `d1-read`, `r2-read`, `analytics-graphql`), and pick the specific **Cloudflare Account** this dashboard is allowed to access.
   - Once connected, the scoped account badge appears in the header alongside a **Scope account / zone** button so operators can switch the approved account at any time without leaving the dashboard.

3. **Click Sync from Cloudflare:**
   - Every member of your organization can view cached snapshots in real time (powered by Flamingo LiveQuery), while database owners and org admins can trigger fresh syncs from the UI or via `code_execute`:

   ```ts
   export default async function (env) {
     return env.CLOUDFLARE.sync();
   }
   ```

## Architecture

- **`flamingo.jsonc`**: Declares the least-privilege `cloudflare` API request (`accounts-zones-read`, `workers-read`, `workers-observability`, `d1-read`, `r2-read`, `analytics-graphql`), indexed collections, hosted site, and `CLOUDFLARE` binding.
- **`flamingo.rules`**: Organization members can read snapshots and invoke `CLOUDFLARE`; only database owners and organization admins can write or trigger live syncs.
- **`bindings/CLOUDFLARE.ts`**: Server-side stored binding calling `https://api.cloudflare.com` through Flamingo's connection proxy and caching normalized snapshots in `cf_accounts`, `cf_zones`, `cf_workers`, `cf_d1`, `cf_r2`, `cf_telemetry`, and `cf_meta`.
- **`pages/index.html` + `pages/app.js`**: Theme-inheriting dashboard built with Flamingo's built-in `/__flamingo/ui.css` + `/__flamingo/ui.js` kit (`<fl-select>`, `<fl-tabs>`, `.fl-card`, `.fl-kpi`, `.fl-table`, `flToast`) supporting Light and Dark modes automatically.
