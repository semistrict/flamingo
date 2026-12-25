import { Fragment, useEffect, useMemo, type ReactNode } from "react";
import { Virtualizer } from "@pierre/diffs";
import { VirtualizerContext, WorkerPoolContextProvider } from "@pierre/diffs/react";
import CodeWorker from "@pierre/diffs/worker/worker.js?worker";
import { CODE_THEME } from "./code-options.ts";

/** Longer code draws only the lines near the screen. Shorter code is all there, for the browser's own search. */
const MAX_LINES_DRAWN = 2_000;

/** Colored on the page as it is drawn; longer code first shows plain, while a worker colors it. */
const MAX_CHARACTERS_ON_PAGE = 20_000;

const WORKER_POOL = {
  workerFactory: () => new CodeWorker(),
  poolSize: 2,
  mainThreadMaxCharacters: MAX_CHARACTERS_ON_PAGE,
};
const HIGHLIGHTER = { theme: CODE_THEME };

/** What files and diffs that scroll with the page are drawn in; `lines` is how many they have together. */
export function CodeSurface({ lines, children }: { lines: number; children: ReactNode }) {
  const isLong = lines > MAX_LINES_DRAWN;
  const virtualizer = useMemo(() => (isLong ? new Virtualizer() : undefined), [isLong]);
  useEffect(() => {
    virtualizer?.setup(document);
    return () => virtualizer?.cleanUp();
  }, [virtualizer]);

  return (
    <WorkerPoolContextProvider poolOptions={WORKER_POOL} highlighterOptions={HIGHLIGHTER}>
      <VirtualizerContext value={virtualizer}>
        {/* Files and diffs take their virtualizer when they mount. */}
        <Fragment key={String(isLong)}>{children}</Fragment>
      </VirtualizerContext>
    </WorkerPoolContextProvider>
  );
}
