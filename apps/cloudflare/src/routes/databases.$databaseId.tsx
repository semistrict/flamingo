import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, ShieldAlert } from "lucide-react";
import { getInspectorState } from "@/server/inspector-fns.ts";
import { DatabaseInspector } from "@/components/database-inspector";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export const Route = createFileRoute("/databases/$databaseId")({
  loader: ({ params }) =>
    getInspectorState({ data: { databaseId: params.databaseId } }),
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

  if (!data.authenticated) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-5">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <span>🦩</span> Sign in to inspect database
            </CardTitle>
            <CardDescription>
              Sign in with Bouncer to browse collections, records, security rules, and PITR checkpoints
              for <code className="font-mono text-xs">{databaseId}</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex items-center gap-2">
            <Button
              render={
                <a
                  href={`/auth/login?return_to=${encodeURIComponent(`/databases/${databaseId}`)}`}
                />
              }
            >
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
      overview={data.overview}
      initialCollection={data.selectedCollection}
      initialRecords={data.records}
    />
  );
}
