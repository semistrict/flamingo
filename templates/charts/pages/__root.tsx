import { Page, Stack, Tabs, TabsList, TabsTrigger } from "flamingo/react";
import { createRootRoute, Outlet, useLocation, useNavigate } from "flamingo/router";

export const Route = createRootRoute({ component: Layout });

/** What is around every page. */
function Layout() {
  // "/earthquakes" for one of them, /earthquakes/us7000abcd, too.
  const section = `/${useLocation().pathname.split("/")[1]}`;
  const navigate = useNavigate();
  return (
    <Page>
      <Stack gap="lg">
        <Tabs value={section} onValueChange={(to) => navigate({ to })}>
          <TabsList aria-label="Data">
            <TabsTrigger value="/">Sales</TabsTrigger>
            <TabsTrigger value="/earthquakes">Earthquakes</TabsTrigger>
          </TabsList>
        </Tabs>
        <Outlet />
      </Stack>
    </Page>
  );
}
