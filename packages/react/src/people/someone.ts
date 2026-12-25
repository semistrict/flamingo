import type { Person, PresenceAgentInfo, UserMarker } from "@flamingo/client";

/**
 * Whoever something is about, in any way Flamingo says it: a record's `{ $user }`, the viewer, someone
 * out of `usePeople()` or `usePresence()`, a `{ $actor }` stamp, a user ID such as `record.ownerId`, or
 * only a name.
 */
export type Someone =
  | string
  | UserMarker
  | Person
  | { uid: string | null; name: string | null; agent?: PresenceAgentInfo | null }
  | { id: string; name: string; agentName?: string | null };

export interface Known {
  /** Their user ID, when it is known. */
  id: string | null;
  /** `null` when only their ID is known. */
  name: string | null;
  /** The agent that acted, or is here, for them. */
  agent: string | null;
}

const USER_ID = /^usr_\w+$/;

/** What `someone` says, or `null` for nobody. `viewer` is who `{ $user: "caller" }` is, until the server has said so. */
export function knownOf(someone: Someone | null | undefined, viewer: { uid: string; name: string | null }): Known | null {
  if (someone == null) return null;
  if (typeof someone === "string") {
    const text = someone.trim();
    if (!text) return null;
    return USER_ID.test(text) ? { id: text, name: null, agent: null } : { id: null, name: text, agent: null };
  }
  if ("$user" in someone) {
    if (someone.$user === "caller") return { id: viewer.uid, name: viewer.name, agent: null };
    return { id: someone.$user, name: someone.name ?? null, agent: null };
  }
  if ("uid" in someone) return { id: someone.uid, name: someone.name, agent: someone.agent?.name ?? null };
  return { id: someone.id, name: someone.name, agent: ("agentName" in someone && someone.agentName) || null };
}

/** "Ada Lovelace" is AL, "ada" is AD. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? [firstOf(words[0]!), firstOf(words.at(-1)!)] : [...(words[0] ?? "?")].slice(0, 2);
  return letters.join("").toUpperCase();
}

/** The first character, of a script that needs more than one unit for it too. */
const firstOf = (word: string) => [...word][0]!;

/** Someone's own color, always the same one: 1 to 6, as the theme's chart colors. */
export function hueOf(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) >>> 0;
  return (hash % 6) + 1;
}
