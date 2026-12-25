import { MARKDOWN_ATTACKS } from "../../../packages/react/test/support/markdown-attacks.ts";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createSite } from "./support/flamingo.ts";
import { deploySiteFiles, signInToSite, siteUrl } from "./support/site.ts";

/**
 * `<Markdown>` with what others wrote, in Chromium, whose parser of HTML decides what an attack turns
 * into. What each of them must come out as is in `packages/react/test/markdown.test.tsx`.
 */
const APP_JSX = `import { Markdown } from "flamingo/react";

const ATTACKS = ${JSON.stringify(MARKDOWN_ATTACKS)};

export default function App() {
  return (
    <main>
      {ATTACKS.map((attack, index) => <section key={index}><Markdown>{attack}</Markdown></section>)}
      <footer><Markdown>{"<details open><summary>More</summary>\\n\\n**All** shown\\n\\n</details>"}</Markdown></footer>
    </main>
  );
}
`;

test("Markdown runs nothing and asks for nothing, whatever is in it", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Markdown safety");
  const siteId = await createSite(org, "notes");
  await deploySiteFiles(org, siteId, { "site/app.jsx": APP_JSX });

  const wrong: string[] = [];
  page.on("dialog", (dialog) => {
    wrong.push(`dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.on("pageerror", (error) => wrong.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") wrong.push(message.text());
  });
  page.on("request", (request) => {
    if (request.url().includes("evil.test")) wrong.push(`request: ${request.url()}`);
  });

  await signInToSite(page, org, siteId);
  await page.goto(siteUrl(org, siteId));
  const app = page.frameLocator("#flamingo-site");
  await expect(app.locator("footer details strong")).toHaveText("All");
  await expect(app.locator("section")).toHaveCount(MARKDOWN_ATTACKS.length);

  const dangers = await app.locator("main").evaluate((main) => {
    const found: string[] = [];
    for (const element of main.querySelectorAll("section *")) {
      // What a <Code> has around its text, such as the button that copies it, is the library's own.
      if (element.closest(".fl-code")) continue;
      const names = element.getAttributeNames();
      if (/^(script|style|link|meta|base|iframe|object|embed|form|input|button|textarea|select|svg|math|template|video|audio)$/i.test(element.localName)) found.push(element.outerHTML);
      if (names.some((name) => /^on|^(style|srcset|srcdoc|formaction|action|ping|id|name)$/i.test(name))) found.push(element.outerHTML);
      const href = element.getAttribute("href");
      if (href !== null && !/^(https?|mailto):$/.test(new URL(href, "https://site.test/").protocol)) found.push(element.outerHTML);
      if (/evil\.test/.test(element.getAttribute("src") ?? "")) found.push(element.outerHTML);
    }
    return found;
  });
  expect(dangers).toEqual([]);
  expect(wrong).toEqual([]);
});
