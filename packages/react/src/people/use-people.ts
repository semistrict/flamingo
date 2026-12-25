import { useSyncExternalStore } from "react";
import { useConnection } from "../app/connection.ts";
import type { People } from "./people-source.ts";

export interface PeopleResult extends People {
  /** Ask again, such as for someone who has just joined. */
  reload(): void;
}

/**
 * The organization's people: `people` by name, and `byId`. Loaded once for the whole app. A record
 * points at one with `userRef(person)`. To choose one, there is `<UserPicker>` of `flamingo/combobox`.
 */
export function usePeople(): PeopleResult {
  const { people } = useConnection("usePeople()");
  const state = useSyncExternalStore(people.subscribe, people.get);
  return { ...state, reload: () => void people.reload() };
}

const NEVER = () => () => {};

/** The name of someone of whom only the ID is known. The people are not asked for as long as `id` is null. */
export function useNameOf(id: string | null): string | null {
  const { people } = useConnection("<User>");
  const state = useSyncExternalStore(id === null ? NEVER : people.subscribe, people.get);
  return id === null ? null : (state.byId.get(id)?.name ?? null);
}
