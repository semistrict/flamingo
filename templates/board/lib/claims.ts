import { useEffect, useState } from "react";
import type { ActingBoard } from "@/components/board";

const RENEW_EVERY = 5 * 60_000;

/**
 * The tasks you hold in this page, as `profile`. Each is known by the token that proves it, and renewed
 * while the page is open so its lease does not run out. Once you leave, it does, and the task is free.
 */
export function useClaims(board: ActingBoard, profile = "") {
  /** Tokens by who holds a task and its ID: "reviewer m0k2…". */
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const nameOf = (id: string) => `${profile} ${id}`;

  useEffect(() => {
    const timer = setInterval(() => {
      for (const [name, token] of Object.entries(tokens)) {
        const [holder, id] = name.split(" ") as [string, string];
        // One that cannot be renewed is finished, or someone else's: the task says so.
        if (holder === profile) board.task(id).resume(token).catch(() => {});
      }
    }, RENEW_EVERY);
    return () => clearInterval(timer);
  }, [board, profile, tokens]);

  return {
    has: (id: string) => nameOf(id) in tokens,
    /** The claim, to complete, block, fail or release. */
    get: (id: string) => board.task(id).resume(tokens[nameOf(id)]!),
    async take(id: string) {
      const token = await board.task(id).claim().token;
      setTokens((held) => ({ ...held, [nameOf(id)]: token }));
    },
  };
}
