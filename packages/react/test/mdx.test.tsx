import { render, screen } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { documentPage, useMDXComponents } from "../src/mdx/index.ts";
import { slugOf } from "../src/mdx/plain-text.ts";

vi.mock("../src/rich/draw-diagram.ts", () => ({ drawDiagram: async (_id: string, source: string) => ({ svg: `<svg><text>${source}</text></svg>`, width: 100 }) }));

const components = useMDXComponents();
/** An element as a compiled document makes it: with the line breaks of the Markdown between its parts. */
const el = (name: string, props: object, ...children: ReactNode[]) => createElement(components[name] ?? name, props, ...children);

afterEach(() => vi.restoreAllMocks());

describe("a document's", () => {
  it("headings have addresses, as on GitHub", () => {
    render(el("h2", {}, "Rolling ", createElement("em", { key: "a" }, "it"), " back?"));
    expect(screen.getByRole("heading", { level: 2 }).id).toBe("rolling-it-back");
    expect([slugOf("Größe & Zahl"), slugOf("a_b-c 2.0")]).toEqual(["größe--zahl", "a_b-c-20"]);
  });

  it("headings keep an id of their own", () => {
    render(el("h2", { id: "footnote-label" }, "Footnotes"));
    expect(screen.getByRole("heading").id).toBe("footnote-label");
  });

  it("tables have nothing between their parts, which React would complain of", () => {
    const complaints = vi.spyOn(console, "error").mockImplementation(() => {});
    render(el("table", {}, "\n", el("tbody", {}, "\n", el("tr", {}, "\n", el("td", {}, "One"), "\n"), "\n"), "\n"));
    expect(screen.getByRole("cell").textContent).toBe("One");
    expect(complaints).not.toHaveBeenCalled();
  });

  it("fenced blocks are code in its language, and mermaid's are drawn", async () => {
    const { container } = render(
      <>
        {el("pre", {}, el("code", { className: "language-ts" }, "const a = 1;\n"))}
        {el("pre", {}, el("code", { className: "language-mermaid" }, "flowchart LR\n  a --> b\n"))}
      </>,
    );
    expect(container.querySelector(".fl-code pre")?.textContent).toBe("const a = 1;");
    await vi.waitFor(() => expect(container.querySelector(".fl-diagram-drawing svg")?.textContent).toContain("a --> b"));
  });
});

it("a page that is a document has the page's margins around its text", () => {
  const Page = documentPage(() => <p>Text</p>);
  render(<Page />);
  expect(screen.getByRole("main").textContent).toBe("Text");
});
