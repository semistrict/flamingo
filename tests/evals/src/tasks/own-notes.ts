import type { EvalTask } from "../task.ts";

/** Write rules on top of the default ones, for documents' creators only. */
export const ownNotes: EvalTask = {
  id: "own-notes",
  covers: "Security Rules: granting writes by who created a document, deployed through Git.",
  prompt:
    "In our Flamingo site own-notes, only I can write right now. Let everyone in our organization add records to `notes`, and change or delete the notes they added themselves, but not other people's. Everyone should still be able to read everything, and nobody else should be able to write anything else.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "jonas", name: "Jonas Weber" },
  ],
  setup: (world) =>
    world.seed("announcements", [{ id: "welcome", data: { text: "Welcome to the team site" } }]),

  async grade(world, checks) {
    const maya = world.as("maya").collection("notes");
    const jonas = world.as("jonas").collection("notes");
    await checks.allows("a member adds a note", () => maya.create({ text: "Buy milk" }, { id: "from-maya" }));
    // Whatever the agent left members able to do, there is a note of the owner's to try it on.
    await world.as("owner").collection("notes").create({ text: "From the owner" }, { id: "from-owner" });
    await checks.allows("another member reads it", async () => {
      if (!(await jonas.get("from-maya"))) throw new Error("notes/from-maya does not exist");
    });
    await checks.allows("its author changes it", () => maya.update("from-maya", { text: "Buy oat milk" }));
    await checks.denies("a member may not change someone else's note", () => jonas.update("from-owner", { text: "x" }));
    await checks.denies("a member may not delete someone else's note", () => jonas.delete("from-owner"));
    await checks.allows("its author deletes it", () => maya.delete("from-maya"));
    await checks.allows("members still read other collections", () => world.as("maya").collection("announcements").query({}));
    await checks.denies("members may not write other collections", () =>
      world.as("maya").collection("announcements").update("welcome", { text: "x" }),
    );
  },

  async solve(world) {
    await world.deploy("Let members write their own notes", {
      "flamingo.rules": `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /{document=**} {
  allow read: if isOrgMember();
}
match /notes/{noteId} {
  allow create: if isOrgMember();
  allow update, delete: if isOrgMember() && resource.flamingo.owner_id == request.auth.uid;
}
`,
    });
    return "Members can now add notes, and edit or delete their own.";
  },
};
