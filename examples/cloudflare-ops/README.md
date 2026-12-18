# Cloudflare Ops Dashboard

A self-contained Flamingo app that inspects your Cloudflare accounts, DNS zones, Workers, Observability telemetry, D1 databases, R2 buckets, and 24-hour Analytics GraphQL metrics — with **zero API tokens in browser pages**.

## 1-Minute Setup

1. **Create and sync the database project:**

   ```sh
   npx @semistrict/flamingo sync examples/cloudflare-ops --create
   ```

2. **Register your Cloudflare connection:**
   - Open **Settings → Connections** in the Flamingo Console and click **New connection → Cloudflare**.
   - Name it `cloudflare` and paste a least-privilege Account API Token (`cfat_…`) with read access for Accounts, Zones, Workers Scripts, Workers Observability, D1, R2, and Analytics (or configure Cloudflare OAuth 2.0).
   - Click **Test** to verify access against Cloudflare.

3. **Approve database access:**
   - Under **Database requests**, click **Review access** for `cloudflare-ops`.
   - Enable **Also allow agents, service callers and trusted server bindings to use this key** so the `CLOUDFLARE` stored binding can refresh snapshots on demand, then click **Approve access**.

4. **Open the live site and click Sync from Cloudflare:**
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
