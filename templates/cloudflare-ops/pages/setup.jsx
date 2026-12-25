import { Badge, Button, Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "flamingo/react";

/** Shown until the snapshot is of your own accounts. */
export function Setup({ cloudflare }) {
  const { canSync, check, connect, sync } = cloudflare;
  return (
    <Card>
      <CardHeader>
        <CardTitle>See your own account</CardTitle>
        <CardDescription>These numbers are made up. Connect Cloudflare and sync: a snapshot of your account takes their place. No token ever reaches the page.</CardDescription>
        <CardAction>
          <Badge variant="warning">Sample data</Badge>
        </CardAction>
      </CardHeader>
      <CardFooter>
        <>
          <Button size="sm" disabled={connect.pending} onClick={() => connect.run()}>
            Connect Cloudflare
          </Button>
          <Button variant="outline" size="sm" disabled={!canSync || sync.pending} onClick={() => sync.run()}>
            Sync now
          </Button>
          <Button variant="ghost" size="sm" disabled={check.pending} onClick={() => check.run()}>
            Check again
          </Button>
        </>
      </CardFooter>
    </Card>
  );
}
