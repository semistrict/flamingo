import { useState } from "react";
import { Badge, Button, RelativeTime, Row } from "flamingo/react";
import { Link } from "flamingo/router";
import CircleDot from "flamingo/icons/circle-dot";
import GitPullRequest from "flamingo/icons/git-pull-request";
import GitPullRequestDraft from "flamingo/icons/git-pull-request-draft";
import MessageSquare from "flamingo/icons/message-square";
import StickyNote from "flamingo/icons/sticky-note";
import { Heading } from "@/components/heading";
import { NoteEditor, useNote } from "@/components/notes";
import { RowOf, Rows, TitleLink } from "@/components/rows";
import type { Item } from "@/lib/github";

interface ItemListProps {
  Icon: typeof CircleDot;
  title: string;
  items: Item[];
  /** How many there are, when `items` are only the first of them. */
  total?: number;
  /** When all are of one, which their rows then do not name. */
  repo?: string;
}

/** Pull requests and issues. */
export function ItemList({ Icon, title, items, total = items.length, repo }: ItemListProps) {
  return (
    <section>
      <Heading>
        <Icon /> {title} <Badge>{total > items.length ? `${items.length} of ${total}` : items.length}</Badge>
      </Heading>
      <Rows none="Nothing here">
        {items.map((item) => (
          <ItemRow key={item.html_url} item={item} repo={repo} />
        ))}
      </Rows>
    </section>
  );
}

function ItemRow({ item, repo }: { item: Item; repo?: string }) {
  const name = repo ?? item.repository_url?.split("/repos/")[1] ?? "";
  const key = `${name}#${item.number}`;
  const note = useNote(key);
  const [editing, setEditing] = useState(false);
  const isPullRequest = Boolean(item.pull_request ?? item.head);
  const Icon = !isPullRequest ? CircleDot : item.draft ? GitPullRequestDraft : GitPullRequest;

  return (
    <RowOf>
      <Row between nowrap>
        <TitleLink href={item.html_url}>
          <Icon className={item.draft ? "text-muted-foreground" : "text-success"} /> {item.title}
        </TitleLink>
        <Button variant="ghost" size="icon-sm" aria-label={note ? "Edit the note" : "Add a note"} onClick={() => setEditing(true)}>
          <StickyNote />
        </Button>
      </Row>
      <Row gap="xs">
        {!repo && (
          <Button variant="ghost" size="sm" render={<Link to="/repository" search={{ name }} />}>
            {name}
          </Button>
        )}
        <Badge variant="secondary">#{item.number}</Badge>
        {item.draft && <Badge variant="warning">draft</Badge>}
        <Badge variant="secondary">
          updated <RelativeTime at={item.updated_at} />
        </Badge>
        {Boolean(item.comments) && (
          <Badge variant="secondary">
            <MessageSquare /> {item.comments}
          </Badge>
        )}
        {item.labels?.slice(0, 4).map((label) => (
          <Badge variant="secondary" key={label.name}>
            {label.name}
          </Badge>
        ))}
      </Row>
      {editing && <NoteEditor item={item} itemKey={key} note={note} onClose={() => setEditing(false)} />}
      {note && !editing && <p className="mt-2 rounded-lg bg-primary/15 px-2.5 py-2 text-[13px] whitespace-pre-wrap">{note.data.text}</p>}
    </RowOf>
  );
}
