import { Badge, LiveStatus, Row, useLive } from "flamingo/react";

/** The RFC's own record, `meta/rfc`. */
const useMeta = () => useLive("meta", { limit: 5 });

export function DocumentHeader() {
  const { code = "RFC-014", status = "In Review", owner, targetRelease, revision } = useMeta().byId.get("rfc")?.data ?? {};
  return (
    <header>
      <Row gap="sm" className="fl-muted">
        <Badge>{code}</Badge>
        <Badge variant="secondary">{status}</Badge>
        {owner && `${owner} · Target ${targetRelease} · ${revision}`}
      </Row>
      <h1>Reactive LiveQuery & Multiplexed Sync Architecture</h1>
      <p className="lead">
        How sandboxed pages subscribe to live database changes through a single multiplexed WebSocket with atomic
        snapshots, per-subscriber Security Rules, and gapless reconnects.
      </p>
      <div className="callout">
        <strong>Living Document</strong>
        This explainer is a React page with Mermaid diagrams, deployed via Git to a Flamingo hosted site. Only the rollout
        checklist, sign-offs, and Q&A at the bottom are live, through <code>useLive()</code>. There is no build to set up.
      </div>
    </header>
  );
}

export const SyncStatus = () => <LiveStatus of={useMeta()} />;
