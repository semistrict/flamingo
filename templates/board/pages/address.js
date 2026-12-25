import { retainSearchParams, useNavigate, useSearch } from "flamingo/router";

const IN_SEARCH = ["thread", "find", "as"];

/**
 * What the address of every view may carry: the `thread` open beside it, the words to `find`, and the
 * profile you act `as`. A link to another view keeps the thread and the profile, and drops the words.
 */
export const searchOptions = {
  validateSearch: (search) => Object.fromEntries(IN_SEARCH.filter((key) => search[key]).map((key) => [key, String(search[key])])),
  search: { middlewares: [retainSearchParams(["thread", "as"])] },
};

/** What the address carries, and `change({ thread: id })` to change that in the view it shows: `const [{ thread }, change] = useAddress()`. */
export function useAddress() {
  const navigate = useNavigate();
  const change = (changes, options) => navigate({ to: ".", search: (now) => ({ ...now, ...changes }), ...options });
  return [useSearch({ strict: false }), change];
}
