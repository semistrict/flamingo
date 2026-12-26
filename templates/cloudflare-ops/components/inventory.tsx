import { Badge, Card, Tabs, TabsContent, TabsList, TabsTrigger } from "flamingo/react";
import { InventoryTable } from "@/components/inventory-table";
import { bytes, date } from "@/lib/format";

interface TableProps {
  label: string;
  accountId?: string;
}

/** All that a sync finds, a tab for each kind. */
export function Inventory({ accountId }: { accountId?: string }) {
  return (
    <Card>
      <Tabs defaultValue="Zones">
        <TabsList aria-label="Cloudflare inventory">
          {Object.keys(TABLES).map((label) => (
            <TabsTrigger key={label} value={label}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {Object.entries(TABLES).map(([label, Table]) => (
          <TabsContent key={label} value={label}>
            <Table label={label} accountId={accountId} />
          </TabsContent>
        ))}
      </Tabs>
    </Card>
  );
}

const TABLES = {
  Zones,
  Workers,
  "D1 Databases": Databases,
  "R2 Buckets": Buckets,
  Observability: Traffic,
};

function Zones(props: TableProps) {
  return (
    <InventoryTable
      {...props}
      collection="cf_zones"
      empty="No zones cached"
      columns={[
        { field: "name", header: "Zone", cell: ({ name }) => <code>{name}</code> },
        { field: "status", header: "Status", filter: true, cell: ({ status }) => <Badge variant={status === "active" ? "success" : "warning"}>{status}</Badge> },
        { field: "plan", header: "Plan", filter: true },
        { field: "nameServers", header: "Nameservers", cell: ({ nameServers = [] }) => <code>{nameServers.slice(0, 2).join(", ") || "—"}</code> },
        { field: "modifiedOn", header: "Updated", cell: ({ modifiedOn }) => date(modifiedOn) },
      ]}
    />
  );
}

function Workers(props: TableProps) {
  return (
    <InventoryTable
      {...props}
      collection="cf_workers"
      empty="No Workers cached"
      columns={[
        { field: "scriptName", header: "Script", cell: ({ scriptName }) => <code>{scriptName}</code> },
        { field: "compatibilityDate", header: "Compatibility", cell: ({ compatibilityDate }) => <code>{compatibilityDate ?? "—"}</code> },
        { field: "usageModel", header: "Usage model", cell: ({ usageModel }) => <Badge variant="info">{usageModel ?? "standard"}</Badge> },
        { field: "handlers", header: "Handlers", cell: ({ handlers = [] }) => handlers.join(", ") || "fetch" },
        { field: "modifiedOn", header: "Modified", cell: ({ modifiedOn }) => date(modifiedOn) },
      ]}
    />
  );
}

function Databases(props: TableProps) {
  return (
    <InventoryTable
      {...props}
      collection="cf_d1"
      empty="No D1 databases cached"
      columns={[
        { field: "name", header: "Database", cell: ({ name }) => <code>{name}</code> },
        { field: "uuid", header: "UUID", cell: ({ uuid }) => <code>{uuid}</code> },
        { field: "numTables", header: "Tables" },
        { field: "fileSize", header: "Size", cell: ({ fileSize }) => bytes(fileSize) },
        { field: "createdAt", header: "Created", cell: ({ createdAt }) => date(createdAt) },
      ]}
    />
  );
}

function Buckets(props: TableProps) {
  return (
    <InventoryTable
      {...props}
      collection="cf_r2"
      empty="No R2 buckets cached"
      columns={[
        { field: "name", header: "Bucket", cell: ({ name }) => <code>{name}</code> },
        { field: "location", header: "Location", filter: true, cell: ({ location }) => <Badge variant="secondary">{location ?? "—"}</Badge> },
        { field: "storageClass", header: "Storage class", cell: ({ storageClass }) => storageClass ?? "Standard" },
        { field: "creationDate", header: "Created", cell: ({ creationDate }) => date(creationDate) },
      ]}
    />
  );
}

function Traffic(props: TableProps) {
  return (
    <InventoryTable
      {...props}
      collection="cf_telemetry"
      empty="No 24h Workers telemetry cached"
      columns={[
        { field: "service", header: "Worker / Service", cell: ({ service }) => <code>{service}</code> },
        { field: "requests", header: "24h Requests" },
        { field: "errors", header: "24h Errors", cell: ({ errors }) => <Badge variant={errors > 0 ? "destructive" : "success"}>{errors.toLocaleString()}</Badge> },
        { field: "subrequests", header: "Subrequests" },
        { field: "source", header: "Source", cell: ({ source }) => <code>{source ?? "—"}</code> },
      ]}
    />
  );
}
