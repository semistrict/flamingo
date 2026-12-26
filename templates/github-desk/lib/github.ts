import { useSite } from "flamingo/react";

/* What is read of GitHub's answers. */

export interface Me {
  login: string;
  public_repos: number;
  total_private_repos?: number;
}

export interface Repo {
  full_name: string;
  html_url: string;
  description: string | null;
  language: string | null;
  private: boolean;
  stargazers_count: number;
  forks_count: number;
  pushed_at: string;
}

/** A pull request or an issue. */
export interface Item {
  number: number;
  title: string;
  html_url: string;
  updated_at: string;
  draft?: boolean;
  comments?: number;
  labels?: { name: string }[];
  /** From a search, or a list of issues. */
  repository_url?: string;
  /** Issues that are a pull request have this. */
  pull_request?: object;
  /** And pull requests this. */
  head?: object;
}

export interface Commit {
  sha: string;
  html_url: string;
  commit: { message: string; author: Signature | null; committer: Signature };
}

interface Signature {
  name: string;
  date: string;
}

export type GitHub = <Answer>(path: string, init?: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }) => Promise<Answer>;

/** `gh(path, init)` calls GitHub through Flamingo, which adds the token on the server: the page never sees it. */
export function useGitHub(): GitHub {
  const { site } = useSite();
  return async <Answer>(path: string, init: { headers?: Record<string, string> } = {}) => {
    const response = await site.fetch(`https://api.github.com${path}`, {
      ...init,
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...init.headers },
    });
    if (!response.ok) throw new Error(`GitHub ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const isJson = response.headers.get("Content-Type")?.includes("json");
    return (isJson ? await response.json() : await response.text()) as Answer;
  };
}

/** Record IDs allow only [A-Za-z0-9_-], so the other characters of a repository's or issue's name are encoded. */
export const recordId = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`);
