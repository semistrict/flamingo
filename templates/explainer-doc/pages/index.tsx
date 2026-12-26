import { createFileRoute } from "flamingo/router";
import { Contents } from "@/components/contents";
import { DocumentHeader, SyncStatus } from "@/components/header";
import Document from "@/document.mdx";

export const Route = createFileRoute("/")({ component: Explainer });

function Explainer() {
  return (
    <div className="mx-auto grid max-w-270 gap-5 px-4 pt-5 pb-18 leading-relaxed lg:grid-cols-[220px_minmax(0,780px)] lg:gap-10 lg:px-6 lg:pt-9 lg:pb-24">
      <title>RFC-014: Reactive LiveQuery & Multiplexed Sync</title>
      <aside className="self-start border-b pb-4 text-[13px] lg:sticky lg:top-7 lg:border-b-0 lg:pb-0">
        <Contents />
        <SyncStatus />
      </aside>
      {/* The text itself is as Flamingo shows a document. Its sections are numbered, as in the table of contents. */}
      <article className="min-w-0 [counter-reset:section] [&_h2]:border-t [&_h2]:pt-4 [&_h2]:[counter-increment:section] [&_h2]:before:content-[counter(section)_'._']">
        <DocumentHeader />
        <Document />
      </article>
    </div>
  );
}
