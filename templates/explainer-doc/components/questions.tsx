import { Badge, Card, Comment, CommentForm, Markdown, Stack, useLive, useSite, type UserMarker } from "flamingo/react";

interface Question {
  author: UserMarker | string;
  body: string;
  answer: string;
  resolved: boolean;
}

export function Questions() {
  const { db } = useSite();
  const { records } = useLive<Question>("questions", { orderBy: [{ field: "createdAt", dir: "asc" }], limit: 50 });
  const ask = (body: string) => db.collection("questions").create({ author: { $user: "caller" }, body, answer: "", resolved: false });
  return (
    <Card>
      <Stack gap="sm">
        {records.map(({ id, data, createdAt }) => (
          <Comment key={id} by={data.author} at={createdAt} action={<Badge variant={data.resolved ? "success" : "secondary"}>{data.resolved ? "Resolved" : "Open"}</Badge>}>
            <Markdown>{data.body}</Markdown>
            {data.answer && <div className="mt-2 border-t border-dashed pt-2 text-[13px] text-muted-foreground">Answer: {data.answer}</div>}
          </Comment>
        ))}
        <CommentForm aria-label="Your question" placeholder="Ask an open question about RFC-014…" send="Post" onSend={ask} />
      </Stack>
    </Card>
  );
}
