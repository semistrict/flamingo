import type { PersonalConnectionSummary } from "@flamingo/protocol";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

interface DeletePersonalConnectionDialogProps {
  target: PersonalConnectionSummary | null;
  busy: boolean;
  error: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function DeletePersonalConnectionDialog({
  target,
  busy,
  error,
  onOpenChange,
  onConfirm,
}: DeletePersonalConnectionDialogProps) {
  return (
    <AlertDialog open={Boolean(target)} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete personal &ldquo;{target?.name}&rdquo; token?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes your encrypted token and revokes access for{" "}
            {target?.grants.length
              ? `${target.grants.length} approved database(s)`
              : "all databases"}
            .
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {busy ? "Deleting…" : "Delete token"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
