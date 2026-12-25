import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startEmulator, type EmulatorHandle, type SiteCompileEvent, type StartEmulatorOptions } from "./index.ts";

/** A project's site as a browser gets it from the emulator. */

const SHELL_SCRIPT = "/__flamingo/emulator-bar.js";
let projectDir: string;
let emulator: EmulatorHandle | undefined;
let sockets: WebSocket[];

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "flamingo-app-site-"));
  mkdirSync(join(projectDir, "site"));
  sockets = [];
});
afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  await emulator?.close();
  emulator = undefined;
  rmSync(projectDir, { recursive: true, force: true });
});

const save = (path: string, text: string) => writeFileSync(join(projectDir, path), text);

async function start(options: StartEmulatorOptions = {}): Promise<EmulatorHandle> {
  emulator = await startEmulator({
    port: 0,
    dataDir: join(projectDir, "data"),
    projectDir,
    siteDir: join(projectDir, "site"),
    chromePath: null,
    ...options,
  });
  return emulator;
}

async function getText(url: string): Promise<string> {
  const response = await fetch(url);
  expect(response.status, url).toBe(200);
  return response.text();
}

/** The address of the page in the shell's frame. */
async function pageUrl({ url, siteUrl }: EmulatorHandle): Promise<string> {
  const path = /\/sandbox\/[^"'\\\s<&?]+/.exec(await getText(siteUrl))?.[0];
  expect(path).toBeDefined();
  return new URL(path!, url).href;
}

/** What a shell hears from the emulator, in order. */
function listen({ url }: EmulatorHandle): string[] {
  const heard: string[] = [];
  const socket = new WebSocket(`${url.replace("http", "ws")}/_emulator/changes`);
  sockets.push(socket);
  socket.on("message", (data) => heard.push(String(data)));
  return heard;
}

describe("an app served from disk", () => {
  it("loads in a browser, down to React itself", async () => {
    save("site/app.jsx", `import { Page } from "flamingo/react";\nexport default () => <Page>Hello</Page>;\n`);
    const running = await start();
    const url = await pageUrl(running);
    const html = await getText(url);

    const { imports } = JSON.parse(/<script type="importmap">(.*?)<\/script>/.exec(html)![1]!) as { imports: Record<string, string> };
    expect(Object.keys(imports)).toEqual(expect.arrayContaining(["react", "react/jsx-runtime", "react-dom", "flamingo/react"]));
    const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map(([, href]) => href!);
    expect(preloads).toEqual(expect.arrayContaining(Object.values(imports)));
    for (const path of preloads) {
      const response = await fetch(new URL(path, running.url));
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toMatch(/javascript/);
    }
    const module = preloads.find((path) => path.endsWith("/app.jsx"))!;
    expect(await getText(new URL(module, running.url).href)).toContain("react/jsx-runtime");
  });

  it("says what does not compile, on the page and to whoever runs the emulator", async () => {
    save("site/app.jsx", "export default () => <p>;\n");
    const events: SiteCompileEvent[] = [];
    const running = await start({ onSiteCompile: (event) => events.push(event) });
    expect(events).toMatchObject([{ ok: false, errors: [{ path: "site/app.jsx", line: 1 }] }]);
    expect(await getText(await pageUrl(running))).toContain("site/app.jsx:1:");
  });
});

describe("open pages", () => {
  it("hear of a saved file, whatever the kind of site", async () => {
    save("site/index.html", "<title>One</title>");
    const running = await start({ watchSite: true, userBar: false });
    expect(await getText(running.siteUrl)).toContain(SHELL_SCRIPT);
    expect(await getText(`${running.url}${SHELL_SCRIPT}`)).toContain("location.reload()");

    const heard = listen(running);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    save("site/index.html", "<title>Two, longer</title>");
    await vi.waitFor(() => expect(heard).toHaveLength(2));
    expect(heard[1]).not.toBe(heard[0]);
    // One that lost its connection meanwhile sees that it is behind.
    const later = listen(running);
    await vi.waitFor(() => expect(later).toEqual([heard[1]]));
  });

  it("are left alone unless asked for, and then have no script to load", async () => {
    save("site/index.html", "<title>One</title>");
    expect(await getText((await start({ userBar: false })).siteUrl)).not.toContain(SHELL_SCRIPT);
  });
});
