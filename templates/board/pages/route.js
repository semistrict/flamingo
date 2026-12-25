import { useLocation, useSite } from "flamingo/react";

/** What the address says: /?channel=dev&thread=m0…&as=reviewer, or /?view=inbox. */
const IN_ADDRESS = ["view", "channel", "thread", "find", "as"];
const routeOf = ({ params }) => Object.fromEntries(IN_ADDRESS.map((key) => [key, params.get(key)]));

/** Where you are, `hrefTo(changes)` for a link from here, and `go(changes)` to go there: `go({ thread: null })`. */
export function useRoute() {
  const { site } = useSite();
  const hrefTo = (changes) => {
    const next = { ...routeOf(site.location), ...changes };
    const params = new URLSearchParams(IN_ADDRESS.flatMap((key) => (next[key] ? [[key, next[key]]] : [])));
    return params.size ? `/?${params}` : "/";
  };
  return { route: routeOf(useLocation()), hrefTo, go: (changes, options) => site.navigate(hrefTo(changes), options) };
}
