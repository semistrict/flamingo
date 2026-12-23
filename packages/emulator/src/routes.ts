import { FlamingoError, ProjectDevUserSpecSchema } from "@flamingo/protocol";
import { SIGNED_OUT_HANDLE, type EmulatedUserStore, type EmulatedUserSummary } from "./users.ts";

/**
 * Emulator-only HTTP routes (`/_emulator/*`, `/__flamingo/emulator-bar.js`, and `/` dashboard).
 * Mounted exclusively via `env.EMULATOR.handleRequest` inside `@flamingo/emulator`.
 */

export const EMULATOR_BAR_SCRIPT_URL = "/__flamingo/emulator-bar.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeReturnTo(raw: string | null, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  return trimmed;
}

export interface EmulatorRouteDeps {
  users: EmulatedUserStore;
  getOrigin: () => string;
  getPort: () => number;
  getDataDir: () => string;
  getUpstream: () => string | undefined;
}

export function sitePathFor(orgId: string, siteId: string): string {
  return `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(siteId)}/`;
}

export function subdomainSiteUrlFor(handle: string, port: number, orgId: string, siteId: string): string {
  return `http://${handle}.localhost:${port}${sitePathFor(orgId, siteId)}`;
}

function decorateUser(
  user: EmulatedUserSummary,
  deps: EmulatorRouteDeps,
  defaultOrgId: string,
  defaultDbId: string,
) {
  const sitePath = sitePathFor(defaultOrgId, defaultDbId);
  return {
    ...user,
    switchUrl: `${deps.getOrigin()}/_emulator/switch?user=${encodeURIComponent(user.handle)}&return_to=${encodeURIComponent(sitePath)}`,
    subdomainSiteUrl: subdomainSiteUrlFor(user.handle, deps.getPort(), defaultOrgId, defaultDbId),
  };
}

function renderEmulatorBarScript(): string {
  return `(() => {
  if (document.getElementById("fl-emulator-bar")) return;
  const cfgEl = document.getElementById("flamingo-shell-config");
  if (!cfgEl) return;

  const host = document.createElement("div");
  host.id = "fl-emulator-bar";
  host.style.cssText = [
    "position:fixed",
    "right:12px",
    "bottom:12px",
    "z-index:2147483640",
    "font-family:system-ui,-apple-system,Segoe UI,sans-serif",
    "font-size:12px",
    "line-height:1.3",
  ].join(";");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });

  const render = (status) => {
    const active = status.activeUser;
    const users = status.users || [];
    const viaSubdomain = status.activeVia === "subdomain";
    const roles = active ? [...(active.orgRoles || []), ...(active.siteRoles || []).map((r) => "site:" + r)].join(", ") : "signed out";
    const returnTo = encodeURIComponent(location.pathname + location.search + location.hash);

    shadow.innerHTML = \`
      <style>
        .pill {
          display: flex; align-items: center; gap: 8px;
          padding: 6px 10px; border-radius: 999px;
          background: rgba(15, 19, 27, 0.92); color: #f4f6fb;
          border: 1px solid rgba(255, 255, 255, 0.16);
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
          backdrop-filter: blur(8px);
        }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #f855a2; flex: 0 0 auto; }
        .badge {
          font-size: 10px; font-weight: 600; letter-spacing: 0.03em; text-transform: uppercase;
          padding: 2px 6px; border-radius: 999px; background: rgba(248, 85, 162, 0.2); color: #fda4d0;
        }
        .roles { color: #a8b3cf; font-size: 11px; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        select {
          background: rgba(255,255,255,0.08); color: inherit; border: 1px solid rgba(255,255,255,0.18);
          border-radius: 6px; padding: 3px 6px; font-size: 12px; cursor: pointer;
        }
        select option { background: #141925; color: #f4f6fb; }
        a.dash {
          color: #a8b3cf; text-decoration: none; padding: 2px 5px; border-radius: 4px;
        }
        a.dash:hover { color: #fff; background: rgba(255,255,255,0.1); }
      </style>
      <div class="pill" title="Flamingo Local Emulator">
        <span class="dot"></span>
        <span class="badge"></span>
        <select id="fl-emu-user" aria-label="Switch emulated user"></select>
        <span class="roles"></span>
        <a class="dash" href="/_emulator/" target="_blank" rel="noopener" title="Open Emulator Dashboard">Users ↗</a>
      </div>
    \`;

    const badgeEl = shadow.querySelector(".badge");
    if (badgeEl) badgeEl.textContent = status.upstream ? "Local HMR" : "Local";

    const sel = shadow.getElementById("fl-emu-user");
    if (sel) {
      for (const u of users) {
        const opt = document.createElement("option");
        opt.value = String(u.handle ?? "");
        opt.selected = Boolean(active && active.handle === u.handle);
        opt.textContent = String(u.name ?? "") + " (@" + String(u.handle ?? "") + ")";
        sel.appendChild(opt);
      }
      const signedOutOpt = document.createElement("option");
      signedOutOpt.value = "${SIGNED_OUT_HANDLE}";
      signedOutOpt.selected = !active;
      signedOutOpt.textContent = "Signed out (anonymous)";
      sel.appendChild(signedOutOpt);
    }

    const rolesEl = shadow.querySelector(".roles");
    if (rolesEl) rolesEl.textContent = roles;

    sel?.addEventListener("change", () => {
      const next = sel.value;
      if (viaSubdomain && next !== "${SIGNED_OUT_HANDLE}") {
        const target = users.find((u) => u.handle === next);
        if (target?.subdomainSiteUrl) {
          location.href = target.subdomainSiteUrl;
          return;
        }
      }
      location.href = "/_emulator/switch?user=" + encodeURIComponent(next) + "&return_to=" + returnTo;
    });
  };

  fetch("/_emulator/status", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => { if (data) render(data); })
    .catch(() => {});
})();
`;
}

