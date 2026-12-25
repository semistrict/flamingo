import { createSiteClient } from "/__flamingo/client.js";
import { byId, draw, salesChart, quakeChart } from "./charts.js";

const sales = { hidden: new Set(), message: "Loading sales…" };
const quakes = { hidden: new Set(), message: "Loading earthquakes…" };
let active = sales;
let site;

function render() {
  const showSales = active === sales;
  byId("sales").setAttribute("aria-pressed", showSales);
  byId("quakes").setAttribute("aria-pressed", !showSales);
  byId("title").textContent = showSales ? "Monthly sales" : "Earthquakes worldwide · magnitude 2.5+";
  byId("refresh").hidden = showSales;
  byId("message").textContent = active.message;
  byId("plot").hidden = !active.chart;
  byId("total").textContent = "";
  if (active.chart) draw(active.chart, active);
}

async function refresh() {
  byId("refresh").disabled = true;
  quakes.message = "Loading earthquakes…";
  render();
  try {
    const response = await site.fetch("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson");
    if (!response.ok) throw new Error("USGS returned HTTP " + response.status);
    quakes.chart = quakeChart(await response.json());
    quakes.message = "";
  } catch (error) {
    quakes.message = "Could not load the USGS feed. " + error.message;
  } finally {
    byId("refresh").disabled = false;
    if (active === quakes) render();
  }
}

function watchSales(db) {
  const rows = new Map();
  function update() {
    sales.chart = null;
    try {
      sales.message = rows.size ? "" : "Import sales.csv into the sales collection to see the chart.";
      if (rows.size) sales.chart = salesChart([...rows.values()]);
    } catch (error) {
      sales.message = error.message;
    }
    if (active === sales) render();
  }
  const set = (record) => { rows.set(record.id, record.data); update(); };
  const drop = (record) => { rows.delete(record.id); update(); };
  // An extra row lets us detect overflow instead of displaying a partial total.
  db.collection("sales").subscribe({ includeInitial: true, limit: 13 }, {
    onSnapshot(records) {
      rows.clear();
      for (const record of records) rows.set(record.id, record.data);
      update();
    },
    onCreate: set, onEnter: set, onUpdate: set, onDelete: drop, onLeave: drop,
    onError(error) {
      sales.message = "Cannot follow sales. " + error.message;
      if (active === sales) render();
    },
  });
}

render();
try {
  const client = await createSiteClient();
  site = client.site;
  byId("sales").onclick = () => { active = sales; render(); };
  byId("quakes").onclick = () => {
    active = quakes;
    if (!quakes.chart && !byId("refresh").disabled) refresh();
    else render();
  };
  byId("refresh").onclick = refresh;
  watchSales(client.db);
} catch (error) {
  byId("message").textContent = error.message;
}
