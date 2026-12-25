import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Asset } from "@flamingo/client";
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
    const { buildGitTreeFromFiles, buildPackfile, concatBytes, createGitCommit, encodePktLine, FLUSH_PKT, ZERO_OID } =
      await import("@flamingo/core/git");
    const files = new Map<string, string>([["flamingo.rules", rules]]);
    const { rootTreeOid, objects } = buildGitTreeFromFiles(files);
    const commit = createGitCommit({ tree: rootTreeOid, parents: [], message: "Deploy security rules" });
    const pack = buildPackfile([...objects, commit]);
    const pushBody = concatBytes([encodePktLine(`${ZERO_OID} ${commit.oid} refs/heads/main\0report-status\n`), FLUSH_PKT, pack]);
    const pushRes = await fetch(`${emu.gitUrl}/git-receive-pack`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.oauthToken}`,
        "Content-Type": "application/x-git-receive-pack-request",
      },
      body: pushBody as BodyInit,
    });
    expect(pushRes.status).toBe(200);
    expect(await pushRes.text()).toContain("ok refs/heads/main");

    // Owner bypasses rules and can write both /notes and /secrets.
    const ownerDb = owner.client();
    const note = await ownerDb.collection("notes").create({ text: "Team update" });
    await ownerDb.collection("secrets").create({ code: "top-secret" });

    // Viewer can read /notes, cannot write /notes, and cannot read /secrets.
    const viewerDb = viewer.client();
    const viewerRead = await viewerDb.collection("notes").get(note.id);
    expect(viewerRead?.data.text).toBe("Team update");
    await expect(viewerDb.collection("notes").create({ text: "unauthorized" })).rejects.toMatchObject({
      code: "RULE_DENIED",
    });
    await expect(viewerDb.collection("secrets").query({})).rejects.toMatchObject({
      code: "RULE_DENIED",
    });

    // Editor CAN create in /notes, still cannot read /secrets.
    const editorDb = editor.client();
    const editorNote = await editorDb.collection("notes").create({ text: "Editor note" });
    expect(editorNote.data.text).toBe("Editor note");
    await expect(editorDb.collection("secrets").query({})).rejects.toMatchObject({
      code: "RULE_DENIED",
    });

    // Promote viewer -> editor live and verify write immediately succeeds.
    await emu.updateUserRoles("viewer", { siteRoles: ["editor"] });
    const promotedNote = await viewerDb.collection("notes").create({ text: "Now allowed" });
    expect(promotedNote.data.text).toBe("Now allowed");

    // Outsider in another org is rejected by ORG_MISMATCH on the hosted site shell.
    const outsiderShellRes = await fetch(emu.siteUrl, {
      headers: { Cookie: outsider.cookieHeader },
    });
    expect(outsiderShellRes.status).toBe(403);
  });

  it("delivers real-time LiveQuery WebSocket updates between two emulated users", async () => {
    const dataDir = makeTempDir();
    const emu = await startEmulator({ dataDir, port: 0 });
    handles.push(emu);

    const owner = emu.asUser("owner");
    const viewer = emu.asUser("viewer");

    const viewerClient = viewer.client();
    const received: Array<{ title?: string }> = [];

    const live = viewerClient.collection("tasks").live();
    let resolveUpdate!: () => void;
    const gotUpdate = new Promise<void>((resolve) => {
      resolveUpdate = resolve;
    });

    const unsub = live.subscribe((state) => {
      received.length = 0;
      for (const r of state.records) received.push(r.data as { title?: string });
      if (received.some((r) => r.title === "Realtime from owner")) {
        resolveUpdate();
      }
    });

    try {
      // Wait briefly for subscription to open, then mutate as owner.
      await new Promise((r) => setTimeout(r, 150));
      await owner.client().collection("tasks").create({ title: "Realtime from owner" });
      await Promise.race([
        gotUpdate,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for LiveQuery update")), 5000)),
      ]);
      expect(received.some((r) => r.title === "Realtime from owner")).toBe(true);
    } finally {
      unsub();
      live.close();
    }
  });

  it("serves hosted site shell, strict sandbox iframe, browser bundles, and multi-user cookie/subdomain switching", async () => {
    const dataDir = makeTempDir();
    const emu = await startEmulator({ dataDir, port: 0 });
    handles.push(emu);

    const owner = emu.asUser("owner");
    const { buildGitTreeFromFiles, buildPackfile, concatBytes, createGitCommit, encodePktLine, FLUSH_PKT, ZERO_OID } =
      await import("@flamingo/core/git");
    const deployFiles = new Map<string, Uint8Array>([
      [
        "index.html",
        new TextEncoder().encode(
          `<!doctype html><html><head><title>Demo</title></head><body><h1>Hello Local</h1><script type="module" src="./app.js"></script></body></html>`,
        ),
      ],
      [".flamingo-deploy.json", new TextEncoder().encode(JSON.stringify({ spa: true }))],
    ]);
    const built = buildGitTreeFromFiles(deployFiles);
    const commit = createGitCommit({
      tree: built.rootTreeOid,
      parents: [],
      author: "Emulator Test <test@flamingo.local> 1734652800 +0000",
      committer: "Emulator Test <test@flamingo.local> 1734652800 +0000",
      message: "deploy demo site",
    });
    const pack = buildPackfile([...built.objects, commit]);
    const receiveBody = concatBytes([
      encodePktLine(`${ZERO_OID} ${commit.oid} refs/flamingo/deploy\0report-status\n`),
      FLUSH_PKT,
      pack,
    ]);
    const pushRes = await fetch(`${emu.gitUrl}/git-receive-pack`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.oauthToken}`,
        "Content-Type": "application/x-git-receive-pack-request",
      },
      body: new Uint8Array(receiveBody),
    });
    expect(pushRes.status, await pushRes.clone().text()).toBe(200);

    // Browser bundles served directly by the emulator.
    for (const bundlePath of ["/__flamingo/client.js", "/__flamingo/shell.js", "/__flamingo/ui.js", "/__flamingo/ui.css", "/__flamingo/emulator-bar.js"]) {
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

      // Proxied JS rewrites `/src/helper.js` into sandboxBase while keeping `/__flamingo/client.js` untouched.
      const jsRes = await fetch(`${emu.url}${sandboxBase}/src/main.js`);
      expect(jsRes.status).toBe(200);
      const js = await jsRes.text();
      expect(js).toContain(`from "/__flamingo/client.js"`);
      expect(js).toContain(`from "${sandboxBase}/src/helper.js"`);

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
