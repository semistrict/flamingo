import { cleanup, render, waitFor } from "@testing-library/react";
import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { Markdown, type MarkdownProps } from "../src/index.ts";

async function show(text: string, props: Omit<MarkdownProps, "children"> = {}) {
  cleanup();
  const { container } = render(<Markdown {...props}>{text}</Markdown>);
  await waitFor(() => expect(container.querySelector(".fl-prose-plain")).toBeNull());
  return container.firstElementChild!;
}

/** Everything in the result that could run code or load something. */
function dangers(element: Element): string[] {
  const all = [...element.querySelectorAll("*")];
  return all.flatMap((node) => [
    ...(["SCRIPT", "IFRAME", "OBJECT", "STYLE", "FORM", "BASE", "META", "LINK"].includes(node.tagName.toUpperCase()) ? [node.tagName] : []),
    ...[...node.attributes].filter(({ name, value }) => /^on/i.test(name) || (/^(href|src|action)$/i.test(name) && !/^(https?:|mailto:|tel:|\/|#|data:image\/png)/i.test(value))).map(({ name, value }) => `${name}=${value}`),
  ]);
}

describe("Markdown", () => {
  it("shows the usual elements", async () => {
    const element = await show("# Hi\n\nA **b** _c_ `d` ~~e~~ [f](/g)\n\n1. x\n2. y\n\n- [x] done\n\n> q\n\n| a | b |\n|:-:|---|\n| 1 | 2 |\n\n---\n");
    for (const selector of ["h1", "p strong", "em", "p code", "del", 'a[href="/g"]', "ol li + li", "li input:checked", "blockquote p", "table td + td", "hr"]) {
      expect(element.querySelector(selector), selector).not.toBeNull();
    }
    expect((element.querySelector("th") as HTMLElement).style.textAlign).toBe("center");
  });

  it.each([
    "<script>alert(1)</script>",
    "text <script>alert(1)</script> text",
    '<img src=x onerror="alert(1)">',
    '<a href="javascript:alert(1)">x</a>',
    '<iframe src="https://evil.test"></iframe>',
    "<svg><script>alert(1)</script></svg>",
    '<div onclick="alert(1)" style="position:fixed">x</div>',
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](javascript&colon;alert(1))",
    "[x](&#106;avascript:alert(1))",
    "[x](<java\tscript:alert(1)>)",
    "[x](\u0001javascript:alert(1))",
    "[x](vbscript:msgbox(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](file:///etc/passwd)",
    "[x][r]\n\n[r]: javascript:alert(1)",
    "<javascript:alert(1)>",
    "![x](javascript:alert(1))",
    "![x](https://evil.test/pixel.png)",
    "![x](data:text/html,<script>alert(1)</script>)",
    '[x](https://ok.test "\\" onclick=alert(1) \\"")',
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "```html\n<script>alert(1)</script>\n```",
    "&<script>;",
  ])("is safe with %j", async (text) => {
    const element = await show(text);
    expect(dangers(element)).toEqual([]);
    expect(element.querySelector("img")).toBeNull();
  });

  it("shows HTML as the text it is", async () => {
    expect((await show('a <b onclick="x()">b</b> &amp; c &copy; <!-- d -->')).textContent).toBe('a <b onclick="x()">b</b> & c © <!-- d -->');
    expect((await show("`&amp;`")).textContent).toBe("&amp;");
  });

  it("makes links of images from elsewhere, and shows the site's own", async () => {
    const element = await show("![chart](https://cdn.test/a.png) ![logo](/logo.png)");
    expect(element.querySelector("a")!.getAttribute("href")).toBe("https://cdn.test/a.png");
    expect(element.querySelector("a")!.textContent).toBe("chart");
    expect(element.querySelector("img")!.getAttribute("src")).toBe("/logo.png");
  });

  it("replaces what matches an inline rule, but not in code or links", async () => {
    const inline = [
      { match: /@(\w+)/, render: (match: RegExpExecArray) => <mark>{match[1]}</mark> },
      { match: /#(\w+)/, render: (match: RegExpExecArray) => <kbd>{match[1]}</kbd> },
    ];
    const element = await show("@ada and **@bob** in #general, `@code`, [@link](/x)", { inline });
    expect([...element.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["ada", "bob"]);
    expect(element.querySelector("kbd")!.textContent).toBe("general");
    expect(element.textContent).toBe("ada and bob in general, @code, @link");
  });

  it("gives fenced blocks to the page's own component, without starting it again on each render", async () => {
    const mounted = vi.fn();
    const Chart = ({ text }: { text: string }) => {
      const { useEffect } = React;
      useEffect(() => void mounted(), []);
      return <output>{text}</output>;
    };
    const ui = (n: number) => <Markdown components={{ code: ({ lang, children }) => <Chart text={`${lang}:${children}:${n}`} /> }}>{"```chart x\n1,2\n```"}</Markdown>;
    const { container, rerender } = render(ui(1));
    await waitFor(() => expect(container.querySelector("output")!.textContent).toBe("chart:1,2:1"));
    rerender(ui(2));
    expect(container.querySelector("output")!.textContent).toBe("chart:1,2:2");
    expect(mounted).toHaveBeenCalledTimes(1);
  });

  it("keeps line breaks when asked to", async () => {
    expect((await show("a\nb")).querySelector("br")).toBeNull();
    expect((await show("a\nb", { breaks: true })).querySelector("br")).not.toBeNull();
  });
});
