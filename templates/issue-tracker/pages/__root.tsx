import { createRootRoute, Outlet } from "flamingo/router";
import { Tracker } from "@/components/tracker";
import { Workspace } from "@/components/workspace";

export const Route = createRootRoute({ component: Layout });

/** The issues are around every page, so that they stay beside the one that is open. */
function Layout() {
  return (
    <Workspace>
      <title>Issue Tracker</title>
      <Tracker>
        <Outlet />
      </Tracker>
    </Workspace>
  );
}
