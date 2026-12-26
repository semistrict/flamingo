import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

/** Run `flamingo dev` until `stop`, which answers its exit code. `info` is the JSON it starts with. */
async function startDev(args: string[]) {
  const stderr: string[] = [];
  const abort = new AbortController();
  let started!: (info: Record<string, unknown>) => void;
  const info = new Promise<Record<string, unknown>>((resolve) => (started = resolve));
  const io: CliIo = {
    stdout: (text) => started(JSON.parse(text) as Record<string, unknown>),
    stderr: (line) => stderr.push(line),
    env: { ...process.env },
    cwd: args[0]!,
  };
  const exitCode = runCli(["dev", ...args, "--port", "0"], { io, signal: abort.signal });
  const exited = exitCode.then((code) => {
    throw new Error(`flamingo dev exited early with code ${code}: ${stderr.join("\n")}`);
  });
  const stop = () => {
    abort.abort();
    return exitCode;
  };
  return { info: await Promise.race([info, exited]), stderr, stop };
}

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
      JSON.stringify({ items: { welcome: { title: "Seeded item" } } }),
      "utf8",
    );

    const { info, stop } = await startDev([projectDir, "--data-dir", dataDir, "--seed", "--no-watch"]);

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
      expect(await stop()).toBe(0);
    }
  });

  describe("with dev.command", () => {
    const SERVER = `import { createServer } from "node:http";
createServer((_, res) => res.setHeader("Content-Type", "text/html").end("<!doctype html><p>From the dev server")).listen(process.argv[2]);
`;
    const freePort = () =>
      new Promise<number>((resolve) => {
        const server = createServer().listen(0, () => {
          const { port } = server.address() as AddressInfo;
          server.close(() => resolve(port));
        });
      });
    async function projectWith(command: (port: number) => string) {
      const dir = makeTempDir("flamingo-proj-");
      const upstream = `http://localhost:${await freePort()}`;
      writeFileSync(join(dir, "server.mjs"), SERVER);
      writeFileSync(join(dir, "seed.jsonc"), `{ "items": [{}] }`);
      // As in a fresh clone, site.build has not made the site's directory yet.
      writeFileSync(
        join(dir, "flamingo.jsonc"),
        JSON.stringify({ name: "t", site: { dir: "dist", build: "false" }, dev: { command: command(Number(new URL(upstream).port)), upstream } }),
      );
      return { dir, upstream };
    }

    it("starts the server, shows what it serves, and stops it", async () => {
      const { dir, upstream } = await projectWith((port) => `echo ready && node server.mjs ${port} && echo never`);
      const { info, stderr, stop } = await startDev([dir, "--data-dir", makeTempDir("flamingo-data-"), "--seed"]);
      try {
        expect(info).toMatchObject({ upstream, seed: { created: 1 } });
        expect(stderr).toContain("ready");
        const shell = await (await fetch(info.siteUrl as string)).text();
        const page = await fetch(new URL(/data-src="([^"]+)"/.exec(shell)![1]!, info.url as string));
        expect(await page.text()).toContain("From the dev server");
      } finally {
        expect(await stop()).toBe(0);
      }
      await expect(fetch(upstream)).rejects.toThrow();
    });

    it("ends with what the server printed when that fails", async () => {
      const { dir } = await projectWith(() => "echo the port is wrong && exit 3");
      const started = startDev([dir, "--data-dir", makeTempDir("flamingo-data-")]);
      await expect(started).rejects.toThrow(/ended with code 3\.\nthe port is wrong/);
    });

    it("runs the programs of the project's packages, and says when those are not installed", async () => {
      const { dir } = await projectWith((port) => `serve-it ${port}`);
      writeFileSync(join(dir, "package.json"), "{}");
      await expect(startDev([dir, "--data-dir", makeTempDir("flamingo-data-")])).rejects.toThrow(/run 'pnpm install' first/);

      mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules/.bin/serve-it"), `#!/bin/sh\nexec node server.mjs "$1"\n`, { mode: 0o755 });
      const { stop } = await startDev([dir, "--data-dir", makeTempDir("flamingo-data-")]);
      expect(await stop()).toBe(0);
    });

    it("does not take another program's server for its own", async () => {
      const { dir, upstream } = await projectWith((port) => `node server.mjs ${port}`);
      const other = createServer((_, res) => res.end("other"));
      await new Promise<void>((resolve) => other.listen(Number(new URL(upstream).port), resolve));
      try {
        await expect(startDev([dir, "--data-dir", makeTempDir("flamingo-data-")])).rejects.toThrow(/Something else already listens/);
        const { info, stop } = await startDev([dir, "--data-dir", makeTempDir("flamingo-data-"), "--upstream", upstream]);
        expect(info).toMatchObject({ upstream });
        expect(await stop()).toBe(0);
      } finally {
        other.close();
      }
    });
  });

  it("runs an app of three files, and tells its errors and that they are gone", async () => {
    const projectDir = makeTempDir("flamingo-proj-");
    const entry = join(projectDir, "site/app.jsx");
    mkdirSync(join(projectDir, "site"));
    writeFileSync(join(projectDir, "flamingo.jsonc"), `{ "name": "tasks" }`);
    writeFileSync(join(projectDir, "flamingo.rules"), "");
    writeFileSync(entry, "export default () => <p>One</p>;\n");

    // A build of its own takes longer than the usual second when other tests run beside it.
    const BUILT = { timeout: 15_000 };
    const { stderr, stop } = await startDev([projectDir, "--data-dir", makeTempDir("flamingo-data-")]);
    try {
      expect(stderr.join("\n")).not.toContain("cannot be built");
      writeFileSync(entry, "export default () => <p>Two;\n");
      await vi.waitFor(() => expect(stderr.join("\n")).toMatch(/cannot be built:\n {2}site\/app\.jsx:\d+:\d+: /), BUILT);
      writeFileSync(entry, "export default () => <p>Three</p>;\n");
      await vi.waitFor(() => expect(stderr.at(-1)).toBe("The site's app builds again."), BUILT);
      // Types for the editor, and nothing that was compiled.
      expect(readdirSync(projectDir).sort()).toEqual([".flamingo", "flamingo.jsonc", "flamingo.rules", "site"]);
      expect(readdirSync(join(projectDir, "site"))).toEqual(["app.jsx"]);
    } finally {
      expect(await stop()).toBe(0);
    }
  });
});
