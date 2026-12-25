/** A diagram, with what it shows written below. */
export function Figure({ caption, note, children }) {
  return (
    <figure className="fl-card">
      {children}
      <figcaption>
        <span>{caption}</span>
        <span>{note}</span>
      </figcaption>
    </figure>
  );
}
