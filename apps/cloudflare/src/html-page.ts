/**
 * A small, script-free Flamingo page (confirmations, one-time forms). Strict CSP: inline styles
 * only, forms may only post back to this origin, never framed.
 */
export function htmlPage(input: { title: string; status?: number; body: string }): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="icon" href="/favicon-192x192.png?v=2" sizes="192x192" type="image/png">
<link rel="icon" href="/favicon-32x32.png?v=2" sizes="32x32" type="image/png">
<link rel="icon" href="/favicon.ico?v=2" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<title>${input.title}</title>
<style>
*{box-sizing:border-box}
body{font:16px/1.5 system-ui,-apple-system,sans-serif;-webkit-text-size-adjust:100%;max-width:34rem;margin:min(12vh,4.5rem) auto;padding:0 max(1.25rem,env(safe-area-inset-left)) env(safe-area-inset-bottom) max(1.25rem,env(safe-area-inset-right));color:#1f2330}
h1{font-size:1.3rem;line-height:1.3}code{background:#f1f2f6;padding:.1em .35em;border-radius:4px;overflow-wrap:anywhere}a{color:#c8336a}
form{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin-top:1.5rem}input{flex:1 1 12rem;min-width:0;padding:.55rem .7rem;font:inherit;font-size:16px;border:1px solid #c8cbd6;border-radius:8px}
button{padding:.55rem 1rem;font:inherit;border:0;border-radius:8px;background:#e5487f;color:#fff;cursor:pointer}
button.secondary{background:transparent;color:inherit;box-shadow:inset 0 0 0 1px #c8cbd6}
.code{font:600 1.6rem/1.2 ui-monospace,monospace;letter-spacing:.08em}
@media (prefers-color-scheme: dark){body{background:#12131a;color:#e7e8ee}code{background:#23252f}a{color:#f07aa3}input{background:#1b1d26;color:inherit;border-color:#383b49}button.secondary{box-shadow:inset 0 0 0 1px #383b49}}
</style></head><body>${input.body}</body></html>`;
  return new Response(html, {
    status: input.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      // Not `no-referrer`: that makes the browser send `Origin: null` with the page's own form posts.
      "Referrer-Policy": "same-origin",
    },
  });
}
