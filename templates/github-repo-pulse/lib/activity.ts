/** What is going on in a repository: as GitHub tells it, or as seed.jsonc has it. */
export interface Activity {
  name: string;
  fetchedAt: number | string;
  pulls: PullRequest[];
  issues: Issue[];
  releases: Release[];
  /** Not in the sample. */
  branch?: string;
  stars?: number;
  private?: boolean;
}

interface Item {
  number: number;
  title: string;
  author: string;
  labels: string[];
  updatedAt: string;
  url: string;
}

export interface PullRequest extends Item {
  draft: boolean;
}

export interface Issue extends Item {
  comments: number;
}

export interface Release {
  tagName: string;
  name: string;
  author: string;
  prerelease: boolean;
  publishedAt: string;
  url: string;
}

/** The commits of a week, by the day it began. */
export interface Week {
  week: Date | string;
  commits: number;
}
