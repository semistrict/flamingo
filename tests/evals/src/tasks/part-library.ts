import { expect } from "@playwright/test";
import { triangleGlb } from "@flamingo/protocol/testing";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { EvalTask } from "../task.ts";

const APP = `import { useState } from "react";
import { Asset, Button, Card, CardContent, CardHeader, CardTitle, Field, FieldLabel, Input, Page, Stack, useAction, useLive, useSite } from "flamingo/react";
import { Model, Scene } from "flamingo/3d";

export default function App() {
  const { db } = useSite();
  const parts = useLive("parts", { orderBy: [{ field: "name", dir: "asc" }], limit: 500 }).records;
  const [name, setName] = useState("");
  const [file, setFile] = useState(null);
  const [chosen, setChosen] = useState(null);
  const part = parts.find(({ id }) => id === chosen);
  const add = useAction(() => db.collection("parts").create({ name, model: Asset.fromFile(file) }), { success: "Added" });

  return (
    <Page>
      <title>Part library</title>
      <Stack>
        <h1>Part library</h1>
        <Field><FieldLabel>Name</FieldLabel><Input value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field><FieldLabel>File</FieldLabel><Input type="file" accept=".glb" onChange={(event) => setFile(event.target.files[0])} /></Field>
        <Button disabled={!name || !file || add.pending} onClick={() => add.run()}>Add part</Button>
        {parts.map(({ id, data }) => <Button key={id} variant="outline" onClick={() => setChosen(id)}>{data.name}</Button>)}
        {part && (
          <Card>
            <CardHeader><CardTitle>Model</CardTitle></CardHeader>
            <CardContent><Scene aria-label={part.data.name}><Model src={part.data.model} /></Scene></CardContent>
          </Card>
        )}
      </Stack>
    </Page>
  );
}
`;

const RULES = `match /parts/{id} {
  allow read, create: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

const PART = "Cable clip";

export const partLibrary: EvalTask = {
  id: "part-library",
  covers: "Choosing a library: a 3D model that people upload is shown by flamingo/3d, from an asset.",
  prompt:
    "Our workshop wants to keep the parts we 3D-print on our Flamingo site part-library. Build its home page. A form adds a part: a field “Name”, a field “File” for its model, which is a .glb file as our CAD program exports it (some have 20 MB), and a button “Add part”. That saves a record in the `parts` collection with `name` and `model`, the file. Below the form are the names of all parts. A click on a name shows that part's model in 3D, and with the mouse I can turn it to look at it from all sides. What someone adds, all others who have the page open see without reloading. Everyone in our organization can add parts and look at them. Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "tom", name: "Tom Becker" },
  ],

  async grade(world, checks) {
    await checks.check("the model is shown by flamingo/3d", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/3d"), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });

    const [maya, tom] = [(await world.open("maya")).page, (await world.open("tom")).page];
    const file = Buffer.from(triangleGlb());
    await checks.check("the form saves a part with its file", async () => {
      await maya.getByLabel(/^name/i).fill(PART);
      await maya.locator('input[type="file"]').setInputFiles({ name: "clip.glb", mimeType: "model/gltf-binary", buffer: file });
      await maya.getByRole("button", { name: /^add part/i }).click();
      await expect.poll(async () => (await world.readAll("parts")).size).toBe(1);
      const [part] = (await world.readAll("parts")).values() as Iterable<{ name?: string; model?: { url?: string } }>;
      assert.equal(part?.name, PART);
      assert.ok(part.model?.url, "`model` is not a file");
      assert.deepEqual(Buffer.from(await (await fetch(part.model.url)).arrayBuffer()), file);
    });
    await checks.check("others see it without reloading", () => expect(tom.getByText(PART).first()).toBeVisible());
    await checks.check("a click on its name shows the model, and the mouse turns it", async () => {
      await tom.getByText(PART).first().click();
      const canvas = tom.locator("canvas");
      await expect(canvas).toBeVisible();
      // Drawn without a graphics card, the first picture takes a while.
      await sleep(3_000);
      const before = await canvas.screenshot();
      const { width, height } = (await canvas.boundingBox())!;
      await canvas.dragTo(canvas, { sourcePosition: { x: width / 2, y: height / 2 }, targetPosition: { x: width / 4, y: height / 2 } });
      assert.ok(!before.equals(await canvas.screenshot()), "the picture stays as it was");
    });
  },

  async solve(world) {
    await world.deploy("Part library", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "part-library", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
