import { useState } from "react";
import { Badge, Button, Card, Input, Row, Stack, useAction, useLive, useSite, useViewer } from "flamingo/react";

export function Questions() {
  const { records } = useLive("questions", { orderBy: [{ field: "createdAt", dir: "asc" }], limit: 50 });
  return (
    <Card>
      <Stack gap="sm">
        {records.map(({ id, data }) => (
          <div key={id} className="inset">
            <Row between className="muted">
              {data.author}
              <Badge variant={data.resolved ? "success" : "neutral"}>{data.resolved ? "Resolved" : "Open"}</Badge>
            </Row>
            {data.body}
            {data.answer && <div className="answer">Answer: {data.answer}</div>}
          </div>
        ))}
        <AskForm />
      </Stack>
    </Card>
  );
}

function AskForm() {
  const { db } = useSite();
  const viewer = useViewer();
  const [body, setBody] = useState("");
  const ask = useAction(() =>
    db.collection("questions").create({ author: viewer.name ?? viewer.uid ?? "Anonymous", body: body.trim(), answer: "", resolved: false }),
  );

  const submit = async (event) => {
    event.preventDefault();
    if (await ask.run()) setBody("");
  };
  return (
    <form onSubmit={submit}>
      <Row gap="sm" nowrap>
        <Input aria-label="Your question" placeholder="Ask an open question about RFC-014…" value={body} onChange={(event) => setBody(event.target.value)} />
        <Button variant="primary" disabled={!body.trim() || ask.pending}>
          Post
        </Button>
      </Row>
    </form>
  );
}
