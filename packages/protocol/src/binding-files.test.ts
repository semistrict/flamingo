import { describe, expect, it } from "vitest";
import { bindingDescriptionOf, bindingNameOf, bindingSourceFile, isBindingFile } from "./index.ts";

describe("stored bindings by convention", () => {
  it("knows which files are bindings, and what they are called", () => {
    const files = ["issue-queue.ts", "polls.js", "types.d.ts", "polls.test.ts", "polls.spec.js", ".hidden.ts", "README.md"];
    expect(files.filter(isBindingFile)).toEqual(["issue-queue.ts", "polls.js"]);
    expect(bindingNameOf("issue-queue.ts")).toBe("ISSUE_QUEUE");
    expect(bindingSourceFile("ISSUE_QUEUE")).toBe("bindings/issue-queue.ts");
  });

  it("describes a binding by the comment on its class", () => {
    const source = "// For whoever changes this.\n\n/** A row. */\ninterface Row {}\n\n/**\n * Polls as objects:\n * open one, vote.\n *\n * More.\n */\nexport default class Polls {}\n";
    expect(bindingDescriptionOf(source, "POLLS")).toBe("Polls as objects: open one, vote.");
  });

  it("falls back to the comment the module starts with", () => {
    expect(bindingDescriptionOf("/** Greets.\n * @internal */\nclass A {}\nexport default A;", "A")).toBe("Greets.");
    expect(bindingDescriptionOf("// Greets people,\n// by name.\n//\n// How: badly.\nexport default class A {}", "A")).toBe("Greets people, by name.");
    expect(bindingDescriptionOf("/** A row. */\ninterface Row {}\nexport default class A {}", "A")).toBe("A row.");
    expect(bindingDescriptionOf("export default class A {}", "A")).toBe("Stored binding A");
  });
});
