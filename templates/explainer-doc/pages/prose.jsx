import { Diagram, Table } from "flamingo/react";
import { LIFECYCLE, PROTOCOL, TOPOLOGY } from "./diagrams.js";

function Figure({ caption, note, children }) {
  return (
    <figure className="fl-card">
      <Diagram>{children}</Diagram>
      <figcaption>
        <span>{caption}</span>
        <span>{note}</span>
      </figcaption>
    </figure>
  );
}

export function Overview() {
  return (
    <>
      <p>
        Hosted pages execute inside an opaque-origin sandbox with <code>connect-src 'none'</code>. They cannot read cookies
        or open network connections directly. Instead, every page talks to its parent Flamingo shell over a
        dedicated <code>MessageChannel</code> port using Cap'n Web RPC.
      </p>
      <p>
        On the client, <code>collection.live()</code> wraps the raw 5-event LiveQuery protocol
        (<code>create</code>, <code>update</code>, <code>delete</code>, <code>enter</code>, <code>leave</code>) into a
        materialized, ordered view. Under the hood, the shell multiplexes all active subscriptions for a page onto a single
        hibernating WebSocket connected to <code>DatabaseDO</code>.
      </p>
    </>
  );
}

export function Topology() {
  return (
    <>
      <p>
        A single browser tab may watch multiple collections (status metadata, checklists, comments). All of them share
        one <code>MessagePort</code> into the shell and one WebSocket into the database actor:
      </p>
      <Figure caption="Figure 1 — Sandboxed page to DatabaseDO capability & WebSocket path" note="Tip: hover to pin a comment">
        {TOPOLOGY}
      </Figure>
    </>
  );
}

export function Protocol() {
  return (
    <>
      <p>
        When a subscription registers, <code>DatabaseDO</code> synchronously captures the authorized snapshot and
        records <code>snapshotSeq</code> before returning to the event loop. Any writes that commit
        while <code>$asset</code> URLs expand are buffered in <code>pendingSnapshots</code> and delivered in
        strict <code>seq</code> order immediately after the snapshot.
      </p>
      <Figure caption="Figure 2 — Initial snapshot, live mutation delivery, and gapless reconnect" note="Protocol v1">
        {PROTOCOL}
      </Figure>
    </>
  );
}

export function Lifecycle() {
  return (
    <>
      <p>
        Each <code>LiveQuery</code> instance exposes an immutable snapshot (<code>getSnapshot()</code>) and a standard
        listener hook (<code>subscribe(fn)</code>), making it usable directly from vanilla DOM code or any UI framework's
        external store hook.
      </p>
      <Figure caption="Figure 3 — Client LiveQuery lifecycle" note="External-store contract">
        {LIFECYCLE}
      </Figure>
    </>
  );
}

export function Guarantees() {
  return (
    <Table>
      <thead>
        <tr>
          <th>Property</th>
          <th>Behavior</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Deduplication</td>
          <td>
            Subscriptions with equivalent canonicalized <code>where</code> share one <code>queryHash</code> evaluation per write.
          </td>
        </tr>
        <tr>
          <td>Security Rules</td>
          <td>
            Evaluated per subscriber on register and on every mutation; revoking access delivers <code>leave</code> without
            leaking new fields.
          </td>
        </tr>
        <tr>
          <td>Backpressure</td>
          <td>
            Per-subscription cap (default 250 events/s, max 1,000); bursts emit <code>SUBSCRIPTION_OVERFLOW</code> and trigger
            automatic resync.
          </td>
        </tr>
        <tr>
          <td>Ordering</td>
          <td>
            <code>LiveQuery</code> maintains client-side <code>orderBy</code> sorting across all 5 live transitions.
          </td>
        </tr>
      </tbody>
    </Table>
  );
}
