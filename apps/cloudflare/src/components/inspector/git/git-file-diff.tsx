import { ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { InspectorGitFileDiff, InspectorGitHunk } from "@/server/inspector-git.ts";
import { GitLink } from "./git-link";

const STATUS_BADGES = {
  added: { label: "Added", variant: "success" },
  modified: { label: "Modified", variant: "secondary" },
  deleted: { label: "Deleted", variant: "destructive" },
} as const;

const BODY_NOTICES = {
  binary: "Binary file, not shown.",
  too_large: "This change is too large to show here.",
  submodule: "Submodule reference changed.",
} as const;

/** One changed file of a commit, as a collapsible unified diff. */
export function GitFileDiff({ siteId, commitOid, file }: {
  siteId: string;
  commitOid: string;
  file: InspectorGitFileDiff;
}) {
  const { path, status, modeChange, additions, deletions, body } = file;
  const badge = STATUS_BADGES[status];
  return (
    <details open className="group overflow-hidden rounded-lg border border-border" aria-label={path}>
      <summary className="flex cursor-pointer list-none items-center gap-2 bg-muted/40 px-3 py-2 text-xs select-none hover:bg-muted/60">
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate font-mono font-medium text-foreground">{path}</span>
        <span className="shrink-0 font-mono tabular-nums">
          <span className="text-emerald-700 dark:text-emerald-300">+{additions}</span>{" "}
          <span className="text-rose-700 dark:text-rose-300">−{deletions}</span>
        </span>
        <Badge variant={badge.variant}>{badge.label}</Badge>
      </summary>
      <div className="border-t border-border/70">
        {(modeChange || (status !== "deleted" && body.kind !== "submodule")) && (
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
            <span className="font-mono">{modeChange && `mode ${modeChange.from} → ${modeChange.to}`}</span>
            {status !== "deleted" && body.kind !== "submodule" && (
              <GitLink
                siteId={siteId}
                revision={commitOid}
                location={{ view: "files", path }}
                className="text-primary hover:underline"
              >
                View file
              </GitLink>
            )}
          </div>
        )}
        {body.kind !== "hunks" ? (
          <DiffNotice>{BODY_NOTICES[body.kind]}</DiffNotice>
        ) : body.hunks.length === 0 ? (
          <DiffNotice>No change to the file's content.</DiffNotice>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse font-mono text-xs leading-relaxed">
              {body.hunks.map((hunk) => (
                <DiffHunk key={`${hunk.oldStart}:${hunk.newStart}`} hunk={hunk} />
              ))}
            </table>
          </div>
        )}
      </div>
    </details>
  );
}

function DiffNotice({ children }: { children: string }) {
  return <p className="px-3 py-4 text-center text-xs text-muted-foreground">{children}</p>;
}

const LINE_STYLES: Record<string, string> = {
  "+": "bg-emerald-500/12 text-emerald-900 dark:text-emerald-100",
  "-": "bg-rose-500/12 text-rose-900 dark:text-rose-100",
  "\\": "text-muted-foreground italic",
};

function DiffHunk({ hunk }: { hunk: InspectorGitHunk }) {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const numberClass = "w-px px-2 text-right align-top text-muted-foreground/70 tabular-nums select-none";
  return (
    <tbody className="border-t border-border/60 first:border-t-0">
      {hunk.lines.map((line, index) => {
        const marker = line[0] ?? " ";
        const inOld = marker === " " || marker === "-";
        const inNew = marker === " " || marker === "+";
        return (
          <tr key={index} className={LINE_STYLES[marker] ?? "text-foreground"}>
            <td className={numberClass}>{inOld && oldLine++}</td>
            <td className={numberClass}>{inNew && newLine++}</td>
            <td className="pr-4 pl-1 whitespace-pre">
              <span className="mr-2 select-none">{marker === "\\" ? " " : marker}</span>
              {line.slice(1)}
            </td>
          </tr>
        );
      })}
    </tbody>
  );
}
