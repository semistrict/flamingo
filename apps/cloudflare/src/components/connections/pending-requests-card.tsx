import { matchProviderByHosts } from "@flamingo/protocol";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { ProviderIcon } from "../provider-picker";
import {
  matchRequestBundles,
  requestSummary,
  type AccessRequest,
} from "./connection-helpers";
import { HostChips } from "./shared-ui";
import { SUBTLE_CLASS, type Connection, type ConnectionAction } from "./panel-shared";

export interface PendingRequestsCardProps {
  requests: AccessRequest[];
  connections: Connection[];
  busy: boolean;
  onAction: (action: ConnectionAction) => void;
}

export function PendingRequestsCard({
  requests,
  connections,
  busy,
  onAction,
}: PendingRequestsCardProps) {
  if (requests.length === 0) return null;

  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="flex items-center gap-2">
          <span>Database requests</span>
          <Badge variant="default">{requests.length}</Badge>
        </CardTitle>
        <CardDescription>
          Databases waiting for a connection to be set up or approved.
        </CardDescription>
      </CardHeader>

      <div className="divide-y divide-border/75">
        {requests.map((r) => {
          const c = connections.find((item) => item.name === r.name);
          const matchedProvider = matchProviderByHosts(r.api.hosts);
          const matchedBundles = matchRequestBundles(r, matchedProvider);
          const setupCta = matchedProvider
            ? `Set up ${matchedProvider.name}`
            : "Set up connection";

          return (
            <div
              key={r.db + "/" + r.alias}
              className="flex flex-wrap items-start justify-between gap-4 py-4 first:pt-2 last:pb-1"
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <ProviderIcon provider={matchedProvider} size="lg" className="mt-0.5" />
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold text-foreground [overflow-wrap:anywhere]">
                      {r.title}
                    </h3>
                    {matchedProvider && (
                      <Badge variant="secondary" className="text-[11px]">
                        {matchedProvider.name}
                      </Badge>
                    )}
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {r.name}
                    </Badge>
                  </div>

                  {matchedBundles.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {matchedBundles.map((bundle) => (
                        <Badge
                          key={bundle.id}
                          variant="default"
                          className="px-2 py-0.5 text-[11px] font-normal"
                        >
                          {bundle.label}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <p className={SUBTLE_CLASS}>{requestSummary(r)}</p>
                  )}

                  <HostChips hosts={r.api.hosts} />
                </div>
              </div>

              <div className="shrink-0 pt-0.5">
                {!r.registered ? (
                  <Button
                    disabled={busy}
                    onClick={() => onAction({ action: "create", request: r })}
                  >
                    {setupCta}
                  </Button>
                ) : c?.manages && !c.suspended ? (
                  <Button
                    disabled={busy}
                    onClick={() => onAction({ action: "grant", request: r, connection: c })}
                  >
                    Review access
                  </Button>
                ) : (
                  <Badge variant="outline">
                    {c?.suspended ? "Suspended" : "Awaiting maintainer"}
                  </Badge>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
