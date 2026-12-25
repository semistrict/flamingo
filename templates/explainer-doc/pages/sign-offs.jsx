import { Button, Card, Row, Stack, useAction, useLive, useSite, useViewer } from "flamingo/react";

export function SignOffs() {
  const { db } = useSite();
  const { uid, name } = useViewer();
  const { records, byId, loading } = useLive("signoffs", { limit: 100 });
  const signed = byId.has(uid);

  // Everyone has one sign-off, whose ID is their own: flamingo.rules lets no one write another's.
  const toggle = useAction(() => {
    const signoffs = db.collection("signoffs");
    if (signed) return signoffs.delete(uid);
    return signoffs.create({ name: name ?? uid, role: "Reviewer", note: "Approved via explainer doc." }, { id: uid });
  });

  return (
    <Card>
      <Stack>
        <Row between>
          <span className="muted">
            {loading ? "Loading sign-offs…" : `${records.length} ${records.length === 1 ? "reviewer" : "reviewers"} signed off`}
          </span>
          <Button size="sm" variant={signed ? undefined : "primary"} disabled={!uid || loading || toggle.pending} onClick={() => toggle.run()}>
            {!uid ? "Sign in to approve" : signed ? "Withdraw sign-off" : `Sign off as ${name ?? uid}`}
          </Button>
        </Row>
        <Row gap="sm">
          {records.map(({ id, data }) => (
            <span key={id} className="inset sign-off">
              <span className="tick">✓</span> <strong>{data.name ?? id}</strong> {data.role && <span className="muted">({data.role})</span>}
            </span>
          ))}
        </Row>
      </Stack>
    </Card>
  );
}
