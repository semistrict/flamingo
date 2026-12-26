// The page at /. Each file in pages/ is one, at the address its name says: items.$id.tsx is /items/anything.
import { Alert, Badge, Card, CardContent, Checkbox, Empty, LiveStatus, Page, PageAction, PageDescription, PageHeader, PageTitle, Skeleton, useAction, useLive, useSite, useViewer } from "flamingo/react";
import { createFileRoute, Link } from "flamingo/router";
import { AddItem } from "@/components/add-item";
import type { Item, ItemData } from "@/lib/items";

export const Route = createFileRoute("/")({ component: Items });

function Items() {
  const viewer = useViewer();
  // Everyone's changes appear by themselves.
  const items = useLive<ItemData>("items", { orderBy: [{ field: "createdAt", dir: "desc" }], limit: 100 });
  const { records, loading, error } = items;
  const open = records.filter(({ data }) => !data.done).length;

  return (
    <Page className="flex max-w-176 flex-col gap-5">
      <title>Items</title>
      <PageHeader>
        <PageTitle>
          Items <LiveStatus of={items} />
        </PageTitle>
        <PageDescription>Signed in as {viewer.name ?? viewer.principalType}</PageDescription>
        <PageAction>
          <Badge variant="secondary">{open} open</Badge>
        </PageAction>
      </PageHeader>
      <Card>
        <CardContent className="flex flex-col gap-3">
          <AddItem />
          {loading && <Skeleton className="h-20" />}
          {error && <Alert variant="destructive">{error.message}</Alert>}
          {!loading && !error && records.length === 0 && <Empty>No items yet. Add the first one above.</Empty>}
          {records.map((item) => (
            <ItemRow key={item.id} item={item} />
          ))}
        </CardContent>
      </Card>
    </Page>
  );
}

function ItemRow({ item: { id, data } }: { item: Item }) {
  const { db } = useSite();
  const tick = useAction((done: boolean) => db.collection<ItemData>("items").update(id, { done }));
  return (
    <div className="flex animate-rise items-center gap-2">
      <Checkbox aria-label={`Done: ${data.title}`} checked={data.done} onCheckedChange={tick.run} />
      <Link className={data.done ? "text-muted-foreground line-through" : "text-foreground"} to="/items/$id" params={{ id }}>
        {data.title}
      </Link>
    </div>
  );
}
