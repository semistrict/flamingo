import { throwHttpError } from "@flamingo/client";
import { EMBED_CREDENTIAL_HEADER } from "@flamingo/protocol";
import {
  EMBED_OPEN_PATH,
  EMBED_SIGN_IN_PATH,
  EMBED_SIGN_IN_POLL_PATH,
  type EmbedSignInPoll,
  type EmbedSignInStart,
  type OpenedEmbed,
} from "../../embed/wire.ts";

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

export function startSignIn(url: string, origin: string): Promise<EmbedSignInStart> {
  return post(EMBED_SIGN_IN_PATH, { url, origin });
}

export function pollSignIn(pollToken: string): Promise<EmbedSignInPoll> {
  return post(EMBED_SIGN_IN_POLL_PATH, { pollToken });
}

export function openPage(url: string, credential: string): Promise<OpenedEmbed> {
  return post(EMBED_OPEN_PATH, { url }, { [EMBED_CREDENTIAL_HEADER]: credential });
}
