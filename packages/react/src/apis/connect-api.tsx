import type { ReactNode } from "react";
import { Alert } from "../components/alert.tsx";
import { Button } from "../components/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, type CardProps } from "../components/card.tsx";
import type { ApiResult } from "./use-api.ts";

export interface ConnectApiProps extends Omit<CardProps, "title"> {
  /** What `useApi()` gave. */
  api: ApiResult;
  title?: ReactNode;
  /** What to call it: "Google Calendar". Its manifest's name, unless given. */
  name?: string;
  /** Whether to show. By default, once it is known that the viewer cannot use the API yet. */
  show?: boolean;
  /** More to do beside "Connect": a button that syncs. */
  action?: ReactNode;
  /** What the viewer gets from it, and what the page shows until then. */
  children?: ReactNode;
}

/** What stands between the viewer and an outside API, and the button for it. It is gone once they can use the API. */
export function ConnectApi({ api, title, name: givenName, show, action, children, ...props }: ConnectApiProps) {
  const { ready, needsApproval, loading, error, connect, reload } = api;
  const name = givenName ?? api.name;
  const known = !loading || needsApproval || api.status !== null;
  if (!(show ?? (known && !ready))) return null;
  return (
    <Card {...props}>
      <CardHeader>
        <CardTitle>{title ?? `Connect ${name}`}</CardTitle>
        {children == null ? null : <CardDescription>{children}</CardDescription>}
      </CardHeader>
      {error ? (
        <CardContent>
          <Alert variant="destructive">{error.message}</Alert>
        </CardContent>
      ) : needsApproval ? (
        <CardContent>
          <Alert variant="info" role="status">Someone who manages this site has to allow it first. You can ask them from here.</Alert>
        </CardContent>
      ) : null}
      <CardFooter>
        {error || needsApproval ? (
          <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={reload}>
            Check again
          </Button>
        ) : null}
        {action}
        {ready ? null : (
          <Button type="button" size="sm" disabled={connect.pending} onClick={() => connect.run()}>
            {needsApproval ? `Set up ${name}` : `Connect ${name}`}
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}
