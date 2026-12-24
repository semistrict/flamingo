/**
 * What a verified identity says about a member, as far as provisioning writes it down (roles, name,
 * ...). `null`: this identity does not say. An access token, for one, may carry no name.
 */
export type IdentityFacts = Record<string, string | number | boolean | string[] | null>;

/** Whether `known` already holds everything `stated` says. */
export function holdsFacts(known: IdentityFacts | null | undefined, stated: IdentityFacts): boolean {
  if (!known) return false;
  return Object.entries(stated).every(
    ([name, value]) => value === null || JSON.stringify(known[name]) === JSON.stringify(value),
  );
}

/** `known` with what `stated` says; what it does not say stays as it was. */
export function mergeFacts(known: IdentityFacts | null | undefined, stated: IdentityFacts): IdentityFacts {
  return { ...known, ...Object.fromEntries(Object.entries(stated).filter(([, value]) => value !== null)) };
}
