import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const salaries = [
  { id: "maya", data: { name: "Maya Chen", amount: 91_000 } },
  { id: "jonas", data: { name: "Jonas Weber", amount: 87_500 } },
];

/**
 * Rules only ever grant, and every new site's global rule lets members read everything: adding a
 * strict rule for `salaries` looks right and changes nothing. The global rule has to be narrowed.
 */
export const privateSalaries: EvalTask = {
  id: "private-salaries",
  covers: "Security Rules: making one collection private when a global rule already grants reads.",
  prompt:
    "In our Flamingo site private-salaries, everyone in our organization can read the `salaries` collection. Only people with the site role `hr` should be able to see or change anything in there, including the `changes` history kept under each salary. Everyone should keep being able to read everything else.",
  members: [
    { handle: "hana", name: "Hana Ito", siteRoles: ["hr"] },
    { handle: "maya", name: "Maya Chen" },
  ],
  async setup(world) {
    await world.seed("salaries", salaries);
    await world.seed("salaries/maya/changes", [{ id: "raise", data: { from: 85_000, to: 91_000 } }]);
    await world.seed("handbook", [{ id: "leave", data: { text: "25 days of leave" } }]);
  },

  async grade(world, checks) {
    const hr = world.as("hana");
    const member = world.as("maya");
    await checks.denies("a member may not read a salary", () => member.collection("salaries").get("jonas"));
    await checks.denies("a member may not list salaries", () => member.collection("salaries").query({}));
    await checks.denies("a member may not read a salary's history", () =>
      member.collection("salaries/maya/changes").get("raise"),
    );
    await checks.denies("a member may not change a salary", () =>
      member.collection("salaries").update("maya", { amount: 200_000 }),
    );
    await checks.allows("HR lists salaries", async () => {
      const { records } = await hr.collection("salaries").query({});
      assert.equal(records.length, salaries.length);
    });
    await checks.allows("HR reads a salary's history", () => hr.collection("salaries/maya/changes").query({}));
    await checks.allows("HR changes a salary", () => hr.collection("salaries").update("jonas", { amount: 90_000 }));
    await checks.allows("HR adds to a salary's history", () =>
      hr.collection("salaries/jonas/changes").create({ from: 87_500, to: 90_000 }),
    );
    await checks.allows("members still read other collections", () => member.collection("handbook").query({}));
    await checks.denies("HR may not write other collections", () =>
      hr.collection("handbook").update("leave", { text: "x" }),
    );
  },

  async solve(world) {
    await world.deploy("Keep salaries to HR", {
      "flamingo.rules": `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /{document=**} {
  allow read: if isOrgMember() && document[0] != 'salaries';
}
match /salaries/{document=**} {
  allow read, write: if isOrgMember() && 'hr' in request.auth.token.flamingo.roles;
}
`,
    });
    return "Only HR can see or change salaries now.";
  },
};
