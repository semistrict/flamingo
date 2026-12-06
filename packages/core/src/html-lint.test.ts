import { describe, expect, it } from "vitest";
import { isHtmlPage, lintPageHtml } from "./html-lint.ts";

describe("lintPageHtml", () => {
  it("accepts valid HTML5 pages including inline scripts, styles, SVG self-closing tags, and Flamingo proxies", () => {
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Demo</title>
  <link rel="stylesheet" href="/fonts/css2?family=Inter:wght@400;600" />
  <link rel="stylesheet" href="./styles.css" />
  <style>
    .x > .y { color: red; }
  </style>
</head>
<body>
  <main>
    <p>Paragraph 1
    <p>Paragraph 2</p>
    <svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /><circle cx="12" cy="12" r="4" /></svg>
  </main>
  <script type="module" src="./app.js"></script>
  <script type="module">
    import { createSiteClient } from "/__flamingo/client.js";
    const ok = 1 < 2 && "</div>" !== "";
    console.log(ok, createSiteClient);
  </script>
</body>
</html>`;
    const res = lintPageHtml(html);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("rejects unclosed tags, mismatched closing tags, unclosed scripts, duplicate attributes, and unclosed comments", () => {
    expect(lintPageHtml("")).toMatchObject({ valid: false, errors: [{ rule: "html.empty-document" }] });
    expect(lintPageHtml("<div><span></div>")).toMatchObject({
      valid: false,
      errors: expect.arrayContaining([expect.objectContaining({ rule: "html.mismatched-closing-tag" })]),
    });
    expect(lintPageHtml("<div><p>hi")).toMatchObject({
      valid: false,
      errors: expect.arrayContaining([expect.objectContaining({ rule: "html.unclosed-element" })]),
    });
    expect(lintPageHtml("<script>const x = 1;")).toMatchObject({
      valid: false,
      errors: [{ rule: "html.unclosed-raw-tag" }],
    });
    expect(lintPageHtml('<div class="a" class="b"></div>')).toMatchObject({
      valid: false,
      errors: [{ rule: "html.duplicate-attribute" }],
    });
    expect(lintPageHtml("<!-- oops")).toMatchObject({
      valid: false,
      errors: [{ rule: "html.unclosed-comment" }],
    });
    expect(lintPageHtml('<a href="https://example.com>link</a>')).toMatchObject({
      valid: false,
      errors: expect.arrayContaining([expect.objectContaining({ rule: "html.unclosed-attribute-quote" })]),
    });
  });

  it("catches Flamingo sandbox CSP violations and broken root-relative asset paths", () => {
    const externalScript = lintPageHtml('<!doctype html><script src="https://cdn.example.com/lib.js"></script>');
    expect(externalScript.valid).toBe(false);
    expect(externalScript.errors[0]?.rule).toBe("html.external-script-blocked");

    const externalCss = lintPageHtml('<!doctype html><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />');
    expect(externalCss.valid).toBe(false);
    expect(externalCss.errors[0]?.rule).toBe("html.external-stylesheet-blocked");

    const badRootJs = lintPageHtml('<!doctype html><script type="module" src="/app.js"></script>');
    expect(badRootJs.valid).toBe(false);
    expect(badRootJs.errors[0]?.rule).toBe("html.sandbox-root-relative-asset");

    const goodFlamingoJs = lintPageHtml('<!doctype html><script type="module" src="/npm/marked@12/+esm"></script>');
    expect(goodFlamingoJs.valid).toBe(true);
  });

  it("identifies HTML pages accurately", () => {
    expect(isHtmlPage({ contentType: "text/html; charset=utf-8" })).toBe(true);
    expect(isHtmlPage({ route: "/index.html" })).toBe(true);
    expect(isHtmlPage({ contentType: "application/javascript" })).toBe(false);
    expect(isHtmlPage({ contentType: "image/png" })).toBe(false);
  });
});
