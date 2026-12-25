import { useSite } from "flamingo/react";

/** `gh(path, init)` calls GitHub through Flamingo, which adds the token on the server: the page never sees it. */
export function useGitHub() {
  const { site } = useSite();
  return async (path, init = {}) => {
    const response = await site.fetch(`https://api.github.com${path}`, {
      ...init,
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...init.headers },
    });
    if (response.status === 202) return { pending: true };
    if (!response.ok) throw new Error(`GitHub ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response.headers.get("Content-Type")?.includes("json") ? response.json() : response.text();
  };
}

/** Record IDs allow only [A-Za-z0-9_-], so the other characters of a repository's or issue's name are encoded. */
export const recordId = (name) => name.replace(/[^A-Za-z0-9_-]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`);
