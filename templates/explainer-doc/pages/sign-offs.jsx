import { Button, Card, Row, Stack, useAction, useLive, User, useSite, useViewer } from "flamingo/react";

export function SignOffs() {
  const { db } = useSite();
  const { uid, name } = useViewer();
  const { records, byId, loading } = useLive("signoffs", { limit: 100 });
  const signed = byId.has(uid);

  // Everyone has one sign-off, whose ID is their own: flamingo.rules lets no one write another's.
  const toggle = useAction(() => {
    const signoffs = db.collection("signoffs");
    if (signed) return signoffs.delete(uid);
    return signoffs.create({ by: { $user: "caller" }, role: "Reviewer", note: "Approved via explainer doc." }, { id: uid });
  });

  return (
    <Card>
      <Stack>
        <Row between>
          <span className="fl-muted">
            {loading ? "Loading sign-offs…" : `${records.length} ${records.length === 1 ? "reviewer" : "reviewers"} signed off`}
          </span>
          <Button size="sm" variant={signed ? "outline" : "default"} disabled={!uid || loading || toggle.pending} onClick={() => toggle.run()}>
            {!uid ? "Sign in to approve" : signed ? "Withdraw sign-off" : `Sign off as ${name ?? uid}`}
          </Button>
        </Row>
        <Row gap="sm">
          {records.map(({ id, data }) => (
            <span key={id} className="inset sign-off">
              <span className="tick">✓</span>
              {/* The samples' reviewers have only a name. */}
              <User of={data.by ?? data.name ?? id} /> {data.role && <span className="fl-muted">{data.role}</span>}
            </span>
          ))}
        </Row>
      </Stack>
    </Card>
  );
}
