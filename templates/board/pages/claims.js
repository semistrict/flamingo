const RENEW_EVERY = 5 * 60_000;

/**
 * The tasks you hold in this page. Each is a Claim object of env.BOARD's, kept while the page is
 * open and renewed so its lease does not run out; once you leave, it does, and the task is free.
 */
export function holdClaims(board) {
  const held = new Map();
  const timer = setInterval(() => {
    // One that cannot be renewed is finished, or someone else's.
    for (const [id, claim] of held) claim.renew().catch(() => held.delete(id));
  }, RENEW_EVERY);
  return {
    get: (id) => held.get(id),
    take: async (id) => {
      const claim = await board.task(id).claim();
      held.set(id, claim);
    },
    stop: () => clearInterval(timer),
  };
}
