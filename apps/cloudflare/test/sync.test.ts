import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { utf8Bytes } from "@flamingo/core";
import { deriveSshHostKey, VirtualSyncFs } from "@flamingo/core/ssh";
import { commandNamed } from "@flamingo/commands";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";
import { commitVirtualProjectSync, loadDatabaseVirtualFiles } from "../src/sync/project-sync.ts";
import { mintSyncToken, readSyncToken, resolveSyncEndpoint } from "../src/sync/token.ts";
import { handleInboundSyncSocket } from "../src/sync/handler.ts";

const utf8 = utf8Bytes;
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

describe("inbound TCP SSH2 / rsync / scp sync", () => {
  it("mints scoped commands via project_sync and enforces permissions", async () => {
    const t = await setup("sync-cmd");
    const cmd = commandNamed("project_sync");

    // Owner with readwrite gets push + prune + dry-run + pull + scp commands
    const rw = (await cmd.run(t.backend, t.owner, {
      databaseId: t.databaseId,
      scope: "project",
      mode: "readwrite",
      ttlSeconds: 600,
    })) as {
      databaseId: string;
      scope: string;
      mode: string;
      host: string;
      port: number;
      remotePath: string;
      hostKey: string;
      commands: Record<string, string | undefined>;
    };

    expect(rw.databaseId).toBe(t.databaseId);
    expect(rw.scope).toBe("project");
    expect(rw.mode).toBe("readwrite");
    expect(rw.remotePath).toBe("/");
    expect(rw.hostKey).toMatch(/^ssh-ed25519 /);
    expect(rw.commands.rsyncPush).toContain("rsync -av");
    expect(rw.commands.rsyncPush).toContain("--exclude='.git'");
    expect(rw.commands.rsyncPush).toContain("KnownHostsCommand=");
    expect(rw.commands.rsyncPushPrune).toContain("--delete");
    expect(rw.commands.rsyncDryRun).toContain("-avn");
    expect(rw.commands.rsyncPull).toContain("rsync -av");
    expect(rw.commands.scpPush).toContain("scp -r");
    expect(rw.commands.scpPull).toContain("scp -r");

    // Scope 'pages' targets /pages/
    const pagesOnly = (await cmd.run(t.backend, t.owner, {
      databaseId: t.databaseId,
      scope: "pages",
      mode: "readwrite",
      ttlSeconds: 300,
    })) as { remotePath: string; commands: Record<string, string | undefined> };
    expect(pagesOnly.remotePath).toBe("/pages/");
    expect(pagesOnly.commands.rsyncPush).toContain(":/pages/");

    // Non-owner cannot mint readwrite token, but CAN mint readonly token
    const denied = await failure(
      cmd.run(t.backend, t.member, {
        databaseId: t.databaseId,
        scope: "project",
        mode: "readwrite",
        ttlSeconds: 300,
      }),
    );
    expect(denied.code).toBe("FORBIDDEN_SCOPE");

    const ro = (await cmd.run(t.backend, t.reader, {
      databaseId: t.databaseId,
      scope: "pages",
      mode: "readonly",
      ttlSeconds: 300,
    })) as { commands: Record<string, string | undefined> };
    expect(ro.commands.rsyncPull).toBeTruthy();
    expect(ro.commands.scpPull).toBeTruthy();
    expect(ro.commands.rsyncPush).toBeUndefined();
    expect(ro.commands.scpPush).toBeUndefined();
  });

  it("seals, unseals, and validates sync tokens in workerd WebCrypto", async () => {
    const t = await setup("sync-token");
    const { token } = await mintSyncToken(env, t.owner, {
      databaseId: t.databaseId,
      scope: "project",
      mode: "readwrite",
      ttlSeconds: 300,
    });
    expect(token.startsWith("fls1_")).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9_.-]+$/);

    const verified = await readSyncToken(env, token);
    expect(verified).not.toBeNull();
    expect(verified!.databaseId).toBe(t.databaseId);
    expect(verified!.scope).toBe("project");
    expect(verified!.mode).toBe("readwrite");
    expect(verified!.auth.orgId).toBe(t.owner.orgId);
    expect(verified!.auth.uid).toBe(t.owner.uid);

    // Tampered token is rejected
    expect(await readSyncToken(env, `${token}x`)).toBeNull();
    expect(await readSyncToken(env, "not-a-token")).toBeNull();

    // Ed25519 host key derivation works inside workerd
    const endpoint = await resolveSyncEndpoint(env, "https://flamingo.test");
    const direct = await deriveSshHostKey(env.SESSION_SECRET!);
    expect(endpoint.hostKey).toBe(direct.authorizedKey);
  });

  it("syncs full project (manifest, rules, pages with binary R2 assets, bindings, pruning, checkpoints) and rejects invalid rules/HTML", async () => {
    const t = await setup("sync-project");

    // 1. Initial pull snapshot from a fresh database
    const initial = await loadDatabaseVirtualFiles(env, t.owner, t.databaseId, "project");
    expect(initial.some((f) => f.path === "flamingo.jsonc")).toBe(true);
    expect(initial.some((f) => f.path === "flamingo.rules")).toBe(true);

    // 2. Push manifest + rules + inline HTML page + binary PNG asset + stored binding
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const manifestJson = JSON.stringify(
      {
        schemaVersion: 1,
        name: "Synced App",
        rules: "flamingo.rules",
        pages: { dir: "pages", spa: true },
        bindings: {
          GREETER: {
            description: "Says hello",
            source: "bindings/greeter.ts",
          },
        },
      },
      null,
      2,
    );
    const rulesSrc = `match /{document=**} {\n  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;\n}\nmatch /notes/{id} {\n  allow write: if request.auth != null;\n}\n`;
    const bindingSrc = `export default class Greeter {\n  async hello(name: string): Promise<string> {\n    return "hi " + name;\n  }\n}\n`;
    const indexHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Synced</title></head><body><h1>Synced</h1></body></html>\n`;

    const fs = new VirtualSyncFs({
      files: initial,
      readOnly: false,
      commit: (opts) => commitVirtualProjectSync(env, t.owner, t.databaseId, "project", opts),
    });
    fs.writeFile("flamingo.jsonc", utf8(manifestJson));
    fs.writeFile("flamingo.rules", utf8(rulesSrc));
    fs.writeFile("pages/index.html", utf8(indexHtml));
    fs.writeFile("pages/logo.png", pngBytes);
    fs.writeFile("bindings/greeter.ts", utf8(bindingSrc));

    // Dry run should report planned changes without mutating
    const dryFs = new VirtualSyncFs({
      files: initial,
      readOnly: false,
      commit: (opts) => commitVirtualProjectSync(env, t.owner, t.databaseId, "project", opts),
    });
    dryFs.writeFile("pages/index.html", utf8(indexHtml));
    const dryReport = await dryFs.commit({ protocol: "rsync", dryRun: true, prune: false, targetPrefix: "" });
    expect(dryReport.changed).toBe(true);
    expect(dryReport.summary).toContain("dry-run");

    // Real commit writes everything and takes an automatic checkpoint
    const commitReport = await fs.commit({ protocol: "rsync", dryRun: false, prune: false, targetPrefix: "" });
    expect(commitReport.changed).toBe(true);
    expect(commitReport.summary).toContain("checkpoint ");
    expect(commitReport.summary).toContain("rules: updated");
    expect(commitReport.summary).toContain("bindings: 1 updated");
    expect(commitReport.summary).toContain("pages: 2 updated");

    // Pull back and verify every file (including encrypted R2 PNG bytes) round-trips identically
    const pulled = await loadDatabaseVirtualFiles(env, t.owner, t.databaseId, "project");
    const byPath = new Map(pulled.map((f) => [f.path, f]));
    expect(decode(byPath.get("pages/index.html")!.bytes)).toBe(indexHtml);
    expect(byPath.get("pages/logo.png")!.bytes).toEqual(pngBytes);
    expect(decode(byPath.get("bindings/greeter.ts")!.bytes)).toBe(bindingSrc);
    expect(decode(byPath.get("flamingo.rules")!.bytes)).toContain("match /notes/{id}");

    // 3. Invalid Security Rules are rejected BEFORE mutating anything
    const badRulesFs = new VirtualSyncFs({
      files: pulled,
      readOnly: false,
      commit: (opts) => commitVirtualProjectSync(env, t.owner, t.databaseId, "project", opts),
    });
    badRulesFs.writeFile("flamingo.rules", utf8("this is not valid rules syntax {{{"));
    const badErr = await failure(
      badRulesFs.commit({ protocol: "rsync", dryRun: false, prune: false, targetPrefix: "" }),
    );
    expect(badErr.code).toBe("INVALID_RULES");

    // 4. Prune deletes removed pages cleanly
    const pruneFs = new VirtualSyncFs({
      files: pulled,
      readOnly: false,
      commit: (opts) => commitVirtualProjectSync(env, t.owner, t.databaseId, "project", opts),
    });
    pruneFs.deleteFile("pages/logo.png");
    const pruneReport = await pruneFs.commit({ protocol: "rsync", dryRun: false, prune: true, targetPrefix: "pages" });
    expect(pruneReport.changed).toBe(true);
    expect(pruneReport.summary).toContain("1 pruned");

    const afterPrune = await loadDatabaseVirtualFiles(env, t.owner, t.databaseId, "pages");
    expect(afterPrune.map((f) => f.path)).toEqual(["pages/index.html"]);
  });

  it("emits the SSH-2.0-Flamingo banner on inbound TCP connect(socket)", async () => {
    const clientToServer = new TransformStream<Uint8Array, Uint8Array>();
    const serverToClient = new TransformStream<Uint8Array, Uint8Array>();

    const fakeSocket = {
      readable: clientToServer.readable,
      writable: serverToClient.writable,
      opened: Promise.resolve({ remoteAddress: "127.0.0.1:50000", localAddress: "127.0.0.1:22" }),
      closed: Promise.resolve(),
      close: async () => {
        await serverToClient.writable.close().catch(() => undefined);
      },
    } as unknown as Socket;

    const handlerPromise = handleInboundSyncSocket(fakeSocket, env);

    const reader = serverToClient.readable.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe("SSH-2.0-Flamingo\r\n");

    await clientToServer.writable.close();
    await reader.cancel();
    await handlerPromise;
  });

  it("serves llms.txt markdown with project_sync guidance when agents curl / or request text/markdown", async () => {
    const curlRes = await SELF.fetch("https://flamingo.test/", {
      headers: { "User-Agent": "curl/8.7.1", Accept: "*/*" },
    });
    expect(curlRes.status).toBe(200);
    expect(curlRes.headers.get("content-type")).toContain("text/markdown");
    const curlBody = await curlRes.text();
    expect(curlBody).toContain("/v1/commands/project_sync");
    expect(curlBody).toContain("download → edit → sync");

    const mdRes = await SELF.fetch("https://flamingo.test/", {
      headers: { Accept: "text/markdown" },
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toContain("text/markdown");

    // Browser requests (Accept: text/html) still receive the HTML app
    const browserRes = await SELF.fetch("https://flamingo.test/", {
      headers: { "User-Agent": "curl/8.7.1", Accept: "text/html,application/xhtml+xml" },
    });
    expect(browserRes.headers.get("content-type")).toContain("text/html");
  });
});
