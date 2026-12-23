import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import type { FlamingoBackend, ServerFeature } from "@flamingo/commands";
import type { AuthContext } from "@flamingo/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type TransportFactory } from "./cli.ts";
import { CliOAuthProvider } from "./auth/oauth-provider.ts";
import { CredentialStore } from "./auth/credential-store.ts";

const TEST_AUTH: AuthContext = {
  orgId: "org_cli",
  principalType: "user",
  uid: "usr_cli",
  issuer: null,
  member: { id: "mem_org_cli:usr_cli", roles: ["admin"], siteGrants: ["*"] },
  siteRoles: ["owner"],
  agent: null,
  session: null,
  claims: {},
  scopes: ["*"],
};

function makeFakeBackend(calls: Array<{ tool: string; input: unknown }>): FlamingoBackend {
  const features = new Set<ServerFeature>(["code", "browser"]);
  return new Proxy({} as FlamingoBackend, {
    get(_target, prop: string) {
      if (prop === "features") return features;
      return async (_auth: AuthContext, input: unknown) => {
        calls.push({ tool: prop, input });
        if (prop === "siteCreate") {
          return {
            id: "site_created",
            orgId: "org_cli",
            name: (input as { name?: string }).name ?? "app",
            ownerId: "usr_cli",
            createdAt: "2026-12-06T00:00:00.000Z",
          };
        }
        if (prop === "sitePreview") {
          return {
            mimeType: "image/png",
            device: "desktop",
            route: "/",
            status: 200,
            title: "Preview",
            width: 1280,
            height: 800,
            contentHeight: 800,
            deviceScaleFactor: 1,
            isMobile: false,
            hasTouch: false,
            as: "caller",
            console: [],
            pageErrors: [],
            failedRequests: [],
            screenshotBase64: Buffer.from("png").toString("base64"),
          };
        }
        if (prop === "rulesGet") {
          return {
            version: 1,
            rules: "match /{document=**} { allow read: if true; }\n",
            ast: { functions: [], matches: [] },
            indexes: [],
            indexedFields: [],
            fullTextFields: [],
            vectorFields: [],
          };
        }
        if (prop === "rulesPlan") {
          return { valid: true, diagnostics: [], indexCount: 0, indexedFieldCount: 0 };
        }
        if (prop === "rulesApply") return { version: 2 };
        if (prop === "rolesList") {
          return { roles: [{ principalId: "usr_a", roles: ["approver"] }] };
        }
        if (prop === "rolesSet") {
          const inp = input as { principalId: string; roles: string[] };
          return { principalId: inp.principalId, roles: inp.roles };
        }
        if (prop === "orgThemeSet") {
          const inp = input as { theme: Record<string, unknown> | null };
          return {
            customized: inp.theme !== null,
            version: 2,
            updatedAt: "2026-12-06T00:00:00.000Z",
            updatedBy: "usr_cli",
            appearance: (inp.theme?.appearance as string) ?? "system",
            config: inp.theme,
            variables: { dark: {}, light: {} },
            fontsUrl: null,
            stylesheets: (inp.theme?.stylesheets as string[]) ?? [],
            guidelines: (inp.theme?.guidelines as string) ?? null,
            guide: "guide",
          };
        }
        if (prop === "orgThemeGet") {
          return {
            customized: true,
            version: 2,
            updatedAt: "2026-12-06T00:00:00.000Z",
            updatedBy: "usr_cli",
            appearance: "system",
            config: {
              appearance: "system",
              stylesheets: ["/npm/@langchain/macaw@1.0.0/tokens.css"],
              customCss: ":root { --primary: #2563eb; }\n",
              guidelines: "Use Macaw semantic tokens.",
            },
            variables: { dark: {}, light: {} },
            fontsUrl: null,
            stylesheets: ["/npm/@langchain/macaw@1.0.0/tokens.css"],
            guidelines: "Use Macaw semantic tokens.",
            guide: "guide",
          };
        }
        if (prop === "recordsQuery") return { records: [], nextCursor: null };
        if (prop === "orgOverview") return { orgId: "org_cli", databases: [], folders: [] };
        return {};
      };
    },
  });
}

