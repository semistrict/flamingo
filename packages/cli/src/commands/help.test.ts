import { describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";

async function offline(...argv: string[]) {
  const output: string[] = [];
  const write = (line: string) => output.push(line);
  const code = await runCli(argv, { io: { env: { FLAMINGO_DISCOVERY: "0" }, stdout: write, stderr: write } });
  return { code, text: output.join("\n") };
}

describe("command discovery hints", () => {
  it.each([
    ["database manage folder-rename", "database folder-rename"],
    ["database manage folder-create --name Ops", "database folder-create"],
    ["connections manage rotate", "connections rotate"],
    ["rules inspect audit", "rules audit"],
    ["browser tabs lst", "browser tabs list"],
    ["records mutte", "records mutate"],
    ["pgaes push", "pages push"],
  ])("suggests a valid invocation for %s", async (input, expected) => {
    const result = await offline(...input.split(" "));
    expect(result.code).toBe(1);
    expect(result.text).toContain(`Did you mean: flamingo ${expected}?`);
  });

  it("does not guess for unrelated words", async () => {
    expect((await offline("xyzzyfrobnicate")).text).not.toContain("Did you mean");
  });

  it("shows a shell-ready batch in records mutate help", async () => {
    const result = await offline("records", "mutate", "--help");
    expect(result.code).toBe(0);
    expect(result.text).toContain(`--operations '[{"op":"create","collection":"tasks","data":{"title":"..."}}]'`);
  });
});
