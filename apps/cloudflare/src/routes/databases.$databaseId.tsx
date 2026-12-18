import { createFileRoute, Link, useLocation } from "@tanstack/react-router";
import { ArrowLeft, ShieldAlert } from "lucide-react";
import { getInspectorState } from "@/server/inspector-fns.ts";
import {
  DatabaseInspector,
  INSPECTOR_TABS,
  type InspectorSearch,
  type InspectorTab,
} from "@/components/database-inspector";
import { buildLoginReturnUrl } from "@/components/console-ux-helpers.ts";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const VALID_INSPECTOR_TABS = new Set<string>(INSPECTOR_TABS);

export const Route = createFileRoute("/databases/$databaseId")({
  validateSearch: (search: Record<string, unknown>): InspectorSearch => {
    const rawTab = typeof search.tab === "string" ? search.tab.trim() : "";
    const rawCollection = typeof search.collection === "string" ? search.collection.trim() : "";
    const out: InspectorSearch = {};
    if (rawTab && VALID_INSPECTOR_TABS.has(rawTab) && rawTab !== "records") {
      out.tab = rawTab as InspectorTab;
    }
    if (rawCollection) {
      out.collection = rawCollection;
    }
    return out;
  },
  loader: ({ params, location }) => {
    const col = new URLSearchParams(location.searchStr).get("collection")?.trim() || undefined;
    return getInspectorState({ data: { databaseId: params.databaseId, collection: col } });
  },
  head: ({ loaderData }) => ({
    meta: [
      {
        title: loaderData?.overview
          ? `${loaderData.overview.database.name} — Flamingo Inspector`
          : "Database Inspector — Flamingo",
      },
    ],
  }),
  component: DatabaseInspectorRoute,
});

function DatabaseInspectorRoute() {
  const data = Route.useLoaderData();
  const { databaseId } = Route.useParams();
  const search = Route.useSearch();
  const location = useLocation();

  if (!data.authenticated) {
    const loginHref = buildLoginReturnUrl(
      `/databases/${encodeURIComponent(databaseId)}`,
      location.searchStr,
      { tab: search.tab, collection: search.collection },
    );
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-5">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <span>🦩</span> Sign in to inspect database
            </CardTitle>
            <CardDescription>
              Sign in with Bouncer to browse collections, records, security rules, and checkpoints
              for <code className="font-mono text-xs">{databaseId}</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex items-center gap-2">
            <Button render={<a href={loginHref} />}>
              Sign in with Bouncer
            </Button>
            <Button variant="outline" render={<Link to="/" />}>
              Back
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  if (data.error || !data.overview) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-5">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-rose-300">
              <ShieldAlert className="size-4" />
              Unable to inspect database
            </CardTitle>
            <CardDescription>
              {data.error ?? `Database '${databaseId}' could not be loaded.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" render={<Link to="/" />}>
              <ArrowLeft className="size-4" />
              <span>Back to Console</span>
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <DatabaseInspector
      key={databaseId}
      overview={data.overview}
      impersonating={data.session?.impersonating}
      initialCollection={data.selectedCollection}
      initialRecords={data.records}
      initialRecordsError={data.recordsError}
      search={search}
    />
  );
}
