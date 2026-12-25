import { describe, expect, it } from "vitest";
import { renderAppDocument } from "../src/sites/pages/app-document.ts";
import { loadFromSiteRoot } from "../src/sites/pages/nested-route.ts";

const runtime = { imports: { react: "/__flamingo/react/react-1.js" }, preload: ["/__flamingo/react/react-1.js"] };
const render = (app: { entry?: string; modules?: string[]; styles?: string[]; title?: string }) =>
  renderAppDocument({
    descriptor: { entry: app.entry ?? "app.jsx", modules: app.modules ?? ["app.jsx"], styles: app.styles ?? [] },
    runtime,
    base: "/sandbox/token",
    title: app.title ?? "Tasks",
    uiCss: "/__flamingo/ui.css?v=1",
  });

describe("the HTML of an app's page", () => {
  it("has the import map before any module, and Flamingo's styles before the app's", () => {
    const html = render({ modules: ["app.jsx", "parts/row.tsx"], styles: ["b.css", "a.css"] });
    const places = ["importmap", '"modulepreload" href="/__flamingo/react/react-1.js"', "/token/app.jsx", "/token/parts/row.tsx", "/__flamingo/ui.css?v=1", "/token/b.css", "/token/a.css", 'type="module"'].map(
      (text) => html.indexOf(text),
    );
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  });

  it("lets no name of a project's end the place it is in", () => {
    const evil = `x"'></script><script>alert(1)</script><!--.jsx`;
    const html = render({ entry: evil, modules: [evil], styles: [evil.replace(".jsx", ".css")], title: `</title><script>alert(1)</script>` });
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<!--");
    expect(html.match(/<script/g)).toHaveLength(2);
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(html).toContain("<title>&lt;/title&gt;");
  });

  it("names a file by the URL a browser gives it when another module imports it", () => {
    const html = render({ modules: ["app.jsx", "my parts/100%/é?#.tsx"] });
    expect(html).toContain('href="/sandbox/token/my%20parts/100%25/%C3%A9%3F%23.tsx"');
  });
});

describe("index.html for a nested route", () => {
  const load = (html: string) => loadFromSiteRoot(html, "/sandbox/t");

  it("loads files from the site's root", () => {
    expect(load(`<script type="module" src="./assets/a.js"></script>`)).toBe(`<script type="module" src="/sandbox/t/./assets/a.js"></script>`);
    expect(load(`<LINK rel=stylesheet HREF=a.css>`)).toBe(`<LINK rel=stylesheet HREF=/sandbox/t/a.css>`);
    expect(load(`<video poster='p.png' src="v.mp4">`)).toBe(`<video poster='/sandbox/t/p.png' src="/sandbox/t/v.mp4">`);
  });

  it.each([
    `<script src="/a.js"></script><script src="https://x.example/a.js"></script><img src="data:,">`,
    `<a href="next">Next</a><form action="go"></form><base href="./">`,
    `<!-- <img src="a.png"> -->`,
    `<script>const html = '<img src="a.png">';</script>`,
    `<use href="#icon"></use><img alt="src=a.png">`,
  ])("leaves %s alone", (html) => {
    expect(load(html)).toBe(html);
  });
});
