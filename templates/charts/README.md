# Charts

Two pages of numbers: sales that people import from a CSV file, and this week's earthquakes from a public feed.

```sh
npx @semistrict/flamingo init my-charts --template charts
cd my-charts
npx @semistrict/flamingo dev --seed               # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```

## Sales

The numbers are **made up**: twelve months from `seed.jsonc`, in the `sales` collection. The charts and the table follow its records, so a change by anyone shows on every open page.

- **Import CSV** reads a file such as `sales.csv` on the page and shows its rows, with what is wrong in them, before it stores any. A month's record has the month as its ID, so importing a corrected file changes the numbers and adds nothing twice.
- `flamingo.rules` lets the members of the organization do this, and refuses anything that is not a month with two amounts.
- From a terminal: `npx @semistrict/flamingo records import sales.csv --collection sales --id-column month --mode upsert`.

## Earthquakes

The page asks the [feed of the U.S. Geological Survey](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php) when someone opens it, and again with **Reload from USGS**: changes to an outside feed do not appear by themselves, as those to the sales do. `flamingo.jsonc` allows that one address, for reading, and it needs no key. For an outside API that people sign in to, see the `workspace-calendar` template.

## Files

Each file in `pages/` is a page, at the address its name says.

| | |
| --- | --- |
| `pages/__root.tsx` | The tabs around every page |
| `pages/index.tsx` | The sales, at `/`: `Chart`, `Sparkline` and `DataTable` |
| `pages/earthquakes.tsx` | The earthquakes, at `/earthquakes`: the feed as numbers, a chart and a table |
| `pages/earthquakes.$id.tsx` | One of them, at an address of its own such as `/earthquakes/us7000abcd`, inside the page before |
| `components/sales-import.tsx` | A CSV file, read with `parseCsv` and checked before it is stored |
| `components/globe.tsx` | The globe, in `flamingo/3d`. It loads only with the earthquakes |
| `lib/` | What both have of data: the feed, the sales, and the land on the globe |
