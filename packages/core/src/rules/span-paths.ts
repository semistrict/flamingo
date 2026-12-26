import type { RulesMatchBlock, RulesPathPatternSegment } from "@flamingo/protocol";
import { UNKNOWN_SEGMENT } from "./values.ts";

/**
 * The document paths a query is judged by before anything is read. A query is allowed when `allow
 * list` holds for every document it could find, so there has to be a path here for each way the
 * rules can tell those documents apart.
 */

/** What a query that is not of one collection covers: a collection group or a subtree. */
export type QuerySpan = { kind: "group"; collectionId: string } | { kind: "subtree"; prefix: string };

type Pattern = readonly RulesPathPatternSegment[];

/** Rules nest documents far less deep than this. */
const MAX_SEGMENTS = 64;

/** A document's collection and ID, neither known. */
const ANY_DOCUMENT = [UNKNOWN_SEGMENT, UNKNOWN_SEGMENT];

/** Paths standing for every document of `span` that rules with these match blocks can tell apart. */
export function spanPaths(blocks: readonly RulesMatchBlock[], span: QuerySpan): string[][] {
  const byPath = new Map<string, string[]>();
  const add = (segments: string[]) => {
    if (segments.length >= 2 && segments.length % 2 === 0) byPath.set(segments.join("/"), segments);
  };
  for (const pattern of rulePatterns(blocks)) for (const path of patternPaths(pattern, span)) add(path);
  // Documents that no pattern names, at every depth the rules distinguish.
  for (const path of unnamedPaths(span, patternDepth(blocks) + 2)) add(path);
  return [...byPath.values()];
}

/** IDs of the documents of a collection that rules name one by one, as `match /settings/billing` does. */
export function documentsNamedIn(blocks: readonly RulesMatchBlock[], collectionPath: string): string[] {
  const collection = collectionPath.split("/");
  const ids = rulePatterns(blocks)
    .flatMap((pattern) => remainders(pattern, collection))
    .flatMap(([id, ...deeper]) => (id?.kind === "literal" && deeper.length === 0 ? [id.value] : []));
  return [...new Set(ids)];
}

/** The full pattern of every match block that has an `allow`. */
function rulePatterns(blocks: readonly RulesMatchBlock[], outer: Pattern = []): Pattern[] {
  return blocks.flatMap((block) => {
    const pattern = [...outer, ...block.segments];
    return [...(block.allows.length > 0 ? [pattern] : []), ...rulePatterns(block.matches, pattern)];
  });
}

/** Paths of `span` that `pattern` matches, or that are below a document it matches. */
function patternPaths(pattern: Pattern, span: QuerySpan): string[][] {
  if (span.kind === "subtree") {
    const prefix = prefixSegments(span.prefix);
    return remainders(pattern, prefix)
      .flatMap(instances)
      .map((rest) => [...prefix, ...rest])
      .flatMap((path) => [path, [...path, ...ANY_DOCUMENT]]);
  }
  const { collectionId } = span;
  const document = [collectionId, UNKNOWN_SEGMENT];
  return instances(pattern)
    .filter((path) => path.length >= 2 && path.length % 2 === 0)
    .flatMap((path) => {
      const below = [
        [...path, ...document],
        [...path, ...ANY_DOCUMENT, ...document],
      ];
      const collection = path.at(-2)!;
      const isInGroup = collection === collectionId || collection === UNKNOWN_SEGMENT;
      return isInGroup ? [[...path.slice(0, -2), collectionId, path.at(-1)!], ...below] : below;
    });
}

/** What is left of `pattern` to match after `path`, for each way it can match that much. */
function remainders(pattern: Pattern, path: readonly string[]): Pattern[] {
  // Positions in the pattern. A recursive wildcard may be over before it began, or go on.
  const reach = (positions: Iterable<number>) => {
    const reached = new Set<number>();
    for (let position of positions) {
      reached.add(position);
      while (pattern[position]?.kind === "recursive") reached.add(++position);
    }
    return reached;
  };
  let positions = reach([0]);
  for (const segment of path) {
    positions = reach(
      [...positions].flatMap((position) => {
        const expected = pattern[position];
        if (!expected) return [];
        if (expected.kind === "recursive") return [position];
        return expected.kind === "wildcard" || expected.value === segment ? [position + 1] : [];
      }),
    );
  }
  return [...positions].map((position) => pattern.slice(position));
}

/** Segments that `pattern` matches, with what it leaves open unknown: recursive wildcards at several lengths. */
function instances(pattern: Pattern): string[][] {
  const lengths = pattern.some((segment) => segment.kind === "recursive") ? [0, 1, 2, 3] : [0];
  return lengths.map((length) =>
    pattern.flatMap((segment) =>
      segment.kind === "literal" ? [segment.value] : unknown(segment.kind === "recursive" ? length : 1),
    ),
  );
}

/** Longest chain of path-pattern segments through nested match blocks. */
function patternDepth(blocks: readonly RulesMatchBlock[]): number {
  return Math.max(0, ...blocks.map((block) => block.segments.length + patternDepth(block.matches)));
}

/**
 * Paths of `span` with nothing but its own segments known: every depth up to what the rules can tell
 * apart (a deeper path only matches what a recursive wildcard already matches at a shallower one).
 */
function unnamedPaths(span: QuerySpan, ruleDepth: number): string[][] {
  const maxLength = Math.min(MAX_SEGMENTS, ruleDepth + 2 + (ruleDepth % 2));
  const paths: string[][] = [];
  if (span.kind === "group") {
    for (let length = 2; length <= maxLength; length += 2) paths.push([...unknown(length - 2), span.collectionId, UNKNOWN_SEGMENT]);
    return paths;
  }
  const prefix = prefixSegments(span.prefix);
  // A document prefix is itself in its subtree.
  for (let length = Math.max(prefix.length, 1); length <= Math.max(maxLength, prefix.length + 2); length++) {
    paths.push([...prefix, ...unknown(length - prefix.length)]);
  }
  return paths;
}

function prefixSegments(prefix: string): string[] {
  return prefix === "*" || prefix === "" ? [] : prefix.split("/");
}

function unknown(length: number): string[] {
  return Array.from({ length }, () => UNKNOWN_SEGMENT);
}
