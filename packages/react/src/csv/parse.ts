/** A row by the names in the first line. Every value is text: `Number(row.total)`. */
export type CsvRow = Record<string, string>;

export interface ParseCsvOptions {
  /** What is between two values. By default whichever of `,`, `;`, a tab and `|` the first line has most of. */
  delimiter?: string;
}

/** The rows of a CSV file, by the names in its first line: `parseCsv(await file.text())`. Empty lines are left out. */
export function parseCsv(text: string, { delimiter }: ParseCsvOptions = {}): CsvRow[] {
  const source = text.replace(/^\uFEFF/, "");
  const [first, ...lines] = linesOf(source, delimiter ?? likelyDelimiter(source));
  if (!first) return [];
  const names = uniqueNames(first);
  return lines.map((values) => Object.fromEntries(names.map((name, column) => [name, values[column] ?? ""])));
}

/** The values of each line. A quoted one may contain the delimiter, line breaks, and quotes written twice. */
function linesOf(source: string, delimiter: string): string[][] {
  const lines: string[][] = [];
  let line: string[] = [];
  let at = 0;
  const endLine = () => {
    if (line.length > 1 || line[0]) lines.push(line);
    line = [];
  };
  while (at < source.length) {
    let value = "";
    if (source[at] === '"') {
      const end = closingQuote(source, at + 1);
      value = source.slice(at + 1, end).replaceAll('""', '"');
      at = end + 1;
    }
    // All of a plain value, or what a careless program wrote after the closing quote.
    const start = at;
    while (at < source.length && !source.startsWith(delimiter, at) && source[at] !== "\n" && source[at] !== "\r") at++;
    line.push(value + source.slice(start, at));

    if (source.startsWith(delimiter, at) && at < source.length) {
      at += delimiter.length;
      if (at === source.length) line.push("");
      continue;
    }
    at += source.startsWith("\r\n", at) ? 2 : 1;
    endLine();
  }
  endLine();
  return lines;
}

/** Where the value that starts at `from` ends; the end of the text when its quote is never closed. */
function closingQuote(source: string, from: number): number {
  for (let at = source.indexOf('"', from); at !== -1; at = source.indexOf('"', at + 2)) {
    if (source[at + 1] !== '"') return at;
  }
  return source.length;
}

function likelyDelimiter(source: string): string {
  const firstLine = /^(?:"(?:[^"]|"")*"|[^"\r\n])*/.exec(source)![0].replace(/"(?:[^"]|"")*"/g, "");
  const count = (delimiter: string) => firstLine.split(delimiter).length;
  return [",", ";", "\t", "|"].reduce((best, delimiter) => (count(delimiter) > count(best) ? delimiter : best));
}

/** Names as they are, but for those that are empty or were there before: `Column 2`, `Total 2`. */
function uniqueNames(line: readonly string[]): string[] {
  const names: string[] = [];
  line.forEach((value, column) => {
    const name = value.trim() || `Column ${column + 1}`;
    let unique = name;
    for (let number = 2; names.includes(unique); number++) unique = `${name} ${number}`;
    names.push(unique);
  });
  return names;
}
