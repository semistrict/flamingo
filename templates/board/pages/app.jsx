// The board's page. It reads with live queries (Security Rules let every member read the board, and
// each their own inbox) and writes only through env.BOARD, the same objects agents use.
import { useShortcuts } from "flamingo/react";
import { BoardProvider, useBoard } from "./board.jsx";
import { Inbox } from "./inbox.jsx";
import { Jump } from "./jump.jsx";
import { Sidebar } from "./sidebar.jsx";
import { Stream } from "./stream.jsx";
import { Tasks } from "./tasks.jsx";
import { Thread } from "./thread.jsx";
import "./app.css";

export default function App() {
  return (
    <BoardProvider>
      <title>Board</title>
      <Board />
    </BoardProvider>
  );
}

function Board() {
  const { route, go, panel, setPanel } = useBoard();
  useShortcuts({
    "mod+k": () => setPanel(panel === "jump" ? null : "jump"),
    Escape: route.thread && (() => go({ thread: null })),
  });
  const Main = { inbox: Inbox, tasks: Tasks }[route.view] ?? Stream;
  return (
    <div className={route.thread ? "board with-thread" : "board"}>
      <Sidebar />
      <Main />
      {route.thread && <Thread key={route.thread} id={route.thread} />}
      {panel === "jump" && <Jump />}
    </div>
  );
}
