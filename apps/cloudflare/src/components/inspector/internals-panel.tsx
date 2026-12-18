import { HardDrive, KeyRound, Users } from "lucide-react";
import type { PresenceViewer } from "@flamingo/protocol";
import type { InspectorOverviewDto } from "@/server/inspector-fns.ts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function InternalsPanel({
  overview,
  livePresence,
  siteBaseUrl,
}: {
  overview: InspectorOverviewDto;
  livePresence: PresenceViewer[];
  siteBaseUrl: string;
}) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Database Roles */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="size-4 text-primary" />
              Database-Scoped Roles
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Principal</TableHead>
                  <TableHead>Roles</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(overview.roles ?? []).length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={2} className="text-muted-foreground">
                      No database-scoped roles assigned.
                    </TableCell>
                  </TableRow>
                ) : (
                  (overview.roles ?? []).map((r) => (
                    <TableRow key={r.principalId}>
                      <TableCell>
                        <code className="font-mono text-xs">{r.principalId}</code>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {r.roles.map((role) => (
                            <Badge
                              key={role}
                              variant="secondary"
                              className="font-mono text-[10px]"
                            >
                              {role}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        {/* Live Presence */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users className="size-4 text-emerald-600 dark:text-emerald-400" />
              Active Presence ({livePresence.length})
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Viewer</TableHead>
                  <TableHead>Route</TableHead>
                  <TableHead className="text-right">Tabs</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {livePresence.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground">
                      No live viewers connected right now.
                    </TableCell>
                  </TableRow>
                ) : (
                  livePresence.map((v) => {
                    const relRoute = v.page.startsWith(siteBaseUrl)
                      ? v.page.slice(siteBaseUrl.length) || "/"
                      : v.page;
                    return (
                      <TableRow key={v.id}>
                        <TableCell className="font-medium whitespace-nowrap">{v.name}</TableCell>
                        <TableCell className="max-w-52">
                          <code
                            title={v.page}
                            className="block truncate font-mono text-xs text-muted-foreground"
                          >
                            {relRoute}
                          </code>
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs">{v.tabs}</TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>

      {/* Assets */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <HardDrive className="size-4 text-primary" />
            Assets ({(overview.assets ?? []).length})
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Asset</TableHead>
                <TableHead>MIME</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Refs</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(overview.assets ?? []).length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-muted-foreground">
                    No assets stored in this database.
                  </TableCell>
                </TableRow>
              ) : (
                (overview.assets ?? []).map((a) => (
                  <TableRow key={a.id}>
                    <TableCell>
                      <div className="font-medium text-foreground">{a.filename}</div>
                      <code className="font-mono text-xs text-muted-foreground">{a.id}</code>
                    </TableCell>
                    <TableCell>
                      <code className="font-mono text-xs">{a.mimeType}</code>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{formatBytes(a.sizeBytes)}</TableCell>
                    <TableCell>
                      <Badge variant={a.status === "committed" ? "success" : "secondary"}>
                        {a.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{a.refCount}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Indexed Fields & Sessions */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Indexed Fields</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Collection</TableHead>
                  <TableHead>Field</TableHead>
                  <TableHead>Entries</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(overview.indexes ?? []).length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground">
                      No index entries. Declare indexedFields in the rules bundle to index fields.
                    </TableCell>
                  </TableRow>
                ) : (
                  (overview.indexes ?? []).map((idx) => (
                    <TableRow key={`${idx.collectionPath}:${idx.field}`}>
                      <TableCell>
                        <code className="font-mono text-xs">{idx.collectionPath}</code>
                      </TableCell>
                      <TableCell>
                        <code className="font-mono text-xs text-primary">{idx.field}</code>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{idx.entries}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Agent Sessions ({(overview.sessions ?? []).length})</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Session</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Humans</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(overview.sessions ?? []).length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className="text-muted-foreground">
                      No agent sessions recorded.
                    </TableCell>
                  </TableRow>
                ) : (
                  (overview.sessions ?? []).map((s) => (
                    <TableRow key={s.id}>
                      <TableCell>
                        <code className="font-mono text-xs">{s.id}</code>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {s.agentId}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant={s.status === "active" ? "success" : "outline"}>
                          {s.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{s.participants.length}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
