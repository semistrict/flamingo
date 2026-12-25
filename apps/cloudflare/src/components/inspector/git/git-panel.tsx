import type { ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { FolderTree, GitBranch, GitCommitHorizontal } from "lucide-react";
import { CopyButton } from "@/components/copy-button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SelectField } from "@/components/ui/select";
import { getInspectorGitRepo } from "@/server/inspector-fns.ts";
import { GitCommitView } from "./git-commit-view";
import { GitCommitsView } from "./git-commits-view";
import { GitFilesView } from "./git-files-view";
import { GitLink, gitLinkOptions, type GitScope } from "./git-link";
import { GIT_ROOT, revisionOptions, type GitLocation } from "./git-location.ts";
import { GitReadError } from "./git-shared";
import { useGitRead } from "./use-git-read.ts";

/** The site's Git repository, read-only: files, commits, and what each commit changed. */
export function GitPanel({ siteId, revision, location, liveVersion }: GitScope & {
  location: GitLocation;
  /** Changes when something was pushed. */
  liveVersion: number;
}) {
  const navigate = useNavigate();
  const readRepo = useServerFn(getInspectorGitRepo);
  const { value: repo, error } = useGitRead(siteId, liveVersion, (signal) =>
    readRepo({ data: { databaseId: siteId }, signal }),
  );
  const scope: GitScope = { siteId, revision };
  const cloneCommand = `npx @semistrict/flamingo clone ${siteId}`;
  const isEmpty = repo?.refs.length === 0;
  const deployedCommit = repo?.deployedCommit ?? null;
  const shownRevision = revision ?? repo?.defaultRef ?? null;

  function openRevision(next: string) {
    // A commit is the same on every branch: choosing one from there lists that branch's commits.
    const target: GitLocation = location.view === "commit" ? { view: "commits" } : location;
    void navigate(gitLinkOptions({ siteId, revision: next }, target));
  }

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <CardTitle className="flex items-center gap-2">
            <GitBranch className="size-4 text-primary" />
            <span>Source</span>
          </CardTitle>
          <CardDescription>
            This site's Git repository: its code, Security Rules and configuration. Push commits to change them.
          </CardDescription>
        </div>
        <CopyButton value={cloneCommand} label="Copy clone command" copiedLabel="Copied" title={cloneCommand} />
      </CardHeader>
      <CardContent>
        {error && <GitReadError message={error} />}
        {isEmpty ? (
          <EmptyRepository cloneCommand={cloneCommand} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <SelectField
                size="sm"
                aria-label="Branch, tag or commit"
                className="w-52"
                placeholder="Loading branches…"
                disabled={!repo}
                value={shownRevision ?? ""}
                onValueChange={openRevision}
                options={revisionOptions(repo?.refs ?? [], shownRevision)}
              />
              <nav aria-label="Repository" className="flex items-center gap-1">
                <ViewLink scope={scope} location={GIT_ROOT} active={location.view === "files"}>
                  <FolderTree className="size-3.5" />
                  Files
                </ViewLink>
                <ViewLink scope={scope} location={{ view: "commits" }} active={location.view !== "files"}>
                  <GitCommitHorizontal className="size-3.5" />
                  Commits
                </ViewLink>
              </nav>
            </div>
            {location.view === "files" && (
              <GitFilesView scope={scope} path={location.path} deployedCommit={deployedCommit} liveVersion={liveVersion} />
            )}
            {location.view === "commits" && (
              <GitCommitsView scope={scope} deployedCommit={deployedCommit} liveVersion={liveVersion} />
            )}
            {location.view === "commit" && (
              <GitCommitView scope={scope} oid={location.oid} deployed={location.oid === deployedCommit} />
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ViewLink({ scope, location, active, children }: {
  scope: GitScope;
  location: GitLocation;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <GitLink
      {...scope}
      location={location}
      aria-current={active ? "page" : undefined}
      className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        active
          ? "bg-primary/15 text-primary dark:text-pink-100"
          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      }`}
    >
      {children}
    </GitLink>
  );
}

function EmptyRepository({ cloneCommand }: { cloneCommand: string }) {
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-border p-6 text-center">
      <p className="text-sm font-medium">Nothing has been pushed yet</p>
      <p className="text-sm text-muted-foreground">Clone the repository, commit your site, and deploy it:</p>
      <pre className="mx-auto w-fit max-w-full overflow-x-auto rounded-lg bg-code-background p-3 text-left font-mono text-xs leading-relaxed text-code-foreground">
        {`${cloneCommand} my-site\ncd my-site\nnpx @semistrict/flamingo deploy`}
      </pre>
    </div>
  );
}
