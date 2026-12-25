import { FlamingoError } from "@flamingo/protocol";

/**
 * What some commands need of the server and not every server has: `code` runs code and stored
 * bindings, `browser` renders pages. The local emulator never has `code`, and has `browser` where
 * the machine has a Chrome.
 */
export type ServerFeature = "code" | "browser";

const MISSING: Record<ServerFeature, { cannot: string; hint: string }> = {
  code: {
    cannot: "run code or stored bindings",
    hint: "Deploy the site to a hosted Flamingo to use them (the local emulator never runs them). An operator turns them on with a Dynamic Worker Loader binding named LOADER.",
  },
  browser: {
    cannot: "render pages",
    hint: "Look at the page on your own machine instead: `npx @semistrict/flamingo dev` serves the project at a local address, and `npx @semistrict/flamingo dev preview --out page.png` takes a screenshot of it with the Chrome installed there (CHROME_PATH names another one). An operator turns this on for a server with the BROWSER binding or BROWSER_CDP_URL.",
  },
};

/** Refuses what needs a feature this server does not have. */
export function missingFeatureError(feature: ServerFeature, commandName?: string): FlamingoError {
  const { cannot, hint } = MISSING[feature];
  return new FlamingoError(
    "NOT_FOUND",
    `This Flamingo server cannot ${cannot}${commandName ? `, so it has no ${commandName}` : ""}.`,
    { details: { ...(commandName ? { command: commandName } : {}), missingFeature: feature }, hint },
  );
}
