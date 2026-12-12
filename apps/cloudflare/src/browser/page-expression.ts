/**
 * Only import this in the sandboxed page frame. Indirect evaluation uses the
 * page global scope without exposing the bridge's local variables or ports.
 */
export async function evaluatePageExpression(source: string, element?: Element): Promise<unknown> {
  // The array keeps a promise intact until we decide whether the expression
  // itself is callable. A promise resolving to a function must not invoke it.
  const run = (0, eval)("(async () => [(" + source + "\n)])") as () => Promise<[unknown]>;
  const [expression] = await run();
  if (typeof expression !== "function") return expression;
  return element ? expression(element) : expression();
}
