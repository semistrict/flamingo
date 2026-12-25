import { createContext, use } from "react";
import type { FlamingoClient, FlamingoSite, SiteLocation } from "@flamingo/client";
import { authorError } from "../author-error.ts";
import { PeopleSource } from "../people/people-source.ts";
import { EnvSource } from "./env-source.ts";
import { retryable, type Retryable } from "./retryable.ts";

/** Something React follows with `useSyncExternalStore`. */
export interface ExternalStore<T> {
  subscribe(listener: () => void): () => void;
  get(): T;
}

/** What `mount()` connects once, and every hook reads. */
export interface SiteConnection {
  readonly client: { readonly db: FlamingoClient; readonly site: FlamingoSite };
  readonly location: ExternalStore<SiteLocation>;
  readonly env: EnvSource;
  readonly people: PeopleSource;
}

type SiteClient = SiteConnection["client"];

export interface Connecting extends Retryable<SiteConnection> {
  /** Replace what is broken in it. */
  mend(): void;
}

/** A connection to the site, made with `connect` when first asked for. Trying again also covers its `env`. */
export function connecting(connect: () => Promise<SiteClient>): Connecting {
  let env: EnvSource | null = null;
  const connection = retryable(async () => {
    const { db, site } = await connect();
    env = new EnvSource(() => db.env());
    return { client: { db, site }, location: locationOf(site), env, people: new PeopleSource(db) };
  });
  return {
    get: connection.get,
    retry() {
      connection.retry();
      env?.retry();
    },
    mend: () => void env?.check(),
  };
}

/** `site.location` is a new object every time it is read, and a store's value must not be. */
function locationOf(site: FlamingoSite): ExternalStore<SiteLocation> {
  let location = site.location;
  const listeners = new Set<() => void>();
  site.onNavigate((next) => {
    location = next;
    for (const listener of [...listeners]) listener();
  });
  return {
    get: () => location,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const ConnectionContext = createContext<SiteConnection | null>(null);

/** The connection, for `hook`, which cannot work without it. */
export function useConnection(hook: string): SiteConnection {
  const connection = use(ConnectionContext);
  if (!connection) {
    throw authorError(`${hook} works only in components of the app that mount() renders. Is flamingo/react loaded twice, or the component rendered with a createRoot() of its own?`);
  }
  return connection;
}
