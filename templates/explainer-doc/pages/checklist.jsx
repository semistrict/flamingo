import { Badge, Card, Checkbox, Label, Stack, useAction, useLive, useSite } from "flamingo/react";

export function Checklist() {
  const { records } = useLive("checklist", { orderBy: [{ field: "order", dir: "asc" }], limit: 50 });
  const done = records.filter(({ data }) => data.done).length;
  return (
    <>
      <p className="fl-muted">
        <Badge variant={records.length > 0 && done === records.length ? "success" : "secondary"}>
          {done} / {records.length}
        </Badge>{" "}
        Live-synced from the <code>checklist</code> collection — toggle any item to test real-time updates across tabs.
      </p>
      <Card>
        <Stack gap="sm">
          {records.map((item) => (
            <Item key={item.id} item={item} />
          ))}
        </Stack>
      </Card>
    </>
  );
}

function Item({ item: { id, data } }) {
  const { db } = useSite();
  const tick = useAction((done) => db.collection("checklist").update(id, { done }));
  return (
    <div className={data.done ? "inset check done" : "inset check"}>
      <Label>
        <Checkbox checked={data.done === true} onCheckedChange={tick.run} />
        {data.label}
      </Label>
      <Badge variant="secondary">{data.owner}</Badge>
    </div>
  );
}
