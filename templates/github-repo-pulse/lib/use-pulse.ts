import { useState } from "react";
import { useApi, useLoad } from "flamingo/react";
import { loadActivity, loadRepositoryNames, loadWeeks, useGitHub } from "@/lib/github";
import { useSample } from "@/lib/sample";

const SUGGESTED = ["cloudflare/workerd", "cloudflare/workers-sdk", "vitejs/vite"] as const;

export type Pulse = ReturnType<typeof usePulse>;

/** The repository that is looked at, and its activity: the sample until the viewer has connected GitHub. */
export function usePulse() {
  const github = useApi("github", { reason: "Fetch live repository metadata, pull requests, issues, and releases." });
  const gh = useGitHub();
  const sample = useSample();
  const [chosen, choose] = useState<string>();

  // The list is only a convenience: any owner/repo can be typed.
  const own = useLoad(github.ready && "names", () => loadRepositoryNames(gh).catch(() => []));
  const connected = Boolean(own.data);
  const names = [...new Set([...(own.data ?? []), ...SUGGESTED])];
  const name = chosen ?? names[0] ?? SUGGESTED[0];

  const live = useLoad(connected && name, () => loadActivity(gh, name));
  const weeks = useLoad(connected && name, (signal) => loadWeeks(gh, name, signal));

  return {
    github,
    connected,
    name,
    names: names.includes(name) ? names : [name, ...names],
    /** Another repository, or the same one again. */
    load: (next: string) => (next === name ? live.reload() : choose(next)),
    activity: connected ? live : { data: sample, error: null, loading: false, reload: () => {} },
    /** The commits of each week. Undefined while they load, and null when there are none. */
    weeks: connected ? weeks.data : sample.weeks,
  };
}
