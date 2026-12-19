import { FlamingoError } from "@flamingo/protocol";
import type { CliCommand, CliOptionSpec } from "../../cli-command.ts";
import { GLOBAL_OPTIONS } from "../../cli/options.ts";
import { mergeCliCommands, SERVER_COMMANDS } from "../server-commands.ts";
import { WORKFLOW_COMMANDS } from "../workflows.ts";

export type CompletionShell = "bash" | "zsh" | "fish";

type CompletableCommand = CliCommand & { dispatchValues?: string[] };

const BASH_COMPLETION_SCRIPT = `# flamingo bash completion
_flamingo_completions() {
  local words=("\${COMP_WORDS[@]:1:COMP_CWORD}")
  local completions
  completions="$(flamingo complete -- "\${words[@]}" 2>/dev/null)" || return 0
  COMPREPLY=()
  local line
  while IFS= read -r line; do
    [[ -n "$line" ]] && COMPREPLY+=("$line")
  done <<< "$completions"
}
complete -F _flamingo_completions flamingo`;

const ZSH_COMPLETION_SCRIPT = `#compdef flamingo
_flamingo() {
  local -a completions
  local -a args
  args=("\${words[@]:1:$((CURRENT - 1))}")
  completions=("\${(@f)$(flamingo complete -- "\${args[@]}" 2>/dev/null)}")
  compadd -a completions
}
compdef _flamingo flamingo`;

const FISH_COMPLETION_SCRIPT = `# flamingo fish completion
function __flamingo_complete
  set -l tokens (commandline -opc)
  set -e tokens[1]
  set -l cur (commandline -ct)
  flamingo complete -- $tokens $cur 2>/dev/null
end
complete -c flamingo -f -a '(__flamingo_complete)'`;

export function generateCompletionScript(shell: string): string {
  switch (shell.trim().toLowerCase()) {
    case "bash":
      return BASH_COMPLETION_SCRIPT;
    case "zsh":
      return ZSH_COMPLETION_SCRIPT;
    case "fish":
      return FISH_COMPLETION_SCRIPT;
    default:
      throw new FlamingoError("INVALID_QUERY", `Unsupported shell '${shell}'. Expected bash, zsh, or fish.`, {
        hint: 'Examples: eval "$(npx @semistrict/flamingo complete zsh)" or flamingo complete bash',
      });
  }
}

/**
 * Compute offline completion candidates for `words` (the argv tokens after `flamingo`).
 * Covers subcommands, dispatch enum values, and visible command/global flags with zero network.
 */
