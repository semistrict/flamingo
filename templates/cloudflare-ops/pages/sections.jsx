// The tabs: which collection each one lists, and what is in its columns.
import { Badge } from "flamingo/react";
import { bytes, date, number } from "./format.js";

export const SECTIONS = [
  {
    label: "Zones",
    collection: "cf_zones",
    empty: "No zones cached",
    columns: {
      Zone: (zone) => <code>{zone.name}</code>,
      Status: (zone) => <Badge variant={zone.status === "active" ? "success" : "warning"}>{zone.status}</Badge>,
      Plan: (zone) => zone.plan,
      Nameservers: ({ nameServers = [] }) => <code>{nameServers.slice(0, 2).join(", ") || "—"}</code>,
      Updated: (zone) => date(zone.modifiedOn),
    },
  },
  {
    label: "Workers",
    collection: "cf_workers",
    empty: "No Workers cached",
    columns: {
      Script: (worker) => <code>{worker.scriptName}</code>,
      Compatibility: (worker) => <code>{worker.compatibilityDate ?? "—"}</code>,
      "Usage model": (worker) => <Badge variant="info">{worker.usageModel ?? "standard"}</Badge>,
      Handlers: ({ handlers = [] }) => handlers.join(", ") || "fetch",
      Modified: (worker) => date(worker.modifiedOn),
    },
  },
  {
    label: "D1 Databases",
    collection: "cf_d1",
    empty: "No D1 databases cached",
    columns: {
      Database: (database) => <code>{database.name}</code>,
      UUID: (database) => <code>{database.uuid}</code>,
      Tables: (database) => number(database.numTables),
      Size: (database) => bytes(database.fileSize),
      Created: (database) => date(database.createdAt),
    },
  },
  {
    label: "R2 Buckets",
    collection: "cf_r2",
    empty: "No R2 buckets cached",
    columns: {
      Bucket: (bucket) => <code>{bucket.name}</code>,
      Location: (bucket) => <Badge>{bucket.location ?? "—"}</Badge>,
      "Storage class": (bucket) => bucket.storageClass ?? "Standard",
      Created: (bucket) => date(bucket.creationDate),
    },
  },
  {
    label: "Observability",
    collection: "cf_telemetry",
    empty: "No 24h Workers telemetry cached",
    columns: {
      "Worker / Service": (entry) => <code>{entry.service}</code>,
      "24h Requests": (entry) => number(entry.requests),
      "24h Errors": (entry) => <Badge variant={entry.errors > 0 ? "destructive" : "success"}>{number(entry.errors)}</Badge>,
      Subrequests: (entry) => number(entry.subrequests),
      Source: (entry) => <code>{entry.source ?? "—"}</code>,
    },
  },
];
