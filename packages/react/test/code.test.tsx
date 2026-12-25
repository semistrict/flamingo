import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Code } from "../src/index.ts";
import { dedent, parseLineRanges } from "../src/rich/code-source.ts";
import { textOf } from "../src/rich/text-of.ts";

describe("Code", () => {
  it("shows the source at once, and colors it, escaped, when it can", async () => {
    const { container } = render(<Code file="a.ts" mark="2">{"\n  const a = '<b>';\n  a;\n"}</Code>);
    expect(container.querySelector("code")!.textContent).toBe("const a = '<b>';\na;");
    await waitFor(() => expect(container.querySelector(".hljs-keyword")!.textContent).toBe("const"));
    expect(container.querySelector("code")!.textContent).toBe("const a = '<b>';\na;");
    expect(container.querySelector("code b")).toBeNull();
    expect(container.querySelectorAll(".fl-code-mark")).toHaveLength(1);
  });

  it("colors Security Rules, and leaves a language it does not know plain", async () => {
    const { container } = render(<><Code lang="rules">{"match /tasks/{id} { allow read: if true; }"}</Code><Code lang="klingon">qapla</Code></>);
    await waitFor(() => expect(container.querySelector(".hljs-keyword")!.textContent).toBe("match"));
    expect(screen.getByText("qapla").innerHTML).toBe("qapla");
  });

  it("copies the source", async () => {
    const write = vi.fn(async () => {});
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText: write } as unknown as Clipboard);
    render(<Code>{"  a\n  b"}</Code>);
    screen.getByRole("button", { name: "Copy code" }).click();
    await screen.findByRole("button", { name: "Copied" });
    expect(write).toHaveBeenCalledWith("a\nb");
  });
});

it("reads line ranges and removes shared indentation", () => {
  expect(parseLineRanges("2,4-6, 5, x, 90", 6)).toEqual([2, 4, 5, 6]);
  expect(dedent("\n\n    a\n      b\n\n    c\n  \n")).toBe("a\n  b\n\nc");
});

it("takes text for its children, and says so otherwise", () => {
  expect(textOf("Code", ["a ", 1, null, false])).toBe("a 1");
  expect(() => textOf("Markdown", <b>x</b>)).toThrow("<Markdown> takes text, not elements");
});
