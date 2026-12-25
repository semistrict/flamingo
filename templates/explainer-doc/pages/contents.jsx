import { useEffect, useState } from "react";

/** The table of contents: a link to every section of the document on this page. */
export function Contents() {
  const [sections, setSections] = useState([]);
  useEffect(() => setSections([...document.querySelectorAll("article h2")].map(({ id, textContent }) => ({ id, title: textContent }))), []);
  return (
    <nav aria-label="Table of contents">
      <p className="toc-title">On this page</p>
      <ol>
        {sections.map(({ id, title }) => (
          <li key={id}>
            <a href={`#${id}`}>{title}</a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
