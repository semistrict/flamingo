let running = 0;
let before: string | undefined;

/**
 * Runs `task` with `NODE_ENV` as `production`. Vite and React's plugin go by it whatever they are
 * asked for, so in a shell that sets another one they would make what no page can load.
 */
export async function inProduction<T>(task: () => Promise<T>): Promise<T> {
  // Builds may overlap: the last one to end puts back what was there before the first.
  if (running++ === 0) before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    return await task();
  } finally {
    if (--running === 0) {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  }
}
