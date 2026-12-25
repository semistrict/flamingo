import { useState } from "react";
import { Badge, Button, Card, RelativeTime, Row } from "flamingo/react";
import { Link } from "flamingo/router";
import CircleDot from "flamingo/icons/circle-dot";
import GitPullRequest from "flamingo/icons/git-pull-request";
import GitPullRequestDraft from "flamingo/icons/git-pull-request-draft";
import MessageSquare from "flamingo/icons/message-square";
import StickyNote from "flamingo/icons/sticky-note";
import { NoteEditor, useNote } from "./notes.jsx";

/** Pull requests and issues. `repo` when all are of one, which their rows then do not name. */
export function ItemList({ Icon, title, items, total, repo }) {
  return (
    <section>
      <h2>
        <Icon /> {title} <Badge>{total > items.length ? `${items.length} of ${total}` : items.length}</Badge>
      </h2>
      <Card className="rows">
        {items.map((item) => (
          <Item key={item.html_url} item={item} repo={repo} />
        ))}
        {items.length === 0 && <p className="fl-muted">Nothing here</p>}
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
  const Icon = !isPullRequest ? CircleDot : item.draft ? GitPullRequestDraft : GitPullRequest;

  return (
    <article>
      <Row between nowrap>
        <a className="item-title" href={item.html_url}>
          <Icon className={item.draft ? "fl-muted" : "open"} /> {item.title}
        </a>
        <Button variant="ghost" size="icon-sm" aria-label={note ? "Edit the note" : "Add a note"} onClick={() => setEditing(true)}><StickyNote /></Button>
      </Row>
      <Row gap="xs">
        {!repo && (
          <Link className="fl-btn fl-btn-ghost fl-btn-sm" to="/repository" search={{ name }}>
            {name}
          </Link>
        )}
        <Badge variant="secondary">#{item.number}</Badge>
        {item.draft && <Badge variant="warning">draft</Badge>}
        <Badge variant="secondary">
          updated <RelativeTime at={item.updated_at} />
        </Badge>
        {item.comments > 0 && <Badge variant="secondary">
            <MessageSquare /> {item.comments}
          </Badge>}
        {item.labels?.slice(0, 4).map((label) => <Badge variant="secondary" key={label.name}>{label.name}</Badge>)}
      </Row>
      {editing && <NoteEditor item={item} itemKey={key} note={note} onClose={() => setEditing(false)} />}
      {note && !editing && <p className="note">{note.data.text}</p>}
    </article>
  );
}
