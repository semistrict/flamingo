// The diagrams, in the Mermaid language: https://mermaid.js.org/intro/syntax-reference.html

export const TOPOLOGY = `
flowchart TD
  subgraph Sandbox["Sandboxed Page (Origin: null)"]
    L1["collection('checklist').live()"]
    L2["collection('signoffs').live()"]
    L3["collection('questions').live()"]
    BT["BridgeTransport"]
    L1 --> BT
    L2 --> BT
    L3 --> BT
  end

  subgraph Shell["Trusted Flamingo Shell"]
    SB["SiteBridge (Cap'n Web RPC)"]
    MUX["SharedRealtimeSocket + Scoped IndexedDB Cache"]
    SB --> MUX
  end

  subgraph Edge["Cloudflare Edge"]
    DO["DatabaseDO (SQLite + Hibernating WS)"]
    CL["_change_log & _live_subscriptions"]
    RULES["Security Rules (allow list)"]
    DO --- CL
    DO --- RULES
  end

  BT -- "MessagePort" --> SB
  MUX -- "1 Multiplexed WebSocket" --> DO
`;

export const PROTOCOL = `
sequenceDiagram
  autonumber
  participant Page as Sandboxed Page (live)
  participant Shell as Shell (SharedRealtimeSocket)
  participant DO as DatabaseDO

  Page->>Shell: subscribe(sub_1, checklist)
  Shell->>DO: WS subscribe (includeInitial: true)
  DO-->>Shell: snapshot (seq: 42, records: [...])
  Shell-->>Page: snapshot -> status: "live"

  Note over DO: Concurrent write commits at seq 43
  DO-->>Shell: event("update", seq: 43, record)
  Shell-->>Page: upsert + re-sort in place

  Note over Shell,DO: Laptop sleeps -> WebSocket drops
  Shell->>DO: Reconnect WS + subscribe<br/>(afterSeq: 43, includeInitial: false)
  alt Change log still retains seq 44..48
    DO-->>Shell: replay events (seq 44..48)
    Shell-->>Page: gapless catch-up
  else Change log compacted past seq 43
    DO-->>Shell: overflow (reason: "backlog_expired",<br/>resyncRequired: true)
    Shell-->>Page: status: "reconnecting"<br/>(keeps current UI visible)
    Page->>Shell: resync (includeInitial: true)
    DO-->>Shell: fresh snapshot (seq: 90)
    Shell-->>Page: status: "live"
  end
`;

export const LIFECYCLE = `
stateDiagram-v2
  [*] --> connecting
  connecting --> live: snapshot received
  connecting --> error: RULE_DENIED / invalid query
  live --> live: create / update / enter / leave / delete
  live --> reconnecting: overflow or manual resync()
  reconnecting --> live: fresh snapshot received
  reconnecting --> error: resync rejected
  error --> reconnecting: manual resync()
  live --> closed: close()
  connecting --> closed: close()
  reconnecting --> closed: close()
  error --> closed: close()
  closed --> [*]
`;
