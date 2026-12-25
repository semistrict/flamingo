import type { CSSProperties } from "react";
import { registerCustomLanguage, type BaseCodeOptions } from "@pierre/diffs";
import { SECURITY_RULES_LANGUAGE, securityRulesGrammar } from "./security-rules-language.ts";

registerCustomLanguage(SECURITY_RULES_LANGUAGE, async () => ({ default: [securityRulesGrammar] }), ["rules"]);

export const CODE_THEME = { light: "pierre-light", dark: "pierre-dark" };

/** For code under a header of the Console's own. */
export const CODE_OPTIONS = { theme: CODE_THEME, disableFileHeader: true } satisfies BaseCodeOptions;

/**
 * Code in the Console's font and colors. It is drawn in a shadow root of its own, whose light and dark
 * colors follow `color-scheme`: inherited, that is the Console's appearance rather than the system's.
 */
export const CODE_STYLE = {
  colorScheme: "inherit",
  "--diffs-font-family": "var(--font-mono)",
  "--diffs-font-size": "12px",
  "--diffs-bg": "var(--code-background)",
} as CSSProperties;
