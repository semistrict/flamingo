import { useState } from "react";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Label,
  Page,
  Row,
  Skeleton,
  Stack,
  useAction,
  useLive,
  useSite,
  useViewer,
} from "flamingo/react";

// This file is the page: Flamingo renders what it exports. Save it, and the page reloads.
export default function App() {
  const viewer = useViewer();
  // Everyone's changes appear by themselves.
  const { records, loading, error } = useLive("items", { orderBy: [{ field: "createdAt", dir: "desc" }], limit: 100 });
  const open = records.filter(({ data }) => !data.done).length;

  return (
    <Page style={{ "--fl-page-max": "44rem" }}>
      <title>Items</title>
      <Stack>
        <Row between nowrap>
          <div>
            <h1 style={{ margin: 0, fontSize: "1.5rem" }}>Items</h1>
            <p style={{ margin: "4px 0 0", color: "var(--muted-foreground)" }}>Signed in as {viewer.name ?? viewer.principalType}</p>
          </div>
          <Badge variant="secondary">{open} open</Badge>
        </Row>
        <Card>
          <Stack>
            <AddItem />
            {loading && <Skeleton height={80} />}
            {error && <Empty>{error.message}</Empty>}
            {!loading && !error && records.length === 0 && <Empty>No items yet. Add the first one above.</Empty>}
            {records.map((item) => (
              <Item key={item.id} item={item} />
            ))}
          </Stack>
        </Card>
      </Stack>
    </Page>
  );
}

function AddItem() {
  const { db } = useSite();
  const [title, setTitle] = useState("");
  // A write that flamingo.rules does not allow is shown as a message.
  const add = useAction(() => db.collection("items").create({ title: title.trim(), done: false }));

  const submit = async (event) => {
    event.preventDefault();
    if (await add.run()) setTitle("");
  };
  return (
    <form onSubmit={submit}>
      <Row gap="sm" nowrap>
        <Input aria-label="New item" placeholder="Add an item…" value={title} onChange={(event) => setTitle(event.target.value)} />
        <Button disabled={!title.trim() || add.pending}>
          Add
        </Button>
      </Row>
    </form>
  );
}

function Item({ item }) {
  const { db } = useSite();
  const tick = useAction((done) => db.collection("items").update(item.id, { done }));
  return (
    <Label>
      <Checkbox checked={item.data.done === true} onCheckedChange={tick.run} />
      {item.data.title}
    </Label>
  );
}
