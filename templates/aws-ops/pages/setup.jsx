import { Badge, Button, Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "flamingo/react";

/** Shown until the snapshot is of your own account. */
export function Setup({ aws }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>See your own account</CardTitle>
        <CardDescription>These numbers are made up. Connect a role that trusts Flamingo, without any AWS key, and sync: a snapshot of your account takes their place.</CardDescription>
        <CardAction>
          <Badge variant="warning">Sample data</Badge>
        </CardAction>
      </CardHeader>
      <CardFooter>
        <>
          <Button size="sm" disabled={aws.connect.pending} onClick={() => aws.connect.run()}>
            Connect AWS role
          </Button>
          <Button variant="outline" size="sm" disabled={!aws.canSync || aws.sync.pending} onClick={() => aws.sync.run()}>
            Sync now
          </Button>
          <Button variant="ghost" size="sm" disabled={aws.check.pending} onClick={() => aws.check.run()}>
            Check again
          </Button>
        </>
      </CardFooter>
    </Card>
  );
}