function renderDashboardHtml(deps: EmulatorRouteDeps, request: Request): string {
  const defaultOrg = deps.users.defaultOrg;
  const defaultSiteId = deps.users.defaultSiteId;
  const sitePath = sitePathFor(defaultOrg.orgId, defaultSiteId);
  const { user: activeUser, via } = deps.users.resolveRequestUser(request);
  const upstream = deps.getUpstream();
  const users = deps.users
    .listUsers()
    .map((u) => decorateUser(deps.users.summarize(u), deps, defaultOrg.orgId, defaultSiteId));

  const rows = users
    .map((u) => {
      const isActive = activeUser?.handle === u.handle;
      const orgBadge = u.orgKey === "main" ? u.orgRoles.join(", ") : `${u.orgKey}: ${u.orgRoles.join(", ")}`;
      const siteBadge = u.siteRoles.length > 0 ? u.siteRoles.join(", ") : "none";
      return `<tr>
        <td><strong>${escapeHtml(u.name)}</strong> <code>@${escapeHtml(u.handle)}</code>${isActive ? ' <span class="tag active">active</span>' : ""}</td>
        <td><code>${escapeHtml(orgBadge)}</code></td>
        <td><code>${escapeHtml(siteBadge)}</code></td>
        <td class="actions">
          <a class="btn primary" href="${escapeHtml(u.switchUrl)}">Switch here</a>
          <a class="btn" href="${escapeHtml(u.subdomainSiteUrl)}" target="_blank" rel="noopener">Isolated tab ↗</a>
        </td>
      </tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Flamingo Local Emulator</title>
<style>
  :root { color-scheme: dark light; }
  body {
    margin: 0; padding: 32px 24px;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #0b0e14; color: #eef2f9;
  }
  @media (prefers-color-scheme: light) {
    body { background: #f7f9fc; color: #121722; }
    .card { background: #ffffff !important; border-color: #dde3ee !important; }
    .btn { background: #f0f3f8 !important; color: #121722 !important; border-color: #d0d7e2 !important; }
    .muted { color: #566173 !important; }
    code { background: #eef2f7 !important; }
  }
  .wrap { max-width: 900px; margin: 0 auto; display: grid; gap: 20px; }
  h1 { margin: 0; font-size: 22px; display: flex; align-items: center; gap: 10px; }
  .pill { font-size: 11px; padding: 3px 8px; border-radius: 999px; background: rgba(248,85,162,0.18); color: #f855a2; font-weight: 600; }
  .card { background: #121722; border: 1px solid #242c3d; border-radius: 12px; padding: 20px; }
  .muted { color: #96a2b8; font-size: 13px; }
  code { background: rgba(255,255,255,0.08); padding: 2px 6px; border-radius: 5px; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid rgba(127,127,127,0.18); }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #8c98ae; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .btn {
    display: inline-block; padding: 5px 10px; border-radius: 7px; font-size: 12px; font-weight: 500;
    text-decoration: none; background: #1d2434; color: #eef2f9; border: 1px solid #2f3a52; cursor: pointer;
  }
  .btn.primary { background: #d42281; border-color: #d42281; color: #fff; }
  .tag.active { font-size: 11px; padding: 2px 6px; border-radius: 999px; background: rgba(34,197,94,0.18); color: #4ade80; }
  .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-top: 12px; }
  .kv { font-size: 12px; }
  .kv span { display: block; color: #8c98ae; margin-bottom: 2px; }
</style>
</head>
<body>
  <div class="wrap">
    <div>
      <h1>Flamingo Local Emulator <span class="pill">${upstream ? "HMR Proxy" : "Compiled Mode"}</span></h1>
      <p class="muted">Running the real Flamingo Worker, SQLite Durable Objects, Security Rules, LiveQuery, and sandbox shell locally.</p>
    </div>
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div>
          <strong>Hosted Site</strong>
          <div class="muted">Active browser persona: <code>${escapeHtml(activeUser ? `@${activeUser.handle} (${via})` : "signed out")}</code></div>
        </div>
        <a class="btn primary" href="${escapeHtml(sitePath)}">Open Site →</a>
      </div>
      <div class="meta">
        <div class="kv"><span>Organization</span><code>${escapeHtml(defaultOrg.orgId)}</code></div>
        <div class="kv"><span>Site</span><code>${escapeHtml(defaultSiteId)}</code></div>
        <div class="kv"><span>Data Directory</span><code>${escapeHtml(deps.getDataDir())}</code></div>
        ${upstream ? `<div class="kv"><span>Upstream HMR Server</span><code>${escapeHtml(upstream)}</code></div>` : ""}
      </div>
    </div>
    <div class="card">
      <strong>Emulated Users &amp; Permissions</strong>
      <p class="muted">Use <strong>Switch here</strong> to change the session cookie in this tab, or <strong>Isolated tab</strong> to open side-by-side users with separate cookies, IndexedDB caches, and LiveQuery sockets via <code>&lt;handle&gt;.localhost</code>.</p>
      <table>
        <thead>
          <tr><th>User</th><th>Org Roles</th><th>Site Roles</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}

export async function handleEmulatorRequest(
  request: Request,
  url: URL,
  deps: EmulatorRouteDeps,
): Promise<Response | null> {
  if (url.pathname === EMULATOR_BAR_SCRIPT_URL && (request.method === "GET" || request.method === "HEAD")) {
    return new Response(request.method === "HEAD" ? null : renderEmulatorBarScript(), {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if ((url.pathname === "/" || url.pathname === "/_emulator" || url.pathname === "/_emulator/") && request.method === "GET") {
    return new Response(renderDashboardHtml(deps, request), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (url.pathname === "/_emulator/status" && request.method === "GET") {
    const defaultOrg = deps.users.defaultOrg;
    const defaultSiteId = deps.users.defaultSiteId;
    const resolved = deps.users.resolveRequestUser(request);
    const users = deps.users
      .listUsers()
      .map((u) => decorateUser(deps.users.summarize(u), deps, defaultOrg.orgId, defaultSiteId));
    return Response.json(
      {
        emulator: true,
        url: deps.getOrigin(),
        orgId: defaultOrg.orgId,
        siteId: defaultSiteId,
        siteUrl: `${deps.getOrigin()}${sitePathFor(defaultOrg.orgId, defaultSiteId)}`,
        dataDir: deps.getDataDir(),
        upstream: deps.getUpstream() ?? null,
        activeVia: resolved.via,
        activeUser: resolved.user
          ? decorateUser(deps.users.summarize(resolved.user), deps, defaultOrg.orgId, defaultSiteId)
          : null,
        users,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (url.pathname === "/_emulator/switch" && (request.method === "GET" || request.method === "POST")) {
    const defaultOrg = deps.users.defaultOrg;
    const defaultSiteId = deps.users.defaultSiteId;
    const fallback = sitePathFor(defaultOrg.orgId, defaultSiteId);
    const handle = (url.searchParams.get("user") ?? "").trim().toLowerCase();
    const returnTo = safeReturnTo(url.searchParams.get("return_to"), fallback);

    if (handle !== SIGNED_OUT_HANDLE && !deps.users.getUser(handle)) {
      throw new FlamingoError("NOT_FOUND", `Emulated user '${handle}' does not exist.`, {
        hint: `Available users: ${deps.users.listUsers().map((u) => u.handle).join(", ")}.`,
      });
    }

    const headers = new Headers({
      "Cache-Control": "no-store",
      "Set-Cookie": deps.users.makeSetCookieHeader(handle),
      Location: returnTo,
    });
    if (request.method === "POST" && !url.searchParams.has("return_to")) {
      headers.delete("Location");
      return Response.json({ switchedTo: handle === SIGNED_OUT_HANDLE ? null : handle }, { headers });
    }
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/_emulator/users" && request.method === "GET") {
    const defaultOrg = deps.users.defaultOrg;
    const defaultSiteId = deps.users.defaultSiteId;
    const users = deps.users
      .listUsers()
      .map((u) => decorateUser(deps.users.summarize(u), deps, defaultOrg.orgId, defaultSiteId));
    return Response.json({ users }, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/_emulator/users" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const parsed = ProjectDevUserSpecSchema.safeParse(body);
    if (!parsed.success) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid emulated user payload: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")}`,
      );
    }
    const created = await deps.users.upsertUser(parsed.data);
    const defaultOrg = deps.users.defaultOrg;
    const defaultSiteId = deps.users.defaultSiteId;
    return Response.json(
      { user: decorateUser(deps.users.summarize(created), deps, defaultOrg.orgId, defaultSiteId) },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  }

  const userMatch = /^\/_emulator\/users\/([^/]+)$/.exec(url.pathname);
  if (userMatch && request.method === "PATCH") {
    const handle = decodeURIComponent(userMatch[1]!);
    const body = (await request.json().catch(() => null)) as {
      name?: string;
      email?: string;
      orgRoles?: string[];
      siteRoles?: string[];
    } | null;
    if (!body || typeof body !== "object") {
      throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
    }
    const updated = await deps.users.updateUserRoles(handle, body);
    const defaultOrg = deps.users.defaultOrg;
    const defaultSiteId = deps.users.defaultSiteId;
    return Response.json(
      { user: decorateUser(deps.users.summarize(updated), deps, defaultOrg.orgId, defaultSiteId) },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (userMatch && request.method === "DELETE") {
    const handle = decodeURIComponent(userMatch[1]!);
    const result = await deps.users.deleteUser(handle);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  return null;
}
