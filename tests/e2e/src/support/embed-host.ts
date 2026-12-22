import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { EMBED_PARAMETER, EMBED_PROTOCOL, type EmbedIdentityRefusal } from "@flamingo/protocol";
import type { FakeIssuer, VouchedPerson } from "./fake-issuer.ts";

/**
 * An app that shows Flamingo pages as its panels, speaking the host's side of the contract in
 * `packages/protocol/src/embed.ts`, on `localhost`: another site than a Worker on `127.0.0.1`, so
 * its frames are third-party ones.
 *
 * `/?as=<name>&page=<url>[&page=<url>][&sandbox=1]` shows each page in a panel (whose frame is
 * sandboxed), to one of the app's people or, without `as`, to somebody who has not signed in.
 * `window.panels[n]` has what its frame sent (`messages`), its latest `state` and `tools`, and
 * `request(message)` / `send(message)`. `window.viewer` is who is looking; it may also be a reason
 * for not saying (`EmbedIdentityRefusal`), or `silent` for not answering.
 */
export interface EmbedHost {
  origin: string;
  /** The address that shows `pages` side by side to `viewer`. */
  showing(viewer: VouchedPerson | null, ...pages: string[]): string;
  stop(): Promise<void>;
}

type IdentityAnswer = { ok: true; assertion: string } | { ok: false; reason: EmbedIdentityRefusal };

const html = (people: VouchedPerson[]) => `<!doctype html>
<html lang="en" style="color-scheme: dark">
<meta charset="utf-8">
<title>A host app</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: rgb(10, 20, 30); color: #eee; font: 14px system-ui; }
  header { padding: 8px; }
  main { flex: 1; display: flex; }
  section { flex: 1; display: flex; flex-direction: column; }
  iframe { flex: 1; border: 0; min-height: 420px; }
  pre { margin: 0; padding: 8px; max-height: 30vh; overflow: auto; }
</style>
<script>
  const PROTOCOL = ${JSON.stringify(EMBED_PROTOCOL)};
  const query = new URLSearchParams(location.search);
  window.panels = [];
  window.viewer = query.get("as") ?? "signed-out";

  /** The app's own server vouches for whoever is signed in to it. */
  async function identity(flamingo, organization) {
    if (viewer === "silent") return null;
    if (["signed-out", "not-member", "unavailable"].includes(viewer)) return { ok: false, reason: viewer };
    const res = await fetch("/identity", { method: "POST", body: JSON.stringify({ viewer, flamingo, organization }) });
    return res.json();
  }

  function panel(pageUrl) {
    const url = new URL(pageUrl);
    url.searchParams.set(${JSON.stringify(EMBED_PARAMETER)}, "1");
    const section = document.createElement("section");
    const frame = document.createElement("iframe");
    const log = document.createElement("pre");
    frame.allow = "clipboard-write; fullscreen";
    if (query.has("sandbox")) {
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
      port.onmessage = async ({ data }) => {
        self.messages.push(data);
        log.textContent = JSON.stringify(data) + "\\n" + log.textContent.slice(0, 4000);
        if (data.type === "state") self.states.push(self.state = data.state);
        if (data.type === "tools") self.tools = data.tools;
        if (data.type === "identity-request") {
          const answer = await identity(url.origin, data.organization);
          if (answer) channel.port1.postMessage({ type: "identity", id: data.id, ...answer });
        } else if (data.id !== undefined) { waiting.get(data.id)?.(data); waiting.delete(data.id); }
      };
      frame.contentWindow.postMessage({
        protocol: PROTOCOL, type: "init", appearance: "dark",
        tokens: { background: "rgb(10, 20, 30)", foreground: "rgb(200, 210, 220)" },
        context: { threadId: "thread-1", title: "Plan the launch" },
      }, url.origin, [channel.port2]);
    });
    frame.src = url.href;
    section.append(frame, log);
    document.querySelector("main").append(section);
    window.panels.push(self);
  }

  addEventListener("DOMContentLoaded", () => {
    const signedInAs = document.querySelector("select");
    signedInAs.value = viewer;
    signedInAs.onchange = () => { query.set("as", signedInAs.value); location.search = query; };
    query.getAll("page").forEach(panel);
  });
</script>
<body>
<header><label>Signed in to this app: <select>
  <option value="signed-out">nobody</option>
  ${people.map(({ name, org }) => `<option value="${name}">${name} (${org.role} of ${org.name})</option>`).join("\n  ")}
</select></label></header>
<main></main>
</body>
</html>`;

export async function startEmbedHost(issuer: FakeIssuer, people: VouchedPerson[], port = 0): Promise<EmbedHost> {
  const identity = ({ viewer, flamingo, organization }: Record<string, string>): IdentityAnswer => {
    const person = people.find(({ name }) => name === viewer);
    if (!person) return { ok: false, reason: "signed-out" };
    if (issuer.organizationId(person.org.id) !== organization) return { ok: false, reason: "not-member" };
    return { ok: true, assertion: issuer.assertion(person, `${flamingo}/v1/embed`) };
  };
  const server = createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/identity") {
      const answer = identity(JSON.parse(await bodyOf(req)) as Record<string, string>);
      return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html(people));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "localhost", resolve);
  });
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    showing: (viewer, ...pages) =>
      `${origin}/?${new URLSearchParams([...(viewer ? [["as", viewer.name]] : []), ...pages.map((page) => ["page", page])])}`,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}
