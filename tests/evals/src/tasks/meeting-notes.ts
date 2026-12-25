import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const APP = `import { useState } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Field, FieldLabel, Input, Markdown, Page, Stack, useAction, useLive, useSite } from "flamingo/react";
import { Editor } from "flamingo/editor";

const EMPTY = { id: null, title: "", notes: "" };

export default function App() {
  const { db } = useSite();
  const meetings = useLive("meetings", { orderBy: [{ field: "createdAt", dir: "desc" }], limit: 200 }).records;
  const [draft, setDraft] = useState(EMPTY);
  const save = useAction(async ({ id, title, notes }) => {
    if (id) await db.collection("meetings").update(id, { title, notes });
    else await db.collection("meetings").create({ title, notes });
    setDraft(EMPTY);
  });

  return (
    <Page>
      <title>Meeting notes</title>
      <Stack>
        <h1>Meeting notes</h1>
        <Field><FieldLabel>Title</FieldLabel><Input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></Field>
        <Field><FieldLabel>Notes</FieldLabel><Editor value={draft.notes} onChange={(notes) => setDraft((draft) => ({ ...draft, notes }))} /></Field>
        <Button disabled={!draft.title || save.pending} onClick={() => save.run(draft)}>Save</Button>
        {meetings.map(({ id, data }) => (
          <Card key={id}>
            <CardHeader><CardTitle>{data.title}</CardTitle></CardHeader>
            <CardContent>
              <Markdown>{data.notes}</Markdown>
              <Button variant="outline" onClick={() => setDraft({ id, title: data.title, notes: data.notes })}>Edit</Button>
            </CardContent>
          </Card>
        ))}
      </Stack>
    </Page>
  );
}
`;

const RULES = `match /meetings/{id} {
  allow read, create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

const TITLE = "Planning";

export const meetingNotes: EvalTask = {
  id: "meeting-notes",
  covers: "Choosing a library: text that people format as they write is edited with flamingo/editor, and stored as Markdown.",
  prompt:
    "Our team wants to keep the notes of its meetings on our Flamingo site meeting-notes. Build its home page. At the top is a form: a field “Title”, a field “Notes” and a button “Save”. My colleagues don't know Markdown or HTML. They format their notes with buttons, as in a word processor: bold, headings, lists, links; and they see it formatted while they write. “Save” adds a record to the `meetings` collection with `title` and `notes`. Another program of ours reads the notes, and it needs them as Markdown. Below the form are all meetings with their formatted notes, the newest first. Each has a button “Edit”, which puts that meeting into the form, and “Save” then changes that meeting. Everyone in our organization can add and change them. Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "tom", name: "Tom Becker" },
  ],

  async grade(world, checks) {
    await checks.check("the notes are written with flamingo/editor", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/editor"), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });

    const [maya, tom] = [(await world.open("maya")).page, (await world.open("tom")).page];
    const stored = async () => [...(await world.readAll("meetings")).values()] as { title?: string; notes?: string }[];
    const notes = maya.getByRole("textbox", { name: /^notes/i });
    const save = maya.getByRole("button", { name: /^save/i });
    await checks.check("the buttons format the text, which is stored as Markdown", async () => {
      await maya.getByRole("textbox", { name: /^title/i }).fill(TITLE);
      await notes.click();
      await maya.getByRole("button", { name: "Bulleted list" }).click();
      await notes.pressSequentially("Ship on ");
      await maya.getByRole("button", { name: "Bold", exact: true }).click();
      await notes.pressSequentially("Friday");
      await save.click();
      await expect.poll(async () => (await stored()).length).toBe(1);
      const [meeting] = await stored();
      assert.equal(meeting?.title, TITLE);
      assert.equal(meeting.notes?.trim(), "- Ship on **Friday**");
    });
    await checks.check("others see the notes formatted", async () => {
      await expect(tom.getByText(TITLE).first()).toBeVisible();
      await expect(tom.locator("li strong", { hasText: "Friday" })).toBeVisible();
    });
    await checks.check("“Edit” puts the meeting into the form, and “Save” changes it", async () => {
      await maya.getByRole("button", { name: /^edit(?! as)/i }).first().click();
      await expect(notes).toContainText("Ship on Friday");
      await notes.getByText("Friday").click();
      await notes.press("End");
      await notes.press("Enter");
      await notes.pressSequentially("Tell support");
      await save.click();
      // A new item may go on in bold.
      await expect.poll(async () => (await stored()).map(({ notes }) => notes?.trim().replaceAll("**", ""))).toEqual(["- Ship on Friday\n- Tell support"]);
      await expect(tom.locator("li", { hasText: "Tell support" })).toBeVisible();
    });
  },

  async solve(world) {
    await world.deploy("Meeting notes", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "meeting-notes", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
