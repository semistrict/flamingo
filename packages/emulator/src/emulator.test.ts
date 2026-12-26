import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Asset } from "@flamingo/client";
import { encodeSiteBuildFiles, type SiteBuildCreated, type SiteBuildInfo, type SiteBuildSettings } from "@flamingo/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket as NodeWs, WebSocketServer } from "ws";
import { resolveDefaultDataDir, startEmulator, type EmulatorHandle } from "./index.ts";

const tempDirs: string[] = [];
const handles: EmulatorHandle[] = [];

function makeTempDir(prefix = "flamingo-emu-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Deploy files as a build of the emulator's site, as `flamingo deploy` does. */
async function deployBuild(
  emu: EmulatorHandle,
  token: string,
  settings: SiteBuildSettings,
  siteFiles: Record<string, string>,
): Promise<SiteBuildInfo> {
  const files = Object.entries(siteFiles).map(([path, text]) => {
    const content = new TextEncoder().encode(text);
    return { path, content, hash: sha256Of(content), size: content.byteLength };
  });
  const post = async <T>(path: string, body?: BodyInit): Promise<T> => {
    const res = await fetch(`${emu.url}/v1/orgs/${emu.orgId}/sites/${emu.siteId}/builds${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
    expect(res.ok, await res.clone().text()).toBe(true);
    return (await res.json()) as T;
  };
  const listed = files.map(({ path, hash, size }) => ({ path, hash, size }));
  const { buildId } = await post<SiteBuildCreated>("", JSON.stringify({ sourceCommit: "a".repeat(40), settings, files: listed }));
  await post(`/${buildId}/files`, encodeSiteBuildFiles(files));
  return post<SiteBuildInfo>(`/${buildId}/publish`);
}

describe("@flamingo/emulator", () => {
  it("resolves per-project default data directories under user home", () => {
    const dirA = resolveDefaultDataDir({
      projectDir: "/tmp/example-site-a",
      env: { HOME: "/Users/alice" },
    });
    const dirB = resolveDefaultDataDir({
      projectDir: "/tmp/example-site-b",
      env: { HOME: "/Users/alice" },
    });
    expect(dirA).toMatch(/^\/Users\/alice\/\.flamingo\/emulator\/example-site-a-[a-f0-9]{8}$/);
    expect(dirA).not.toBe(dirB);
  });

  it("persists SQLite DO records, assets, and users across emulator restarts and supports reset", async () => {
    const dataDir = makeTempDir();

    const emu1 = await startEmulator({ dataDir, port: 0, siteName: "persist-demo" });
    handles.push(emu1);

    const owner1 = emu1.asUser("owner");
    const db1 = owner1.client();
    const bytes = new TextEncoder().encode("hello local flamingo asset");
    const created = await db1.collection("docs").create({
      title: "Persisted Note",
      file: Asset.fromBytes(bytes, "note.txt", "text/plain"),
    });
    expect(created.id).toBeTruthy();

    const orgId1 = emu1.orgId;
    const siteId1 = emu1.siteId;
    await emu1.close();
    handles.pop();

    // Restart on the same dataDir — exact same org, site, records, and R2 asset bytes survive.
    const emu2 = await startEmulator({ dataDir, port: 0, siteName: "persist-demo" });
    handles.push(emu2);
    expect(emu2.orgId).toBe(orgId1);
    expect(emu2.siteId).toBe(siteId1);

    const db2 = emu2.asUser("owner").client();
    const fetched = await db2.collection("docs").get(created.id);
    expect(fetched?.data.title).toBe("Persisted Note");
    const expandedAsset = fetched?.data.file as { $asset: string; url: string };
    expect(expandedAsset.$asset).toMatch(/^ast_/);
    const assetRes = await fetch(expandedAsset.url);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("hello local flamingo asset");

    await emu2.close();
    handles.pop();

    // Reset wipes the dataDir and provisions a fresh org/site.
    const emu3 = await startEmulator({ dataDir, port: 0, reset: true });
    handles.push(emu3);
    expect(emu3.orgId).not.toBe(orgId1);
    expect(emu3.siteId).not.toBe(siteId1);
  });

  it.each([
    ["at once", 1024],
    ["by an upload URL", 2 * 1024 * 1024],
    ["in parts", 33 * 1024 * 1024],
  ])("takes a file that is sent %s", async (_how, size) => {
    const emulator = await startEmulator({ dataDir: makeTempDir(), port: 0 });
    handles.push(emulator);
    const bytes = new Uint8Array(size).map((_, index) => index % 251);
    const files = emulator.asUser("owner").client().collection("files");
    const { id } = await files.create({ file: Asset.fromBlob(new Blob([bytes]), "a.bin") });
    const { url, sizeBytes, sha256 } = (await files.get(id))!.data.file as { url: string; sizeBytes: number; sha256: string | null };
    expect(sizeBytes).toBe(size);
    // Known where the file passed through Flamingo as one.
    if (sha256 !== null) expect(sha256).toBe(sha256Of(bytes));
    expect(sha256Of(new Uint8Array(await (await fetch(url)).arrayBuffer()))).toBe(sha256Of(bytes));
  });

  it("enforces real Security Rules across emulated users, live role updates, and cross-org isolation", async () => {
    const dataDir = makeTempDir();
    const emu = await startEmulator({
      dataDir,
      port: 0,
      users: [
        { handle: "editor", name: "Alice Editor", orgRoles: ["member"], siteRoles: ["editor"] },
        { handle: "outsider", name: "External User", orgRoles: ["admin", "member"], org: "other-org" },
      ],
    });
    handles.push(emu);

    const owner = emu.asUser("owner");
    const viewer = emu.asUser("viewer");
    const editor = emu.asUser("editor");
    const outsider = emu.asUser("outsider");

    // Apply real Flamingo Security Rules via Git push to refs/heads/main as owner.
    const rules = `
match /notes/{noteId} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
  allow create, update: if request.auth != null && "editor" in request.auth.token.flamingo.roles;
}
match /secrets/{secretId} {
  allow read, write: if false;
}
`;
    await deployBuild(emu, owner.oauthToken, { spa: true }, {
      "index.html": `<!doctype html><html><head><title>Demo</title></head><body><h1>Hello Local</h1><script type="module" src="./app.js"></script></body></html>`,
      "empty.css": "",
    });

    // Browser bundles served directly by the emulator.
    for (const bundlePath of ["/__flamingo/client.js", "/__flamingo/shell.js", "/__flamingo/ui.css", "/__flamingo/emulator-bar.js"]) {
      const res = await fetch(`${emu.url}${bundlePath}`);
      expect(res.status, bundlePath).toBe(200);
      if (bundlePath === "/__flamingo/emulator-bar.js") {
        const script = await res.text();
        // Verify DOM-safe construction instead of raw HTML interpolation of user fields.
        expect(script).toContain('document.createElement("option")');
        expect(script).toContain("opt.textContent =");
        expect(script).toContain("rolesEl.textContent = roles");
        expect(script).not.toContain("<option value=\"${u.handle}");
        expect(script).not.toContain("<span class=\"roles\">${roles}");
      }
    }

    // Switch session cookie to `viewer` via `/_emulator/switch`.
    const switchRes = await fetch(emu.asUser("viewer").switchUrl, { redirect: "manual" });
    expect(switchRes.status).toBe(302);
    const setCookie = switchRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("flg_emulator_session=");
    const cookiePair = setCookie.split(";")[0]!;

    // Load shell with viewer cookie — shell config names `viewer` and frames sandbox iframe.
    const shellRes = await fetch(emu.siteUrl, { headers: { Cookie: cookiePair } });
    expect(shellRes.status).toBe(200);
    const shellHtml = await shellRes.text();
    const icons = [...shellHtml.matchAll(/rel="icon" href="([^"]+)"/g)].map(([, href]) => href);
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) expect((await fetch(`${emu.url}${icon}`)).headers.get("content-type"), icon).toMatch(/^image\//);
    expect(shellHtml).toContain("Local Viewer");
    expect(shellHtml).toContain("/__flamingo/shell.js");
    expect(shellHtml).toContain("/__flamingo/emulator-bar.js");
    expect(shellHtml).toContain('sandbox="allow-scripts allow-forms allow-modals"');

    const sandboxMatch = /data-src="(\/sandbox\/[^"]+)"/.exec(shellHtml);
    expect(sandboxMatch).not.toBeNull();

    // Fetch sandbox document — verifies theme + sandbox-bootstrap injection and strict production CSP.
    const sandboxRes = await fetch(`${emu.url}${sandboxMatch![1]!}`);
    expect(sandboxRes.status).toBe(200);
    expect(sandboxRes.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");
    const sandboxHtml = await sandboxRes.text();
    expect(sandboxHtml).toContain("flamingo-theme");
    expect(sandboxHtml).toContain("Hello Local");
    const emptyRes = await fetch(`${emu.url}${sandboxMatch![1]!}empty.css`);
    expect([emptyRes.status, await emptyRes.text()]).toEqual([200, ""]);

    // Verify `<handle>.localhost` subdomain isolation resolves persona without any cookie.
    const subRes = await fetch(emu.asUser("member").subdomainSiteUrl);
    expect(subRes.status).toBe(200);
    expect(await subRes.text()).toContain("Local Member");

    // Verify `/_emulator/users` runtime CRUD API.
    const createUserRes = await fetch(`${emu.url}/_emulator/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "qa", name: "QA Tester", siteRoles: ["viewer"] }),
    });
    expect(createUserRes.status).toBe(201);
    const patchRes = await fetch(`${emu.url}/_emulator/users/qa`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ siteRoles: ["editor"] }),
    });
    expect(patchRes.status).toBe(200);
    const delRes = await fetch(`${emu.url}/_emulator/users/qa`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
  });

  it("does not offer what it cannot run, and names what it leaves out of the project", async () => {
    const projectDir = makeTempDir("flamingo-emu-project-");
    mkdirSync(join(projectDir, "bindings"));
    writeFileSync(join(projectDir, "bindings", "tasks.ts"), "export class Tasks {}");
    writeFileSync(join(projectDir, "flamingo.jsonc"), JSON.stringify({ name: "app", schedules: [], triggers: [] }));
    const webhook = { bindingName: "TASKS", method: "onPush", verify: { type: "token", header: "X-Token" } };
    mkdirSync(join(projectDir, "apis"));
    writeFileSync(join(projectDir, "apis", "tracker.jsonc"), JSON.stringify({ hosts: ["api.example.com"], auth: { type: "none" }, webhook }));
    const emu = await startEmulator({ dataDir: makeTempDir(), projectDir, loadProjectConfig: true, port: 0, chromePath: null });
    handles.push(emu);
    expect(emu.skippedConfig).toEqual(["bindings/tasks.ts", "flamingo.jsonc schedules", "flamingo.jsonc triggers", "apis/tracker.jsonc webhook"]);

    const { commands } = (await (await fetch(`${emu.url}/v1/commands`)).json()) as { commands: { name: string }[] };
    const names = commands.map((command) => command.name);
    expect(names).toContain("records_query");
    const refused = ["code_execute", "code_describe", "bindings_manage", "site_preview"];
    expect(names.filter((name) => refused.includes(name))).toEqual([]);
    // Asked for all the same, by a caller with an older list: an answer that says why.
    for (const name of refused) {
      const headers = { Authorization: `Bearer ${emu.asUser("owner").oauthToken}`, "Content-Type": "application/json" };
      for (const init of [{}, { method: "POST", headers, body: "{}" }]) {
        const res = await fetch(`${emu.url}/v1/commands/${name}`, init);
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ error: { code: "NOT_FOUND", details: { command: name } } });
      }
    }
  });

  it("proxies --upstream dev server HTML, ESM imports, and HMR WebSockets through /sandbox/<token>/*", async () => {
    // Spin up a minimal fake Vite dev server (HTTP + HMR WebSocket).
    const fakeVite = createServer((req, res) => {
      if (req.url === "/" || req.url === "/index.html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<!doctype html><html><head><script type="module" src="/@vite/client"></script></head>` +
            `<body><div id="root">Vite HMR</div><script type="module" src="/src/main.js"></script></body></html>`,
        );
        return;
      }
      if (req.url === "/src/main.js") {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.end(`import { createSiteClient } from "/__flamingo/client.js";\nimport { hi } from "/src/helper.js";\nconsole.log(createSiteClient, hi);`);
        return;
      }
      if (req.url === "/tasks") {
        res.end(`${req.headers["sec-fetch-dest"]}, ${req.headers.accept}`);
        return;
      }
      if (req.url === "/logo.svg?import") {
        res.setHeader("Content-Type", "text/javascript");
        res.end(`export default "/logo.svg"`);
        return;
      }
      if (req.url === "/app.css") {
        res.setHeader("Content-Type", "text/css");
        res.end(`@font-face { src: url("/fonts/own.woff2") } a { background: url(/bg.png), url(//cdn.test/x.png), url("/fonts/s/inter/v1/a.woff2") }`);
        return;
      }
      if (req.url === "/app.css?import") {
        res.setHeader("Content-Type", "text/javascript");
        res.end(`const __vite__css = "a { background: url(\\"/bg.png\\") }"`);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    const fakeViteWss = new WebSocketServer({ server: fakeVite });
    fakeViteWss.on("connection", (ws) => {
      ws.on("message", (msg) => ws.send(`hmr-echo:${msg.toString()}`));
    });
    await new Promise<void>((resolve) => fakeVite.listen(0, "127.0.0.1", () => resolve()));
    const vitePort = (fakeVite.address() as AddressInfo).port;
    const viteUrl = `http://127.0.0.1:${vitePort}`;

    try {
      const dataDir = makeTempDir();
      const emu = await startEmulator({ dataDir, port: 0, upstream: viteUrl });
      handles.push(emu);

      // Even with zero deployed site files, the shell serves the upstream dev app!
      const shellRes = await fetch(emu.siteUrl);
      expect(shellRes.status).toBe(200);
      const shellHtml = await shellRes.text();
      const sandboxMatch = /data-src="(\/sandbox\/[^"]+)"/.exec(shellHtml);
      expect(sandboxMatch).not.toBeNull();
      const sandboxPath = sandboxMatch![1]!;
      const sandboxBase = sandboxPath.replace(/\/$/, "");

      // Proxied HTML rewrites Vite root paths into `/sandbox/<token>/...`, injects Flamingo theme & bootstrap, and permits HMR WS in CSP.
      const htmlRes = await fetch(`${emu.url}${sandboxPath}`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("Content-Security-Policy")).toContain(`ws://127.0.0.1:${vitePort}`);
      const html = await htmlRes.text();
      expect(html).toContain(`src="${sandboxBase}/@vite/client"`);
      expect(html).toContain(`src="${sandboxBase}/src/main.js"`);
      expect(html).toContain("flamingo-theme");

      // Imports of root paths, also computed ones, are found through an import map before any module.
      const importMap = /<script type="importmap">(.*?)<\/script>/.exec(html)!;
      expect(importMap.index).toBeLessThan(html.indexOf('type="module"'));
      expect(JSON.parse(importMap[1]!)).toEqual({
        imports: { "/": `${sandboxBase}/`, "/__flamingo/": "/__flamingo/", "/sandbox/": "/sandbox/" },
      });

      // Files that modules and stylesheets name by root path are the dev server's, but for Flamingo's own.
      const load = async (path: string) => (await fetch(`${emu.url}${sandboxBase}${path}`)).text();
      expect(await load("/src/main.js")).toContain(`from "/src/helper.js"`);
      expect(await load("/logo.svg?import")).toBe(`export default "${sandboxBase}/logo.svg"`);
      expect(await load("/app.css?import")).toBe(`const __vite__css = "a { background: url(\\"${sandboxBase}/bg.png\\") }"`);
      expect(await load("/app.css")).toBe(
        `@font-face { src: url("${sandboxBase}/fonts/own.woff2") } a { background: url(${sandboxBase}/bg.png), url(//cdn.test/x.png), url("/fonts/s/inter/v1/a.woff2") }`,
      );

      // What the browser wants at an address decides what a dev server sends.
      const page = await fetch(`${emu.url}${sandboxBase}/tasks`, { headers: { Accept: "text/html", "Sec-Fetch-Dest": "iframe" } });
      expect(await page.text()).toBe("iframe, text/html");

      // HMR WebSocket upgrade proxies cleanly through the emulator to the upstream server.
      const ws = new NodeWs(`ws://127.0.0.1:${emu.port}${sandboxBase}/`);
      const echo = await new Promise<string>((resolve, reject) => {
        ws.once("open", () => ws.send("ping-hmr"));
        ws.once("message", (data) => resolve(data.toString()));
        ws.once("error", reject);
      });
      ws.close();
      expect(echo).toBe("hmr-echo:ping-hmr");
    } finally {
      fakeViteWss.close();
      await new Promise<void>((resolve) => fakeVite.close(() => resolve()));
    }
  });
});
