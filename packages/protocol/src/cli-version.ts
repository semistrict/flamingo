import { FlamingoError } from "./errors.ts";

/** The version of the Flamingo CLI, which it sends with its requests. Other clients, and CLI 0.7.0 and before, send none. */
export const CLI_VERSION_HEADER = "X-Flamingo-CLI-Version";

/**
 * The oldest CLI this server still works with. Raise it in the change that breaks older ones, such as
 * a response they read taking another shape, to the first version that can read it.
 */
export const MIN_CLI_VERSION = "0.7.0";

export const CLI_PACKAGE_NAME = "@semistrict/flamingo";
export const CLI_UPDATE_COMMAND = `npm install -g ${CLI_PACKAGE_NAME}@latest`;

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

/** Whether `version` is a release before `other`. A pre-release comes before its release; false for what is no version. */
export function isOlderVersion(version: string, other: string): boolean {
  const [a, b] = [VERSION_RE.exec(version.trim()), VERSION_RE.exec(other.trim())];
  if (!a || !b) return false;
  for (const part of [1, 2, 3]) {
    const difference = Number(a[part]) - Number(b[part]);
    if (difference !== 0) return difference < 0;
  }
  return a[4] !== undefined && b[4] === undefined;
}

/** Refuse a CLI too old for this server, with the way out, rather than let it fail on an answer it cannot read. */
export function assertSupportedCli(cliVersion: string | null, minimum: string = MIN_CLI_VERSION): void {
  if (!cliVersion || !isOlderVersion(cliVersion, minimum)) return;
  throw new FlamingoError(
    "CLIENT_VERSION_MISMATCH",
    `Flamingo CLI ${cliVersion} is too old for this server, which needs ${minimum} or newer.`,
    { details: { cliVersion, minimumVersion: minimum } },
  );
}
