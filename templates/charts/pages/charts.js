const day = 86_400_000;
const date = (time, options) => new Date(time).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export function salesChart(rows) {
  if (rows.length > 12) throw new Error("This chart takes up to 12 monthly sales records.");
  const seen = new Set();
  const buckets = rows.map(({ month, online, retail }) => {
    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || seen.has(month) ||
      ![online, retail].every((v) => Number.isFinite(v) && v >= 0)) {
      throw new Error("Use one row per month (YYYY-MM) with nonnegative online and retail amounts.");
    }
    seen.add(month);
    return {
      key: month,
      label: date(month, { month: "short" }),
      name: date(month, { month: "long", year: "numeric" }),
      values: [online, retail],
    };
  }).sort((a, b) => a.key.localeCompare(b.key));
  return {
    buckets, series: ["Online", "Retail"], colors: [1, 2],
    format: (value) => dollars.format(value),
    source: "Sample sales in USD · sales collection · " + rows.length + " monthly records",
  };
}

export function quakeChart(feed) {
  const end = feed?.metadata?.generated;
  if (!Number.isFinite(end) || !Array.isArray(feed.features)) throw new Error("Unexpected USGS response.");
  const start = end - 7 * day;
  const firstDay = Math.floor(start / day);
  const buckets = Array.from({ length: 8 }, (_, i) => {
    const time = (firstDay + i) * day;
    const label = date(time, { month: "short", day: "numeric" });
    return { key: time, label, name: label + " UTC", values: [0, 0, 0] };
  });
  for (const feature of feed.features) {
    const { mag, time, type } = feature.properties ?? {};
    if (type !== "earthquake" || !Number.isFinite(mag) || mag < 2.5 ||
        !Number.isFinite(time) || time < start || time > end) continue;
    buckets[Math.floor(time / day) - firstDay].values[mag < 4 ? 0 : mag < 5 ? 1 : 2]++;
  }
  const stamp = new Date(end).toISOString().slice(0, 16).replace("T", " ");
  return {
    buckets, series: ["2.5 to <4", "4 to <5", "5+"], colors: [6, 3, 1],
    format: (value) => value.toLocaleString("en-US"),
    source: "USGS · Seven days ending " + stamp + " UTC · First and last dates are partial.",
  };
}

export const byId = (id) => document.getElementById(id);
const sum = (values) => values.reduce((a, b) => a + b, 0);

function element(tag, text, series) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (series) node.style.setProperty("--series", "var(--chart-" + series + ")");
  return node;
}

export function draw(chart, selection) {
  const { series, buckets, colors, format } = chart;
  const enabled = (i) => !selection.hidden.has(i);
  const totals = buckets.map((bucket) => sum(bucket.values.filter((_, i) => enabled(i))));
  const step = Math.max(1, Math.max(...totals) / 4);
  const base = 10 ** Math.floor(Math.log10(step));
  const tick = Math.ceil(step / base) * base;
  byId("total").textContent = format(sum(totals));
  byId("source").textContent = chart.source;
  byId("axis").replaceChildren(...Array.from({ length: 5 }, (_, i) => {
    const value = i * tick;
    return element("span", value >= 1000 ? value / 1000 + "k" : value);
  }));

  const legend = series.map((name, i) => {
    const button = element("button", name, colors[i]);
    button.className = "item";
    button.setAttribute("aria-pressed", enabled(i));
    button.disabled = enabled(i) && selection.hidden.size === series.length - 1;
    button.onclick = () => {
      if (!enabled(i)) selection.hidden.delete(i);
      else selection.hidden.add(i);
      draw(chart, selection);
      byId("legend").children[i].focus({ preventScroll: true });
    };
    return button;
  });
  byId("legend").replaceChildren(...legend);

  function select(index) {
    const bucket = buckets[index];
    selection.key = bucket.key;
    for (const [i, bar] of bars.entries()) bar.setAttribute("aria-pressed", i === index);
    const detail = byId("detail");
    detail.replaceChildren(element("b", bucket.name + " · " + format(totals[index])));
    series.forEach((name, i) => {
      if (!enabled(i)) return;
      const item = element("span", name + " · " + format(bucket.values[i]), colors[i]);
      item.className = "item";
      detail.append(item);
    });
  }

  const bars = buckets.map((bucket, i) => {
    const bar = element("button", "");
    bar.className = "bar";
    bar.setAttribute("aria-label", bucket.name + ", " + format(totals[i]));
    bar.append(element("small", bucket.label));
    bucket.values.forEach((value, j) => {
      if (!value || !enabled(j)) return;
      const part = element("span", "", colors[j]);
      part.style.height = value / (4 * tick) * 100 + "%";
      bar.append(part);
    });
    bar.onclick = bar.onfocus = bar.onpointerenter = () => select(i);
    return bar;
  });
  byId("bars").replaceChildren(...bars);
  const selected = buckets.findIndex((bucket) => bucket.key === selection.key);
  select(selected < 0 ? totals.indexOf(Math.max(...totals)) : selected);
}
