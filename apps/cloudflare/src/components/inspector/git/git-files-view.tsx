import { Fragment } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { CornerDownRight, File, FileSymlink, Folder, FolderGit2, type LucideIcon } from "lucide-react";
import type { GitCommitDetails } from "@flamingo/core/git";
import { CodeFile, PathTree } from "@/components/code";
import { CopyButton } from "@/components/copy-button";
import type { GitDirectoryEntry, GitEntryKind } from "@/dos/git-browse.ts";
import { countLines } from "@/lib/count-lines.ts";
import { formatBytes } from "@/lib/format-bytes.ts";
import { getInspectorGitPath, getInspectorGitTree } from "@/server/inspector-fns.ts";
import type { InspectorGitFile } from "@/server/inspector-git.ts";
import { GitLink, gitLinkOptions, type GitScope } from "./git-link";
import { shortOid } from "./git-location.ts";
import { CommitByline, commitSubject, DeployedBadge, GitLoading, GitReadError } from "./git-shared";
import { GitTreeLayout } from "./git-tree-layout";
import { useGitRead } from "./use-git-read.ts";

const ENTRY_ICONS: Record<GitEntryKind, LucideIcon> = {
  directory: Folder,
  file: File,
  symlink: FileSymlink,
  submodule: FolderGit2,
};

export function GitFilesView({
  scope,
  path,
  deployedCommit,
  liveVersion,
}: {
  scope: GitScope;
  path: string;
  deployedCommit: string | null;
  liveVersion: number;
}) {
  const readPath = useServerFn(getInspectorGitPath);
  const { siteId, revision } = scope;
  const { value, error, loadedAt } = useGitRead(JSON.stringify([siteId, revision, path]), liveVersion, (signal) =>
    readPath({ data: { databaseId: siteId, revision, path }, signal }),
  );

  const view = (
    <div className="space-y-3">
      {path && <PathBreadcrumbs scope={scope} path={path} />}
      {error && <GitReadError message={error} />}
      {!value && !error && <GitLoading label="Loading files" />}
      {value && (
        <div className="overflow-hidden rounded-lg border border-border">
          <TipCommit scope={scope} commit={value.commit} deployed={value.commit.oid === deployedCommit} now={loadedAt} />
          {value.kind === "directory" ? (
            <DirectoryListing scope={scope} path={path} entries={value.entries} />
          ) : (
            <FileContent path={path} size={value.size} symlink={value.kind === "symlink"} file={value.file} />
          )}
        </div>
      )}
    </div>
  );
  return <GitTreeLayout tree={<RepositoryTree scope={scope} path={path} liveVersion={liveVersion} />}>{view}</GitTreeLayout>;
}

/** Every file of the revision, to go straight to one. Without it, the directory listings still lead everywhere. */
function RepositoryTree({ scope, path, liveVersion }: { scope: GitScope; path: string; liveVersion: number }) {
  const navigate = useNavigate();
  const readTree = useServerFn(getInspectorGitTree);
  const { siteId, revision } = scope;
  const { value } = useGitRead(JSON.stringify([siteId, revision]), liveVersion, (signal) =>
    readTree({ data: { databaseId: siteId, revision }, signal }),
  );
  if (!value || value.paths.length === 0) return null;
  return (
    <div className="space-y-2">
      <PathTree
        fallback={null}
        label="Repository"
        paths={value.paths}
        openPath={path}
        onOpenFile={(file) => void navigate(gitLinkOptions(scope, { view: "files", path: file }))}
      />
      {value.truncated && (
        <p className="text-xs text-muted-foreground">Only the first {value.paths.length.toLocaleString()} files are listed.</p>
      )}
    </div>
  );
}

