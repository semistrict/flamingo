import { CLI_PACKAGE_NAME, CLI_UPDATE_COMMAND, isOlderVersion } from "@flamingo/protocol";
import pkg from "../package.json" with { type: "json" };
import type { CliContext } from "./cli-command.ts";

const REGISTRY_TIMEOUT_MS = 2_000;

/** This CLI's version and, when npm has a newer one, that and how to get it. */
export interface CliVersionReport {
  version: string;
  newerVersion?: string;
  update?: string;
}

/**
 * Ask the npm registry (the user's own, if configured) for the latest release. Nobody waits long or
 * hears about it when that fails. NO_UPDATE_NOTIFIER turns it off, as it does for other npm programs.
 */
export async function reportCliVersion(ctx: Pick<CliContext, "io" | "fetch">, offline: boolean): Promise<CliVersionReport> {
  const { version } = pkg;
  const { env } = ctx.io;
  if (offline || env.NO_UPDATE_NOTIFIER) return { version };
  const latest = await latestRelease(env.npm_config_registry, ctx.fetch).catch(() => null);
  return latest && isOlderVersion(version, latest)
    ? { version, newerVersion: latest, update: CLI_UPDATE_COMMAND }
    : { version };
}

async function latestRelease(
  registry = "https://registry.npmjs.org",
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<string | null> {
  const url = `${registry.replace(/\/+$/, "")}/${CLI_PACKAGE_NAME.replace("/", "%2f")}/latest`;
  const res = await fetchImpl(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const { version } = (await res.json()) as { version?: unknown };
  return typeof version === "string" ? version : null;
}
