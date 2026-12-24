/**
 * Renews the browser session from the page, so that no page load waits for the sign-in provider:
 * the server shows a page to whoever holds unexpired claims, and `GET /auth/session` then renews
 * them if they are due (and ends the session if the provider does).
 */

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

let lastRefresh = -Infinity;
let running: Promise<void> = Promise.resolve();

function refreshIfDue(): void {
  if (document.visibilityState !== "visible" || Date.now() - lastRefresh < REFRESH_INTERVAL_MS) return;
  lastRefresh = Date.now();
  // `keepalive`: refresh tokens are single use, so the new cookie must arrive even when the page is
  // left meanwhile. Losing it would end the session at the next refresh.
  running = fetch("/auth/session", { cache: "no-store", keepalive: true }).then(
    () => undefined,
    () => undefined,
  );
}

/** Renew the session now if it is due, and whenever the page is looked at again. Returns how to stop. */
export function keepSessionFresh(): () => void {
  refreshIfDue();
  document.addEventListener("visibilitychange", refreshIfDue);
  return () => document.removeEventListener("visibilitychange", refreshIfDue);
}

/**
 * Settles once no refresh is under way. Await it before changing the session (signing out, switching
 * organization): a refresh that answers later would put the old session's cookie back.
 */
export function sessionRefreshSettled(): Promise<void> {
  return running;
}
