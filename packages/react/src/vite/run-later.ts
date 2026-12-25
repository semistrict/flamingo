/**
 * React Compiler takes the functions a hook is given, or gives back, to run each time the component
 * renders, as those of `useEffect` do. What such a function reads is then read while rendering too, to
 * see whether the function has to be made again: for `useAction(() => remove(open.id))`, `open.id` is,
 * and a component whose `open` is null until something is chosen fails before it shows anything. As one
 * side of a condition the function is the same, but React Compiler no longer knows which it is, and
 * compares `open`. Minifiers take the condition away again.
 *
 * Flamingo does the same to the sites it compiles: `packages/code-compiler/src/site/later.rs`.
 */

/** React's hooks that do run what they are given, whenever the component has rendered. */
const RUN_ALWAYS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect", "useMemo", "useCallback"]);
const HOOK = /^use[A-Z0-9]/;
const IS_FUNCTION = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
/** Functions, and names, which may be those of functions. */
const HIDDEN = new Set(["ArrowFunctionExpression", "FunctionExpression", "Identifier"]);

/** A node of the syntax tree that Vite's parser makes. */
export interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

/** `code`, whose syntax tree is `program`, with such functions hidden. Lines stay the same. */
export function hideFunctionsThatRunLater(code: string, program: object): string {
  const inserted: { at: number; text: string }[] = [];
  const hide = (node: Node | null | undefined) => {
    if (node && HIDDEN.has(node.type)) inserted.push({ at: node.start, text: "(true ? " }, { at: node.end, text: " : 0)" });
  };

  /** `inHook`: the innermost function is a hook. `name`: that of the variable whose value `node` is. */
  const visit = (node: Node, inHook: boolean, name?: string) => {
    if (IS_FUNCTION.has(node.type)) {
      inHook = isHook(nameOf(node.id) ?? name);
      if (inHook && node.type === "ArrowFunctionExpression") hide(node.body as Node);
    } else if (node.type === "ReturnStatement" && inHook) {
      hide(node.argument as Node | null);
    } else if (node.type === "CallExpression") {
      const callee = node.callee as Node;
      const called = nameOf(callee.type === "MemberExpression" && !callee.computed ? callee.property : callee);
      if (isHook(called) && !RUN_ALWAYS.has(called!)) (node.arguments as Node[]).forEach(hide);
    }
    for (const [key, value] of Object.entries(node)) {
      const valueOf = node.type === "VariableDeclarator" && key === "init" ? nameOf(node.id) : undefined;
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child, inHook, valueOf);
    }
  };
  visit(program as Node, false);

  let result = "";
  let end = 0;
  for (const { at, text } of inserted.sort((a, b) => a.at - b.at)) {
    result += code.slice(end, at) + text;
    end = at;
  }
  return result + code.slice(end);
}

const isHook = (name: string | undefined) => name !== undefined && HOOK.test(name);
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Node).type === "string";
const nameOf = (node: unknown) => (isNode(node) && node.type === "Identifier" ? (node.name as string) : undefined);
