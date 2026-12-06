# Approvals Extension (`ext:approvals`)

Live per-page sign-offs and change requests for RFCs, architecture docs, and launch checklists.

## Collection
- **Sign-offs:** `ext:approvals/{approvalId}`
  - Fields:
    - `route`: string (e.g. `"/"`)
    - `status`: `"approved" | "changes_requested"`
    - `note`: string (optional review note)
    - `signer`: `{ "$actor": "caller" }` (server-stamped `{ id, name, handle, type, isOwner, agentName? }`)

## Agent Usage
- **Check approvals before taking an action:** Query `collection: "ext:approvals"` (optionally filtered by `route` and `status == "approved"`).
- **Record an automated review sign-off:** Pass your agent display name (`--agent "<Name>"`, `FLAMINGO_AGENT_NAME`, or MCP `clientInfo.name`) and set `"signer": { "$actor": "caller" }`.
- **Provenance:** Inspect `signer.isOwner` and `signer.agentName` to distinguish human org-member sign-offs from automated agent checks.
