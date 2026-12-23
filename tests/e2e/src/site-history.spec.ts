import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase } from "./support/flamingo.ts";
import { signInToSite, siteUrl } from "./support/site.ts";

test("hosted pages support real browser Back/Forward history, URL state, multi-page links, and URL confinement", async ({
  page,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url);
  const databaseId = await createDatabase(org, "History Demo");

  const homeHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Home · History Demo</title></head>
  <body>
    <h1 id="heading">Home</h1>
    <div id="boot"></div>
    <div id="sync-state"></div>
    <div id="sync-window-name"></div>
    <script>
      // Synchronous during HTML parsing (before any module scripts or postMessage round-trips):
      document.getElementById("sync-state").textContent = JSON.stringify(history.state);
      document.getElementById("sync-window-name").textContent = window.name;
    </script>
    <div id="loc-path"></div>
    <div id="loc-search"></div>
    <div id="loc-hash"></div>
    <div id="loc-href"></div>
    <div id="loc-state"></div>
    <div id="raw-search"></div>
    <div id="hist-state"></div>
    <div id="events"></div>
    <div id="security-results"></div>

    <button id="push-filter" type="button">Push Filter</button>
    <button id="push-item" type="button">Push Item</button>
    <button id="replace-tab" type="button">Replace Tab</button>
    <button id="site-nav" type="button">Site Navigate</button>
    <button id="site-back" type="button">Site Back</button>
    <button id="site-forward" type="button">Site Forward</button>
    <button id="test-security" type="button">Test Security</button>
    <a id="to-about" href="/about">Go to About</a>
    <a id="to-section" href="#section-2">Jump to Section 2</a>
    <div style="height: 1200px"></div>
    <h2 id="section-2">Section 2</h2>

    <script type="module">
      import { createSiteClient } from "/__flamingo/client.js";
      const bootToken = "boot-" + Math.random().toString(36).slice(2);
      document.getElementById("boot").textContent = bootToken;

      const { site } = await createSiteClient();
      const events = [];

      function render() {
        const loc = site.location;
        document.getElementById("loc-path").textContent = loc.path;
        document.getElementById("loc-search").textContent = loc.search;
        document.getElementById("loc-hash").textContent = loc.hash;
        document.getElementById("loc-href").textContent = loc.href;
        document.getElementById("loc-state").textContent = JSON.stringify(loc.state);
        document.getElementById("raw-search").textContent = location.search;
        document.getElementById("hist-state").textContent = JSON.stringify(history.state);
        document.getElementById("events").textContent = events.join(",");
      }

      site.onNavigate((loc) => {
        events.push("nav:" + loc.href);
        render();
      });
      window.addEventListener("popstate", (ev) => {
        events.push("pop:" + JSON.stringify(ev.state));
        render();
      });

      document.getElementById("push-filter").addEventListener("click", () => {
        history.pushState({ step: "filter" }, "", "?filter=open");
        render();
      });
      document.getElementById("push-item").addEventListener("click", () => {
        history.pushState({ step: "item", id: 42 }, "", "/items/42?tab=details#notes");
        render();
      });
      document.getElementById("replace-tab").addEventListener("click", () => {
        history.replaceState({ step: "replaced", id: 42 }, "", "/items/42?tab=activity#notes");
        render();
      });
      document.getElementById("site-nav").addEventListener("click", () => {
        site.navigate("/reports?range=7d#summary", { state: { via: "site" } });
        render();
      });
      document.getElementById("site-back").addEventListener("click", () => site.back());
      document.getElementById("site-forward").addEventListener("click", () => site.forward());

      document.getElementById("test-security").addEventListener("click", () => {
        const results = [];
        const attempt = (fn) => {
          try {
            fn();
            results.push("ALLOWED");
          } catch (err) {
            results.push(err && err.name ? err.name : "ERR");
          }
        };
        attempt(() => history.pushState(null, "", "https://evil.example/phish"));
        attempt(() => history.pushState(null, "", "//evil.example/phish"));
        attempt(() => history.pushState(null, "", new URL(location.href).origin + "/databases/other"));
        attempt(() => site.navigate("https://evil.example/phish"));
        document.getElementById("security-results").textContent = results.join(",");
      });

      render();
      document.body.dataset.ready = "1";
    </script>
  </body>
</html>`;

  const aboutHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>About · History Demo</title></head>
  <body>
    <h1 id="heading">About Page</h1>
    <div id="about-path"></div>
    <a id="to-home" href="/">Back Home</a>
    <script type="module">
      import { createSiteClient } from "/__flamingo/client.js";
      const { site } = await createSiteClient();
      document.getElementById("about-path").textContent = site.location.href;
      document.body.dataset.ready = "1";
    </script>
  </body>
</html>`;

  await org.mcp.call("records_mutate", {
    siteId: databaseId,
    operations: [
      {
        op: "create",
        collection: "flamingo:pages",
        data: { route: "/", title: "Home · History Demo", contentType: "text/html; charset=utf-8", body: homeHtml, spaFallback: true },
      },
      {
        op: "create",
        collection: "flamingo:pages",
        data: { route: "/about", title: "About · History Demo", contentType: "text/html; charset=utf-8", body: aboutHtml },
      },
    ],
  });

  await signInToSite(page, org, databaseId);
  await page.goto(siteUrl(org, databaseId, "/"));

  const frame = page.frameLocator("#flamingo-site");
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  const initialBoot = await frame.locator("#boot").textContent();
  expect(initialBoot).toMatch(/^boot-/);
  await expect(frame.locator("#loc-href")).toHaveText("/");

  // 1. SPA URL state updates top-level URL bar without reloading the iframe.
  await frame.locator("#push-filter").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/?filter=open"));
  await expect(frame.locator("#loc-href")).toHaveText("/?filter=open");
  await expect(frame.locator("#raw-search")).toHaveText("?filter=open");
  await expect(frame.locator("#hist-state")).toHaveText('{"step":"filter"}');
  await expect(frame.locator("#boot")).toHaveText(initialBoot!);

  await frame.locator("#push-item").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/items/42?tab=details#notes"));
  await expect(frame.locator("#loc-path")).toHaveText("/items/42");
  await expect(frame.locator("#loc-search")).toHaveText("?tab=details");
  await expect(frame.locator("#loc-hash")).toHaveText("#notes");
  await expect(frame.locator("#hist-state")).toHaveText('{"step":"item","id":42}');

  await frame.locator("#replace-tab").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/items/42?tab=activity#notes"));
  await expect(frame.locator("#loc-search")).toHaveText("?tab=activity");
  await expect(frame.locator("#hist-state")).toHaveText('{"step":"replaced","id":42}');

  await frame.locator("#site-nav").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/reports?range=7d#summary"));
  await expect(frame.locator("#loc-state")).toHaveText('{"via":"site"}');
  await expect(frame.locator("#boot")).toHaveText(initialBoot!);

  // 2. Real browser Back/Forward AND site.back()/site.forward() restore exact URL & state with ZERO reload!
  await page.goBack();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/items/42?tab=activity#notes"));
  await expect(frame.locator("#loc-href")).toHaveText("/items/42?tab=activity#notes");
  await expect(frame.locator("#raw-search")).toHaveText("?tab=activity");
  await expect(frame.locator("#hist-state")).toHaveText('{"step":"replaced","id":42}');
  await expect(frame.locator("#events")).toContainText('pop:{"step":"replaced","id":42}');
  await expect(frame.locator("#events")).toContainText("nav:/items/42?tab=activity#notes");
  await expect(frame.locator("#boot")).toHaveText(initialBoot!);

  await frame.locator("#site-back").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/?filter=open"));
  await expect(frame.locator("#loc-href")).toHaveText("/?filter=open");
  await expect(frame.locator("#hist-state")).toHaveText('{"step":"filter"}');
  await expect(frame.locator("#boot")).toHaveText(initialBoot!);

  await frame.locator("#site-forward").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/items/42?tab=activity#notes"));
  await expect(frame.locator("#hist-state")).toHaveText('{"step":"replaced","id":42}');
  await expect(frame.locator("#boot")).toHaveText(initialBoot!);

  await page.goForward();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/reports?range=7d#summary"));
  await expect(frame.locator("#loc-state")).toHaveText('{"via":"site"}');
  await expect(frame.locator("#boot")).toHaveText(initialBoot!);

  // 3. Reloading a pushed URL restores exact path, search, hash, and saved history.state SYNCHRONOUSLY during parse (M2)!
  await page.reload();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/reports?range=7d#summary"));
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  await expect(frame.locator("#sync-state")).toHaveText('{"via":"site"}');
  await expect(frame.locator("#sync-window-name")).toHaveText("");
  await expect(frame.locator("#loc-path")).toHaveText("/reports");
  await expect(frame.locator("#loc-search")).toHaveText("?range=7d");
  await expect(frame.locator("#loc-hash")).toHaveText("#summary");
  await expect(frame.locator("#loc-state")).toHaveText('{"via":"site"}');

  // 4. Security confinement: cross-origin and out-of-site URLs throw SecurityError and leave Shell URL untouched.
  const urlBeforeSecurity = page.url();
  await frame.locator("#test-security").click();
  await expect(frame.locator("#security-results")).toHaveText("SecurityError,SecurityError,SecurityError,SecurityError");
  expect(page.url()).toBe(urlBeforeSecurity);

  // 5. Multi-page root-relative links (<a href="/about"> and <a href="/">):
  //    NO external link prompt, and SINGLE-click Back/Forward (zero double-history bug!).
  await frame.locator("#to-about").click();
  await expect(page.locator("flamingo-link-prompt")).toHaveCount(0);
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about"));
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  await expect(frame.locator("#heading")).toHaveText("About Page");
  await expect(frame.locator("#about-path")).toHaveText("/about");

  await frame.locator("#to-home").click();
  await expect(page.locator("flamingo-link-prompt")).toHaveCount(0);
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/"));
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  await expect(frame.locator("#heading")).toHaveText("Home");

  // Single-click Back -> About
  await page.goBack();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about"));
  await expect(frame.locator("#heading")).toHaveText("About Page");

  // Single-click Back -> /reports?range=7d#summary (synchronous history.state preserved across cross-doc Back!)
  await page.goBack();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/reports?range=7d#summary"));
  await expect(frame.locator("#heading")).toHaveText("Home");
  await expect(frame.locator("#sync-state")).toHaveText('{"via":"site"}');
  await expect(frame.locator("#sync-window-name")).toHaveText("");
  await expect(frame.locator("#loc-href")).toHaveText("/reports?range=7d#summary");

  // Single-click Forward -> About
  await page.goForward();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about"));
  await expect(frame.locator("#heading")).toHaveText("About Page");
});

