import { useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ChevronRight } from "lucide-react";
import type { FileDiffLoadedFiles } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import type { GitCommitDetails } from "@flamingo/core/git";
import { CODE_OPTIONS, CODE_STYLE } from "@/components/code/code-options.ts";
import { Badge } from "@/components/ui/badge";
import { getInspectorGitPath } from "@/server/inspector-fns.ts";
import type { InspectorGitFileDiff, InspectorGitPatch } from "@/server/inspector-git.ts";
import { GitLink } from "./git-link";
import { parsePatch } from "./git-patch.ts";

const STATUS_BADGES = {
  added: { label: "Added", variant: "success" },
  modified: { label: "Modified", variant: "secondary" },
  deleted: { label: "Deleted", variant: "destructive" },
} as const;

const BODY_NOTICES = {
  unchanged: "No change to the file's content.",
  binary: "Binary file, not shown.",
  too_large: "This change is too large to show here.",
  submodule: "Submodule reference changed.",
} as const;

interface GitFileDiffProps {
  siteId: string;
  commit: GitCommitDetails;
  file: InspectorGitFileDiff;
}

/** One changed file of a commit, as a collapsible unified diff. */
export function GitFileDiff({ siteId, commit, file }: GitFileDiffProps) {
  const [open, setOpen] = useState(true);
  const { path, status, modeChange, additions, deletions, body } = file;
  const badge = STATUS_BADGES[status];
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group scroll-mt-18 overflow-hidden rounded-lg border border-border"
      aria-label={path}
    >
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
                revision={commit.oid}
                location={{ view: "files", path }}
                className="text-primary hover:underline"
              >
                View file
              </GitLink>
            )}
          </div>
        )}
        {body.kind !== "patch" ? (
          <p className="px-3 py-4 text-center text-xs text-muted-foreground">{BODY_NOTICES[body.kind]}</p>
        ) : (
          open && <PatchBody siteId={siteId} commit={commit} file={file} body={body} />
        )}
      </div>
    </details>
  );
}

/** Until the whole file is loaded, a diff offers to look for lines after its last hunk: not when there are none. */
const NOTHING_AFTER_LAST_HUNK = "[data-separator-last] { display: none; }";

function PatchBody({ siteId, commit, file, body }: GitFileDiffProps & { body: InspectorGitPatch }) {
  const { path, status } = file;
  const { patch, reachesEnd } = body;
  const readPath = useServerFn(getInspectorGitPath);
  const fileDiff = useMemo(() => parsePatch({ path, status, patch }), [path, status, patch]);
  const parent = commit.parents[0];
  const options = useMemo(() => {
    const readFile = async (revision: string) => {
      const result = await readPath({ data: { databaseId: siteId, revision, path } });
      if (!result.ok) throw new Error(result.error);
      if (result.value.kind === "directory" || result.value.file.kind !== "text") throw new Error(`'${path}' is not text.`);
      return { name: path, contents: result.value.file.text };
    };
    /** The lines between hunks, read when someone asks to see them. */
    const loadDiffFiles = async (): Promise<FileDiffLoadedFiles> => {
      const [oldFile, newFile] = await Promise.all([readFile(parent!), readFile(commit.oid)]);
      return { oldFile, newFile };
    };
    return {
      ...CODE_OPTIONS,
      diffStyle: "unified" as const,
      ...(reachesEnd ? { unsafeCSS: NOTHING_AFTER_LAST_HUNK } : {}),
      ...(parent && status === "modified" ? { loadDiffFiles } : {}),
    };
  }, [readPath, siteId, path, status, reachesEnd, parent, commit.oid]);

  return <FileDiff fileDiff={fileDiff} options={options} style={CODE_STYLE} />;
}
