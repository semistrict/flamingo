import { Button, Card, Row, Stack, useAction, useLive, User, useSite, useViewer, type UserMarker } from "flamingo/react";
import Check from "flamingo/icons/check";
import { Inset } from "@/components/inset";

interface SignOff {
  by?: UserMarker;
  /** The samples' reviewers have only a name. */
  name?: string;
  role?: string;
}

export function SignOffs() {
  const { db } = useSite();
  const { uid, name } = useViewer();
  const { records, byId, loading } = useLive<SignOff>("signoffs", { limit: 100 });
  const signed = uid !== null && byId.has(uid);

  // Everyone has one sign-off, whose ID is their own: flamingo.rules lets no one write another's.
  const toggle = useAction(async () => {
    if (!uid) return;
    const signoffs = db.collection("signoffs");
    if (signed) await signoffs.delete(uid);
    else await signoffs.create({ by: { $user: "caller" }, role: "Reviewer", note: "Approved via explainer doc." }, { id: uid });
  });

  return (
    <Card>
      <Stack>
        <Row between>
          <span className="text-muted-foreground">
            {loading ? "Loading sign-offs…" : `${records.length} ${records.length === 1 ? "reviewer" : "reviewers"} signed off`}
          </span>
          <Button size="sm" variant={signed ? "outline" : "default"} disabled={!uid || loading || toggle.pending} onClick={() => toggle.run()}>
            {!uid ? "Sign in to approve" : signed ? "Withdraw sign-off" : `Sign off as ${name ?? uid}`}
          </Button>
        </Row>
        <Row gap="sm">
          {records.map(({ id, data }) => (
            <Inset key={id} className="animate-pop">
              <Check className="text-success" />
              <User of={data.by ?? data.name ?? id} /> {data.role && <span className="text-muted-foreground">{data.role}</span>}
            </Inset>
          ))}
        </Row>
      </Stack>
    </Card>
  );
}
