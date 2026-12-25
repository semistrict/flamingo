// Stacked bars. A chart is { series: [{ name, color }], buckets: [{ name, label, values }], format, source },
// and its view is what the reader chose: { hidden: [series names], selected: a bucket's name }.
import { Card } from "flamingo/react";

const sum = (values) => values.reduce((a, b) => a + b, 0);

const visibleSum = ({ series }, bucket, hidden) => sum(bucket.values.filter((_, index) => !hidden.includes(series[index].name)));

export const totalOf = (chart, hidden) => sum(chart.buckets.map((bucket) => visibleSum(chart, bucket, hidden)));

export function Chart({ chart, view, onChange }) {
  const { series, format, source } = chart;
  const { hidden } = view;
  const buckets = chart.buckets.map((bucket) => ({ ...bucket, total: visibleSum(chart, bucket, hidden) }));
  const highest = buckets.reduce((a, b) => (b.total > a.total ? b : a));
  const selected = buckets.find((bucket) => bucket.name === view.selected) ?? highest;
  const step = stepFor(highest.total);

  return (
    <Card role="region" aria-label="Breakdown">
      <div className="fl-card-body">
        <Legend series={series} hidden={hidden} onChange={(next) => onChange({ hidden: next })} />
        <div className="chart">
          <div className="axis" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((line) => (
              <span key={line}>{short(line * step)}</span>
            ))}
          </div>
          <div className="bars">
            {buckets.map((bucket) => {
              const select = () => onChange({ selected: bucket.name });
              return (
                <button
                  key={bucket.name}
                  className="bar"
                  aria-label={`${bucket.name}, ${format(bucket.total)}`}
                  aria-pressed={bucket === selected}
                  onClick={select}
                  onFocus={select}
                  onPointerEnter={select}
                >
                  <small>{bucket.label}</small>
                  {series.map(
                    ({ name, color }, index) =>
                      bucket.values[index] > 0 &&
                      !hidden.includes(name) && <span key={name} style={{ background: color, height: `${(bucket.values[index] / (4 * step)) * 100}%` }} />,
                  )}
                </button>
              );
            })}
          </div>
        </div>
        <div id="detail" aria-live="polite">
          <b>
            {selected.name} · {format(selected.total)}
          </b>
          {series.map(
            ({ name, color }, index) =>
              !hidden.includes(name) && (
                <span key={name} className="item" style={{ "--series": color }}>
                  {name} · {format(selected.values[index])}
                </span>
              ),
          )}
        </div>
        <p id="source">{source}</p>
      </div>
    </Card>
  );
}

function Legend({ series, hidden, onChange }) {
  const toggle = (name) => onChange(hidden.includes(name) ? hidden.filter((other) => other !== name) : [...hidden, name]);
  return (
    <div className="legend" role="group" aria-label="Choose series to show">
      {series.map(({ name, color }) => {
        const shown = !hidden.includes(name);
        const last = shown && hidden.length === series.length - 1;
        return (
          <button key={name} className="item" style={{ "--series": color }} aria-pressed={shown} disabled={last} onClick={() => toggle(name)}>
            {name}
          </button>
        );
      })}
    </div>
  );
}

/** The distance between the lines, a round number: four of them reach the highest bar. */
function stepFor(highest) {
  const least = Math.max(1, highest / 4);
  const base = 10 ** Math.floor(Math.log10(least));
  return Math.ceil(least / base) * base;
}

const short = (value) => (value >= 1000 ? `${value / 1000}k` : value);
