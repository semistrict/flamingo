import { Checklist, ChecklistProgress } from "./checklist.jsx";
import { DocumentHeader, SyncStatus } from "./header.jsx";
import { Guarantees, Lifecycle, Overview, Protocol, Topology } from "./prose.jsx";
import { Questions } from "./questions.jsx";
import { SignOffs } from "./sign-offs.jsx";
import "./app.css";

const SECTIONS = [
  { id: "overview", title: "Overview", content: <Overview /> },
  { id: "topology", title: "System Topology", content: <Topology /> },
  { id: "protocol", title: "Sync & Catch-Up Sequence", content: <Protocol /> },
  { id: "lifecycle", title: "LiveQuery State Machine", content: <Lifecycle /> },
  { id: "guarantees", title: "Guarantees & Limits", content: <Guarantees /> },
  { id: "readiness", title: "Rollout Checklist", badge: <ChecklistProgress />, content: <Checklist /> },
  { id: "signoffs", title: "Reviewer Sign-Offs", content: <SignOffs /> },
  { id: "questions", title: "Open Questions", content: <Questions /> },
];

export default function App() {
  return (
    <div className="layout">
      <title>RFC-014: Reactive LiveQuery & Multiplexed Sync</title>
      <aside aria-label="Table of contents">
        <p className="toc-title">On this page</p>
        <ul>
          {SECTIONS.map(({ id, title }, index) => (
            <li key={id}>
              <a href={`#${id}`}>
                {index + 1}. {title}
              </a>
            </li>
          ))}
        </ul>
        <SyncStatus />
      </aside>
      <article>
        <DocumentHeader />
        {SECTIONS.map(({ id, title, badge, content }, index) => (
          <section key={id} id={id}>
            <h2>
              {index + 1}. {title} {badge}
            </h2>
            {content}
          </section>
        ))}
      </article>
    </div>
  );
}
