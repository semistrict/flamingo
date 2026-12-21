import path from "node:path";
import { startEmbedStack } from "./support/embed-stack.ts";
import { APP_DIR, buildWorker } from "./support/worker-process.ts";

/**
 * `pnpm embed:demo`: Flamingo on this machine with a side panel to embed, for an app under
 * development to test against (`packages/protocol/src/embed.ts` is the contract). Its sign-in page
 * is a stand-in where anyone can be anyone, so it listens on this machine only.
 */
const dir = path.join(APP_DIR, ".cloudflare/embed-demo");
const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

if (process.env.FLAMINGO_E2E_SKIP_BUILD !== "1") {
  console.log("Building Flamingo (FLAMINGO_E2E_SKIP_BUILD=1 reuses the last build)...");
  await buildWorker(path.resolve(APP_DIR, "../.."), path.join(dir, "build.log"));
}
const stack = await startEmbedStack({
  dir,
  ports: { flamingo: port("FLAMINGO_PORT", 8787), host: port("HOST_PORT", 8788), bouncer: port("BOUNCER_PORT", 8789) },
});
const panel = await stack.createPanel("Launch checklist");
await panel.db.collection("items").create({ text: "Write the post" });

console.log(`
Page         ${panel.url}
Embed        ${panel.url}?flamingo_embed=1
Sample host  ${stack.host.showing(panel.url)}

Sign in as Olive (owns the page), Remy (same organization) or Sam (another one).
Ctrl-C stops everything.`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void stack.stop().then(() => process.exit(0)));
}
