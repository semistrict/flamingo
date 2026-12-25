import { describe, expect, it } from "vitest";
import { TriggerSpecSchema, type RecordEnvelope, type TriggerSpec } from "@flamingo/protocol";
import { momentOf, pendingEventType, triggerEffect, triggerProblem } from "./triggers.ts";

const spec = (fields: Record<string, unknown>): TriggerSpec =>
  TriggerSpecSchema.parse({ name: "t", match: "tasks/{task}", bindingName: "TASKS", method: "on", ...fields });
const doc = (data: Record<string, unknown>, path = "tasks/a") => ({ path, data }) as unknown as RecordEnvelope;

const AT = "2030-01-01T00:00:00.000Z";
const LATER = "2030-01-02T00:00:00+02:00";

describe("triggers", () => {
  it("has either writes or a time to wait for", () => {
    const parses = (fields: Record<string, unknown>) =>
      TriggerSpecSchema.safeParse({ name: "t", match: "tasks/{task}", bindingName: "TASKS", method: "on", ...fields }).success;
    expect([{ on: ["create"] }, { at: "due" }, {}, { on: [] }, { on: ["read"] }, { on: ["create"], at: "due" }].map(parses)).toEqual([
      true, true, false, false, false, false,
    ]);
    expect(triggerProblem(spec({ at: "remind.at" }))).toBeNull();
    expect(triggerProblem(spec({ at: "remind.$ts" }))).toContain("remind.$ts");
    for (const match of ["tasks", "tasks/{task}/notes", "{rest=**}"]) expect(triggerProblem(spec({ match, on: ["create"] }))).toContain(match);
  });

  it("asks for a call for the writes it lists, on the documents it matches", () => {
    const created = spec({ on: ["create", "delete"] });
    expect(triggerEffect(created, null, doc({}))).toEqual({ kind: "call", at: null, existed: false });
    expect(triggerEffect(created, doc({}), null)).toEqual({ kind: "call", at: null, existed: true });
    expect(triggerEffect(created, doc({}), doc({ n: 1 }))).toBeNull();
    expect(triggerEffect(created, null, doc({}, "tasks/a/notes/b"))).toBeNull();
  });

  it("follows the time a document names", () => {
    const due = spec({ at: "due.at" });
    const at = (value: unknown) => doc({ due: { at: value } });
    expect(triggerEffect(due, null, at(AT))).toEqual({ kind: "call", at: Date.parse(AT), existed: false });
    expect(triggerEffect(due, at(AT), at({ $ts: LATER }))).toEqual({ kind: "call", at: Date.parse(LATER), existed: true });
    expect(triggerEffect(due, at(AT), at({ $ts: AT }))).toBeNull();
    for (const after of [at(null), at("tomorrow"), doc({}), null]) expect(triggerEffect(due, at(AT), after)).toEqual({ kind: "cancel" });
    expect(triggerEffect(due, null, doc({}))).toBeNull();
    expect(["2030-01-01", 1_893_456_000_000, "", "2030-01-01Tnoon"].map(momentOf)).toEqual([null, null, null, null]);
  });

  it("tells what came of several writes, not each of them", () => {
    const all = spec({ on: ["create", "update", "delete"] });
    expect([[false, true], [true, true], [true, false], [false, false]].map(([existed, exists]) => pendingEventType(all, existed!, exists!))).toEqual([
      "create", "update", "delete", null,
    ]);
    expect(pendingEventType(spec({ on: ["delete"] }), true, true)).toBeNull();
    expect([true, false].map((exists) => pendingEventType(spec({ at: "due" }), true, exists))).toEqual(["due", null]);
  });
});