test("mixed SPA + multi-page Back/Forward preserves docId and reloads iframe only on document boundaries (M3)", async ({
  page,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url);
  const databaseId = await createDatabase(org, "DocId Boundary Demo");

  const homeHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Home · DocId Demo</title></head>
  <body>
    <h1 id="heading">Home</h1>
    <div id="boot"></div>
    <div id="sync-state"></div>
    <script>
      document.getElementById("sync-state").textContent = JSON.stringify(history.state);
    </script>
    <div id="loc-href"></div>
    <button id="push-filter" type="button">Filter Open</button>
    <a id="to-about" href="/about">About</a>
    <script type="module">
      import { createSiteClient } from "/__flamingo/client.js";
      document.getElementById("boot").textContent = "home-" + Math.random().toString(36).slice(2);
      const { site } = await createSiteClient();
      const render = () => { document.getElementById("loc-href").textContent = site.location.href; };
      site.onNavigate(render);
      document.getElementById("push-filter").addEventListener("click", () => {
        history.pushState({ doc: "home", filter: "open" }, "", "/?filter=open");
        render();
      });
      render();
      document.body.dataset.ready = "1";
    </script>
  </body>
</html>`;

  const aboutHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>About · DocId Demo</title></head>
  <body>
    <h1 id="heading">About</h1>
    <div id="boot"></div>
    <div id="sync-state"></div>
    <script>
      document.getElementById("sync-state").textContent = JSON.stringify(history.state);
    </script>
    <div id="loc-href"></div>
    <button id="push-team" type="button">Team Tab</button>
    <script type="module">
      import { createSiteClient } from "/__flamingo/client.js";
      document.getElementById("boot").textContent = "about-" + Math.random().toString(36).slice(2);
      const { site } = await createSiteClient();
      const render = () => { document.getElementById("loc-href").textContent = site.location.href; };
      site.onNavigate(render);
      document.getElementById("push-team").addEventListener("click", () => {
        history.pushState({ doc: "about", tab: "team" }, "", "/about?tab=team");
        render();
      });
      render();
      document.body.dataset.ready = "1";
    </script>
  </body>
</html>`;

  await org.mcp.call("records_mutate", {
    siteId: databaseId,
    operations: [
      {
        op: "create",
        collection: "flamingo:pages",
        data: { route: "/", title: "Home · DocId Demo", contentType: "text/html; charset=utf-8", body: homeHtml, spaFallback: true },
      },
      {
        op: "create",
        collection: "flamingo:pages",
        data: { route: "/about", title: "About · DocId Demo", contentType: "text/html; charset=utf-8", body: aboutHtml },
      },
    ],
  });

  await signInToSite(page, org, databaseId);
  await page.goto(siteUrl(org, databaseId, "/"));

  const frame = page.frameLocator("#flamingo-site");
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");

  // Build history: / -> /?filter=open (doc 1) -> /about -> /about?tab=team (doc 2)
  await frame.locator("#push-filter").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/?filter=open"));

  await frame.locator("#to-about").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about"));
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  const aboutBoot1 = await frame.locator("#boot").textContent();

  await frame.locator("#push-team").click();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about?tab=team"));
  await expect(frame.locator("#boot")).toHaveText(aboutBoot1!);

  // Count exact iframe element replacements in the Shell during Back×3 + Forward×3.
  await page.evaluate(() => {
    (window as unknown as { __frameSwaps: number }).__frameSwaps = 0;
    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node instanceof HTMLIFrameElement && node.id === "flamingo-site") {
            (window as unknown as { __frameSwaps: number }).__frameSwaps += 1;
          }
        }
      }
    });
    obs.observe(document.body, { childList: true });
  });

  // Back #1: /about?tab=team -> /about (same doc 2 => 0 swaps!)
  await page.goBack();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about"));
  await expect(frame.locator("#loc-href")).toHaveText("/about");
  await expect(frame.locator("#boot")).toHaveText(aboutBoot1!);
  expect(await page.evaluate(() => (window as unknown as { __frameSwaps: number }).__frameSwaps)).toBe(0);

  // Back #2: /about -> /?filter=open (doc 2 -> doc 1 => 1 swap, synchronous state restored!)
  await page.goBack();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/?filter=open"));
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  await expect(frame.locator("#heading")).toHaveText("Home");
  await expect(frame.locator("#sync-state")).toHaveText('{"doc":"home","filter":"open"}');
  const homeBoot2 = await frame.locator("#boot").textContent();
  expect(await page.evaluate(() => (window as unknown as { __frameSwaps: number }).__frameSwaps)).toBe(1);

  // Back #3: /?filter=open -> / (same doc 1 => STILL 1 swap!)
  await page.goBack();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/"));
  await expect(frame.locator("#loc-href")).toHaveText("/");
  await expect(frame.locator("#boot")).toHaveText(homeBoot2!);
  expect(await page.evaluate(() => (window as unknown as { __frameSwaps: number }).__frameSwaps)).toBe(1);

  // Forward #1: / -> /?filter=open (same doc 1 => STILL 1 swap!)
  await page.goForward();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/?filter=open"));
  await expect(frame.locator("#loc-href")).toHaveText("/?filter=open");
  await expect(frame.locator("#boot")).toHaveText(homeBoot2!);
  expect(await page.evaluate(() => (window as unknown as { __frameSwaps: number }).__frameSwaps)).toBe(1);

  // Forward #2: /?filter=open -> /about (doc 1 -> doc 2 => 2 swaps!)
  await page.goForward();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about"));
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "1");
  await expect(frame.locator("#heading")).toHaveText("About");
  const aboutBoot2 = await frame.locator("#boot").textContent();
  expect(await page.evaluate(() => (window as unknown as { __frameSwaps: number }).__frameSwaps)).toBe(2);

  // Forward #3: /about -> /about?tab=team (same doc 2 => STILL 2 swaps!)
  await page.goForward();
  await expect(page).toHaveURL(siteUrl(org, databaseId, "/about?tab=team"));
  await expect(frame.locator("#loc-href")).toHaveText("/about?tab=team");
  await expect(frame.locator("#boot")).toHaveText(aboutBoot2!);
  expect(await page.evaluate(() => (window as unknown as { __frameSwaps: number }).__frameSwaps)).toBe(2);
});
