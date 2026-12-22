import { throwHttpError } from "@flamingo/client";
import { EMBED_CREDENTIAL_HEADER } from "@flamingo/protocol";
import { EMBED_GRANT_PATH, EMBED_OPEN_PATH, type EmbedGranted, type OpenedEmbed } from "../../embed/wire.ts";

/** What an embedded page's frame asks the Worker before it has a page (`api/embed-api.ts`). */

async function post<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) await throwHttpError(res);
  return (await res.json()) as T;
}

/** Access to `organization`'s pages inside the app at `origin`, for whom `assertion` vouches. */
export function requestGrant(input: { organization: string; origin: string; assertion: string }): Promise<EmbedGranted> {
  return post(EMBED_GRANT_PATH, input);
}

export function openPage(url: string, credential: string): Promise<OpenedEmbed> {
  return post(EMBED_OPEN_PATH, { url }, { [EMBED_CREDENTIAL_HEADER]: credential });
}
