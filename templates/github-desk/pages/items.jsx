import { useState } from "react";
import { Badge, Button, Card, RelativeTime, Row } from "flamingo/react";
import { NoteEditor, useNote } from "./notes.jsx";

/** Pull requests and issues. `repo` when all are of one, which their rows then do not name. */
export function ItemList({ title, items, total = items.length, repo }) {
  return (
    <section>
      <h2>
        {title} <Badge variant="primary">{total > items.length ? `${items.length} of ${total}` : items.length}</Badge>
      </h2>
      <Card className="rows">
        {items.map((item) => (
          <Item key={item.html_url} item={item} repo={repo} />
        ))}
        {items.length === 0 && <p className="muted">Nothing here 🎉</p>}
      </Card>
    </section>
  );
}

function Item({ item, repo }) {
  const name = repo ?? item.repository_url.split("/repos/")[1];
  const key = `${name}#${item.number}`;
  const note = useNote(key);
  const [editing, setEditing] = useState(false);
  const isPullRequest = Boolean(item.pull_request ?? item.head);

  return (
    <article>
      <Row between nowrap>
        <a className="item-title" href={item.html_url}>
          {isPullRequest ? "⇄" : "◎"} {item.title}
        </a>
        <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
          📝 note
        </Button>
      </Row>
      <Row gap="xs">
        {!repo && (
          <a className="fl-btn fl-btn-ghost fl-btn-sm" href={`#/repo/${name}`}>
            {name}
          </a>
        )}
        <Badge>#{item.number}</Badge>
        {item.draft && <Badge variant="warning">draft</Badge>}
        <Badge>
          updated <RelativeTime at={item.updated_at} />
        </Badge>
        {item.comments > 0 && <Badge>💬 {item.comments}</Badge>}
        {item.labels?.slice(0, 4).map((label) => <Badge key={label.name}>{label.name}</Badge>)}
      </Row>
      {editing && <NoteEditor item={item} itemKey={key} note={note} onClose={() => setEditing(false)} />}
      {note && !editing && <p className="note">📝 {note.data.text}</p>}
    </article>
  );
}
