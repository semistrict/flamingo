import type { WorkBudget } from "./values.ts";

/**
 * Linear-time regular expressions for Security Rules (`matches`, `split`, `replace`).
 *
 * Patterns use an RE2-style syntax and are compiled to a Pike VM program: a Thompson NFA simulated
 * with one thread per instruction and capture slots per thread, preferring threads leftmost-first
 * like RE2. Matching never backtracks, so work is O(program size × input length) regardless of
 * the pattern. Input is processed as Unicode code points; reported offsets are UTF-16 indices.
 *
 * Supported syntax: literals, `.` (any code point except `\n`), classes `[...]` / `[^...]` with
 * ranges and escapes, `\d \D \w \W \s \S` (ASCII), `\b \B \A \z`, `^` `$` (whole input), escapes
 * `\t \n \r \f \v \xHH \x{H...}` and escaped punctuation, groups `( )` and `(?: )`, alternation `|`,
 * and quantifiers `* + ? {n} {n,} {n,m}` with lazy `?` variants. Backreferences, lookaround, flags,
 * named groups, and possessive quantifiers are rejected.
 */

/** Longest accepted pattern, in UTF-16 code units. */
export const MAX_REGEX_LENGTH = 1_024;
/** Largest count accepted in a `{n,m}` repetition. */
export const MAX_REGEX_REPEAT = 1_000;
/** Largest compiled program, in VM instructions (bounds `(a{1000}){1000}`-style expansion). */
export const MAX_REGEX_PROGRAM = 10_000;
/**
 * VM work allowed per `test` / `split` / `replace` call. Each search is linear, but `split` and
 * `replace` search repeatedly and a pattern whose preferred alternative scans far past its match
 * (`a(.*b)?`) rescans the tail every time; the budget caps that and very long inputs.
 */
export const MAX_REGEX_STEPS = 2_000_000;
/** Longest string `replace` may build, in UTF-16 code units. */
export const MAX_REGEX_OUTPUT = 1_048_576;

/** The pattern is malformed, uses unsupported syntax, or compiles too large. */
export class RegexSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegexSyntaxError";
  }
}

/** Matching exceeded `MAX_REGEX_STEPS`. */
export class RegexLimitError extends Error {
  constructor(message = `Regular expression matching exceeded the limit of ${MAX_REGEX_STEPS} steps`) {
    super(message);
    this.name = "RegexLimitError";
  }
}

/* ------------------------------ Character sets ------------------------------ */

const MAX_CODE_POINT = 0x10ffff;

/** Sorted, non-overlapping, non-adjacent inclusive ranges: `[lo0, hi0, lo1, hi1, ...]`. */
type Ranges = readonly number[];

const DIGIT: Ranges = [0x30, 0x39];
const WORD: Ranges = [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a];
const SPACE: Ranges = [0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x20];
const ANY_BUT_NEWLINE: Ranges = [0, 0x09, 0x0b, MAX_CODE_POINT];

function normalizeRanges(pairs: number[]): Ranges {
  const sorted: [number, number][] = [];
  for (let i = 0; i < pairs.length; i += 2) sorted.push([pairs[i]!, pairs[i + 1]!]);
  sorted.sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  for (const [lo, hi] of sorted) {
    const last = out.length - 1;
    if (last > 0 && lo <= out[last]! + 1) out[last] = Math.max(out[last]!, hi);
    else out.push(lo, hi);
  }
  return out;
}

function negateRanges(ranges: Ranges): Ranges {
  const out: number[] = [];
  let next = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    if (ranges[i]! > next) out.push(next, ranges[i]! - 1);
    next = ranges[i + 1]! + 1;
  }
  if (next <= MAX_CODE_POINT) out.push(next, MAX_CODE_POINT);
  return out;
}

function inRanges(ranges: Ranges, cp: number): boolean {
  let lo = 0;
  let hi = ranges.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid * 2]!) hi = mid - 1;
    else if (cp > ranges[mid * 2 + 1]!) lo = mid + 1;
    else return true;
  }
  return false;
}

