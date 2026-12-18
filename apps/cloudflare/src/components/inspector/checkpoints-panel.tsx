import type { FormEvent } from "react";
import { History, Loader2, Plus, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export interface InspectorCheckpoint {
  checkpointId: string;
  bookmark: string;
  label: string | null;
  createdAt: string;
}

export function CheckpointsPanel({
  checkpoints,
  checkpointLabel,
  creating,
  onLabelChange,
  onCreate,
  onRequestRollback,
}: {
  checkpoints: InspectorCheckpoint[];
  checkpointLabel: string;
  creating: boolean;
  onLabelChange: (value: string) => void;
  onCreate: (e: FormEvent) => void;
  onRequestRollback: (checkpoint: InspectorCheckpoint) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <History className="size-4 text-primary" />
          Database Checkpoints
        </CardTitle>
        <CardDescription>
          Save a checkpoint so you can restore the database later.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={onCreate} className="flex flex-wrap items-center gap-2.5">
          <Input
            value={checkpointLabel}
            onChange={(e) => onLabelChange(e.target.value)}
            placeholder="Optional label (e.g. before-migration)"
            disabled={creating}
            className="max-w-xs"
          />
          <Button type="submit" disabled={creating}>
            {creating ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Capturing…</span>
              </>
            ) : (
              <>
                <Plus className="size-4" />
                <span>Create Checkpoint</span>
              </>
            )}
          </Button>
        </form>

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Checkpoint</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {checkpoints.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className="text-muted-foreground">
                  No checkpoints captured yet.
                </TableCell>
              </TableRow>
            ) : (
              checkpoints.map((chk) => (
                <TableRow key={chk.checkpointId}>
                  <TableCell>
                    <div className="font-medium text-foreground">
                      {chk.label || "Unnamed checkpoint"}
                    </div>
                    <code className="font-mono text-xs text-muted-foreground">
                      {chk.checkpointId}
                    </code>
                  </TableCell>
                  <TableCell>
                    <code className="font-mono text-xs text-muted-foreground">
                      {chk.createdAt.slice(0, 19).replace("T", " ")}
                    </code>
                  </TableCell>
                  <TableCell>
                    <Button size="xs" variant="outline" onClick={() => onRequestRollback(chk)}>
                      <RotateCcw className="size-3" />
                      <span>Rollback</span>
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
