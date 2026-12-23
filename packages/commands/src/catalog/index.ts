import type { z } from "zod";
import { ORG_INBOX_COMMANDS } from "./org-inbox.ts";
import { DATABASE_COMMANDS } from "./database.ts";
import { DATA_RULES_ASSETS_COMMANDS } from "./data-rules-assets.ts";
import { PAGES_COMMANDS } from "./pages.ts";
import { COMMENTS_COMMANDS } from "./comments.ts";
import { PAGES_PREVIEW_COMMANDS } from "./pages-preview.ts";
import { INTEGRATIONS_CODE_COMMANDS } from "./integrations-code.ts";
import { SESSIONS_VIEWS_COMMANDS } from "./sessions-views.ts";
import { PROJECT_DOCS_COMMANDS } from "./project-docs.ts";

/** Every Flamingo command, in the order entrypoints list them. */
export const FLAMINGO_COMMANDS = [
  ...ORG_INBOX_COMMANDS,
  ...DATABASE_COMMANDS,
  ...DATA_RULES_ASSETS_COMMANDS,
  ...PAGES_COMMANDS,
  ...COMMENTS_COMMANDS,
  ...PAGES_PREVIEW_COMMANDS,
  ...INTEGRATIONS_CODE_COMMANDS,
  ...SESSIONS_VIEWS_COMMANDS,
  ...PROJECT_DOCS_COMMANDS,
] as const;

export type FlamingoCommandSpec = (typeof FLAMINGO_COMMANDS)[number];
export type FlamingoCommandName = FlamingoCommandSpec["name"];
export type CommandNamed<TName extends FlamingoCommandName> = Extract<FlamingoCommandSpec, { name: TName }>;
/** What a caller passes (before defaults apply). */
export type CommandInput<TName extends FlamingoCommandName> = z.input<CommandNamed<TName>["input"]>;
export type CommandOutput<TName extends FlamingoCommandName> = Awaited<ReturnType<CommandNamed<TName>["run"]>>;

export function findCommand(name: string): FlamingoCommandSpec | undefined {
  return FLAMINGO_COMMANDS.find((command) => command.name === name);
}

/** The command named `name` (always defined: the name is checked at compile time). */
export function commandNamed<TName extends FlamingoCommandName>(name: TName): CommandNamed<TName> {
  return FLAMINGO_COMMANDS.find((command): command is CommandNamed<TName> => command.name === name)!;
}
