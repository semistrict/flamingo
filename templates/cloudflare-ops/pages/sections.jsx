// The tabs: which collection each one lists, and its columns. A column sorts, searches and exports by its
// field; `cell` is what it shows instead.
import { Badge } from "flamingo/react";
import { bytes, date } from "./format.js";

export const SECTIONS = [
  {
    label: "Zones",
    collection: "cf_zones",
    empty: "No zones cached",
    columns: [
      { field: "name", header: "Zone", cell: ({ name }) => <code>{name}</code> },
      { field: "status", header: "Status", filter: true, cell: ({ status }) => <Badge variant={status === "active" ? "success" : "warning"}>{status}</Badge> },
      { field: "plan", header: "Plan", filter: true },
      { field: "nameServers", header: "Nameservers", cell: ({ nameServers = [] }) => <code>{nameServers.slice(0, 2).join(", ") || "—"}</code> },
      { field: "modifiedOn", header: "Updated", cell: ({ modifiedOn }) => date(modifiedOn) },
    ],
  },
  {
    label: "Workers",
    collection: "cf_workers",
    empty: "No Workers cached",
    columns: [
      { field: "scriptName", header: "Script", cell: ({ scriptName }) => <code>{scriptName}</code> },
      { field: "compatibilityDate", header: "Compatibility", cell: ({ compatibilityDate }) => <code>{compatibilityDate ?? "—"}</code> },
      { field: "usageModel", header: "Usage model", cell: ({ usageModel }) => <Badge variant="info">{usageModel ?? "standard"}</Badge> },
      { field: "handlers", header: "Handlers", cell: ({ handlers = [] }) => handlers.join(", ") || "fetch" },
      { field: "modifiedOn", header: "Modified", cell: ({ modifiedOn }) => date(modifiedOn) },
    ],
  },
  {
    label: "D1 Databases",
    collection: "cf_d1",
    empty: "No D1 databases cached",
    columns: [
      { field: "name", header: "Database", cell: ({ name }) => <code>{name}</code> },
      { field: "uuid", header: "UUID", cell: ({ uuid }) => <code>{uuid}</code> },
      { field: "numTables", header: "Tables" },
      { field: "fileSize", header: "Size", cell: ({ fileSize }) => bytes(fileSize) },
      { field: "createdAt", header: "Created", cell: ({ createdAt }) => date(createdAt) },
    ],
  },
  {
    label: "R2 Buckets",
    collection: "cf_r2",
    empty: "No R2 buckets cached",
    columns: [
      { field: "name", header: "Bucket", cell: ({ name }) => <code>{name}</code> },
      { field: "location", header: "Location", filter: true, cell: ({ location }) => <Badge variant="secondary">{location ?? "—"}</Badge> },
      { field: "storageClass", header: "Storage class", cell: ({ storageClass }) => storageClass ?? "Standard" },
      { field: "creationDate", header: "Created", cell: ({ creationDate }) => date(creationDate) },
    ],
  },
  {
    label: "Observability",
    collection: "cf_telemetry",
    empty: "No 24h Workers telemetry cached",
    columns: [
      { field: "service", header: "Worker / Service", cell: ({ service }) => <code>{service}</code> },
      { field: "requests", header: "24h Requests" },
      { field: "errors", header: "24h Errors", cell: ({ errors }) => <Badge variant={errors > 0 ? "destructive" : "success"}>{(errors ?? 0).toLocaleString()}</Badge> },
      { field: "subrequests", header: "Subrequests" },
      { field: "source", header: "Source", cell: ({ source }) => <code>{source ?? "—"}</code> },
    ],
  },
];
