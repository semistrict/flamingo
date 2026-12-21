import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EMBED_PARAMETER, EMBED_PROTOCOL } from "@flamingo/protocol";

/**
 * An app that shows Flamingo pages as its panels, speaking the host's side of the contract in
 * `packages/protocol/src/embed.ts`, on `localhost`: another site than a Worker on `127.0.0.1`, so
 * its frames are third-party ones.
 *
 * `/?page=<url>[&page=<url>][&sandbox=1]` shows each page in a panel (whose frame is sandboxed); `window.panels[n]` has what its frame sent
 * (`messages`), its latest `state` and `tools`, and `request(message)` / `send(message)`.
 */
export interface EmbedHost {
  origin: string;
  /** The address that shows `pages` side by side. */
  showing(...pages: string[]): string;
  stop(): Promise<void>;
}

const HTML = `<!doctype html>
<html lang="en" style="color-scheme: dark">
<meta charset="utf-8">
<title>A host app</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; background: rgb(10, 20, 30); color: #eee; font: 14px system-ui; }
  section { flex: 1; display: flex; flex-direction: column; }
  iframe { flex: 1; border: 0; min-height: 420px; }
  pre { margin: 0; padding: 8px; max-height: 30vh; overflow: auto; }
</style>
<script>
  const PROTOCOL = ${JSON.stringify(EMBED_PROTOCOL)};
  window.panels = [];
  function panel(pageUrl) {
    const url = new URL(pageUrl);
    url.searchParams.set(${JSON.stringify(EMBED_PARAMETER)}, "1");
    const section = document.createElement("section");
    const frame = document.createElement("iframe");
    const log = document.createElement("pre");
    frame.allow = "clipboard-write; fullscreen";
    if (new URLSearchParams(location.search).has("sandbox")) {
      frame.sandbox = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms";
    }
    const waiting = new Map();
    let port = null, nextId = 1;
    const self = {
      frame, messages: [], states: [], state: null, tools: [], readies: 0,
      send: (message) => port.postMessage(message),
      request(message) {
        const id = message.id ?? "r" + nextId++;
        return new Promise((resolve) => { waiting.set(id, resolve); port.postMessage({ ...message, id }); });
      },
    };
    addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow || event.origin !== url.origin) return;
      if (event.data?.protocol !== PROTOCOL || event.data.type !== "ready") return;
      self.readies++;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = ({ data }) => {
        self.messages.push(data);
        if (data.type === "state") self.states.push(self.state = data.state);
        if (data.type === "tools") self.tools = data.tools;
        if (data.id !== undefined) { waiting.get(data.id)?.(data); waiting.delete(data.id); }
        log.textContent = JSON.stringify(data) + "\\n" + log.textContent.slice(0, 4000);
      };
      frame.contentWindow.postMessage({
        protocol: PROTOCOL, type: "init", appearance: "dark",
        tokens: { background: "rgb(10, 20, 30)", foreground: "rgb(200, 210, 220)" },
        context: { threadId: "thread-1", title: "Plan the launch" },
      }, url.origin, [channel.port2]);
    });
    frame.src = url.href;
    section.append(frame, log);
    document.body.append(section);
    window.panels.push(self);
  }
  addEventListener("DOMContentLoaded", () => new URLSearchParams(location.search).getAll("page").forEach(panel));
</script>
<body></body>
</html>`;

export async function startEmbedHost(port = 0): Promise<EmbedHost> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(HTML);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "localhost", resolve);
  });
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    showing: (...pages) => `${origin}/?${new URLSearchParams(pages.map((page) => ["page", page]))}`,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
