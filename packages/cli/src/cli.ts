import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { FlamingoError } from "@flamingo/protocol";
import pkg from "../package.json" with { type: "json" };
import { configDir } from "./auth/credential-store.ts";
import type { CliArgs, CliCommand, CliOptionSpec } from "./cli-command.ts";
import { buildCliContext, httpTransport, processIo, type RunCliOptions, type TransportFactory } from "./cli/context.ts";
import {
  formatErrorDetails,
  parseJsonErrorsEnv,
  parseJsonErrorsFlag,
  reportError,
  toCliErrorEnvelope,
} from "./cli/errors.ts";
import { commandHelp, groupHelp, overviewHelp, usage } from "./cli/help.ts";
import {
  DEFAULT_SERVER_URL,
  findCliCommand,
  GLOBAL_OPTIONS,
  normalizeCliArgv,
  str,
  suggestCommand,
  suggestOption,
  toParseArgs,
} from "./cli/options.ts";
import { discoverCommands } from "./commands/discovery.ts";
import { discoveredSubcommands, mergeCliCommands, SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";
import { resolveCliConfig, type ResolvedCliConfig } from "./config.ts";

export { DEFAULT_SERVER_URL, GLOBAL_OPTIONS, formatErrorDetails, toCliErrorEnvelope };
export type { RunCliOptions, TransportFactory };

export const CLI_COMMANDS: readonly CliCommand[] = mergeCliCommands(WORKFLOW_COMMANDS, SERVER_COMMANDS);

export async function runCli(
  argv: string[],
  {
    io = processIo(),
    transport = httpTransport,
    fetchCatalog = transport === httpTransport ? globalThis.fetch : undefined,
    webSocketFactory,
    fetch: fetchFn,
    signal,
  }: RunCliOptions = {},
): Promise<number> {
  let closeConnection: (() => Promise<void>) | undefined;
  let jsonErrors = parseJsonErrorsFlag(argv) ?? parseJsonErrorsEnv(io.env);
  try {
    // Find the command from its words first: its options decide how the rest parses.
    const leading = parseArgs({
      args: argv,
      options: toParseArgs(GLOBAL_OPTIONS),
      strict: false,
      allowPositionals: true,
    });
    const words = leading.positionals;
    if (leading.values.version) {
      io.stdout(pkg.version);
      return 0;
    }
    const helpRequested = words[0] === "help";
    const target = helpRequested ? words.slice(1) : words;
    const cwd = io.cwd ?? process.cwd();
    const userConfigDir = configDir(io.env);
    const resolveConfig = (values: CliArgs["options"], projectDir?: string) => resolveCliConfig({
      flags: {
        server: str(values.server),
        db: str(values.db),
        org: str(values.org),
        profile: str(values.profile),
      },
      env: io.env,
      cwd,
      projectDir,
      userConfigDir,
      defaultServerUrl: DEFAULT_SERVER_URL,
    });

    let commands = CLI_COMMANDS;
    let discoveredConfig: ResolvedCliConfig | undefined;
    const local = findCliCommand(target, WORKFLOW_COMMANDS);
    const knownBundledServer = findCliCommand(target, SERVER_COMMANDS);
    const isDryRunLeading = leading.values["dry-run"] === true;
    if (!local && !(isDryRunLeading && knownBundledServer) && fetchCatalog && io.env.FLAMINGO_DISCOVERY !== "0") {
      // Only put bundled names in URLs. Unknown words may include positional values.
      discoveredConfig = await resolveConfig(leading.values as CliArgs["options"]);
      const catalog = await discoverCommands(discoveredConfig.server.value, fetchCatalog, knownBundledServer?.toolName);
      if (catalog) {
        const remote = discoveredSubcommands(catalog, WORKFLOW_COMMANDS, GLOBAL_OPTIONS);
        if (remote.length) commands = mergeCliCommands(WORKFLOW_COMMANDS, remote);
      }
    }
    const command = local ?? findCliCommand(target, commands);
    if (!command) {
      if (target.length > 0) {
        const group = commands.filter(
          (c) => c.path.length > target.length && target.every((w, i) => c.path[i] === w),
        );
        if (group.length > 0) {
          io.stdout(groupHelp(target.join(" "), group));
          return 0;
        }
      }
      if (target.length === 0) {
        io.stdout(overviewHelp(commands));
        return 0;
      }
      const maxPrefix = commands.reduce((max, c) => {
        let matched = 0;
        while (matched < c.path.length && matched < target.length && c.path[matched] === target[matched]) matched++;
        return Math.max(max, matched);
      }, 0);
      const isLegacyManage = target.length >= 3 && (target[1] === "manage" || target[1] === "inspect");
      const unknownWordCount = isLegacyManage ? 3 : Math.max(2, maxPrefix + 1);
      const unknownCmd = target.slice(0, Math.min(target.length, unknownWordCount)).join(" ");
      const suggestion = suggestCommand(target, commands);
      const catalogUnavailable = Boolean(discoveredConfig && commands === CLI_COMMANDS);
      if (jsonErrors) {
        reportError(
          io,
          new FlamingoError("NOT_FOUND", `Unknown command: npx @semistrict/flamingo ${unknownCmd}`, {
            details: {
              command: unknownCmd,
              ...(suggestion ? { suggestion: `flamingo ${suggestion}` } : {}),
              ...(catalogUnavailable ? { catalogUnavailable: true } : {}),
            },
            hint: suggestion
              ? `Did you mean: flamingo ${suggestion}? Run 'npx @semistrict/flamingo --help' for the list of commands.`
              : "Run 'npx @semistrict/flamingo --help' for the list of commands.",
          }),
          true,
        );
        return 1;
      }
      io.stderr(`Unknown command: npx @semistrict/flamingo ${unknownCmd}`);
      if (suggestion) io.stderr(`Did you mean: flamingo ${suggestion}?`);
      if (catalogUnavailable) {
        io.stderr("Could not load the server command catalog. Check --server and your network connection.");
      }
      io.stderr("Run 'npx @semistrict/flamingo --help' for the list of commands.");
      return 1;
    }
    if (helpRequested || leading.values.help) {
      io.stdout(commandHelp(command, commands));
      return 0;
    }

    const allOptions: Record<string, CliOptionSpec> = { ...GLOBAL_OPTIONS, ...command.options };
    const normalized = normalizeCliArgv(argv, allOptions);
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: normalized.args,
        options: toParseArgs(allOptions),
        strict: true,
        allowPositionals: true,
      });
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
        const match = /Unknown option '([^']+)'/.exec(err.message);
        const suggestion = match ? suggestOption(match[1]!, allOptions) : undefined;
        if (suggestion) {
          const wrapped = new Error(`${err.message}. Did you mean --${suggestion}?`);
          (wrapped as NodeJS.ErrnoException).code = "ERR_PARSE_ARGS_UNKNOWN_OPTION";
          throw wrapped;
        }
      }
      throw err;
    }
    // No option is `multiple`, so none parses to an array.
    const values: CliArgs["options"] = {
      ...(parsed.values as CliArgs["options"]),
      ...normalized.boolOverrides,
    };
    if (typeof values["json-errors"] === "boolean") {
      jsonErrors = values["json-errors"];
    }
    if (values["dry-run"] === true && !command.supportsDryRun) {
      const commandName = command.path.join(" ");
      throw new FlamingoError("INVALID_QUERY", `'${commandName}' does not support --dry-run.`, {
        details: { command: commandName, flag: "dry-run" },
        hint: "Omit --dry-run to run this command, or use a command that supports dry-run previews (server commands, sync, pull, pages push, pages pull, rules push, records import, or org theme push).",
      });
    }
    const quiet = values.quiet === true;
    const ddIndex = argv.indexOf("--");
    const afterDoubleDash = ddIndex >= 0 ? argv.slice(ddIndex + 1) : undefined;
    const args = parsed.positionals.slice(command.path.length);
    const expected = command.positionals ?? [];
    const required = expected.filter((p) => !p.optional).length;
    const hasVariadic = expected.some((p) => p.variadic);
    if (args.length < required || (!hasVariadic && args.length > expected.length)) {
      throw new Error(`Usage: ${usage(command)}`);
    }

    const dirPosIndex = expected.findIndex((p) => p.name === "dir");
    const projectDir = dirPosIndex >= 0 && args[dirPosIndex] ? resolve(cwd, args[dirPosIndex]!) : undefined;
    const resolvedConfig = discoveredConfig ?? await resolveConfig(values, projectDir);
    const runtime = buildCliContext({
      io,
      cwd,
      userConfigDir,
      resolvedConfig,
      tokenFlag: str(values.token),
      agentFlag: str(values.agent),
      quiet,
      transport,
      fetchCatalog,
      webSocketFactory,
      fetchFn,
      signal,
    });
    closeConnection = runtime.close;
    return (await command.run(runtime.ctx, { positionals: args, options: values, afterDoubleDash })) ?? 0;
  } catch (err) {
    reportError(io, err, jsonErrors);
    return 1;
  } finally {
    await closeConnection?.();
  }
}
