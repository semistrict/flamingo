import path from "node:path";
import { OLIVE, startEmbedStack } from "./support/embed-stack.ts";
import { APP_DIR, buildWorker } from "./support/worker-process.ts";

/**
 * `pnpm embed:demo`: Flamingo on this machine with a side panel to embed, for an app under
 * development to test against (`packages/protocol/src/embed.ts` is the contract). The app here, which
 * vouches for its users, is a stand-in where anyone can be anyone: it all listens on this machine only.
 */
const dir = path.join(APP_DIR, ".cloudflare/embed-demo");
const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

if (process.env.FLAMINGO_E2E_SKIP_BUILD !== "1") {
  console.log("Building Flamingo (FLAMINGO_E2E_SKIP_BUILD=1 reuses the last build)...");
  await buildWorker(path.resolve(APP_DIR, "../.."), path.join(dir, "build.log"));
}
const stack = await startEmbedStack({
  dir,
  ports: { flamingo: port("FLAMINGO_PORT", 8787), host: port("HOST_PORT", 8788), issuer: port("ISSUER_PORT", 8789) },
});
const panel = await stack.createPanel("Launch checklist");
await panel.db.collection("items").create({ text: "Write the post" });

console.log(`
Page         ${panel.url}
Embed        ${panel.url}?flamingo_embed=1
Sample host  ${stack.host.showing(OLIVE, panel.url)}

Issuer       ${stack.issuer.url}

Choose in the sample host who is signed in to it: Olive (owns the page), Remy (same organization),
Sam (another one) or nobody.
Ctrl-C stops everything.`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void stack.stop().then(() => process.exit(0)));
}
