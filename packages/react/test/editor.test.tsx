import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense, use, useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Field, FieldDescription, FieldLabel } from "../src/index.ts";
import { Editor } from "../src/editor/index.ts";
import { canEdit, fromMarkdown } from "../src/editor/from-markdown.ts";
import { toMarkdown } from "../src/editor/to-markdown.ts";

const written = (markdown: string) => toMarkdown(fromMarkdown(markdown));

describe("Markdown, read and written by the editor", () => {
  it.each([
    ["headings and marks", "# One\n\n## Two\n\nText **bold** *it* ~~no~~ `code` [link](https://a.example \"T\")."],
    ["lists", "- a\n- b\n  - c\n\n1. one\n2. two"],
    ["a list that begins elsewhere", "9. nine\n10. ten"],
    ["tasks", "- [ ] to do\n- [x] done\n  - [ ] part"],
    ["a task to be written", "- [x] done\n- [ ]"],
    ["a quote", "> a\n>\n> b\n>\n> - c"],
    ["code", "```ts\nconst a = `x`;\n\n  b\n```"],
    ["code with a fence in it", "````md\n```\nx\n```\n````"],
    ["code in a list", "1. one\n\n   text\n\n   ```sh\n   ls\n   ```\n2. two"],
    ["a table", "| A | B |\n| :-- | --: |\n| 1 | 2 \\| 3 |\n| **x** | `y` |\n| a<br>b |  |"],
    ["images", '![Alt](/a.png "T") and ![](b%20c\\(1\\).png)'],
    ["line breaks", "one\\\ntwo"],
    ["a line across", "a\n\n---\n\nb"],
    ["code in a link, and a bold one", "[`code`](https://a.example) [**b**](https://a.example)"],
    ["characters that mean something", "1\\. no list, a \\* star, snake_case, \\<b, a \\< b, \\[x\\], \\&lt; AT&T, 5 > 4"],
    ["the beginning of a line", "\\# no heading\n\n\\- no list\n\n1\\) neither\n\n\\> no quote"],
    ["an address", "See <https://a.example/x_y_z>."],
  ])("%s stay as they are", (_what, markdown) => {
    expect(written(markdown)).toBe(markdown);
    expect(canEdit(markdown)).toBe(true);
  });

  it.each([
    ["other marks for the same", "* a\n* b\n\n__bold__ and _it_", "- a\n- b\n\n**bold** and *it*"],
    ["two spaces for a new line", "one  \ntwo", "one\\\ntwo"],
    ["lines of a paragraph", "one\ntwo", "one two"],
    ["an address by reference", "[a][1]\n\n[1]: https://a.example", "[a](https://a.example)"],
  ])("%s are written in one way", (_what, markdown, expected) => {
    expect(written(markdown)).toBe(expected);
  });

  it.each([
    ["HTML", "Press <kbd>K</kbd>"],
    ["details", "<details><summary>More</summary>\n\nHidden\n\n</details>"],
    ["a comment", "a\n\n<!-- a note -->"],
    ["an alignment", '<p align="center">a</p>'],
    ["tasks among other items", "- [ ] a\n- b"],
    ["an image with its bytes", "![a](data:image/png;base64,AAAA)"],
  ])("%s cannot be edited as it looks", (_what, markdown) => {
    expect(canEdit(markdown)).toBe(false);
  });
});