function isWordUnit(unit: number): boolean {
  return (
    (unit >= 0x30 && unit <= 0x39) || (unit >= 0x41 && unit <= 0x5a) || unit === 0x5f || (unit >= 0x61 && unit <= 0x7a)
  );
}

/* ----------------------------------- Parser ----------------------------------- */

type Assertion = "begin" | "end" | "word" | "notWord";

type Node =
  | { kind: "literal"; cp: number }
  | { kind: "set"; ranges: Ranges }
  | { kind: "assert"; assertion: Assertion }
  | { kind: "group"; index: number | null; body: Node }
  | { kind: "concat"; items: Node[] }
  | { kind: "alt"; options: Node[] }
  | { kind: "repeat"; body: Node; min: number; max: number; greedy: boolean };

interface Repetition {
  min: number;
  max: number;
  length: number;
}

const PERL_CLASSES: Record<string, Ranges> = {
  d: DIGIT,
  D: negateRanges(DIGIT),
  w: WORD,
  W: negateRanges(WORD),
  s: SPACE,
  S: negateRanges(SPACE),
};

const ESCAPED_CHARS: Record<string, number> = { t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d };

const ESCAPED_ASSERTIONS: Record<string, Assertion> = { b: "word", B: "notWord", A: "begin", z: "end" };

class Parser {
  private i = 0;
  groupCount = 0;
  private readonly src: string;

  constructor(src: string) {
    this.src = src;
  }

  parse(): Node {
    const node = this.alternation();
    if (this.i < this.src.length) throw this.error("unmatched ')'"); // alternation() only stops early at ')'
    return node;
  }

  private error(why: string, at = this.i): RegexSyntaxError {
    return new RegexSyntaxError(`${why} at position ${at}`);
  }

  private peek(offset = 0): string | undefined {
    return this.src[this.i + offset];
  }

  private eat(ch: string): boolean {
    if (this.src[this.i] !== ch) return false;
    this.i++;
    return true;
  }

  /** Consume one code point. */
  private next(): number {
    const cp = this.src.codePointAt(this.i);
    if (cp === undefined) throw this.error("unexpected end of pattern");
    this.i += cp > 0xffff ? 2 : 1;
    return cp;
  }

  private alternation(): Node {
    const options = [this.concat()];
    while (this.eat("|")) options.push(this.concat());
    return options.length === 1 ? options[0]! : { kind: "alt", options };
  }

  private concat(): Node {
    const items: Node[] = [];
    while (this.i < this.src.length && this.peek() !== "|" && this.peek() !== ")") items.push(this.repeat());
    return items.length === 1 ? items[0]! : { kind: "concat", items };
  }

  private repeat(): Node {
    const body = this.atom();
    const rep = this.repetition();
    if (!rep) return body;
    this.i += rep.length;
    const greedy = !this.eat("?");
    if (this.repetition()) throw this.error("nested repetition operator (possessive and stacked quantifiers are not supported)");
    return { kind: "repeat", body, min: rep.min, max: rep.max, greedy };
  }

