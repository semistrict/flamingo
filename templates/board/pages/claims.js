import { useEffect, useState } from "react";

const RENEW_EVERY = 5 * 60_000;

/**
 * The tasks you hold in this page, as `profile`. Each is known by the token that proves it, and renewed
 * while the page is open so its lease does not run out. Once you leave, it does, and the task is free.
 */
export function useClaims(board, profile) {
  const [tokens, setTokens] = useState({});
  const nameOf = (id) => `${profile ?? ""} ${id}`;

  useEffect(() => {
    const timer = setInterval(() => {
      for (const [name, token] of Object.entries(tokens)) {
        const [holder, id] = name.split(" ");
        // One that cannot be renewed is finished, or someone else's: the task says so.
        if (holder === (profile ?? "")) board.task(id).resume(token).catch(() => {});
      }
    }, RENEW_EVERY);
    return () => clearInterval(timer);
  }, [board, profile, tokens]);

  return {
    has: (id) => nameOf(id) in tokens,
    /** The claim, to complete, block, fail or release. */
    get: (id) => board.task(id).resume(tokens[nameOf(id)]),
    async take(id) {
      const token = await board.task(id).claim().token;
      setTokens((held) => ({ ...held, [nameOf(id)]: token }));
    },
  };
}
