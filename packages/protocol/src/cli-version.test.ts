import { describe, expect, it } from "vitest";
import { assertSupportedCli, isOlderVersion } from "./cli-version.ts";

describe("CLI versions", () => {
  it.each([
    ["0.7.0", "0.8.0", true],
    ["0.9.0", "0.10.0", true],
    ["1.0.0-beta.1", "1.0.0", true],
    ["0.8.0", "0.8.0", false],
    ["1.0.0", "0.9.9", false],
    ["1.0.0", "1.0.0-beta.1", false],
    ["dev", "0.8.0", false],
  ])("%s is older than %s: %s", (version, other, older) => {
    expect(isOlderVersion(version, other)).toBe(older);
  });

  it("refuses only a CLI known to be too old, and says how to update", () => {
    expect(() => assertSupportedCli(null, "2.0.0")).not.toThrow();
    expect(() => assertSupportedCli("2.0.0", "2.0.0")).not.toThrow();
    expect(() => assertSupportedCli("1.9.0", "2.0.0")).toThrow(
      expect.objectContaining({
        code: "CLIENT_VERSION_MISMATCH",
        status: 426,
        details: { cliVersion: "1.9.0", minimumVersion: "2.0.0" },
        hint: expect.stringContaining("npm install -g @semistrict/flamingo@latest"),
      }),
    );
  });
});