export function completeWords(
  words: readonly string[],
  commands: readonly CompletableCommand[],
  globalOptions: Readonly<Record<string, CliOptionSpec>>,
): string[] {
  const tokens = words.length === 0 ? [""] : words;
  const current = tokens[tokens.length - 1] ?? "";
  const prior = tokens.slice(0, -1);

  // Build lookup of known option types to skip option values when extracting command path words.
  const globalByShort = new Map<string, CliOptionSpec>();
  for (const spec of Object.values(globalOptions)) {
    if (spec.short) globalByShort.set(`-${spec.short}`, spec);
  }

  const commandWords: string[] = [];
  const usedFlags = new Set<string>();
  let expectingValueFor: string | undefined;

  const findCommandPrefix = (prefix: readonly string[]): CompletableCommand | undefined => {
    let best: CompletableCommand | undefined;
    for (const cmd of commands) {
      if (cmd.path.length <= prefix.length && cmd.path.every((w, i) => prefix[i] === w)) {
        if (!best || cmd.path.length > best.path.length) best = cmd;
      }
    }
    return best;
  };

  for (let i = 0; i < prior.length; i++) {
    const token = prior[i]!;
    if (expectingValueFor !== undefined) {
      expectingValueFor = undefined;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      usedFlags.add(`--${name}`);
      if (eq < 0) {
        const matchedSoFar = findCommandPrefix(commandWords);
        const spec = matchedSoFar?.options?.[name] ?? globalOptions[name];
        if (spec?.type === "string") {
          expectingValueFor = name;
        }
      }
      continue;
    }
    if (token.startsWith("-") && token.length === 2) {
      usedFlags.add(token);
      const matchedSoFar = findCommandPrefix(commandWords);
      let spec = globalByShort.get(token);
      if (!spec && matchedSoFar?.options) {
        for (const opt of Object.values(matchedSoFar.options)) {
          if (opt.short && `-${opt.short}` === token) {
            spec = opt;
            break;
          }
        }
      }
      if (spec?.type === "string") expectingValueFor = token;
      continue;
    }
    commandWords.push(token);
  }

  const matched = findCommandPrefix(commandWords);

  // If the previous token was a string-valued flag without `=`, only suggest enum values when known.
  if (expectingValueFor !== undefined) {
    if (
      matched?.dispatchValues &&
      (expectingValueFor === "action" || expectingValueFor === "section")
    ) {
      return matched.dispatchValues.filter((v) => v.startsWith(current)).sort();
    }
    return [];
  }

  // Flag completion when the current word starts with `-`.
  if (current.startsWith("-")) {
    const mergedOptions: Record<string, CliOptionSpec> = {
      ...globalOptions,
      ...(matched?.options ?? {}),
    };
    const candidates = new Set<string>();
    for (const [name, spec] of Object.entries(mergedOptions)) {
      if (spec.hidden) continue;
      const longFlag = `--${name}`;
      if (!usedFlags.has(longFlag) && longFlag.startsWith(current)) {
        candidates.add(longFlag);
      }
      if (current === "-" && spec.short) {
        const shortFlag = `-${spec.short}`;
        if (!usedFlags.has(shortFlag)) candidates.add(shortFlag);
      }
    }
    return [...candidates].sort();
  }

  const candidates = new Set<string>();

  // 1. Subcommand words at the current depth matching `commandWords`.
  const depth = commandWords.length;
  for (const cmd of commands) {
    if (cmd.path.length > depth && commandWords.every((w, i) => cmd.path[i] === w)) {
      const nextWord = cmd.path[depth]!;
      if (nextWord.startsWith(current)) candidates.add(nextWord);
    }
  }
  if (depth === 0 && "help".startsWith(current)) {
    candidates.add("help");
  }

  // 2. Dispatch enum values when the command itself is matched and no positional dispatch value was provided yet.
  if (matched && commandWords.length === matched.path.length && matched.dispatchValues) {
    for (const value of matched.dispatchValues) {
      if (value.startsWith(current)) candidates.add(value);
    }
  }

  // 3. Static shell targets for `flamingo complete <shell>`.
  if (matched?.path.length === 1 && matched.path[0] === "complete" && commandWords.length === 1) {
    for (const shell of ["bash", "zsh", "fish"]) {
      if (shell.startsWith(current)) candidates.add(shell);
    }
  }

  return [...candidates].sort();
}

const completeCommand: CliCommand = {
  path: ["complete"],
  category: "Setup & Context",
  summary: "Generate dynamic shell completion scripts (bash, zsh, fish)",
  description: [
    "Prints a lightweight shell completion script for bash, zsh, or fish powered offline by the CLI command catalog.",
    'Enable in zsh: eval "$(npx @semistrict/flamingo complete zsh)"',
    'Enable in bash: eval "$(npx @semistrict/flamingo complete bash)"',
    "Enable in fish: npx @semistrict/flamingo complete fish | source",
  ].join("\n\n"),
  positionals: [{ name: "shell", optional: true, variadic: true }],
  async run(ctx, { positionals, afterDoubleDash }) {
    if (afterDoubleDash !== undefined) {
      const candidates = completeWords(
        afterDoubleDash,
        mergeCliCommands(WORKFLOW_COMMANDS, SERVER_COMMANDS),
        GLOBAL_OPTIONS,
      );
      if (candidates.length > 0) ctx.io.stdout(candidates.join("\n"));
      return 0;
    }

    const shell = positionals[0];
    if (!shell) {
      throw new FlamingoError("INVALID_QUERY", "Specify a shell: bash, zsh, or fish.", {
        hint: 'Example: eval "$(npx @semistrict/flamingo complete zsh)"',
      });
    }
    ctx.io.stdout(generateCompletionScript(shell));
    return 0;
  },
};

export const COMPLETE_COMMANDS = [completeCommand] as const;
