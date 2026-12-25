import { createFileRoute, Link, Outlet, useLocation, useParams } from "@tanstack/react-router";
import { ArrowLeft, ShieldAlert } from "lucide-react";
import { getInspectorState } from "@/server/inspector-fns.ts";
import { useSessionRefresh } from "@/lib/use-session-refresh.ts";
import { DatabaseInspector } from "@/components/database-inspector";
import {
  buildLoginReturnUrl,
  isInspectorRouteTab,
  validateInspectorSearch,
} from "@/components/console-ux-helpers.ts";
import { GIT_ROOT, parseGitLocation } from "@/components/inspector/git/git-location.ts";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export const Route = createFileRoute("/console/sites/$siteId")({
  validateSearch: validateInspectorSearch,
  loader: ({ params, location }) => {
    const col = new URLSearchParams(location.searchStr).get("collection")?.trim() || undefined;
    return getInspectorState({ data: { siteId: params.siteId, collection: col } });
  },
  head: ({ loaderData }) => ({
    meta: [
      {
        title: loaderData?.overview
          ? `${loaderData.overview.database.name} — Flamingo Inspector`
          : "Site Inspector — Flamingo",
      },
    ],
  }),
  component: SiteInspectorLayoutRoute,
});

function SiteInspectorLayoutRoute() {
  const data = Route.useLoaderData();
  const { siteId } = Route.useParams();
  const search = Route.useSearch();
  const location = useLocation();
  const childParams = useParams({ strict: false }) as { tab?: string; _splat?: string };
  useSessionRefresh(data.signIn.configured && data.authenticated);
  // Only the Source tab has pages of its own, under `source/$`.
  const childTab = childParams._splat === undefined ? childParams.tab : "source";
  const tabFromPath = isInspectorRouteTab(childTab) ? childTab : undefined;

  if (!data.authenticated) {
    const loginHref = buildLoginReturnUrl(location.pathname, location.searchStr, {
      collection: search.collection,
      ref: search.ref,
    });
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-5">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <span>🦩</span> Sign in to inspect site
            </CardTitle>
            <CardDescription>
              {`Sign in with ${data.signIn.name} to browse collections, records, security rules, and checkpoints for `}
              <code className="font-mono text-xs">{siteId}</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex items-center gap-2">
            <Button render={<a href={loginHref} />}>{`Sign in with ${data.signIn.name}`}</Button>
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
            <CardTitle className="flex items-center gap-2 text-rose-700 dark:text-rose-300">
              <ShieldAlert className="size-4" />
              Unable to inspect site
            </CardTitle>
            <CardDescription>
              {data.error ?? `Site '${siteId}' could not be loaded.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" render={<Link to="/console" />}>
              <ArrowLeft className="size-4" />
              <span>Back to Console</span>
            </Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <>
      <DatabaseInspector
        key={siteId}
        overview={data.overview}
        impersonating={data.session?.impersonating}
        initialCollection={data.selectedCollection}
        initialRecords={data.records}
        initialRecordsError={data.recordsError}
        activeTab={tabFromPath ?? "records"}
        isExplicitTabRoute={tabFromPath !== undefined}
        collection={search.collection}
        gitLocation={parseGitLocation(childParams._splat ?? "") ?? GIT_ROOT}
        gitRevision={search.ref}
      />
      <Outlet />
    </>
  );
}
