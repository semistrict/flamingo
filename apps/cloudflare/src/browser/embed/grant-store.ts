/**
 * The grants this browser holds, by embedding origin and organization: every panel one app shows
 * from one organization shares one. Kept in the frame's own storage, which the app cannot read;
 * where a browser gives frames none, a grant lasts as long as its panel.
 */
export interface StoredGrant {
  grant: string;
  expiresAt: number;
}

const PREFIX = "flamingo:embed-grant";

export class GrantStore {
  readonly #origin: string;
  readonly #memory = new Map<string, StoredGrant>();

  constructor(origin: string) {
    this.#origin = origin;
  }

  /** `organization`: its id, or the slug its short addresses use. */
  get(organization: string): StoredGrant | null {
    const key = this.#key(organization);
    const stored = this.#read(key) ?? this.#memory.get(key) ?? null;
    return stored && stored.expiresAt > Date.now() ? stored : null;
  }

  put(organization: string, grant: StoredGrant): void {
    const key = this.#key(organization);
    this.#memory.set(key, grant);
    try {
      localStorage.setItem(key, JSON.stringify(grant));
    } catch {
      // No storage here: kept in memory only.
    }
  }

  /** Forget `grant`, wherever it is: Flamingo no longer accepts it. */
  drop(grant: string): void {
    for (const [key, stored] of this.#memory) if (stored.grant === grant) this.#memory.delete(key);
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(`${PREFIX}:`) && this.#read(key)?.grant === grant) localStorage.removeItem(key);
      }
    } catch {
      // No storage here.
    }
  }

  /** Another panel of this browser signed in (or out). */
  onChange(listener: () => void): void {
    addEventListener("storage", (event) => {
      if (event.key?.startsWith(`${PREFIX}:${this.#origin}:`)) listener();
    });
  }

  #key(organization: string): string {
    return `${PREFIX}:${this.#origin}:${organization}`;
  }

  #read(key: string): StoredGrant | null {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null") as StoredGrant | null;
      return typeof value?.grant === "string" && typeof value.expiresAt === "number" ? value : null;
    } catch {
      return null;
    }
  }
}
