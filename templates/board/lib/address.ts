import { retainSearchParams, useNavigate, useSearch } from "flamingo/router";

/** What the address of every view may carry. */
export interface Search {
  /** The thread open beside the view, by its ID. */
  thread?: string;
  /** The words to find. */
  find?: string;
  /** The profile you act as. */
  as?: string;
}

const text = (value: unknown) => (value ? String(value) : undefined);

/** A link to another view keeps the thread and the profile, and drops the words. */
export const searchOptions = {
  validateSearch: ({ thread, find, as }: Record<string, unknown>): Search => ({ thread: text(thread), find: text(find), as: text(as) }),
  search: { middlewares: [retainSearchParams<Search>(["thread", "as"])] },
};

/** What the address carries, and `change({ thread: id })` to change that in the view it shows: `const [{ thread }, change] = useAddress()`. */
export function useAddress() {
  const navigate = useNavigate();
  const change = (changes: Search, { replace = false } = {}) => navigate({ to: ".", search: (now: Search) => ({ ...now, ...changes }), replace });
  return [useSearch({ strict: false }) as Search, change] as const;
}
