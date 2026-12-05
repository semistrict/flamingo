/**
 * A small, script-free Flamingo page (confirmations, one-time forms). Strict CSP: inline styles
 * only, forms may only post back to this origin, never framed.
 */
export function htmlPage(input: { title: string; status?: number; body: string }): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${input.title}</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;color:#1f2330}
h1{font-size:1.3rem}code{background:#f1f2f6;padding:.1em .35em;border-radius:4px}a{color:#c8336a}
form{display:flex;gap:.5rem;align-items:center;margin-top:1.5rem}input{flex:1;padding:.55rem .7rem;font:inherit;border:1px solid #c8cbd6;border-radius:8px}
button{padding:.55rem 1rem;font:inherit;border:0;border-radius:8px;background:#e5487f;color:#fff;cursor:pointer}
@media (prefers-color-scheme: dark){body{background:#12131a;color:#e7e8ee}code{background:#23252f}a{color:#f07aa3}input{background:#1b1d26;color:inherit;border-color:#383b49}}
</style></head><body>${input.body}</body></html>`;
  return new Response(html, {
    status: input.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      // Not `no-referrer`: that makes the browser send `Origin: null` with the page's own form posts.
      "Referrer-Policy": "same-origin",
    },
  });
}
