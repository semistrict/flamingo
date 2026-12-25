import { SIGNED_OUT_HANDLE } from "./users.ts";

/**
 * The script the emulator adds to the shell around a page. The page itself has no network, so what
 * it is to hear of comes through the shell.
 */
export const SHELL_SCRIPT_URL = "/__flamingo/emulator-bar.js";

/** Where {@link RELOAD} hears that a file of the site has changed: a WebSocket. */
export const CHANGES_PATH = "/_emulator/changes";

export interface ShellScriptParts {
  userBar: boolean;
  /** Reload the page when a file of the site has changed. */
  reload: boolean;
}

export function renderShellScript({ userBar, reload }: ShellScriptParts): string {
  return [...(userBar ? [USER_BAR] : []), ...(reload ? [RELOAD] : [])].join("\n");
}

/**
 * The shell reloads whole, as `flamingo.jsonc` has settings for it too. It keeps the page's address
 * and history. The emulator says first of all what is there now, so nothing is missed while it restarts.
 */
const RELOAD = `(() => {
  let seen;
  const listen = () => {
    const changes = new WebSocket(location.origin.replace(/^http/, "ws") + "${CHANGES_PATH}");
    changes.addEventListener("message", ({ data }) => {
      if (seen !== undefined && seen !== data) location.reload();
      seen = data;
    });
    changes.addEventListener("close", () => setTimeout(listen, 1000));
  };
  listen();
})();
`;

/** Shows who the page is seen as, and switches between the emulated users. */
const USER_BAR = `(() => {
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
  // On a phone the bottom of a page has its most used controls, so the bar is below the page there, not over it.
  const beside = document.createElement("style");
  beside.textContent = "@media (max-width: 640px) { :root { --flamingo-footer-height: 44px; } #fl-emulator-bar { inset: auto 0 0 !important; } }";
  document.head.appendChild(beside);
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
        @media (max-width: 640px) {
          .pill { box-sizing: border-box; height: 44px; border-radius: 0; border-width: 1px 0 0; box-shadow: none; }
          select { flex: 1; min-width: 0; }
        }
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