  /** The repetition operator at the cursor, without consuming it. A malformed `{` is a literal. */
  private repetition(): Repetition | null {
    switch (this.peek()) {
      case "*":
        return { min: 0, max: Infinity, length: 1 };
      case "+":
        return { min: 1, max: Infinity, length: 1 };
      case "?":
        return { min: 0, max: 1, length: 1 };
      case "{": {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.i, this.i + 16));
        if (!m) return null;
        const min = Number(m[1]);
        const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
        if (min > MAX_REGEX_REPEAT || (max !== Infinity && max > MAX_REGEX_REPEAT)) {
          throw this.error(`repetition count exceeds ${MAX_REGEX_REPEAT}`);
        }
        if (min > max) throw this.error(`invalid repetition range ${m[0]}`);
        return { min, max, length: m[0].length };
      }
    }
    return null;
  }

  private atom(): Node {
    if (this.repetition()) throw this.error(`missing argument to repetition operator '${this.peek()}'`);
    const start = this.i;
    const cp = this.next();
    switch (cp) {
      case 0x28: // (
        return this.group(start);
      case 0x5b: // [
        return { kind: "set", ranges: this.charClass(start) };
      case 0x2e: // .
        return { kind: "set", ranges: ANY_BUT_NEWLINE };
      case 0x5e: // ^
        return { kind: "assert", assertion: "begin" };
      case 0x24: // $
        return { kind: "assert", assertion: "end" };
      case 0x5c: {
        // backslash
        const c = this.peek();
        if (c !== undefined && c in PERL_CLASSES) {
          this.i++;
          return { kind: "set", ranges: PERL_CLASSES[c]! };
        }
        if (c !== undefined && c in ESCAPED_ASSERTIONS) {
          this.i++;
          return { kind: "assert", assertion: ESCAPED_ASSERTIONS[c]! };
        }
        return { kind: "literal", cp: this.escapedChar(start) };
      }
    }
    return { kind: "literal", cp };
  }

  private group(start: number): Node {
    let index: number | null = null;
    if (this.eat("?")) {
      if (!this.eat(":")) throw this.error(this.unsupportedGroup(), start);
    } else {
      index = ++this.groupCount;
    }
    const body = this.alternation();
    if (!this.eat(")")) throw this.error("missing closing ')'", start);
    return { kind: "group", index, body };
  }

  private unsupportedGroup(): string {
    const c = this.peek();
    const c2 = this.peek(1);
    if (c === "=" || c === "!") return "lookahead is not supported";
    if (c === "<" && (c2 === "=" || c2 === "!")) return "lookbehind is not supported";
    if (c === "<" || c === "P" || c === "'") return "named groups are not supported";
    if (c === ">") return "atomic groups are not supported";
    return "flags and other (?...) group syntax are not supported";
  }

  /** Parse the rest of a class after its opening `[`. */
  private charClass(start: number): Ranges {
    const negate = this.eat("^");
    const pairs: number[] = [];
    for (let first = true; ; first = false) {
      const c = this.peek();
      if (c === undefined) throw this.error("missing closing ']'", start);
      if (c === "]" && !first) {
        this.i++;
        break;
      }
      if (c === "[" && /^\[:\^?[a-zA-Z]+:\]/.test(this.src.slice(this.i, this.i + 16))) {
        throw this.error("POSIX classes like [:alpha:] are not supported; use ranges such as [a-zA-Z]");
      }
      const itemStart = this.i;
      const lo = this.classItem();
      if (typeof lo !== "number") {
        pairs.push(...lo);
        continue;
      }
      if (this.peek() === "-" && this.peek(1) !== undefined && this.peek(1) !== "]") {
        this.i++;
        const hi = this.classItem();
        if (typeof hi !== "number" || hi < lo) {
          throw this.error(`invalid class range '${this.src.slice(itemStart, this.i)}'`, itemStart);
        }
        pairs.push(lo, hi);
      } else {
        pairs.push(lo, lo);
      }
    }
    const ranges = normalizeRanges(pairs);
    return negate ? negateRanges(ranges) : ranges;
  }

  /** One class member: a code point, or the ranges of a `\d`-style escape. */
  private classItem(): number | Ranges {
    const start = this.i;
    if (!this.eat("\\")) return this.next();
    const c = this.peek();
    if (c !== undefined && c in PERL_CLASSES) {
      this.i++;
      return PERL_CLASSES[c]!;
    }
    return this.escapedChar(start);
  }

  /** Decode the escape after a consumed backslash at `start` into a code point. */
  private escapedChar(start: number): number {
    if (this.i >= this.src.length) throw this.error("trailing backslash", start);
    const c = this.next();
    const ch = String.fromCodePoint(c);
    if (ch in ESCAPED_CHARS) return ESCAPED_CHARS[ch]!;
    if (ch === "x") return this.hexEscape(start);
    if (c < 0x80 && !/[0-9A-Za-z]/.test(ch)) return c;
    if (/[1-9]/.test(ch)) throw this.error("backreferences are not supported", start);
    if (ch === "p" || ch === "P") throw this.error("Unicode property classes are not supported", start);
    throw this.error(`invalid escape sequence '\\${ch}'`, start);
  }

  private hexEscape(start: number): number {
    const m = /^(?:\{([0-9a-fA-F]{1,8})\}|([0-9a-fA-F]{2}))/.exec(this.src.slice(this.i, this.i + 10));
    const cp = m ? Number.parseInt(m[1] ?? m[2]!, 16) : NaN;
    if (!m || cp > MAX_CODE_POINT) throw this.error("invalid hexadecimal escape", start);
    this.i += m[0].length;
    return cp;
  }
}

