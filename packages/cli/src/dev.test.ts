import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import type { CliIo } from "./cli-command.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "flamingo-cli-dev-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("flamingo dev", () => {
  it.each([["dev"], ["dev", "preview"]])("says so when the directory it is given is not there: %s %s", async (...path) => {
    const stderr: string[] = [];
    const io: CliIo = { stdout: () => {}, stderr: (line) => stderr.push(line), env: {}, cwd: makeTempDir() };
    expect(await runCli([...path.filter(Boolean), "/about.html"], { io })).not.toBe(0);
    expect(stderr.join("\n")).toContain("There is no directory '/about.html'.");
    expect(stderr.join("\n")).toContain("--route");
  });

  it("runs pages.build, starts the local emulator, syncs compiled dist/ + rules + seed + dev.users, and serves the site", async () => {
    const projectDir = makeTempDir("flamingo-proj-");
    const dataDir = makeTempDir("flamingo-data-");

    // Simulate a compiled frontend project (src/ -> build.mjs -> dist/).
    mkdirSync(join(projectDir, "src"), { recursive: true });
    writeFileSync(
      join(projectDir, "build.mjs"),
      `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "<!doctype html><html><head><title>Compiled App</title></head><body><h1>Compiled OK</h1><script type=\\"module\\" src=\\"./bundle.js\\"></script></body></html>");
writeFileSync("dist/bundle.js", "import { createSiteClient } from '/__flamingo/client.js'; console.log(createSiteClient);");
`,
      "utf8",
    );
    writeFileSync(
      join(projectDir, "flamingo.jsonc"),
      JSON.stringify(
        {
          schemaVersion: 1,
          name: "compiled-demo",
          rules: "flamingo.rules",
          site: {
            dir: "dist",
            build: "node build.mjs",
            spa: true,
          },
          seed: "seed.jsonc",
          dev: {
            users: [
              { handle: "editor", name: "Local Editor", orgRoles: ["member"], siteRoles: ["editor"] },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(projectDir, "flamingo.rules"),
      `match /{document=**} {\n  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;\n}\n`,
      "utf8",
    );
    writeFileSync(
      join(projectDir, "seed.jsonc"),
      JSON.stringify([{ collection: "items", id: "welcome", data: { title: "Seeded item" } }]),
      "utf8",
    );

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const ac = new AbortController();

    let resolvedStartup!: (info: Record<string, unknown>) => void;
    const startupReady = new Promise<Record<string, unknown>>((resolve) => {
      resolvedStartup = resolve;
    });

    const io: CliIo = {
      stdout: (msg) => {
        stdoutChunks.push(msg);
        try {
          const parsed = JSON.parse(msg) as Record<string, unknown>;
          if (parsed.emulator === true) resolvedStartup(parsed);
        } catch {
          // ignore non-JSON
        }
      },
      stderr: (msg) => stderrChunks.push(msg),
      stdoutBytes: () => {},
      isTTY: false,
      isInteractive: false,
      env: { ...process.env },
      cwd: projectDir,
    };

    const runPromise = runCli(
      ["dev", projectDir, "--port", "0", "--data-dir", dataDir, "--seed", "--no-watch"],
      { io, signal: ac.signal },
    );

    const info = await Promise.race([
      startupReady,
      runPromise.then((code) => {
        throw new Error(`flamingo dev exited early with code ${code}: ${stderrChunks.join("\n")}`);
      }),
    ]);

    try {
      expect(info.emulator).toBe(true);
      expect(typeof info.siteUrl).toBe("string");
      expect(info.dataDir).toBe(dataDir);

      const users = info.users as Array<{ handle: string; siteRoles: string[]; subdomainSiteUrl: string }>;
      expect(users.map((u) => u.handle)).toEqual(expect.arrayContaining(["owner", "member", "viewer", "editor"]));
      expect(users.find((u) => u.handle === "editor")?.siteRoles).toEqual(["editor"]);

      // Verify the compiled `dist/index.html` is live inside the sandbox iframe!
      const shellRes = await fetch(info.siteUrl as string);
      expect(shellRes.status).toBe(200);
      const shellHtml = await shellRes.text();
      const sandboxMatch = /data-src="(\/sandbox\/[^"]+)"/.exec(shellHtml);
      expect(sandboxMatch).not.toBeNull();

      const sandboxRes = await fetch(`${info.url as string}${sandboxMatch![1]!}`);
      expect(sandboxRes.status).toBe(200);
      expect(await sandboxRes.text()).toContain("Compiled OK");
    } finally {
      ac.abort();
    }

    const exitCode = await runPromise;
    expect(exitCode).toBe(0);
  });
});
