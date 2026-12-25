import { Contents } from "./contents.jsx";
import Document from "./document.mdx";
import { DocumentHeader, SyncStatus } from "./header.jsx";
import "./app.css";

export default function App() {
  return (
    <div className="layout">
      <title>RFC-014: Reactive LiveQuery & Multiplexed Sync</title>
      <aside>
        <Contents />
        <SyncStatus />
      </aside>
      <article>
        <DocumentHeader />
        <Document />
      </article>
    </div>
  );
}
