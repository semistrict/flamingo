// flamingo:bindings/GITHUB: server-side Gatekeeper binding for GitHub Repo Pulse.
//
// Uses `this.env.APIS.open("github")` to inspect caller-approved repository grants and hand out
// single-repository `RepoHandle` capabilities (`RpcTarget`) that enforce strict fail-closed
// `require("repo", fullName)` on creation and re-verify before every GitHub API read.
import { RpcTarget } from "cloudflare:workers";

export interface ApprovedRepo {
  id: string;
  label: string;
}

export interface RepoInfo {
  fullName: string;
  description: string | null;
  defaultBranch: string;
  private: boolean;
  stars: number;
  forks: number;
  openIssues: number;
  url: string | null;
  updatedAt: string | null;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  state: string;
  author: string;
  draft: boolean;
  labels: string[];
  updatedAt: string | null;
  url: string | null;
}

export interface IssueSummary {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  comments: number;
  updatedAt: string | null;
  url: string | null;
}

export interface ReleaseSummary {
  tagName: string;
  name: string;
  author: string;
  prerelease: boolean;
  draft: boolean;
  publishedAt: string | null;
  url: string | null;
}

const GITHUB_API_ID = "github";
const GITHUB_API_BASE = "https://api.github.com";
const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function validateRepoFullName(fullName: string): string {
  if (typeof fullName !== "string") {
    throw new Error("openRepo() requires a repository in 'owner/repo' format.");
  }
  const trimmed = fullName.trim();
  if (!REPO_FULL_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid GitHub repository '${trimmed}': expected 'owner/repo' format.`);
  }
  const [owner, repo] = trimmed.split("/");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid GitHub repository '${trimmed}': path traversal segments are not allowed.`);
  }
  return `${owner}/${repo}`;
}

/** Scoped capability for a single approved GitHub repository. */
export class RepoHandle extends RpcTarget {
  #env: BindingEnv;
  #fullName: string;

  constructor(env: BindingEnv, fullName: string) {
    super();
    this.#env = env;
    this.#fullName = fullName;
  }

  /** The approved GitHub repository (`owner/repo`) this capability is bound to. */
  get fullName(): string {
    return this.#fullName;
  }

