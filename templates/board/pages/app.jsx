// The board's page. It reads with live queries (Security Rules let every member read the board, and
// each their own inbox) and writes only through env.BOARD, the same objects agents use.
import { useShortcuts } from "flamingo/react";
import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "flamingo/router";
import { searchOptions, useAddress } from "./address.js";
import { BoardProvider, useBoard } from "./board.jsx";
import { Inbox } from "./inbox.jsx";
import { Jump } from "./jump.jsx";
import { Sidebar } from "./sidebar.jsx";
import { Stream } from "./stream.jsx";
import { Tasks } from "./tasks.jsx";
import { Thread } from "./thread.jsx";
import "./app.css";

const root = createRootRoute({ component: Board, ...searchOptions });
const views = [
  createRoute({ getParentRoute: () => root, path: "/", component: Stream }),
  createRoute({ getParentRoute: () => root, path: "/channels/$channel", component: Stream }),
  createRoute({ getParentRoute: () => root, path: "/inbox", component: Inbox }),
  createRoute({ getParentRoute: () => root, path: "/tasks", component: Tasks }),
];
const router = createRouter({ routeTree: root.addChildren(views) });

export default function App() {
  return <RouterProvider router={router} />;
}

function Board() {
  return (
    <BoardProvider>
      <title>Board</title>
      <Panes />
    </BoardProvider>
  );
}

function Panes() {
  const { panel, setPanel } = useBoard();
  const [{ thread }, change] = useAddress();
  useShortcuts({
    "mod+k": () => setPanel(panel === "jump" ? null : "jump"),
    Escape: thread && (() => change({ thread: undefined })),
  });
  return (
    <div className={thread ? "board with-thread" : "board"}>
      <Sidebar />
      <Outlet />
      {thread && <Thread key={thread} id={thread} />}
      {panel === "jump" && <Jump />}
    </div>
  );
}
