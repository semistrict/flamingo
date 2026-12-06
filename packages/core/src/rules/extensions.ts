import {
  extensionCollectionFor,
  FlamingoError,
  formatMatchPath,
  type RulesMatchBlock,
} from "@flamingo/protocol";
import { compileRules, type CompiledRules } from "./engine.ts";

/**
 * Validate and compile an extension's `rules.flg` source.
 *
 * Security invariant: every top-level `match` block MUST begin with the exact literal
 * collection segment `ext:<extensionId>`. An extension can never inject rules for any
 * app collection, `flamingo:*` collection, wildcard `/{document=**}`, or another extension.
 */
export function compileExtensionRules(
  extensionId: string,
  source: string,
): { compiled: CompiledRules; normalizedSource: string } {
  const expectedCollection = extensionCollectionFor(extensionId);
  const compiled = compileRules(source);
  if (!compiled.ok) {
    throw new FlamingoError(
      "INVALID_RULES",
      `Extension '${extensionId}' rules.flg failed validation: ${compiled.diagnostics.map((d) => d.message).join("; ")}`,
      { details: { extensionId, diagnostics: compiled.diagnostics } },
    );
  }

  for (const match of compiled.rules.ast.matches) {
    assertMatchScopedToExtension(extensionId, expectedCollection, match);
  }

  return { compiled: compiled.rules, normalizedSource: source.trim() };
}

function assertMatchScopedToExtension(
  extensionId: string,
  expectedCollection: string,
  match: RulesMatchBlock,
): void {
  const first = match.segments[0];
  if (!first || first.kind !== "literal" || first.value !== expectedCollection) {
    const rendered = formatMatchPath(match.segments);
    throw new FlamingoError(
      "INVALID_RULES",
      `Extension '${extensionId}' rules may only match paths inside '/${expectedCollection}/...'; found match '${rendered}'.`,
      { details: { extensionId, expectedCollection, matchPath: rendered } },
    );
  }
}