function PathBreadcrumbs({ scope, path }: { scope: GitScope; path: string }) {
  const segments = path.split("/").filter(Boolean);
  return (
    <nav aria-label="File path" className="flex flex-wrap items-center gap-1 font-mono text-xs">
      {["Files", ...segments].map((name, depth) => {
        const isLast = depth === segments.length;
        return (
          <Fragment key={depth}>
            {depth > 0 && <span className="text-muted-foreground/60">/</span>}
            {isLast ? (
              <span aria-current="page" className="font-semibold text-foreground">{name}</span>
            ) : (
              <GitLink
                {...scope}
                location={{ view: "files", path: segments.slice(0, depth).join("/") }}
                className="text-primary hover:underline"
              >
                {name}
              </GitLink>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}

/** The commit whose files are shown. */
function TipCommit({ scope, commit, deployed, now }: {
  scope: GitScope;
  commit: GitCommitDetails;
  deployed: boolean;
  now: number;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border bg-muted/40 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <GitLink
          {...scope}
          location={{ view: "commit", oid: commit.oid }}
          className="truncate text-xs font-medium text-foreground hover:underline"
        >
          {commitSubject(commit)}
        </GitLink>
        {deployed && <DeployedBadge />}
      </div>
      <span className="flex shrink-0 items-center gap-2">
        <CommitByline commit={commit} now={now} />
        <code className="font-mono text-xs text-muted-foreground">{shortOid(commit.oid)}</code>
      </span>
    </div>
  );
}

function DirectoryListing({ scope, path, entries }: {
  scope: GitScope;
  path: string;
  entries: readonly GitDirectoryEntry[];
}) {
  if (entries.length === 0) {
    return <p className="px-3 py-6 text-center text-sm text-muted-foreground">This directory is empty.</p>;
  }
  const prefix = path ? `${path}/` : "";
  return (
    <ul aria-label="Files" className="divide-y divide-border/70">
      {entries.map(({ name, kind, size }) => {
        const Icon = ENTRY_ICONS[kind];
        const label = (
          <>
            <Icon className={`size-4 shrink-0 ${kind === "directory" ? "text-primary" : "text-muted-foreground"}`} />
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{name}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {kind === "submodule" ? "submodule" : size !== null && formatBytes(size)}
            </span>
          </>
        );
        const className = "flex items-center gap-2.5 px-3 py-2";
        return (
          <li key={name}>
            {kind === "submodule" ? (
              <div className={className}>{label}</div>
            ) : (
              <GitLink
                {...scope}
                location={{ view: "files", path: `${prefix}${name}` }}
                className={`${className} text-foreground transition-colors outline-none hover:bg-muted/50 focus-visible:bg-muted/60`}
              >
                {label}
              </GitLink>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function FileContent({ path, size, symlink, file }: {
  path: string;
  size: number;
  symlink: boolean;
  file: InspectorGitFile;
}) {
  if (symlink && file.kind === "text") {
    return (
      <p className="flex items-center gap-2 p-4 font-mono text-xs">
        <CornerDownRight className="size-3.5 text-muted-foreground" />
        <span>Symbolic link to {file.text}</span>
      </p>
    );
  }
  const lines = file.kind === "text" ? countLines(file.text) : null;
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {lines !== null && `${lines.toLocaleString()} ${lines === 1 ? "line" : "lines"} · `}
          {formatBytes(size)}
        </span>
        {file.kind === "text" && <CopyButton value={file.text} label="Copy file" copiedLabel="Copied" />}
      </div>
      <FileBody path={path} file={file} lines={lines ?? 0} />
    </>
  );
}

function FileBody({ path, file, lines }: { path: string; file: InspectorGitFile; lines: number }) {
  switch (file.kind) {
    case "text":
      return lines === 0 ? (
        <FileNotice>This file is empty.</FileNotice>
      ) : (
        <CodeFile fallback={<GitLoading label="Loading file" />} path={path} text={file.text} />
      );
    case "image":
      return (
        <div className="flex justify-center bg-muted/30 p-6">
          <img src={file.dataUrl} alt={path} className="max-h-[32rem] max-w-full object-contain" />
        </div>
      );
    case "binary":
      return <FileNotice>This is a binary file.</FileNotice>;
    case "too_large":
      return <FileNotice>This file is too large to show here. Clone the repository to read it.</FileNotice>;
  }
}

function FileNotice({ children }: { children: string }) {
  return <p className="px-3 py-8 text-center text-sm text-muted-foreground">{children}</p>;
}
