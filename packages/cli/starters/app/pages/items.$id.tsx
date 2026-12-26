import { Alert, Badge, Empty, Page, PageDescription, PageHeader, PageTitle, RelativeTime, Skeleton, useLive } from "flamingo/react";
import { createFileRoute, Link } from "flamingo/router";
import type { ItemData } from "@/lib/items";

export const Route = createFileRoute("/items/$id")({ component: ItemPage });

/** One item, at an address of its own to send to someone. */
function ItemPage() {
  const { id } = Route.useParams();
  const { records, loading, error } = useLive<ItemData>("items", { where: { id } });
  const item = records[0];

  return (
    <Page className="flex max-w-176 flex-col gap-5">
      <title>{item?.data.title ?? "Item"}</title>
      <Link to="/">All items</Link>
      {loading && <Skeleton className="h-20" />}
      {error && <Alert variant="destructive">{error.message}</Alert>}
      {!loading && !error && !item && <Empty>There is no such item.</Empty>}
      {item && (
        <PageHeader>
          <PageTitle>
            {item.data.title} <Badge variant={item.data.done ? "success" : "secondary"}>{item.data.done ? "Done" : "Open"}</Badge>
          </PageTitle>
          <PageDescription>
            Added <RelativeTime at={item.createdAt} />
          </PageDescription>
        </PageHeader>
      )}
    </Page>
  );
}
