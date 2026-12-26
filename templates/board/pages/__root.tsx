// What is around every view. The board reads with live queries (Security Rules let every member read it,
// and each their own inbox) and writes only through env.BOARD, the same objects agents use.
import { useShortcuts } from "flamingo/react";
import { createRootRoute, Outlet } from "flamingo/router";
import { BoardProvider, useBoard } from "@/components/board";
import { Jump } from "@/components/jump";
import { Sidebar } from "@/components/sidebar";
import { Thread } from "@/components/thread";
import { searchOptions, useAddress } from "@/lib/address";

export const Route = createRootRoute({ component: Board, ...searchOptions });

function Board() {
  return (
    <BoardProvider>
      <title>Board</title>
      <Panes />
    </BoardProvider>
  );
}

/** The sidebar, the view, and the open thread. Where they do not fit, the thread takes the view's place. */
function Panes() {
  const { panel, setPanel } = useBoard();
  const [{ thread }, change] = useAddress();
  useShortcuts({
    "mod+k": () => setPanel(panel === "jump" ? null : "jump"),
    Escape: thread !== undefined && (() => change({ thread: undefined })),
  });
  return (
    <div
      className="group grid h-dvh grid-cols-[minmax(0,1fr)] md:grid-cols-[240px_minmax(0,1fr)] lg:data-thread:grid-cols-[240px_minmax(0,1fr)_minmax(320px,32%)]"
      data-thread={thread}
    >
      <Sidebar />
      <Outlet />
      {thread && <Thread key={thread} id={thread} />}
      {panel === "jump" && <Jump />}
    </div>
  );
}
