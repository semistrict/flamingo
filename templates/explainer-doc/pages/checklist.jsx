import { Badge, Card, Checkbox, Stack, useAction, useLive, useSite } from "flamingo/react";

export function Checklist() {
  const { records } = useLive("checklist", { orderBy: [{ field: "order", dir: "asc" }], limit: 50 });
  const done = records.filter(({ data }) => data.done).length;
  return (
    <>
      <p className="muted">
        <Badge variant={records.length > 0 && done === records.length ? "success" : "neutral"}>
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
      <Checkbox checked={data.done === true} onChange={tick.run}>
        {data.label}
      </Checkbox>
      <Badge>{data.owner}</Badge>
    </div>
  );
}
