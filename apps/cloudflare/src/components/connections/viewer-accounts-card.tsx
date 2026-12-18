import { CircleUserRound } from "lucide-react";
import { Button } from "../ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { ROW_CLASS, type ConnectionAction, type ViewerAccount } from "./panel-shared";

export interface ViewerAccountsCardProps {
  accounts: ViewerAccount[];
  busy: boolean;
  onAction: (action: ConnectionAction) => void;
}

export function ViewerAccountsCard({ accounts, busy, onAction }: ViewerAccountsCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CircleUserRound className="size-4 text-primary" />
          <span>Your accounts</span>
        </CardTitle>
        <CardDescription>
          {accounts.length
            ? "Disconnecting removes access for all databases in this organization."
            : "When you connect an account from a site, it will appear here."}
        </CardDescription>
      </CardHeader>
      {accounts.length > 0 && (
        <div className="divide-y divide-border/75">
          {accounts.map((account) => (
            <div key={account.app} className={`${ROW_CLASS} py-2.5 first:pt-0 last:pb-0`}>
              <p className="text-sm [overflow-wrap:anywhere]">
                <span className="font-medium text-foreground">{account.label}</span>{" "}
                <span className="text-muted-foreground">·</span>{" "}
                <span className="font-mono text-xs text-muted-foreground">{account.app}</span>
              </p>
              <Button
                disabled={busy}
                size="sm"
                variant="outline"
                onClick={() => onAction({ action: "disconnect", account })}
              >
                Disconnect
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
