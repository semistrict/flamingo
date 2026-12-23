import { FlamingoError } from "@flamingo/protocol";

/**
 * What some commands need of the server and not every server has: `code` runs code and stored
 * bindings, `browser` renders pages. The local emulator has neither.
 */
export type ServerFeature = "code" | "browser";

const MISSING: Record<ServerFeature, { cannot: string; hint: string }> = {
  code: {
    cannot: "run code or stored bindings",
    hint: "Deploy the site to a hosted Flamingo to use them (the local emulator never runs them). An operator turns them on with a Dynamic Worker Loader binding named LOADER.",
  },
  browser: {
    cannot: "render pages",
    hint: "Open the site in a browser of your own, such as with Playwright, or deploy it to a hosted Flamingo (the local emulator never renders pages). An operator turns it on with the BROWSER binding or BROWSER_CDP_URL.",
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
