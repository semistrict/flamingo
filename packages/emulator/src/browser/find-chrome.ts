import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

type Environment = Record<string, string | undefined>;

const MAC_APPS = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Chromium.app/Contents/MacOS/Chromium",
  "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
  "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
];

const WINDOWS_APPS = [
  "Google\\Chrome\\Application\\chrome.exe",
  "Chromium\\Application\\chrome.exe",
  "Microsoft\\Edge\\Application\\msedge.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
];

const COMMANDS = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
];

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidates(env: Environment, platform: NodeJS.Platform): string[] {
  if (platform === "darwin") {
    return ["/Applications", join(env.HOME?.trim() || homedir(), "Applications")].flatMap((dir) =>
      MAC_APPS.map((app) => join(dir, app)),
    );
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((dir) => dir !== undefined);
    return roots.flatMap((dir) => WINDOWS_APPS.map((app) => join(dir, app)));
  }
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  return COMMANDS.flatMap((command) => dirs.map((dir) => join(dir, command)));
}

/**
 * The Chrome (or another Chromium browser) installed on this machine, or `null`. `CHROME_PATH`
 * names one that is elsewhere, and is then the only one considered.
 */
export function findChrome(env: Environment = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const named = env.CHROME_PATH?.trim();
  if (named) return isExecutable(named) ? named : null;
  return candidates(env, platform).find(isExecutable) ?? null;
}
