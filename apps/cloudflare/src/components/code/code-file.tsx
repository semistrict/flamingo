import { useMemo } from "react";
import { File } from "@pierre/diffs/react";
import { countLines } from "@/lib/count-lines.ts";
import { CODE_OPTIONS, CODE_STYLE } from "./code-options.ts";
import { CodeSurface } from "./code-surface";

/** A file with line numbers, in the colors of the language its name says it is in. */
export default function CodeFile({ path, text }: { path: string; text: string }) {
  // The newline that ends the last line would show as a line of its own.
  const file = useMemo(() => ({ name: path, contents: text.replace(/\r?\n$/, "") }), [path, text]);
  return (
    <div role="region" aria-label={`Contents of ${path}`}>
      <CodeSurface lines={countLines(text)}>
        <File file={file} options={CODE_OPTIONS} style={CODE_STYLE} />
      </CodeSurface>
    </div>
  );
}
