/** ` --server <origin>` for the server of `url`, to paste after a CLI command. */
export function loginServerFlag(url: string | undefined): string {
  const origin = url && URL.canParse(url) ? new URL(url).origin : undefined;
  return origin && origin !== "null" ? ` --server ${origin}` : " --server <url>";
}

/** How to sign in to the server of `url`: a sentence without its period, so callers can add to it. */
export function signInHint(url: string | undefined): string {
  const login = `npx @semistrict/flamingo login${loginServerFlag(url)}`;
  return `Run '${login}' (add --device if your browser is on another machine, or --temporary for an instant temporary workspace)`;
}
