import { Bot, User } from "lucide-react";
import type { AuditAction, AuditActor } from "@flamingo/protocol";
import { Badge } from "@/components/ui/badge";
import { ACTION_LABELS, actionTone } from "./constants.ts";

export function AuditActionBadge({ action }: { action: AuditAction }) {
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 font-sans text-[11px] font-medium whitespace-nowrap ${actionTone(action)}`}
    >
      {ACTION_LABELS[action] ?? action}
    </span>
  );
}

/** Who did it, through which agent, and from where. */
export function AuditActorLabel({ actor }: { actor: AuditActor }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-xs text-foreground">
        {actor.type === "agent" ? (
          <Bot className="size-3 text-primary" />
        ) : (
          <User className="size-3 text-muted-foreground" />
        )}
        <span>{actor.name ?? actor.id ?? "system"}</span>
      </span>
      {actor.agentName && (
        <Badge variant="secondary" className="text-[10px]">
          <Bot className="size-2.5" />
          {actor.agentName}
        </Badge>
      )}
      {actor.source && (
        <Badge variant="outline" className="font-mono text-[10px] uppercase">
          {actor.source}
        </Badge>
      )}
    </div>
  );
}