function makeMemoryTransport(backend: FlamingoBackend): TransportFactory {
  return async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createFlamingoMcpServer({ backend, auth: TEST_AUTH });
    await server.connect(serverTransport);
    return clientTransport;
  };
}

describe("Hotbed Batch 2 CLI fixes (#16582, #16583, #16584, #16585, #16586)", () => {
  let tmp: string;
  let configHome: string;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "flamingo-cli-fixes-"));
    configHome = join(tmp, "config");
    await mkdir(configHome, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  function captureIo(cwd = tmp) {
    const out: string[] = [];
    const err: string[] = [];
    return {
      io: {
        stdout: (m: string) => out.push(m),
        stderr: (m: string) => err.push(m),
        env: { FLAMINGO_CONFIG_DIR: configHome, FLAMINGO_URL: "http://127.0.0.1:8787", FLAMINGO_TOKEN: "tok_test" },
        cwd,
      },
      out,
      err,
    };
  }

  it("#16582: resolves .flamingo.json from the target [dir] argument before cwd", async () => {
    const projDir = join(tmp, "examples", "demo");
    await mkdir(projDir, { recursive: true });
    await writeFile(join(projDir, "flamingo.jsonc"), JSON.stringify({ name: "Demo" }));
    await writeFile(join(projDir, "flamingo.rules"), "match /{document=**} {\n  allow read: if true;\n}\n");
    await writeFile(join(projDir, "seed.json"), JSON.stringify([{ collection: "items", id: "i1", data: { ok: true } }]));
    await writeFile(join(projDir, ".flamingo.json"), JSON.stringify({ site: "site_from_proj", server: "https://example.test" }));

    const calls: Array<{ tool: string; input: unknown }> = [];
    const { io, out, err } = captureIo(tmp);
    const code = await runCli(["seed", "examples/demo", "--dry-run"], {
      io,
      transport: makeMemoryTransport(makeFakeBackend(calls)),
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    const res = JSON.parse(out.join("\n")) as { siteId: string };
    expect(res.siteId).toBe("site_from_proj");
  });

  it("#16583: seed --dry-run validates offline without a database and rejects invalid seed IDs before connecting", async () => {
    const projDir = join(tmp, "new-app");
    await mkdir(projDir, { recursive: true });
    await writeFile(join(projDir, "flamingo.jsonc"), JSON.stringify({ name: "New App" }));
    await writeFile(join(projDir, "flamingo.rules"), "match /{document=**} {\n  allow read: if request.auth != null;\n}\n");
    await writeFile(
      join(projDir, "seed.json"),
      JSON.stringify([{ collection: "releases", id: "v0.13.142", data: { tag: "v0.13.142" } }]),
    );

    const calls: Array<{ tool: string; input: unknown }> = [];
    const { io, out, err } = captureIo(projDir);
    const code = await runCli(["seed", "--dry-run"], {
      io,
      transport: makeMemoryTransport(makeFakeBackend(calls)),
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    const dryRes = JSON.parse(out.join("\n")) as { offline: boolean; dryRun: boolean; seed?: { total: number } };
    expect(dryRes.offline).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.seed?.total).toBe(1);

    // Invalid seed document ID must fail offline before any server call!
    await writeFile(
      join(projDir, "seed.json"),
      JSON.stringify([{ collection: "releases", id: "bad:id", data: { tag: "bad" } }]),
    );
    const createCalls: Array<{ tool: string; input: unknown }> = [];
    const io2 = captureIo(projDir);
    const failCode = await runCli(["seed", "--dry-run"], {
      io: io2.io,
      transport: makeMemoryTransport(makeFakeBackend(createCalls)),
    });
    expect(failCode).toBe(1);
    expect(createCalls).toEqual([]);
    expect(io2.err.join("\n")).toContain("Invalid seed document #1");
  });

  it("#16584 & #16585: accepts kebab-case options, boolean false args, --html @file, and prints did-you-mean hints", async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const transport = makeMemoryTransport(makeFakeBackend(calls));

    // `database create` workflow returns siteAuthoring guidance
    const c0 = captureIo(tmp);
    const code0 = await runCli(["site", "create", "Board", "--folder", "fld_123"], {
      io: c0.io,
      transport,
    });
    expect(c0.err).toEqual([]);
    expect(code0).toBe(0);
    expect(calls[0]).toEqual({
      tool: "siteCreate",
      input: { name: "Board", folderId: "fld_123" },
    });
    expect(JSON.parse(c0.out.join("\n")).siteAuthoring).toMatchObject({
      appearance: "system", guidelines: "Use Macaw semantic tokens.", guide: expect.stringContaining("org inspect theme"),
    });
    calls.length = 0;

    // Canonical kebab-case option `--folder-id` works directly on flattened server commands
    const c1 = captureIo(tmp);
    const code1 = await runCli(["site", "update", "--site", "site_1", "--folder-id", "fld_123"], {
      io: c1.io,
      transport,
    });
    expect(c1.err).toEqual([]);
    expect(code1).toBe(0);
    expect(calls[0]).toEqual({
      tool: "siteMove",
      input: { siteId: "site_1", folderId: "fld_123" },
    });
    calls.length = 0;

    // camelCase `--folderId` is rejected with a did-you-mean hint for `--folder-id`
    const cCamel = captureIo(tmp);
    const codeCamel = await runCli(["site", "update", "--site", "site_1", "--folderId", "fld_123"], {
      io: cCamel.io,
      transport,
    });
    expect(codeCamel).toBe(1);
    expect(cCamel.err.join("\n")).toContain("Did you mean --folder-id?");

    // `--html @file` reads the file contents and `--full-page false` passes false instead of failing with Usage
    const htmlFile = join(tmp, "preview.html");
    await writeFile(htmlFile, "<h1>From File</h1>");
    const c2 = captureIo(tmp);
    const code2 = await runCli(
      ["site", "preview", "--site", "site_1", "--html", `@${htmlFile}`, "--full-page", "false"],
      { io: c2.io, transport },
    );
    expect(c2.err).toEqual([]);
    expect(code2).toBe(0);
    expect(calls[0]).toMatchObject({
      tool: "sitePreview",
      input: { siteId: "site_1", html: "<h1>From File</h1>", fullPage: false },
    });

    // Unknown close option suggests canonical kebab-case option
    const c3 = captureIo(tmp);
    const code3 = await runCli(["site", "update", "--site", "site_1", "--folder-i"], {
      io: c3.io,
      transport,
    });
    expect(code3).toBe(1);
    expect(c3.err.join("\n")).toContain("Did you mean --folder-id?");
  });

  it("#16586: CliOAuthProvider implements saveDiscoveryState() and discoveryState() alongside codeVerifier", async () => {
    const store = new CredentialStore(configHome);
    const provider = await CliOAuthProvider.load(store, "https://flamingo.test/mcp");
    expect(provider.discoveryState()).toBeUndefined();
    const state = { authorizationServerUrl: "https://bouncer.test" };
    provider.saveDiscoveryState(state);
    expect(provider.discoveryState()).toEqual(state);
    await provider.invalidateCredentials("discovery");
    expect(provider.discoveryState()).toBeUndefined();
  });

  it("#16593: CLI exposes roles list and roles set (covering rules_inspect:roles and roles_set)", async () => {
    const calls: Array<{ tool: string; input: unknown }> = [];
    const transport = makeMemoryTransport(makeFakeBackend(calls));

    const c1 = captureIo(tmp);
    expect(
      await runCli(
        ["roles", "set", "usr_alice", "approver,reviewer", "--site", "site_1"],
        { io: c1.io, transport },
      ),
    ).toBe(0);
    expect(c1.err).toEqual([]);
    expect(calls[0]).toEqual({
      tool: "rolesSet",
      input: { siteId: "site_1", principalId: "usr_alice", roles: ["approver", "reviewer"] },
    });

    const c2 = captureIo(tmp);
    expect(await runCli(["roles", "list", "--site", "site_1"], { io: c2.io, transport })).toBe(0);
    expect(c2.err).toEqual([]);
    expect(JSON.parse(c2.out.join("\n"))).toEqual({
      roles: [{ principalId: "usr_a", roles: ["approver"] }],
    });
  });

  it("#16596: flamingo org theme push <dir> and org theme pull <dir> manage file-based org themes with /npm/ token sheets", async () => {
    const themeDir = join(tmp, "macaw-theme");
    await mkdir(themeDir, { recursive: true });
    await writeFile(
      join(themeDir, "theme.jsonc"),
      `// LangChain Macaw theme
      {
        "appearance": "system",
        "stylesheets": ["/npm/@langchain/macaw@1.0.0/tokens.css"],
        "colors": { "primary": "#2563eb" },
      }`,
    );
    await writeFile(join(themeDir, "theme.css"), ":root { --radius: 6px; }\n");
    await writeFile(join(themeDir, "guidelines.md"), "Use Macaw semantic tokens.\n");

    const calls: Array<{ tool: string; input: unknown }> = [];
    const transport = makeMemoryTransport(makeFakeBackend(calls));

    // Offline --dry-run validates without calling server
    const dry = captureIo(tmp);
    expect(await runCli(["org", "theme", "push", "macaw-theme", "--dry-run"], { io: dry.io, transport })).toBe(0);
    expect(dry.err).toEqual([]);
    expect(calls).toEqual([]);
    const dryJson = JSON.parse(dry.out.join("\n")) as { dryRun: boolean; theme: Record<string, unknown> };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.theme).toMatchObject({
      appearance: "system",
      stylesheets: ["/npm/@langchain/macaw@1.0.0/tokens.css"],
      colors: { primary: "#2563eb" },
      customCss: ":root { --radius: 6px; }\n",
      guidelines: "Use Macaw semantic tokens.",
    });

    // Push applies theme via org_manage({ action: 'set_theme' })
    const pushed = captureIo(tmp);
    expect(await runCli(["org", "theme", "push", "macaw-theme"], { io: pushed.io, transport })).toBe(0);
    expect(pushed.err).toEqual([]);
    expect(calls.find((c) => c.tool === "orgThemeSet")).toEqual({
      tool: "orgThemeSet",
      input: {
        theme: {
          appearance: "system",
          stylesheets: ["/npm/@langchain/macaw@1.0.0/tokens.css"],
          colors: { primary: "#2563eb" },
          customCss: ":root { --radius: 6px; }\n",
          guidelines: "Use Macaw semantic tokens.",
        },
      },
    });

    // Pull splits theme back into theme.json, theme.css, and guidelines.md
    const pullDir = join(tmp, "pulled-theme");
    const pulled = captureIo(tmp);
    expect(await runCli(["org", "theme", "pull", pullDir], { io: pulled.io, transport })).toBe(0);
    expect(pulled.err).toEqual([]);
    expect(JSON.parse(await readFile(join(pullDir, "theme.json"), "utf8"))).toEqual({
      appearance: "system",
      stylesheets: ["/npm/@langchain/macaw@1.0.0/tokens.css"],
    });
    expect(await readFile(join(pullDir, "theme.css"), "utf8")).toBe(":root { --primary: #2563eb; }\n");
    expect(await readFile(join(pullDir, "guidelines.md"), "utf8")).toBe("Use Macaw semantic tokens.\n");
  });
});
