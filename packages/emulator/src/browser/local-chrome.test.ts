import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startEmulator, type EmulatorHandle } from "../emulator.ts";
import { findRunningEmulator } from "../running.ts";
import { findChrome } from "./find-chrome.ts";
import { localChrome } from "./local-chrome.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "flamingo-chrome-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutable(path: string, script = "#!/bin/sh\n"): string {
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

async function start(options: Parameters<typeof startEmulator>[0]): Promise<EmulatorHandle> {
  const emulator = await startEmulator({ dataDir: makeTempDir(), port: 0, ...options });
  cleanups.push(() => emulator.close());
  return emulator;
}

describe("findChrome", () => {
  it("takes the first browser on PATH, and CHROME_PATH over all of them", () => {
    const dir = makeTempDir();
    expect(findChrome({ PATH: dir }, "linux")).toBeNull();
    const chromium = makeExecutable(join(dir, "chromium"));
    expect(findChrome({ PATH: `/nowhere:${dir}` }, "linux")).toBe(chromium);
    const chrome = makeExecutable(join(dir, "google-chrome"));
    expect(findChrome({ PATH: dir }, "linux")).toBe(chrome);
    expect(findChrome({ PATH: dir, CHROME_PATH: chromium }, "linux")).toBe(chromium);
    expect(findChrome({ PATH: dir, CHROME_PATH: join(dir, "missing") }, "linux")).toBeNull();
  });
});

describe("localChrome", () => {
  it("says what a browser that does not start printed", async () => {
    const executable = makeExecutable(join(makeTempDir(), "chrome"), "#!/bin/sh\necho 'no display' >&2\nexit 3\n");
    const chrome = localChrome(executable);
    cleanups.push(() => chrome.close());
    await expect(chrome.fetch("http://cdp.internal/json/version")).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      message: expect.stringContaining("it exited (3)"),
      details: { executable, stderr: "no display" },
      hint: expect.stringMatching(/sandbox.*CHROME_PATH/),
    });
  });
});

describe("a running emulator", () => {
  it("can be found by its data directory until it closes", async () => {
    const dataDir = makeTempDir();
    expect(await findRunningEmulator(dataDir)).toBeNull();
    const emulator = await start({ dataDir, chromePath: null });
    expect(await findRunningEmulator(dataDir)).toEqual({
      url: emulator.url,
      siteId: emulator.siteId,
      upstream: null,
      ownerToken: emulator.asUser("owner").oauthToken,
    });
    await emulator.close();
    expect(await findRunningEmulator(dataDir)).toBeNull();
    // Left behind by one that crashed.
    writeFileSync(join(dataDir, "running.json"), JSON.stringify({ url: emulator.url, pid: 1 }));
    expect(await findRunningEmulator(dataDir)).toBeNull();
  });

  it("shows the user bar to people unless told not to", async () => {
    const siteDir = makeTempDir();
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><title>Bar</title>");
    const shellOf = async (userBar: boolean | undefined) => {
      const emulator = await start({ siteDir, userBar, chromePath: null });
      return (await fetch(emulator.siteUrl)).text();
    };
    expect(await shellOf(undefined)).toContain("/__flamingo/emulator-bar.js");
    expect(await shellOf(false)).not.toContain("/__flamingo/emulator-bar.js");
  });
});

// GitHub's Linux runners have Chrome; a machine without one cannot offer site_preview at all.
describe.skipIf(!findChrome())("site_preview with the Chrome on this machine", () => {
  it("renders the page on disk at the device's own size, with its data and without the user bar", async () => {
    const siteDir = makeTempDir();
    writeFileSync(
      join(siteDir, "index.html"),
      `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Local</title>
       <button id="grow" onclick="document.body.style.height='1500px'">Grow</button>
       <script type="module">
         import { createSiteClient } from "/__flamingo/client.js";
         const { site } = await createSiteClient();
         console.log("viewer " + site.viewer.name + " at " + innerWidth + "x" + innerHeight + "@" + devicePixelRatio);
       </script>`,
    );
    const emulator = await start({ siteDir });
    const profiles = () => readdirSync(tmpdir()).filter((name) => name.startsWith("flamingo-chrome-") && !name.includes("test"));
    const before = profiles();

    const preview = await emulator.asUser("owner").mcpCall<Record<string, unknown>>("site_preview", {
      siteId: emulator.siteId,
      device: "mobile",
      waitMs: 1000,
      actions: [{ op: "screenshot" }, { op: "click", selector: "#grow" }],
    });
    expect(preview).toMatchObject({
      title: "Local",
      width: 390,
      height: 1500,
      steps: [{ action: 1, height: 844 }],
      console: [{ type: "log", text: "viewer Local Owner at 390x844@2" }],
      pageErrors: [],
      failedRequests: [],
    });

    await expect(
      emulator.asUser("owner").mcpCall("site_preview", {
        siteId: emulator.siteId,
        actions: [{ op: "wait", selector: "#absent", ms: 50 }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY", details: { action: 1, selector: "#absent" } });

    await emulator.close();
    expect(profiles().filter((name) => !before.includes(name))).toEqual([]);
    // Starting a browser can take a busy machine longer than a test's usual 5 seconds.
  }, 30_000);

  it("fills and clicks in an app, which hears of it as of a person's typing", async () => {
    const siteDir = makeTempDir();
    writeFileSync(
      join(siteDir, "app.jsx"),
      `import { useState } from "react";
       export default function App() {
         const [text, setText] = useState("");
         return (
           <>
             <input value={text} onChange={(event) => setText(event.target.value)} onInput={({ nativeEvent }) => nativeEvent.isTrusted && console.log("typed")} />
             <input type="date" onChange={(event) => console.log("day " + event.target.value)} />
             <button>Cancel</button>
             <button disabled={!text} onClick={() => console.log("sent " + text)}>Send</button>
           </>
         );
       }`,
    );
    const emulator = await start({ siteDir });
    const preview = await emulator.asUser("owner").mcpCall<Record<string, unknown>>("site_preview", {
      siteId: emulator.siteId,
      actions: [
        { op: "fill", selector: "input", value: "first" },
        { op: "fill", selector: "input", value: "hello" },
        { op: "fill", selector: "input[type=date]", value: "2026-03-05" },
        { op: "click", selector: 'button:has-text("Send")' },
      ],
    });
    const said = (preview.console as Array<{ text: string }>).map(({ text }) => text);
    expect(said).toEqual(["typed", "typed", "day 2026-03-05", "sent hello"]);
    expect(preview).toMatchObject({ pageErrors: [], failedRequests: [] });
  }, 30_000);
});
