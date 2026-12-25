import { Badge, Card, Checkbox, Stack, useAction, useLive, useSite } from "flamingo/react";

const useChecklist = () => useLive("checklist", { orderBy: [{ field: "order", dir: "asc" }], limit: 50 });

export function ChecklistProgress() {
  const { records } = useChecklist();
  const done = records.filter(({ data }) => data.done).length;
  return (
    <Badge variant={records.length > 0 && done === records.length ? "success" : "neutral"}>
      {done} / {records.length}
    </Badge>
  );
}

export function Checklist() {
  const { records } = useChecklist();
  return (
    <>
      <p className="muted">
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
