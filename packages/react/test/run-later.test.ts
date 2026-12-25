// @vitest-environment node
import { transform } from "oxc-transform-react";
import { parseSync } from "vite";
import { describe, expect, it } from "vitest";
import { functionsRunLater } from "../src/vite/index.ts";
import { hideFunctionsThatRunLater } from "../src/vite/run-later.ts";

const hide = (code: string, file = "app.jsx") => hideFunctionsThatRunLater(code, parseSync(file, code).program);

async function compile(code: string) {
  const result = await transform("app.jsx", code, { reactCompiler: { panicThreshold: "all_errors" } });
  expect(result.errors).toEqual([]);
  return result.code;
}

describe("functions that run later", () => {
  // As in packages/code-compiler/compile-site.test.ts, of the sites that Flamingo compiles.
  it.each([
    ["given to a hook", `export function App() { const [open, setOpen] = useState(null); const save = useAction(async () => { await put(open.id); setOpen(null); }); return <Sheet open={open} onSave={save.run} />; }`],
    ["given to a hook by its name", `export function App({ open }) { const put = () => send(open.id); const save = useAction(put); return <Sheet onSave={save.run} />; }`],
    ["given to a hook of an object", `export function App({ open }) { const save = Kit.useAction(() => send(open.id)); return <Sheet onSave={save.run} />; }`],
    ["that a hook returns", `export function useSave(open) { const [to] = useState("a"); return () => send(open.id, to); }`],
    ["that a hook returns by its name", `export const useSave = (open) => { const [to] = useState("a"); const save = () => send(open.id, to); return save; }`],
  ])("have nothing read early that is read by one %s", async (_which, app) => {
    const source = `import { useState } from "react"; ${app}`;
    const js = await compile(hide(source));
    expect(js).toMatch(/!== open\b(?!\.)/);
    expect(js).not.toContain("!== open.id");
  });

  it("are taken by React Compiler to run at once: when this fails, none of this is needed any more", async () => {
    expect(await compile("export function App({ open }) { const save = useAction(() => send(open.id)); return <Sheet onSave={save.run} />; }")).toContain("!== open.id");
  });

  it("stay as they are for hooks that run them at once, and in what is no hook", () => {
    for (const code of [
      "useEffect(() => { show(open.id); }, [open]);",
      "const rows = useMemo(() => all.filter(Boolean), [all]);",
      "user(() => open.id); used(run);",
      "function App() { return () => open.id; }",
      "function useRows() { rows.map((row) => { return row; }); }",
    ]) expect(hide(code)).toBe(code);
  });

  it("are the same functions, on the same lines", () => {
    expect(hide("useAction(() => {\n  save();\n}, options);")).toBe("useAction((true ? () => {\n  save();\n} : 0), (true ? options : 0));");
    expect(hide("const useSave = () => run;")).toBe("const useSave = () => (true ? run : 0);");
    expect(hide('say("🦩"); useAction((id: string) => send(id));', "app.ts")).toBe('say("🦩"); useAction((true ? (id: string) => send(id) : 0));');
  });
});

it("the Vite plugin reads each file in its own language", () => {
  const { transform: plugin } = functionsRunLater();
  const asked: string[] = [];
  const parser = {
    parse(code: string, { lang }: { lang: string }) {
      asked.push(lang);
      return parseSync(`app.${lang}`, code).program;
    },
  };
  expect(plugin.handler.call(parser, "useAction(run);", "/site/app.jsx?v=1")).toEqual({ code: "useAction((true ? run : 0));", map: null });
  expect(plugin.handler.call(parser, "useAction(run as Run);", "/site/save.ts")).toBeNull();
  expect(plugin.handler.call(parser, "useEffect(run);", "/site/app.tsx")).toBeNull();
  expect(asked).toEqual(["jsx", "ts", "tsx"]);
});