/* ---------------------------------- Compiler ---------------------------------- */

/** Fork: `x` is the preferred continuation, `y` the fallback. */
type Split = { op: "split"; x: number; y: number };
type Jump = { op: "jmp"; x: number };

type Inst =
  | { op: "char"; cp: number }
  | { op: "set"; ranges: Ranges }
  | { op: "assert"; assertion: Assertion }
  | Split
  | Jump
  | { op: "save"; slot: number }
  | { op: "match" };

class Compiler {
  private readonly prog: Inst[] = [];
  /** AST nodes visited; bounds compile time for repeated empty bodies such as `((?:){1000}){1000}`. */
  private visits = 0;

  /** Compile `node` wrapped in the slots of capture group 0. */
  static compile(node: Node): Inst[] {
    const c = new Compiler();
    c.emit({ op: "save", slot: 0 });
    c.node(node);
    c.emit({ op: "save", slot: 1 });
    c.emit({ op: "match" });
    return c.prog;
  }

  private get pc(): number {
    return this.prog.length;
  }

  private tooLarge(): RegexSyntaxError {
    return new RegexSyntaxError(`pattern is too large (compiles to more than ${MAX_REGEX_PROGRAM} instructions)`);
  }

  private emit<I extends Inst>(inst: I): I {
    if (this.prog.length >= MAX_REGEX_PROGRAM) throw this.tooLarge();
    this.prog.push(inst);
    return inst;
  }

  /** Emit a fork whose targets are filled in once the code after it is laid out. */
  private fork(): Split {
    return this.emit({ op: "split", x: -1, y: -1 });
  }

  private static prefer(split: Split, body: number, skip: number, greedy: boolean): void {
    split.x = greedy ? body : skip;
    split.y = greedy ? skip : body;
  }

  private node(node: Node): void {
    if (++this.visits > MAX_REGEX_PROGRAM * 4) throw this.tooLarge();
    switch (node.kind) {
      case "literal":
        this.emit({ op: "char", cp: node.cp });
        return;
      case "set":
        this.emit({ op: "set", ranges: node.ranges });
        return;
      case "assert":
        this.emit({ op: "assert", assertion: node.assertion });
        return;
      case "group":
        if (node.index === null) return this.node(node.body);
        this.emit({ op: "save", slot: node.index * 2 });
        this.node(node.body);
        this.emit({ op: "save", slot: node.index * 2 + 1 });
        return;
      case "concat":
        for (const item of node.items) this.node(item);
        return;
      case "alt":
        return this.alternation(node.options);
      case "repeat":
        return this.repeat(node.body, node.min, node.max, node.greedy);
    }
  }

  /** `a|b|c` = split(a, split(b, c)), each option jumping to the common exit. */
  private alternation(options: Node[]): void {
    const exits: Jump[] = [];
    for (const option of options.slice(0, -1)) {
      const split = this.fork();
      split.x = this.pc;
      this.node(option);
      exits.push(this.emit({ op: "jmp", x: -1 }));
      split.y = this.pc;
    }
    this.node(options.at(-1)!);
    for (const exit of exits) exit.x = this.pc;
  }

