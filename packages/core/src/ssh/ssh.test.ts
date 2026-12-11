import { describe, expect, it } from "vitest";
import { utf8Bytes } from "../encoding.ts";
import { deriveSshHostKey, isIgnoredSyncPath, md4, normalizeVfsPath, parseRsyncServerArgs, VirtualSyncFs } from "./index.ts";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("@flamingo/core SSH2 / rsync / VFS primitives", () => {
  it("computes RFC 1320 MD4 test vectors accurately", () => {
    expect(hex(md4(new Uint8Array(0)))).toBe("31d6cfe0d16ae931b73c59d7e0c089c0");
    expect(hex(md4(utf8Bytes("abc")))).toBe("a448017aaf21d8525fc10ae87aa6729d");
    expect(hex(md4(utf8Bytes("message digest")))).toBe("d9130a8164549fe818874806e1c7014b");
  });

  it("parses GNU rsync capability flags without misreading letters after -e.", () => {
    const parsed = parseRsyncServerArgs("rsync --server -vlogDtpre.iLsfxCIvu --delete . /pages/");
    expect(parsed.sender).toBe(false);
    expect(parsed.recursive).toBe(true);
    expect(parsed.preserveTimes).toBe(true);
    expect(parsed.preservePerms).toBe(true);
    expect(parsed.deleteMode).toBe(true);
    // Letters after `e.` (`I`, `C`, `L`, etc.) must NOT set ignoreTimes!
    expect(parsed.ignoreTimes).toBe(false);
    expect(parsed.targetPath).toBe("/pages/");
    expect(parsed.trailingSlash).toBe(true);
  });

  it("derives deterministic Ed25519 host keys from a secret", async () => {
    const k1 = await deriveSshHostKey("secret-a");
    const k2 = await deriveSshHostKey("secret-a");
    const k3 = await deriveSshHostKey("secret-b");
    expect(k1.authorizedKey).toBe(k2.authorizedKey);
    expect(k1.fingerprint).toBe(k2.fingerprint);
    expect(k1.authorizedKey).not.toBe(k3.authorizedKey);
    expect(k1.authorizedKey.startsWith("ssh-ed25519 ")).toBe(true);
  });

  it("normalizes paths, ignores local tooling noise, and confines pages-only rootPrefix", () => {
    expect(normalizeVfsPath("/pages/../pages/index.html")).toBe("pages/index.html");
    expect(isIgnoredSyncPath(".git/HEAD")).toBe(true);
    expect(isIgnoredSyncPath("node_modules/pkg/index.js")).toBe(true);
    expect(isIgnoredSyncPath("pages/.DS_Store")).toBe(true);
    expect(isIgnoredSyncPath("pages/index.html")).toBe(false);

    const fs = new VirtualSyncFs({
      files: [],
      readOnly: false,
      rootPrefix: "pages",
      commit: async () => ({ changed: false, summary: "" }),
    });
    expect(fs.resolvePath("/")).toBe("pages");
    expect(fs.resolvePath("/pages/index.html")).toBe("pages/index.html");
    expect(fs.resolvePath("/index.html")).toBe("pages/index.html");
    fs.writeFile(".git/HEAD", utf8Bytes("ref: refs/heads/main"));
    expect(fs.hasMutations).toBe(false);
  });
});
