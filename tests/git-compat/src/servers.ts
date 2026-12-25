import { startFlamingoServer } from "./flamingo-server.ts";
import { git, runGit, Workspace, type GitResult, type GitRunOptions } from "./git.ts";
import { startReferenceServer } from "./reference-server.ts";

export interface RemoteRepo {
  url: string;
  headers: Readonly<Record<string, string>>;
}

export interface GitServer {
  readonly name: string;
  /** A new empty repository whose HEAD is `refs/heads/main`. */
  createRepo(): Promise<RemoteRepo>;
  close(): Promise<void>;
}

/** Git's wire protocol versions, as `protocol.version` asks for them. */
export const PROTOCOLS = ["0", "1", "2"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export interface RemoteGitOptions extends GitRunOptions {
  protocol?: Protocol;
}

function remoteOptions(repo: RemoteRepo, { protocol = "2", ...options }: RemoteGitOptions): GitRunOptions {
  const header = Object.entries(repo.headers).map(([name, value]) => `${name}: ${value}`)[0];
  return {
    ...options,
    config: {
      ...options.config,
      "protocol.version": protocol,
      ...(header && { "http.extraHeader": header }),
    },
  };
}

/** Run a `git` command that talks to `repo`, whatever it exits with. */
export function runRemoteGit(
  repo: RemoteRepo,
  cwd: string,
  args: readonly string[],
  options: RemoteGitOptions = {},
): Promise<GitResult> {
  return runGit(cwd, args, remoteOptions(repo, options));
}

export function remoteGit(
  repo: RemoteRepo,
  cwd: string,
  args: readonly string[],
  options: RemoteGitOptions = {},
): Promise<string> {
  return git(cwd, args, remoteOptions(repo, options));
}

export interface RepoPair {
  reference: RemoteRepo;
  flamingo: RemoteRepo;
}

/** Git's own server and Flamingo's side by side, to be asked the same things. */
export class ServerPair {
  readonly workspace: Workspace;
  readonly #reference: GitServer;
  readonly #flamingo: GitServer;

  private constructor(workspace: Workspace, reference: GitServer, flamingo: GitServer) {
    this.workspace = workspace;
    this.#reference = reference;
    this.#flamingo = flamingo;
  }

  static async start(): Promise<ServerPair> {
    const workspace = await Workspace.create();
    const [reference, flamingo] = await Promise.all([startReferenceServer(workspace), startFlamingoServer(workspace)]);
    return new ServerPair(workspace, reference, flamingo);
  }

  async createRepos(): Promise<RepoPair> {
    const [reference, flamingo] = await Promise.all([this.#reference.createRepo(), this.#flamingo.createRepo()]);
    return { reference, flamingo };
  }

  async close(): Promise<void> {
    await Promise.all([this.#reference.close(), this.#flamingo.close()]);
    await this.workspace.remove();
  }
}

/** Do the same with both repositories. */
export async function onBoth<T>(
  pair: RepoPair,
  act: (repo: RemoteRepo, name: "reference" | "flamingo") => Promise<T>,
): Promise<{ reference: T; flamingo: T }> {
  const [reference, flamingo] = await Promise.all([act(pair.reference, "reference"), act(pair.flamingo, "flamingo")]);
  return { reference, flamingo };
}
