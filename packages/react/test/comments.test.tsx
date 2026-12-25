import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Comment, CommentForm } from "../src/index.ts";
import { renderApp } from "./support/render-app.tsx";

it("shows what someone said, as Markdown, with who and when", async () => {
  await renderApp(() => (
    <Comment by={{ $user: "usr_2", name: "Ben Okri" }} at="2026-01-02T03:04:05Z" note="Answer" action={<button>Delete</button>}>
      {"It is **wet**"}
    </Comment>
  ));
  const comment = screen.getByRole("article");
  expect(within(comment).getByText("Ben Okri")).toBeTruthy();
  expect(comment.querySelector("time")!.dateTime).toBe("2026-01-02T03:04:05.000Z");
  expect((await within(comment).findByText("wet")).tagName).toBe("STRONG");
  expect(within(comment).getByRole("button", { name: "Delete" })).toBeTruthy();
});

it("sends what was written, by button and by key, and is empty again", async () => {
  const user = userEvent.setup();
  const send = vi.fn(async (_text: string) => {});
  await renderApp(() => <CommentForm onSend={send} />);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment" });
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Comment" });
  expect(button.disabled).toBe(true);
  await user.type(field, "  First ");
  await user.click(button);
  expect(field.value).toBe("");
  await user.type(field, "Second{Enter}line{Meta>}{Enter}{/Meta}");
  expect(send.mock.calls).toEqual([["First"], ["Second\nline"]]);
  await user.type(field, "   {Meta>}{Enter}{/Meta}");
  expect(send).toHaveBeenCalledTimes(2);
});

it("keeps what could not be sent", async () => {
  const user = userEvent.setup();
  await renderApp(() => (
    <CommentForm
      onSend={async () => {
        throw new Error("You may not comment here.");
      }}
    />
  ));
  const field = screen.getByRole<HTMLTextAreaElement>("textbox");
  await user.type(field, "First{Control>}{Enter}{/Control}");
  expect(field.value).toBe("First");
  expect(await screen.findAllByText("You may not comment here.")).not.toHaveLength(0);
});
