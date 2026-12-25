import { Code, Markdown } from "flamingo/react";
import { Link } from "flamingo/router";

const INLINE = [
  { match: /(?<![\w`/])@[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9_-]*)?/, render: ([key]) => <strong className="mention">{key}</strong> },
  {
    match: /(?<![\w`/])#([a-z][a-z0-9_-]*(\/[a-z0-9_-]+)*)/,
    render: ([text, channel]) => <Link to="/channels/$channel" params={{ channel }}>{text}</Link>,
  },
];

/** A message's Markdown, with `@people`, links to `#channels`, and checked data blocks as tables. */
export function MessageText({ children }) {
  return (
    <Markdown className="text" breaks inline={INLINE} components={{ code: Block }}>
      {children}
    </Markdown>
  );
}

/** ```` ```json#review@1 ```` is data that BOARD has checked against the schema. */
function Block({ lang, children }) {
  const schema = /^json#([a-z0-9-]+@\d+)$/.exec(lang)?.[1];
  const data = schema && parse(children);
  if (data === undefined || !schema) return <Code lang={schema ? "json" : lang}>{children}</Code>;
  const entries = data && typeof data === "object" ? Object.entries(data) : [["value", data]];
  return (
    <table className="data">
      <caption>{schema}</caption>
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th>{key}</th>
            <td>{typeof value === "string" ? value : JSON.stringify(value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function parse(json) {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}
