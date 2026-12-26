import { useEffect, useState } from "react";

interface Section {
  id: string;
  title: string;
}

/** The table of contents: a link to every section of the document on this page. */
export function Contents() {
  const [sections, setSections] = useState<Section[]>([]);
  useEffect(() => setSections([...document.querySelectorAll("article h2")].map(({ id, textContent }) => ({ id, title: textContent ?? "" }))), []);
  return (
    <nav aria-label="Table of contents">
      <p className="mb-2.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">On this page</p>
      <ol className="mb-5 grid list-inside list-decimal gap-1.5 p-0 text-muted-foreground">
        {sections.map(({ id, title }) => (
          <li key={id}>
            <a href={`#${id}`} className="text-muted-foreground no-underline transition-colors hover:text-foreground">
              {title}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
