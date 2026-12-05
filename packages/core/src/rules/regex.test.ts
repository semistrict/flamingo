import { describe, expect, it } from "vitest";
import {
  compileRegex,
  MAX_REGEX_LENGTH,
  MAX_REGEX_OUTPUT,
  MAX_REGEX_STEPS,
  Regex,
  RegexLimitError,
  RegexSyntaxError,
} from "./regex.ts";

const matches = (pattern: string, input: string) => new Regex(pattern).test(input);
const replace = (pattern: string, input: string, sub: string) => new Regex(pattern).replace(input, sub);
const split = (pattern: string, input: string) => new Regex(pattern).split(input);

describe("Regex syntax", () => {
  it("matches the whole input", () => {
    expect(matches("abc", "abc")).toBe(true);
    expect(matches("abc", "abcd")).toBe(false);
    expect(matches("bc", "abc")).toBe(false);
    expect(matches("", "")).toBe(true);
    expect(matches("", "a")).toBe(false);
  });

  it("supports . classes and escapes", () => {
    expect(matches("a.c", "a-c")).toBe(true);
    expect(matches("a.c", "a\nc")).toBe(false);
    expect(matches("[a-c]+", "abcab")).toBe(true);
    expect(matches("[a-c]+", "abd")).toBe(false);
    expect(matches("[^a-c]+", "xyz")).toBe(true);
    expect(matches("[^a-c]", "b")).toBe(false);
    expect(matches("[]a]+", "]a]")).toBe(true);
    expect(matches("[a-]+", "a-a")).toBe(true);
    expect(matches("[\\d.]+", "1.5")).toBe(true);
    expect(matches("[\\]\\\\]+", "]\\")).toBe(true);
    expect(matches("\\d\\D\\w\\W\\s\\S", "1a_ \tx")).toBe(true);
    expect(matches("\\.\\\\\\/\\*\\+\\?\\(\\)\\[\\]\\{\\}\\|\\^\\$", ".\\/*+?()[]{}|^$")).toBe(true);
    expect(matches("\\t\\n\\r", "\t\n\r")).toBe(true);
    expect(matches("\\x41\\x{1F600}", "A😀")).toBe(true);
    expect(matches("a{", "a{")).toBe(true);
    expect(matches("a{x}", "a{x}")).toBe(true);
  });

  it("supports anchors and word boundaries", () => {
    expect(matches("^abc$", "abc")).toBe(true);
    expect(replace("^a", "aaa", "X")).toBe("Xaa");
    expect(replace("a$", "aaa", "X")).toBe("aaX");
    expect(replace("^", "ab", "X")).toBe("Xab");
    expect(replace("\\bfoo\\b", "foo food foo", "X")).toBe("X food X");
    expect(replace("\\Boo", "foo oo", "X")).toBe("fX oo");
    expect(replace("\\Aa|b\\z", "aab", "X")).toBe("XaX");
  });

  it("supports alternation, groups and quantifiers", () => {
    expect(matches("cat|dog", "dog")).toBe(true);
    expect(matches("(?:ab)+", "ababab")).toBe(true);
    expect(matches("(?:ab)+", "ababa")).toBe(false);
    expect(matches("a?b*c+", "ccc")).toBe(true);
    expect(matches("a{3}", "aaa")).toBe(true);
    expect(matches("a{3}", "aaaa")).toBe(false);
    expect(matches("a{2,}", "aaaaa")).toBe(true);
    expect(matches("a{2,}", "a")).toBe(false);
    expect(matches("a{2,4}", "aaaa")).toBe(true);
    expect(matches("a{2,4}", "aaaaa")).toBe(false);
    expect(matches("a{0}b", "b")).toBe(true);
    expect(matches("(a|)+b", "aab")).toBe(true);
    expect(matches("(?:a*)*", "aaa")).toBe(true);
    expect(matches("x(|a)y", "xy")).toBe(true);
  });

  it("matches code points, not UTF-16 units", () => {
    expect(matches(".", "😀")).toBe(true);
    expect(matches("..", "😀")).toBe(false);
    expect(matches("[😀-😂]+", "😁😂")).toBe(true);
    expect(matches("[^a]", "😀")).toBe(true);
    expect(matches("é+", "ééé")).toBe(true);
    expect(split("", "a😀b")).toEqual(["a", "😀", "b"]);
    expect(replace("", "😀", "-")).toBe("-😀-");
  });
});

