import { Code, Markdown } from "flamingo/react";
import { Link } from "flamingo/router";

const INLINE = [
  { match: /(?<![\w`/])@[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9_-]*)?/, render: ([key]: RegExpExecArray) => <strong className="font-semibold">{key}</strong> },
  {
    match: /(?<![\w`/])#([a-z][a-z0-9_-]*(\/[a-z0-9_-]+)*)/,
    render: ([text, channel]: RegExpExecArray) => (
      <Link to="/channels/$channel" params={{ channel: channel! }}>
        {text}
      </Link>
    ),
  },
];

/** A message's Markdown, with `@people`, links to `#channels`, and checked data blocks as tables. */
export function MessageText({ children }: { children: string }) {
  return (
    <Markdown className="leading-normal [&_:is(h1,h2,h3,h4)]:text-base [&>*+*]:mt-1.5" breaks inline={INLINE} components={{ code: Block }}>
      {children}
    </Markdown>
  );
}

/** ```` ```json#review@1 ```` is data that BOARD has checked against the schema. */
function Block({ lang, children }: { lang: string; children: string }) {
  const schema = /^json#([a-z0-9-]+@\d+)$/.exec(lang)?.[1];
  const data = schema && parse(children);
  if (data === undefined || !schema) return <Code lang={schema ? "json" : lang}>{children}</Code>;
  const entries: [string, unknown][] = data && typeof data === "object" ? Object.entries(data) : [["value", data]];
  return (
    <table>
      <caption className="pb-1 text-left font-mono text-xs text-muted-foreground">{schema}</caption>
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th className="bg-transparent font-normal whitespace-nowrap text-muted-foreground">{key}</th>
            <td>{typeof value === "string" ? value : JSON.stringify(value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}
