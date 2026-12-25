import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { parseCsvImport } from "@flamingo/core/csv";
import { MAX_BATCH_OPS } from "@flamingo/protocol";
import { importInspectorRows } from "@/server/inspector-fns";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { whilePending } from "@/lib/pending.ts";

type Preview = ReturnType<typeof parseCsvImport>;

export default function ImportCsvDialog({ databaseId, initialCollection, close, onImported }: {
  databaseId: string;
  initialCollection: string;
  close: () => void;
  onImported: (collection: string, count: number) => Promise<void>;
}) {
  const send = useServerFn(importInspectorRows);
  const [file, setFile] = useState<File>();
  const [collection, setCollection] = useState(initialCollection);
  const [idColumn, setIdColumn] = useState("");
  const [allText, setAllText] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [batchKey, setBatchKey] = useState("");
  const [confirmed, setConfirmed] = useState(0);

  async function prepare() {
    if (!file || busy) return;
    setError("");
    await whilePending(setBusy, async () => {
      try {
        setPreview(parseCsvImport(await file.text(), collection.trim(), { ...(idColumn ? { idColumn } : {}), allText }));
        setBatchKey(crypto.randomUUID());
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  async function submit() {
    if (!preview || busy) return;
    setError("");
    setBusy(true);
    const { records } = preview;
    const target = records[0]!.collection;
    try {
      for (let i = confirmed; i < records.length; i += MAX_BATCH_OPS) {
        const rows = records.slice(i, i + MAX_BATCH_OPS).map(({ id, data }) => ({ id, data }));
        const result = await send({ data: { databaseId, collection: target, key: batchKey + "-" + i, rows } });
        if (!result.ok) {
          setError(result.error);
          setBusy(false);
          return;
        }
        setConfirmed(i + rows.length);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return;
    }
    await onImported(target, records.length);
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent className="w-[min(94vw,620px)]">
        <DialogHeader>
          <DialogTitle>Import CSV</DialogTitle>
          <DialogDescription>Each row creates a new record. Existing records stay unchanged.</DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-4 text-sm" onSubmit={(e) => {
          e.preventDefault();
          void (preview ? submit() : prepare());
        }}>
          {preview ? (
            <>
              <p>{preview.records.length} rows → <strong>{preview.records[0]!.collection}</strong></p>
              <div className="overflow-auto rounded-lg border">
                <table className="w-full text-left text-xs">
                  <caption className="sr-only">First three records</caption>
                  <thead><tr>{preview.columns.map(({ name, type }) => (
                    <th className="p-2" key={name}>{name}<div className="font-normal text-muted-foreground">{type}</div></th>
                  ))}</tr></thead>
                  <tbody>{preview.records.slice(0, 3).map(({ data }, i) => (
                    <tr className="border-t" key={i}>{preview.columns.map(({ name }) => (
                      <td className="max-w-48 truncate p-2" key={name}>{String(data[name])}</td>
                    ))}</tr>
                  ))}</tbody>
                </table>
              </div>
              {preview.records.length > MAX_BATCH_OPS && (
                <p>Each batch of up to {MAX_BATCH_OPS} rows commits separately. Earlier batches remain if a later one fails.</p>
              )}
              {(busy || error) && <p role="status">{confirmed} of {preview.records.length} rows confirmed.</p>}
            </>
          ) : (
            <fieldset disabled={busy} className="grid min-w-0 gap-4">
              <label>CSV file
                <Input required type="file" accept=".csv,text/csv" onChange={(e) => {
                  const next = e.target.files?.[0];
                  setFile(next);
                  if (!collection && next) setCollection(next.name.replace(/\.csv$/i, ""));
                }} />
              </label>
              <label>Collection
                <Input required value={collection} onChange={(e) => setCollection(e.target.value)} />
              </label>
              <label>Record key column (optional)
                <Input placeholder="Generate keys automatically" value={idColumn} onChange={(e) => setIdColumn(e.target.value)} />
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={allText} onChange={(e) => setAllText(e.target.checked)} />
                Keep all cells as text
              </label>
            </fieldset>
          )}
          {error && <Alert variant="destructive">{error}</Alert>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={busy || !file}>
              {preview ? error ? "Retry batch" : "Import records" : "Preview"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
