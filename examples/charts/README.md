# Chart examples

```sh
npx @semistrict/flamingo init my-charts --template charts
cd my-charts
npx @semistrict/flamingo dev --seed               # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create
npx @semistrict/flamingo records import sales.csv --collection sales --id-column month --dry-run
npx @semistrict/flamingo records import sales.csv --collection sales --id-column month --mode upsert
```

Open the site as an org member. To see the subscription in action, open it before the import. The first tab charts **synthetic monthly sales in USD** from the `sales` collection. Each month has one row. Edit a value and repeat the upsert to update the chart in place. The chart accepts up to twelve rows. You can also use **Records → Import CSV** in the Inspector on an empty collection, with `month` as the key. That path only creates new records.

**USGS earthquakes** calls the [public GeoJSON feed](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php) through `site.fetch` on first open and on refresh. The `auth.type: "none"` declaration needs no connection owner, grant, provider account or API key. Compare the `workspace-calendar` template for an example with a maintained OAuth client and separate viewer consent. The project permits GET on the USGS host with the magnitude 2.5+ weekly feed path prefix. Any authorized site viewer can invoke it. The chart includes earthquakes only, grouped by UTC calendar date and magnitude. A rolling week generally spans eight dates. The first and last are partial.

Toggle series in the legend to change the total. Hover, tap or focus a bar for exact values. Both charts use the org's theme and chart palette.