describe("Regex replace", () => {
  it("replaces every non-overlapping match", () => {
    expect(replace("o", "Hello World", "0")).toBe("Hell0 W0rld");
    expect(replace("aa", "aaaaa", "b")).toBe("bba");
    expect(replace("x", "abc", "-")).toBe("abc");
  });

  it("prefers greedy or lazy spans leftmost-first", () => {
    expect(replace("<.*>", "<a><b>", "X")).toBe("X");
    expect(replace("<.*?>", "<a><b>", "X")).toBe("XX");
    expect(replace("a+?", "aaa", "X")).toBe("XXX");
    expect(replace("a{2,3}?", "aaaaa", "X")).toBe("XXa");
    expect(replace("a??b", "ab", "X")).toBe("X");
    expect(replace("a|ab", "ab", "X")).toBe("Xb");
    expect(replace("ab|a", "ab", "X")).toBe("X");
  });

  it("handles empty matches like a global replace", () => {
    expect(replace("x*", "abc", "-")).toBe("-a-b-c-");
    expect(replace("a*", "baaac", "-")).toBe("-b--c-");
    expect(replace("", "", "-")).toBe("-");
  });

  it("expands $$, $&, $` / $' and numbered groups", () => {
    expect(replace("(\\w+)@(\\w+)", "me@host", "$2 at $1")).toBe("host at me");
    expect(replace("b", "abc", "[$&]")).toBe("a[b]c");
    expect(replace("b", "abc", "$$")).toBe("a$c");
    expect(replace("b", "abc", "$`|$'")).toBe("aa|cc");
    expect(replace("(a)", "a", "$2$0$")).toBe("$2$0$");
    expect(replace("(a)", "a", "$10")).toBe("a0");
    expect(replace("(a)(b)?", "a", "[$2]")).toBe("[]");
    const eleven = "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)";
    expect(replace(eleven, "abcdefghijk", "$11$01")).toBe("ka");
  });

  it("keeps a group's capture from an earlier iteration when a later one skips it", () => {
    expect(replace("(?:(a)|b)+", "ab", "[$1]")).toBe("[a]");
    expect(replace("(\\w)+", "abc", "$1")).toBe("c");
    expect(replace("(a|ab)(c|bcd)(d*)", "abcd", "$1-$2-$3")).toBe("a-bcd-");
  });
});

describe("Regex split", () => {
  it("splits like a global split, without capture groups", () => {
    expect(split(" ", "Hello World")).toEqual(["Hello", "World"]);
    expect(split(",\\s*", "a, b,c")).toEqual(["a", "b", "c"]);
    expect(split(",", ",a,")).toEqual(["", "a", ""]);
    expect(split("", "abc")).toEqual(["a", "b", "c"]);
    expect(split("x*", "axxb")).toEqual(["a", "b"]);
    expect(split("(-)", "a-b")).toEqual(["a", "b"]);
    expect(split(",", "")).toEqual([""]);
    expect(split("", "")).toEqual([]);
    expect(split("a", "a")).toEqual(["", ""]);
  });
});

describe("Regex agrees with the native engine on supported syntax", () => {
  const patterns = [
    "a+b",
    "(a|ab)(c|bcd)(d*)",
    "\\d{2,3}",
    "[a-z]+@[a-z]+\\.com",
    "(x+x+)+y",
    "\\b\\w+\\b",
    "(?:ab|a)(?:bc|c)?",
    "a*?b",
    ".{2}",
    "(a?)+?b",
  ];
  const inputs = ["", "aab", "abcd", "12345", "me@site.com, you@x.com", "xxxxy", "foo bar_baz", "abcab", "aaab"];
  for (const pattern of patterns) {
    it(pattern, () => {
      const re = new Regex(pattern);
      for (const input of inputs) {
        expect(re.test(input), input).toBe(new RegExp(`^(?:${pattern})$`, "u").test(input));
        expect(re.replace(input, "<$&>"), input).toBe(input.replace(new RegExp(pattern, "gu"), "<$&>"));
        // A native split also returns capture groups, which ours deliberately leaves out.
        if (re.groupCount === 0) expect(re.split(input), input).toEqual(input.split(new RegExp(pattern, "gu")));
      }
    });
  }
});

