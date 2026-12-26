import { Page, Stack, Tabs, TabsList, TabsTrigger } from "flamingo/react";
import { createRootRoute, Outlet, useLocation, useNavigate } from "flamingo/router";
import "../app.css";

export const Route = createRootRoute({ component: Layout });

/** What is around both pages. */
function Layout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    <Page>
      <Stack gap="lg">
        <Tabs value={pathname} onValueChange={(to) => navigate({ to })}>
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
