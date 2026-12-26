import { Badge, LiveStatus, Row, useLive } from "flamingo/react";

interface Rfc {
  code: string;
  status: string;
  owner: string;
  targetRelease: string;
  revision: string;
}

/** The RFC's own record, `meta/rfc`. */
const useMeta = () => useLive<Rfc>("meta", { limit: 5 });

export function DocumentHeader() {
  const rfc = useMeta().byId.get("rfc")?.data;
  return (
    <header>
      <Row gap="sm" className="text-muted-foreground">
        <Badge>{rfc?.code ?? "RFC-014"}</Badge>
        <Badge variant="secondary">{rfc?.status ?? "In Review"}</Badge>
        {rfc && `${rfc.owner} · Target ${rfc.targetRelease} · ${rfc.revision}`}
      </Row>
      <h1 className="mt-3 mb-2.5 text-3xl leading-tight font-semibold">Reactive LiveQuery & Multiplexed Sync Architecture</h1>
      <p className="mb-5 text-base text-muted-foreground">
        How sandboxed pages subscribe to live database changes through a single multiplexed WebSocket with atomic
        snapshots, per-subscriber Security Rules, and gapless reconnects.
      </p>
      <div className="rounded-lg border border-l-3 border-l-primary bg-card p-4 text-[13px]">
        <strong className="mb-1 block">Living Document</strong>
        This explainer is a React page with Mermaid diagrams, deployed via Git to a Flamingo hosted site. Only the rollout
        checklist, sign-offs, and Q&A at the bottom are live, through <code>useLive()</code>. There is no build to set up.
      </div>
    </header>
  );
}

export const SyncStatus = () => <LiveStatus of={useMeta()} />;
