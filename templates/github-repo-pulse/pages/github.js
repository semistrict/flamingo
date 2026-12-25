import { useSite } from "flamingo/react";

/** `gh(path)` asks GitHub as the viewer. Flamingo adds the token on the server: the page never sees it. */
export function useGitHub() {
  const { site } = useSite();
  return async (path) => {
    const response = await site.apis.open("github").fetch(`https://api.github.com${path}`, { headers: { Accept: "application/vnd.github+json" } });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.message ?? `GitHub returned HTTP ${response.status}`);
    return body;
  };
}

export async function loadRepositoryNames(gh) {
  const repositories = await gh("/user/repos?sort=updated&per_page=20");
  return repositories.map((repository) => repository.full_name);
}

/** What is going on in a repository, in the form of the records in seed.jsonc. */
export async function loadActivity(gh, name) {
  const [repository, pulls, issues, releases] = await Promise.all([
    gh(`/repos/${name}`),
    gh(`/repos/${name}/pulls?state=open&per_page=30`),
    gh(`/repos/${name}/issues?state=open&per_page=30`),
    gh(`/repos/${name}/releases?per_page=10`),
  ]);
  return {
    name,
    branch: repository.default_branch,
    stars: repository.stargazers_count,
    private: repository.private,
    fetchedAt: Date.now(),
    pulls: pulls.map((pull) => ({ ...item(pull), draft: pull.draft })),
    // To GitHub, a pull request is an issue too.
    issues: issues.filter((issue) => !issue.pull_request).map((issue) => ({ ...item(issue), comments: issue.comments })),
    releases: releases.map((release) => ({
      tagName: release.tag_name,
      name: release.name || release.tag_name,
      author: release.author?.login ?? "unknown",
      prerelease: release.prerelease,
      publishedAt: release.published_at ?? release.created_at,
      url: release.html_url,
    })),
  };
}

/** The commits of each week of the last year, or null if GitHub has none. It counts them on demand: while it does, ask again shortly. */
export async function loadWeeks(gh, name, signal) {
  for (let attempt = 0; attempt < 6 && !signal.aborted; attempt++) {
    const weeks = await gh(`/repos/${name}/stats/commit_activity`).catch(() => null);
    if (Array.isArray(weeks)) return weeks.map(({ week, total }) => ({ week: new Date(week * 1000), commits: total }));
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  return null;
}

const item = ({ number, title, user, labels, updated_at, html_url }) => ({
  number,
  title,
  author: user?.login ?? "unknown",
  labels: labels.map((label) => label.name),
  updatedAt: updated_at,
  url: html_url,
});
