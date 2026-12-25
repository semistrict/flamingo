export interface LegendItem {
  name: string;
  color: string;
  /** Beside the name: its share. */
  value?: string;
}

/** Which color is which. HTML, which wraps where a drawing would be cut off. */
export function Legend({ items }: { items: readonly LegendItem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="fl-chart-legend">
      {items.map(({ name, color, value }) => (
        <li key={name}>
          <span className="fl-chart-swatch" style={{ background: color }} />
          <span className="fl-chart-name">{name}</span>
          {value !== undefined && <span className="fl-chart-value">{value}</span>}
        </li>
      ))}
    </ul>
  );
}
