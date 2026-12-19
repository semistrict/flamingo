import { useState } from "react";
import { Share2 } from "lucide-react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  DatabaseRolesManager,
  type DatabaseRolesManagerProps,
} from "./share/database-roles-manager";

export { DatabaseRolesManager, type DatabaseRolesManagerProps };

export interface ShareDatabasePopoverProps {
  databaseId: string;
  databaseName: string;
  currentUserId?: string;
  isOrgAdmin?: boolean;
  sessionId?: string | null;
  triggerVariant?: ButtonProps["variant"];
  triggerSize?: ButtonProps["size"];
  triggerClassName?: string;
  onRolesChanged?: () => void;
}

export function ShareDatabasePopover({
  databaseId,
  databaseName,
  currentUserId,
  isOrgAdmin = false,
  sessionId,
  triggerVariant = "outline",
  triggerSize = "sm",
  triggerClassName,
  onRolesChanged,
}: ShareDatabasePopoverProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size={triggerSize}
            variant={triggerVariant}
            aria-label={`Share ${databaseName}`}
            title={`Share ${databaseName} with people and teams`}
            className={cn("h-8 rounded-lg px-2.5", triggerClassName)}
          />
        }
      >
        <Share2 className="size-3.5" />
        <span>Share</span>
      </PopoverTrigger>

      <PopoverContent align="end" className="w-[min(92vw,420px)] space-y-3 p-4">
        <div>
          <PopoverTitle className="flex items-center gap-1.5">
            <Share2 className="size-3.5 text-primary" />
            <span className="truncate">Share &ldquo;{databaseName}&rdquo;</span>
          </PopoverTitle>
          <PopoverDescription>
            Grant people or teams database-scoped roles (<code className="font-mono">owner</code>,{" "}
            <code className="font-mono">editor</code>, <code className="font-mono">viewer</code>,
            or custom).
          </PopoverDescription>
        </div>

        <DatabaseRolesManager
          databaseId={databaseId}
          databaseName={databaseName}
          currentUserId={currentUserId}
          isOrgAdmin={isOrgAdmin}
          sessionId={sessionId}
          active={open}
          compact
          onRolesChanged={onRolesChanged}
        />
      </PopoverContent>
    </Popover>
  );
}