  async #fetchJson<T>(path: string, label: string): Promise<T> {
    const api = this.#env.APIS.open(GITHUB_API_ID);
    await api.require("repo", this.#fullName);

    const res = await api.fetch(`${GITHUB_API_BASE}${path}`, {
      method: "GET",
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`GitHub ${label} request failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  /** Fetch live repository metadata from GitHub for this single approved repository. */
  async info(): Promise<RepoInfo> {
    const raw = await this.#fetchJson<{
      full_name?: string;
      description?: string | null;
      default_branch?: string;
      private?: boolean;
      stargazers_count?: number;
      forks_count?: number;
      open_issues_count?: number;
      html_url?: string;
      updated_at?: string;
    }>(`/repos/${this.#fullName}`, "repo info");

    return {
      fullName: typeof raw.full_name === "string" ? raw.full_name : this.#fullName,
      description: typeof raw.description === "string" ? raw.description : null,
      defaultBranch: typeof raw.default_branch === "string" ? raw.default_branch : "main",
      private: Boolean(raw.private),
      stars: Number(raw.stargazers_count ?? 0),
      forks: Number(raw.forks_count ?? 0),
      openIssues: Number(raw.open_issues_count ?? 0),
      url: typeof raw.html_url === "string" ? raw.html_url : null,
      updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
    };
  }

  /** Fetch live pull requests from GitHub for this single approved repository. */
  async pullRequests(state?: "open" | "closed" | "all"): Promise<PullRequestSummary[]> {
    const prState = state ?? "open";
    if (prState !== "open" && prState !== "closed" && prState !== "all") {
      throw new Error(`Invalid pull request state '${String(prState)}': expected 'open', 'closed', or 'all'.`);
    }

    const raw = await this.#fetchJson<
      Array<{
        number?: number;
        title?: string;
        state?: string;
        user?: { login?: string };
        draft?: boolean;
        labels?: Array<{ name?: string } | string>;
        updated_at?: string;
        created_at?: string;
        html_url?: string;
      }>
    >(`/repos/${this.#fullName}/pulls?state=${encodeURIComponent(prState)}&per_page=30`, "pull requests");

    const list = Array.isArray(raw) ? raw : [];
    return list.map((pr) => ({
      number: Number(pr.number ?? 0),
      title: typeof pr.title === "string" ? pr.title : "Untitled PR",
      state: typeof pr.state === "string" ? pr.state : prState,
      author: typeof pr.user?.login === "string" ? pr.user.login : "unknown",
      draft: Boolean(pr.draft),
      labels: Array.isArray(pr.labels)
        ? pr.labels
            .map((l) => (typeof l === "string" ? l : typeof l?.name === "string" ? l.name : ""))
            .filter((name) => name.length > 0)
        : [],
      updatedAt:
        typeof pr.updated_at === "string"
          ? pr.updated_at
          : typeof pr.created_at === "string"
            ? pr.created_at
            : null,
      url: typeof pr.html_url === "string" ? pr.html_url : null,
    }));
  }

  /** Fetch live triage issues (excluding pull requests) from GitHub for this single approved repository. */
  async issues(state?: "open" | "closed" | "all"): Promise<IssueSummary[]> {
    const issueState = state ?? "open";
    if (issueState !== "open" && issueState !== "closed" && issueState !== "all") {
      throw new Error(`Invalid issue state '${String(issueState)}': expected 'open', 'closed', or 'all'.`);
    }

    const raw = await this.#fetchJson<
      Array<{
        number?: number;
        title?: string;
        state?: string;
        user?: { login?: string };
        labels?: Array<{ name?: string } | string>;
        comments?: number;
        updated_at?: string;
        created_at?: string;
        html_url?: string;
        pull_request?: unknown;
      }>
    >(`/repos/${this.#fullName}/issues?state=${encodeURIComponent(issueState)}&per_page=30`, "issues");

    const list = Array.isArray(raw) ? raw : [];
    return list
      .filter((item) => !item.pull_request)
      .map((issue) => ({
        number: Number(issue.number ?? 0),
        title: typeof issue.title === "string" ? issue.title : "Untitled issue",
        state: typeof issue.state === "string" ? issue.state : issueState,
        author: typeof issue.user?.login === "string" ? issue.user.login : "unknown",
        labels: Array.isArray(issue.labels)
          ? issue.labels
              .map((l) => (typeof l === "string" ? l : typeof l?.name === "string" ? l.name : ""))
              .filter((name) => name.length > 0)
          : [],
        comments: Number(issue.comments ?? 0),
        updatedAt:
          typeof issue.updated_at === "string"
            ? issue.updated_at
            : typeof issue.created_at === "string"
              ? issue.created_at
              : null,
        url: typeof issue.html_url === "string" ? issue.html_url : null,
      }));
  }

  /** Fetch recent published releases from GitHub for this single approved repository. */
  async releases(limit?: number): Promise<ReleaseSummary[]> {
    let perPage = 10;
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isFinite(limit)) {
        throw new Error("releases() limit must be a finite number.");
      }
      perPage = Math.min(30, Math.max(1, Math.trunc(limit)));
    }

    const raw = await this.#fetchJson<
      Array<{
        tag_name?: string;
        name?: string;
        author?: { login?: string };
        prerelease?: boolean;
        draft?: boolean;
        published_at?: string;
        created_at?: string;
        html_url?: string;
      }>
    >(`/repos/${this.#fullName}/releases?per_page=${perPage}`, "releases");

    const list = Array.isArray(raw) ? raw : [];
    return list.map((rel) => ({
      tagName: typeof rel.tag_name === "string" ? rel.tag_name : "untagged",
      name:
        typeof rel.name === "string" && rel.name.trim().length > 0
          ? rel.name
          : typeof rel.tag_name === "string" && rel.tag_name.trim().length > 0
            ? rel.tag_name
            : "Release",
      author: typeof rel.author?.login === "string" ? rel.author.login : "release-bot",
      prerelease: Boolean(rel.prerelease),
      draft: Boolean(rel.draft),
      publishedAt:
        typeof rel.published_at === "string"
          ? rel.published_at
          : typeof rel.created_at === "string"
            ? rel.created_at
            : null,
      url: typeof rel.html_url === "string" ? rel.html_url : null,
    }));
  }
}

/** GitHub Gatekeeper binding: lists caller-approved repositories and opens single-repo capabilities. */
export default class GitHubGatekeeper {
  declare private env: BindingEnv;

  /** Return the caller's approved GitHub repositories when the `github` connection is ready, or [] otherwise. */
  async listApprovedRepos(): Promise<ApprovedRepo[]> {
    const api = this.env.APIS.open(GITHUB_API_ID);
    let state: FlamingoApiGrantState;
    try {
      state = await api.state();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "NOT_FOUND") {
        return [];
      }
      throw err;
    }
    if (state !== "ready") {
      return [];
    }
    const grants = await api.grants({ kind: "repo", scope: "caller" });
    return grants.map((g) => ({
      id: g.id,
      label: typeof g.label === "string" && g.label.trim().length > 0 ? g.label.trim() : g.id,
    }));
  }

  /**
   * Hand out a scoped capability for a single GitHub repository (`owner/repo`) after validating
   * its format and enforcing strict fail-closed `require("repo", fullName)` on `flamingo:apis/github`.
   */
  async openRepo(fullName: string): Promise<RepoHandle> {
    const normalized = validateRepoFullName(fullName);
    await this.env.APIS.open(GITHUB_API_ID).require("repo", normalized);
    return new RepoHandle(this.env, normalized);
  }
}