  private repeat(body: Node, min: number, max: number, greedy: boolean): void {
    if (max === Infinity) {
      if (min === 0) {
        // x* = L: split(x then jmp L, exit)
        const loop = this.pc;
        const split = this.fork();
        this.node(body);
        this.emit({ op: "jmp", x: loop });
        Compiler.prefer(split, loop + 1, this.pc, greedy);
        return;
      }
      // x{n,} = x{n-1} x+, where x+ = L: x then split(L, exit)
      for (let k = 1; k < min; k++) this.node(body);
      const loop = this.pc;
      this.node(body);
      const split = this.fork();
      Compiler.prefer(split, loop, this.pc, greedy);
      return;
    }
    // x{n,m} = x{n} (x(x(...)?)?)?, where every optional copy skips straight to the end.
    for (let k = 0; k < min; k++) this.node(body);
    const optional: { split: Split; body: number }[] = [];
    for (let k = min; k < max; k++) {
      const split = this.fork();
      optional.push({ split, body: this.pc });
      this.node(body);
    }
    for (const o of optional) Compiler.prefer(o.split, o.body, this.pc, greedy);
  }
}

/* ------------------------------------ VM ------------------------------------ */

/** Capture slots: `[start0, end0, start1, end1, ...]` as UTF-16 offsets, `-1` when unset. */
type Slots = Int32Array;

/** Threads at one input position, ordered by priority; a sparse set keyed by program counter. */
class ThreadList {
  readonly pcs: Int32Array;
  readonly slots: Slots[];
  private readonly index: Int32Array;
  size = 0;

  constructor(programSize: number) {
    this.pcs = new Int32Array(programSize);
    this.index = new Int32Array(programSize);
    this.slots = new Array<Slots>(programSize);
  }

  has(pc: number): boolean {
    const i = this.index[pc]!;
    return i < this.size && this.pcs[i] === pc;
  }

  add(pc: number, slots: Slots): void {
    this.index[pc] = this.size;
    this.pcs[this.size] = pc;
    this.slots[this.size++] = slots;
  }
}

/** One input searched by one program, with the step budget shared by every search on it. */
class Matcher {
  private clist: ThreadList;
  private nlist: ThreadList;
  private readonly stackPcs: number[] = [];
  private readonly stackSlots: Slots[] = [];
  private readonly noSlots: Slots;
  private steps = 0;
  private readonly prog: readonly Inst[];
  private readonly input: string;
  private readonly slotCount: number;
  private readonly work?: WorkBudget;

  /** `slotCount` limits which capture slots are tracked (0 when only a yes/no answer is needed). */
  constructor(prog: readonly Inst[], input: string, slotCount: number, work?: WorkBudget) {
    this.work = work;
    this.prog = prog;
    this.input = input;
    this.slotCount = slotCount;
    this.clist = new ThreadList(prog.length);
    this.nlist = new ThreadList(prog.length);
    this.noSlots = new Int32Array(slotCount).fill(-1);
  }

  /** Count `steps` units of work against the call's budget (matching, and replacement expansion). */
  charge(steps: number): void {
    this.work?.charge(steps);
    this.steps += steps;
    if (this.steps > MAX_REGEX_STEPS) throw new RegexLimitError();
  }

  /**
   * The leftmost-first match starting at or after `from`, or null. With `full`, the match must
   * start at `from` and end at the end of the input.
   */
  find(from: number, full = false): Slots | null {
    const { input, prog } = this;
    const end = input.length;
    let clist = this.clist;
    let nlist = this.nlist;
    clist.size = 0;
    let matched: Slots | null = null;
    for (let pos = from; ; ) {
      if (matched === null && (pos === from || !full)) this.follow(clist, 0, this.noSlots, pos);
      if (clist.size === 0) break;
      const cp = pos < end ? input.codePointAt(pos)! : -1;
      const next = pos + (cp > 0xffff ? 2 : 1);
      this.charge(clist.size);
      threads: for (let i = 0; i < clist.size; i++) {
        const pc = clist.pcs[i]!;
        const inst = prog[pc]!;
        switch (inst.op) {
          case "match":
            if (full && pos !== end) continue;
            matched = clist.slots[i]!;
            break threads; // lower-priority threads lose to this match
          case "char":
            if (cp === inst.cp) this.follow(nlist, pc + 1, clist.slots[i]!, next);
            break;
          case "set":
            if (cp >= 0 && inRanges(inst.ranges, cp)) this.follow(nlist, pc + 1, clist.slots[i]!, next);
            break;
        }
      }
      [clist, nlist] = [nlist, clist];
      nlist.size = 0;
      if (pos >= end) break;
      pos = next;
    }
    this.clist = clist;
    this.nlist = nlist;
    return matched;
  }