describe("Editor", () => {
  function Form({ initial, onSave }: { initial: string; onSave?(value: string): void }) {
    const [text, setText] = useState(initial);
    return (
      <form>
        <Field>
          <FieldLabel>Notes</FieldLabel>
          <FieldDescription>For everyone</FieldDescription>
          <Editor
            name="notes"
            value={text}
            onChange={(value) => {
              setText(value);
              onSave?.(value);
            }}
          />
        </Field>
        <button type="button" onClick={() => setText("From **elsewhere**")}>
          Replace
        </button>
      </form>
    );
  }
  const field = () => screen.getByRole("textbox", { name: "Notes" });

  it("shows Markdown as it looks, with the label, hint and name of its field", () => {
    const { container } = render(<Form initial={"## Plan\n\n- [x] Paint"} />);
    expect(screen.getByRole("heading", { name: "Plan", level: 2 })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Paint" }).checked).toBe(true);
    expect(document.getElementById(field().getAttribute("aria-describedby")!)?.textContent).toBe("For everyone");
    expect(new FormData(container.querySelector("form")!).get("notes")).toBe("## Plan\n\n- [x] Paint");
  });

  it("formats with its buttons and tells the Markdown", async () => {
    const onSave = vi.fn();
    render(<Form initial="Plan" onSave={onSave} />);
    await userEvent.click(screen.getByRole("button", { name: "Heading 1" }));
    expect(onSave).toHaveBeenLastCalledWith("# Plan");
    expect(screen.getByRole("button", { name: "Heading 1" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onSave).toHaveBeenLastCalledWith("Plan");
    expect(screen.getAllByRole("button", { name: /^(Bold|Link|Edit as Markdown)$/ }).filter((button) => button.tabIndex === 0).length).toBeLessThan(2);
  });

  it("shows another value, without telling it back", async () => {
    const onSave = vi.fn();
    render(<Form initial="Here" onSave={onSave} />);
    await userEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(field().querySelector("strong")?.textContent).toBe("elsewhere");
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([["layout", useLayoutEffect], ["passive", useEffect]])("can be written in when the page renders again at once: in a %s effect", async (_when, useSomeEffect) => {
    function Page() {
      const [hint, setHint] = useState("");
      useSomeEffect(() => setHint("Loaded"), []);
      return <Editor aria-label="Notes" value="Here" onChange={() => {}} placeholder={hint} />;
    }
    render(<Page />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(field().getAttribute("contenteditable")).toBe("true");
    expect(screen.getByRole("button", { name: "Bold" }).getAttribute("aria-disabled")).not.toBe("true");
  });

  it("keeps what is written while an app is still telling back what was written before", async () => {
    const told: string[] = [];
    const editor = (value: string) => <Editor aria-label="Notes" value={value} onChange={(value) => told.push(value)} />;
    const level = () => screen.queryByRole("heading")?.tagName;
    const { rerender } = render(editor("Plan"));
    await userEvent.click(screen.getByRole("button", { name: "Heading 1" }));
    await userEvent.click(screen.getByRole("button", { name: "Heading 2" }));
    expect(told).toEqual(["# Plan", "## Plan"]);
    rerender(editor("# Plan"));
    expect(level()).toBe("H2");
    rerender(editor("## Plan"));
    expect(level()).toBe("H2");
    // Now it is the app that wants what was there before.
    rerender(editor("# Plan"));
    expect(level()).toBe("H1");
  });

  it("has the cursor as soon as its label is clicked", () => {
    render(<Form initial="Here" />);
    fireEvent.click(screen.getByText("Notes"));
    expect(document.activeElement === field()).toBe(true);
  });

  it("can be formatted when React holds the page back, and Tiptap makes its editor anew", async () => {
    const loading = new Promise<void>((resolve) => setTimeout(resolve, 10));
    function Page() {
      use(loading);
      return <Editor aria-label="Notes" value="Here" onChange={() => {}} />;
    }
    // As in a browser: with `act`, React shows at once what it otherwise shows some time after a fallback.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      root.render(<Suspense fallback="Loading"><Page /></Suspense>);
      const bold = await screen.findByRole("button", { name: "Bold" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(field().getAttribute("contenteditable")).toBe("true");
      expect(bold.getAttribute("aria-disabled")).not.toBe("true");
    } finally {
      root.unmount();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("cannot be written in while it is disabled", () => {
    const editor = (disabled: boolean) => <Editor aria-label="Notes" value="Here" onChange={() => {}} disabled={disabled} />;
    const { rerender } = render(editor(false));
    for (const disabled of [true, false]) {
      rerender(editor(disabled));
      expect(field().getAttribute("contenteditable")).toBe(String(!disabled));
      expect(field().getAttribute("aria-disabled")).toBe(disabled ? "true" : null);
      for (const name of ["Bold", "Link"]) expect(screen.getByRole("button", { name }).getAttribute("aria-disabled") === "true").toBe(disabled);
    }
  });

  it("tells when the viewer leaves it, and not when they go to a button of it", async () => {
    const onBlur = vi.fn();
    render(
      <>
        <Editor aria-label="Notes" value="Here" onChange={() => {}} onBlur={onBlur} />
        <button>Elsewhere</button>
      </>,
    );
    await userEvent.click(field());
    await userEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(onBlur).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
    expect(onBlur).toHaveBeenCalledOnce();
  });

  it("edits the Markdown itself, too", async () => {
    render(<Form initial="**Here**" />);
    await userEvent.click(screen.getByRole("button", { name: "Edit as Markdown" }));
    expect((field() as HTMLTextAreaElement).value).toBe("**Here**");
    fireEvent.change(field(), { target: { value: "# There" } });
    await userEvent.click(screen.getByRole("button", { name: "Back to formatted text" }));
    expect(screen.getByRole("heading", { name: "There" })).toBeTruthy();
  });

  it("opens as Markdown what would lose something otherwise, and stays so while someone types", () => {
    render(<Form initial="Press <kbd>K</kbd>" />);
    expect((field() as HTMLTextAreaElement).value).toBe("Press <kbd>K</kbd>");
    expect(screen.getByText("Has parts that can be edited only as Markdown")).toBeTruthy();
    fireEvent.change(field(), { target: { value: "Press K" } });
    expect((field() as HTMLTextAreaElement).value).toBe("Press K");
    expect(screen.queryByText("Has parts that can be edited only as Markdown")).toBeNull();
  });
});
