/**
 * Only import this in the sandboxed page frame. Indirect evaluation uses the
 * page global scope without exposing the bridge's local variables or ports.
 */
export async function evaluatePageExpression(source: string, element?: Element): Promise<unknown> {
  const expression: unknown = (0, eval)("(" + source + "\n)");
  if (typeof expression !== "function") return expression;
  return element ? expression(element) : expression();
}
