import { SidebarInset, SidebarProvider, SidebarTrigger } from "flamingo/react";
import { createRootRoute, Outlet } from "flamingo/router";
import { AccountContext, useLoadAccount } from "@/lib/account";
import { Problem } from "@/components/problem";
import { Places } from "@/components/sidebar";

export const Route = createRootRoute({ component: Desk });

/** What is around both pages. */
function Desk() {
  const account = useLoadAccount();
  return (
    <SidebarProvider>
      <title>GitHub Desk</title>
      <Places account={account} />
      <SidebarInset className="max-w-260 px-4 pt-4.5 pb-10 md:px-7 md:pt-6 md:pb-12">
        <SidebarTrigger className="md:hidden" aria-label="Inbox and repositories" />
        {account.loading && <p className="text-muted-foreground">Connecting…</p>}
        {account.error && <Problem title="Could not reach GitHub" error={account.error} />}
        {account.data && (
          <AccountContext value={account.data}>
            <Outlet />
          </AccountContext>
        )}
      </SidebarInset>
    </SidebarProvider>
  );
}
