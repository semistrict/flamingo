import type { BindingSchedule } from "@flamingo/protocol";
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

interface DeleteScheduleDialogProps {
  target: BindingSchedule | null;
  deleting: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function DeleteScheduleDialog({
  target,
  deleting,
  onOpenChange,
  onConfirm,
}: DeleteScheduleDialogProps) {
  return (
    <AlertDialog open={target !== null} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete scheduled automation?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes <strong>{target?.name}</strong> (
            <code className="font-mono text-xs">
              env.{target?.bindingName}.{target?.method}()
            </code>
            ) and its recorded run history. The stored binding itself is not modified.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={deleting} onClick={onConfirm}>
            {deleting ? "Deleting…" : "Delete Schedule"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