  /** Add the thread at `pc0` to `list`, following empty-width instructions in priority order. */
  private follow(list: ThreadList, pc0: number, slots0: Slots, pos: number): void {
    const { prog, stackPcs, stackSlots } = this;
    stackPcs.push(pc0);
    stackSlots.push(slots0);
    while (stackPcs.length > 0) {
      const pc = stackPcs.pop()!;
      const slots = stackSlots.pop()!;
      if (list.has(pc)) continue;
      list.add(pc, slots);
      this.charge(1);
      const inst = prog[pc]!;
      switch (inst.op) {
        case "jmp":
          stackPcs.push(inst.x);
          stackSlots.push(slots);
          break;
        case "split":
          stackPcs.push(inst.y, inst.x);
          stackSlots.push(slots, slots);
          break;
        case "save": {
          let saved = slots;
          if (inst.slot < this.slotCount) {
            this.charge(this.slotCount);
            saved = slots.slice();
            saved[inst.slot] = pos;
          }
          stackPcs.push(pc + 1);
          stackSlots.push(saved);
          break;
        }
        case "assert":
          if (this.holds(inst.assertion, pos)) {
            stackPcs.push(pc + 1);
            stackSlots.push(slots);
          }
          break;
      }
    }
  }

  private holds(assertion: Assertion, pos: number): boolean {
    const { input } = this;
    switch (assertion) {
      case "begin":
        return pos === 0;
      case "end":
        return pos === input.length;
      case "word":
      case "notWord": {
        const before = pos > 0 && isWordUnit(input.charCodeAt(pos - 1));
        const after = pos < input.length && isWordUnit(input.charCodeAt(pos));
        return (before !== after) === (assertion === "word");
      }
    }
  }
}

/** The index after the code point at `i` (one past the end when `i` is at or beyond it). */
function advance(input: string, i: number): number {
  return i < input.length && input.codePointAt(i)! > 0xffff ? i + 2 : i + 1;
}

/* -------------------------------- Replacement -------------------------------- */

type Piece = { kind: "text"; text: string } | { kind: "group"; index: number } | { kind: "before" } | { kind: "after" };

/**
 * Parse a replacement template: `$$` is `$`, `$&` the match, `` $` `` / `$'` the input before /
 * after it, and `$1`..`$99` a capture group (two digits when that group exists, else one).
 */
function parseReplacement(template: string, groupCount: number): Piece[] {
  const pieces: Piece[] = [];
  let text = "";
  const push = (piece: Piece) => {
    if (text) pieces.push({ kind: "text", text });
    text = "";
    pieces.push(piece);
  };
  const digit = (i: number) => {
    const code = template.charCodeAt(i) - 0x30;
    return code >= 0 && code <= 9 ? code : -1;
  };
  for (let i = 0; i < template.length; ) {
    const ch = template[i]!;
    const next = template[i + 1];
    if (ch !== "$" || next === undefined) {
      text += ch;
      i++;
    } else if (next === "$") {
      text += "$";
      i += 2;
    } else if (next === "&" || next === "`" || next === "'") {
      push(next === "&" ? { kind: "group", index: 0 } : { kind: next === "`" ? "before" : "after" });
      i += 2;
    } else {
      const one = digit(i + 1);
      const two = one >= 0 && digit(i + 2) >= 0 ? one * 10 + digit(i + 2) : -1;
      if (two >= 1 && two <= groupCount) {
        push({ kind: "group", index: two });
        i += 3;
      } else if (one >= 1 && one <= groupCount) {
        push({ kind: "group", index: one });
        i += 2;
      } else {
        text += "$";
        i++;
      }
    }
  }
  if (text) pieces.push({ kind: "text", text });
  return pieces;
}

