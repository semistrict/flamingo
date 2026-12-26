import { Badge, Card, Checkbox, Label, Stack, useAction, useLive, useSite, type LiveRecord } from "flamingo/react";
import { Inset } from "@/components/inset";

interface Check {
  order: number;
  label: string;
  owner: string;
  done: boolean;
}

export function Checklist() {
  const { records } = useLive<Check>("checklist", { orderBy: [{ field: "order", dir: "asc" }], limit: 50 });
  const done = records.filter(({ data }) => data.done).length;
  return (
    <>
      <p className="text-muted-foreground">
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

function Item({ item: { id, data } }: { item: LiveRecord<Check> }) {
  const { db } = useSite();
  const tick = useAction((done: boolean) => db.collection("checklist").update(id, { done }));
  return (
    <Inset className="justify-between">
      <Label className={`transition-colors ${data.done ? "text-muted-foreground line-through" : ""}`}>
        <Checkbox checked={data.done} onCheckedChange={tick.run} />
        {data.label}
      </Label>
      <Badge variant="secondary">{data.owner}</Badge>
    </Inset>
  );
}
