/** `text` without blank lines around it or the indentation all its lines share. */
export function dedent(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd().split("\n");
  const indents = lines.filter((line) => line.trim()).map((line) => /^[ \t]*/.exec(line)![0].length);
  const shared = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(shared)).join("\n");
}

/** The line numbers of `2,4-6`, in order, each once, and none past `lineCount`. */
export function parseLineRanges(ranges: string, lineCount: number): number[] {
  const lines = new Set<number>();
  for (const range of ranges.split(",")) {
    const [, first, last = first] = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(range) ?? [];
    if (!first) continue;
    for (let line = Math.max(1, Number(first)); line <= Math.min(Number(last), lineCount); line++) lines.add(line);
  }
  return [...lines].sort((a, b) => a - b);
}
