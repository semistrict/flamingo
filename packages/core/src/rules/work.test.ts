import { describe, expect, it } from "vitest";
import { EvalBudget, Evaluator, MAX_RULES_WORK, Scope } from "./evaluate.ts";
import { parseRulesExpression } from "./parser.ts";
import { RulesLimitError, RulesMap, RulesMapDiff, RulesSet } from "./values.ts";

describe("Security Rules collection work", () => {
  it("preserves type distinctions, numeric equality, NaN and first occurrence order", () => {
    const map = RulesMap.of({ x: 1n });
    const values = new RulesSet([1n, 1, "1", true, null, -0, 0n, NaN, NaN, [1], [1n], map, RulesMap.of({ x: 1 })]);
    expect(values.items).toEqual([1n, "1", true, null, -0, NaN, NaN, [1], map]);
    expect(values.has(NaN)).toBe(false);
    const n = 2n ** 53n;
    const exact = new RulesSet([n]);
    expect(exact.has(n + 1n)).toBe(false);
    expect(exact.has(Number(n + 1n))).toBe(true);
    expect(new RulesSet([n, n + 1n, Number(n)]).items).toEqual([n, n + 1n]);
    expect(new RulesSet([Number(n), n, n + 1n]).items).toEqual([Number(n)]);
  });

  it("scales linearly for primitive membership and large map differences", () => {
    function measure(n: number) {
      let units = 0;
      const work = { charge: (count: number) => { units += count; } };
      const keys = Array.from({ length: n }, (_, i) => String(i));
      const set = new RulesSet(keys.concat(keys), work);
      expect(set.items.length).toBe(n);
      expect(keys.every((key) => set.has(key, work))).toBe(true);
      const left = new RulesMap(keys.map((key) => [key, true]));
      const right = new RulesMap(keys.map((_, i) => [String(i + n / 2), false]));
      const diff = new RulesMapDiff(left, right, work);
      expect(diff.addedKeys().items.length).toBe(n / 2);
      expect(diff.removedKeys().items.length).toBe(n / 2);
      expect(diff.changedKeys().items.length).toBe(n / 2);
      expect(diff.affectedKeys().items.length).toBe(1.5 * n);
      expect(units).toBeGreaterThan(n);
      return units;
    }
    expect(measure(20_000)).toBe(2 * measure(10_000));
  });

  const scope = new Scope().define("xs", Array.from({ length: 100 }, (_, i) => BigInt(i)))
    .define("ys", Array.from({ length: 100 }, (_, i) => BigInt(i + 100)))
    .define("s", "a".repeat(100));
  const reader = { read: () => null };

  it.each([
    "xs.hasAll(xs)", "xs.hasOnly(xs)", "xs.hasAny(ys)", "xs.removeAll(ys)", "xs.toSet()",
    "xs.toSet().union(ys)", "xs.toSet().intersection(xs)", "xs.toSet().difference(ys)",
    "xs + ys", "xs.concat(ys)", "s.matches('a+')", "s.replace('a', 'b')", "s.split('a')",
  ])("shares remaining work across calls to %s", (source) => {
    const expr = parseRulesExpression(source);
    let cost = 0;
    new Evaluator(reader, new EvalBudget({ charge: (units) => { cost += units; } })).evaluate(expr, scope);
    expect(cost).toBeGreaterThanOrEqual(100);
    const budget = new EvalBudget();
    budget.work.charge(MAX_RULES_WORK - cost);
    const evaluator = new Evaluator(reader, budget);
    evaluator.evaluate(expr, scope);
    expect(() => evaluator.evaluate(expr, scope)).toThrow(RulesLimitError);
  });

  it("charges the composite scan and nested equality and cannot mask exhaustion with ||", () => {
    const composite = new Scope().define("items", Array.from({ length: 2_000 }, (_, i) => [0n, BigInt(i)]));
    const result = new Evaluator(reader).evaluateCondition(
      parseRulesExpression("items.toSet().size() == 2000 || true"), composite,
    );
    expect(result.result).toBe(false);
    expect(result.error).toBeInstanceOf(RulesLimitError);
  });
});
