import { toFlamingoError, type FlamingoClient, type FlamingoError, type Person } from "@flamingo/client";
import type { ExternalStore } from "../app/connection.ts";

export interface People {
  /** Everyone in the organization who has signed in to Flamingo, by name. Empty until it has loaded. */
  people: readonly Person[];
  byId: ReadonlyMap<string, Person>;
  loading: boolean;
  /** Why they cannot be listed. Guests may not. */
  error: FlamingoError | null;
}

const LOADING: People = { people: [], byId: new Map(), loading: true, error: null };

/** The organization's people, asked for by the first component that needs them, and shared by all. */
export class PeopleSource implements ExternalStore<People> {
  readonly #db: FlamingoClient;
  readonly #listeners = new Set<() => void>();
  #state = LOADING;
  #asked = false;

  constructor(db: FlamingoClient) {
    this.#db = db;
  }

  get = () => this.#state;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    if (!this.#asked) void this.reload();
    return () => void this.#listeners.delete(listener);
  };

  /** Ask again. Those who are known stay meanwhile. */
  reload = async (): Promise<void> => {
    this.#asked = true;
    if (!this.#state.loading) this.#show({ ...this.#state, loading: true });
    try {
      const people = await this.#db.people();
      this.#show({ people, byId: new Map(people.map((person) => [person.id, person])), loading: false, error: null });
    } catch (cause) {
      this.#show({ ...this.#state, loading: false, error: toFlamingoError(cause) });
    }
  };

  #show(state: People): void {
    this.#state = state;
    for (const listener of [...this.#listeners]) listener();
  }
}
