import { useState } from "react";
import { useAction, useLoad, useSite } from "flamingo/react";
import { loadActivity, loadRepositoryNames, useGitHub } from "./github.js";
import { useSample } from "./sample.js";

const SUGGESTED = ["cloudflare/workerd", "cloudflare/workers-sdk", "vitejs/vite"];

/** The repository that is looked at, and its activity: the sample until the viewer has connected GitHub. */
export function usePulse() {
  const { site } = useSite();
  const gh = useGitHub();
  const sample = useSample();
  const [chosen, choose] = useState();

  const account = useLoad("account", async () => {
    const { grantState } = await site.apis.open("github").status();
    // The list is only a convenience: any owner/repo can be typed.
    return grantState === "ready" ? { names: await loadRepositoryNames(gh).catch(() => []) } : null;
  });
  const connected = Boolean(account.data);
  const names = [...new Set([...(account.data?.names ?? []), ...SUGGESTED])];
  const name = chosen ?? (connected ? names[0] : undefined);

  const live = useLoad(connected && name, () => loadActivity(gh, name));
  const connect = useAction(async () => {
    await site.apis.open("github").requestAccess({ reason: "Fetch live repository metadata, pull requests, issues, and releases." });
    account.reload();
  });

  return {
    connected,
    connect,
    name,
    names: name && !names.includes(name) ? [name, ...names] : names,
    /** Another repository, or the same one again. */
    load: (next) => (next === name ? live.reload() : choose(next)),
    activity: connected ? live : { data: sample },
  };
}
