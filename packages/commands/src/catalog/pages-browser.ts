import { PAGES_COMMANDS } from "./pages.ts";
import { COMMENTS_COMMANDS } from "./comments.ts";
import { PAGES_PREVIEW_COMMANDS } from "./pages-preview.ts";
import { BROWSER_INTERACTION_COMMANDS } from "./browser.ts";
import { BROWSER_INSPECT_SESSION_COMMANDS } from "./browser-actions.ts";

export const PAGES_BROWSER_COMMANDS = [
  ...PAGES_COMMANDS,
  ...COMMENTS_COMMANDS,
  ...PAGES_PREVIEW_COMMANDS,
  ...BROWSER_INTERACTION_COMMANDS,
  ...BROWSER_INSPECT_SESSION_COMMANDS,
] as const;
