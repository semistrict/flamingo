import { cleanup, render, waitFor } from "@testing-library/react";
import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { Markdown, type MarkdownProps } from "../src/index.ts";
import { MARKDOWN_ATTACKS } from "./support/markdown-attacks.ts";

async function show(text: string, props: Omit<MarkdownProps, "children"> = {}) {
  cleanup();
  const { container } = render(<Markdown {...props}>{text}</Markdown>);
  await waitFor(() => expect(container.querySelector(".fl-prose-plain")).toBeNull());
  return container.firstElementChild!;
}

const TAGS = /^(H[1-6]|P|DIV|SPAN|BR|HR|BLOCKQUOTE|PRE|CODE|KBD|UL|OL|LI|TABLE|T(HEAD|BODY|FOOT|R|H|D)|DETAILS|SUMMARY|STRONG|EM|B|I|DEL|S|U|A|IMG|INPUT|BUTTON|FIGURE|SVG|PATH|RECT|SUB|SUP)$/i;
const ATTRIBUTES = /^(href|src|alt|title|align|width|height|colspan|rowspan|start|open|loading|type|checked|disabled|readonly|aria-\w+|class|style)$/;
const ADDRESSES = ["http:", "https:", "mailto:"];

/** Whatever in the result is not known to be harmless. */
function dangers(element: Element): string[] {
  // What a <Code> has around its text is the library's own.
  const others = [...element.querySelectorAll("*")].filter((node) => !node.closest(".fl-code"));
  return others.flatMap((node) => [
    ...(TAGS.test(node.tagName) ? [] : [node.tagName]),
    ...[...node.attributes]
      .filter(({ name, value }) => {
        if (name === "href" || name === "src") return !ADDRESSES.includes(new URL(value, "https://site.test/").protocol);
        if (name === "class") return !/^fl-prose-(task|table)$/.test(value);
        if (name === "style") return !/^text-align: \w+;?$/.test(value);
        return !ATTRIBUTES.test(name);
      })
      .map(({ name, value }) => `${name}=${value}`),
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

  it.each(MARKDOWN_ATTACKS)("is safe with %j", async (text) => {
    const element = await show(text);
    expect(dangers(element)).toEqual([]);
    expect(element.querySelector("img")).toBeNull();
  });

  it("shows the HTML that gives text its form", async () => {
    const element = await show('a <b onclick="x()">b</b> &amp; c &copy; <!-- d -->\n\n<p align="center">Press <kbd>K</kbd><br>H<sub>2</sub>O</p>\n\n<table><tr><td colspan="2" align="right">1</td></tr></table>\n\n<img src="/logo.png" width="120" alt="Logo">');
    expect(element.querySelector("p")!.textContent).toBe("a b & c © ");
    expect(element.querySelector('p[align="center"] kbd')!.textContent).toBe("K");
    expect(element.querySelector("sub")).not.toBeNull();
    expect(element.querySelector(".fl-prose-table td")!.getAttribute("colspan")).toBe("2");
    expect((element.querySelector("td") as HTMLElement).style.textAlign).toBe("right");
    expect(element.querySelector("img")!.getAttribute("width")).toBe("120");
    expect((await show("`<b>&amp;</b>`")).querySelector("code")!.textContent).toBe("<b>&amp;</b>");
  });

  it("shows what is in elements it does not know, and nothing of drawings", async () => {
    expect((await show('<center>In <blink>the</blink> middle</center><svg><text>drawn</text></svg>')).textContent).toBe("In the middle");
  });

  it("shows tags that would take the rest of the text with them as text", async () => {
    const element = await show("Use a <script> tag, a <textarea> or a <title>, *never* both.\n\nNext.");
    expect(element.querySelectorAll("p")).toHaveLength(2);
    expect(element.textContent).toContain("Use a <script> tag, a <textarea> or a <title>, never both.");
  });

  it("closes what was left open, also around Markdown", async () => {
    const folded = await show("<details>\n<summary>More <b>here</summary>\n\nSome *text*\n\n- one\n\n</details>\n\nAfter");
    expect(folded.querySelector("details > summary")!.textContent).toBe("More here");
    expect(folded.querySelector("details em")).not.toBeNull();
    expect(folded.querySelector("details ul > li")).not.toBeNull();
    expect(folded.lastElementChild!.closest("details")).toBeNull();
    const open = await show("<div align=center>\n\n# Title\n\n<b>loud *both</b> soft*\n\n</p></section>\n\nEnd");
    expect(open.querySelector("div h1")!.textContent).toBe("Title");
    expect(open.textContent).toContain("loud both soft");
    expect(open.textContent).toContain("End");
  });

  it("uses the page's own components for HTML, too", async () => {
    const components: MarkdownProps["components"] = { a: ({ href, children }) => <a href={`https://host.test/${href}`}>{children}</a>, code: ({ lang, children }) => <output>{`${lang}:${children}`}</output> };
    const element = await show('<a href="docs/a.md">Docs</a>\n\n<pre><code class="language-js">a &lt; b</code></pre>', { components });
    expect(element.querySelector("a")!.getAttribute("href")).toBe("https://host.test/docs/a.md");
    expect(element.querySelector("output")!.textContent).toBe("js:a < b");
  });

  it("shows a badge as one link", async () => {
    const element = await show("[![build](https://ci.test/badge.svg)](https://ci.test/runs)");
    expect(element.querySelectorAll("a")).toHaveLength(1);
    expect(element.querySelector("a")!.textContent).toBe("build");
    expect(element.querySelector("a")!.getAttribute("href")).toBe("https://ci.test/runs");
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
    expect((await show("\\@ada", { inline })).querySelector("mark")).toBeNull();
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