describe("Regex errors", () => {
  const invalid: [string, RegExp][] = [
    ["(a", /missing closing '\)'/],
    ["a)", /unmatched '\)'/],
    ["[a", /missing closing '\]'/],
    ["[z-a]", /invalid class range/],
    ["*a", /missing argument/],
    ["a|+", /missing argument/],
    ["a**", /nested repetition/],
    ["a++", /nested repetition/],
    ["a{2}{3}", /nested repetition/],
    ["a{3,2}", /invalid repetition range/],
    ["a{1001}", /exceeds 1000/],
    ["a\\", /trailing backslash/],
    ["(a)\\1", /backreferences/],
    ["(?=a)", /lookahead/],
    ["(?!a)", /lookahead/],
    ["(?<=a)", /lookbehind/],
    ["(?<n>a)", /named groups/],
    ["(?P<n>a)", /named groups/],
    ["(?i)a", /flags/],
    ["\\p{L}", /property/],
    ["\\q", /invalid escape/],
    ["\\x{110000}", /hexadecimal/],
    ["[[:alpha:]]", /POSIX/],
  ];
  for (const [pattern, why] of invalid) {
    it(`rejects ${pattern}`, () => {
      expect(() => new Regex(pattern)).toThrow(RegexSyntaxError);
      expect(() => new Regex(pattern)).toThrow(why);
    });
  }

  it("bounds pattern and program size", () => {
    expect(() => new Regex("a".repeat(MAX_REGEX_LENGTH + 1))).toThrow(/exceeds 1024 characters/);
    expect(() => new Regex("(a{1000}){1000}")).toThrow(/too large/);
    expect(() => new Regex("(((?:){1000}){1000}){1000}")).toThrow(/too large/);
    expect(new Regex("a{1000}").test("a".repeat(1000))).toBe(true);
  });
});

describe("Regex runs in linear time", () => {
  const as = "a".repeat(50_000);

  it.each(["(a|a)*b", "(a*)*b", "(a+)+b", "(?:a|aa)*c", "(x+x+)+y"])("%s fails fast on a long input", (pattern) => {
    const re = new Regex(pattern);
    const started = performance.now();
    expect(re.test(as)).toBe(false);
    expect(re.replace(as, "")).toBe(as);
    expect(re.split(as)).toEqual([as]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("still matches pathological patterns that succeed", () => {
    expect(new Regex("(a|a)*b").test(`${as}b`)).toBe(true);
    expect(new Regex("(a*)*").replace(as, "x")).toBe("xx");
  });

  it("caps total matching work across repeated searches", () => {
    // Every search from each position scans to the end looking for the preferred `b`.
    const re = new Regex("a(?:.*b)?");
    expect(re.replace("aaaa", "x")).toBe("xxxx");
    expect(() => re.replace("a".repeat(MAX_REGEX_STEPS / 100), "x")).toThrow(RegexLimitError);
  });
});

describe("compileRegex", () => {
  it("caches compiled patterns", () => {
    expect(compileRegex("a+")).toBe(compileRegex("a+"));
  });
});

describe("Regex replace output", () => {
  it("fails before building a result larger than the output limit", () => {
    const input = "a".repeat(2048);
    // Every match expands to the rest of the input: about 2048 × 2048 characters.
    expect(() => replace("a", input, "$`$'")).toThrow(RegexLimitError);
    expect(() => replace("a", input, "x".repeat(2000))).toThrow(`replace() result exceeds ${MAX_REGEX_OUTPUT} characters`);
    expect(replace("a", "aaa", "bb")).toBe("bbbbbb");
  });

  it("handles replacements with many group references", () => {
    expect(replace("(a)", "a", "$1".repeat(200_000)).length).toBe(200_000);
  });
});

describe("Regex replace work", () => {
  it("charges replacement expansion to the step budget, even when it adds nothing", () => {
    // ~3000 empty matches: cheap to find, but each expands a 1000-piece template of empty captures.
    const input = "a".repeat(3000);
    expect(replace("(x?)", input, "$1")).toBe(input);
    expect(() => replace("(x?)", input, "$1".repeat(1000))).toThrow(RegexLimitError);
  });
});