/** Append one match's expansion to `out`, failing before the result outgrows `MAX_REGEX_OUTPUT`. */
function expandReplacement(out: string, pieces: readonly Piece[], input: string, slots: Slots): string {
  for (const piece of pieces) {
    const [from, to] =
      piece.kind === "group"
        ? [slots[piece.index * 2]!, slots[piece.index * 2 + 1]!]
        : piece.kind === "before"
          ? [0, slots[0]!]
          : piece.kind === "after"
            ? [slots[1]!, input.length]
            : [-1, -1];
    const length = piece.kind === "text" ? piece.text.length : from >= 0 ? to - from : 0;
    if (out.length + length > MAX_REGEX_OUTPUT) {
      throw new RegexLimitError(`replace() result exceeds ${MAX_REGEX_OUTPUT} characters`);
    }
    if (piece.kind === "text") out += piece.text;
    else if (from >= 0) out += input.slice(from, to);
  }
  return out;
}

/* ----------------------------------- Regex ----------------------------------- */

/** A compiled pattern. Immutable; every call allocates its own VM state. */
export class Regex {
  readonly pattern: string;
  readonly groupCount: number;
  private readonly prog: readonly Inst[];

  constructor(pattern: string) {
    this.pattern = pattern;
    if (pattern.length > MAX_REGEX_LENGTH) {
      throw new RegexSyntaxError(`pattern exceeds ${MAX_REGEX_LENGTH} characters`);
    }
    const parser = new Parser(pattern);
    const ast = parser.parse();
    this.groupCount = parser.groupCount;
    this.prog = Compiler.compile(ast);
  }

  /** Whether the pattern matches the entire input. */
  test(input: string, work?: WorkBudget): boolean {
    return new Matcher(this.prog, input, 0, work).find(0, true) !== null;
  }

  /**
   * Split around every match, like a global split in JavaScript: an empty match never splits at
   * the start of the input or right after the previous split, and capture groups are not included.
   */
  split(input: string, work?: WorkBudget): string[] {
    const matcher = new Matcher(this.prog, input, 2, work);
    if (input.length === 0) return matcher.find(0) ? [] : [input];
    const parts: string[] = [];
    let p = 0;
    let q = 0;
    while (q < input.length) {
      const m = matcher.find(q);
      if (!m || m[0]! >= input.length) break;
      if (m[1] === p) {
        q = advance(input, q); // empty match where the last piece ended: try one code point later
      } else {
        parts.push(input.slice(p, m[0]!));
        p = q = m[1]!;
      }
    }
    parts.push(input.slice(p));
    return parts;
  }

  /**
   * Replace every non-overlapping leftmost-first match, scanning on one code point past an empty
   * match. `replacement` supports `$$`, `$&`, `` $` ``, `$'`, and `$1`..`$99`.
   */
  replace(input: string, replacement: string, work?: WorkBudget): string {
    work?.charge(replacement.length);
    const pieces = parseReplacement(replacement, this.groupCount);
    let maxGroup = 0;
    for (const piece of pieces) if (piece.kind === "group" && piece.index > maxGroup) maxGroup = piece.index;
    const matcher = new Matcher(this.prog, input, (maxGroup + 1) * 2, work);
    let out = "";
    let last = 0;
    for (let from = 0; from <= input.length; ) {
      const m = matcher.find(from);
      if (!m) break;
      // Expansion costs one step per template piece, even when the pieces are empty.
      matcher.charge(pieces.length + 1);
      out = expandReplacement(out + input.slice(last, m[0]!), pieces, input, m);
      last = m[1]!;
      from = m[1] === m[0] ? advance(input, last) : last;
    }
    if (out.length + (input.length - last) > MAX_REGEX_OUTPUT) {
      throw new RegexLimitError(`replace() result exceeds ${MAX_REGEX_OUTPUT} characters`);
    }
    return out + input.slice(last);
  }
}

const cache = new Map<string, Regex>();
const CACHE_SIZE = 256;

/** Compile `pattern`, reusing recent compilations. Throws `RegexSyntaxError`. */
export function compileRegex(pattern: string): Regex {
  let re = cache.get(pattern);
  if (!re) {
    re = new Regex(pattern);
    if (cache.size >= CACHE_SIZE) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}
