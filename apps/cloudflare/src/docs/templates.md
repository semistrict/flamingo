# Project Templates, Cloning & Reuse

## Start From a Template

`flamingo init` makes a project from a template: a starter, or a whole app to change into your own.

```sh
npx @semistrict/flamingo init --list-templates
npx @semistrict/flamingo init my-doc --template explainer-doc
cd my-doc
npx @semistrict/flamingo dev --seed
```

- `app` (the default): a live list that signed-in members add to.
- `page`: one page that stores nothing, whose rules let nobody write anything.
- `data` (also `--no-site`): collections and rules with no page.
- The whole apps: `agent-board`, `aws-ops`, `board`, `charts`, `cloudflare-ops`, `explainer-doc`, `github-desk`, `github-repo-pulse`, `issue-tracker`, `polls` and `workspace-calendar`. Each has a README.

The templates come with the CLI, so this works offline.

## Create a Site From a Template

To have the app running first and look at its code later, create the site from any of the whole apps:

```sh
npx @semistrict/flamingo site create "Team polls" --template polls
npx @semistrict/flamingo clone site_your_site ./team-polls   # when you want to change it
```

In the Console, choose it under **Start from** in the New site dialog; agents call `site_manage({ action: "create", template: "polls" })`. The site comes with the template's code, configuration and sample records. It is yours: later versions of the template leave it alone.

## Clone and Reuse a Site

Because every Flamingo Site is backed by a standard Git repository containing `flamingo.jsonc`, `flamingo.rules`, `site/`, `apis/*.jsonc`, `bindings/*.ts`, and optional `seed.jsonc`, reusing or duplicating a site is just Git.

## Clone an Existing Site to Iterate Locally

Clone any site you have access to in your organization:

```sh
npx @semistrict/flamingo clone site_your_site ./my-app
cd my-app
npx @semistrict/flamingo dev
```

`flamingo clone` checks out the site's built-in Git Smart HTTP repository, configures the Flamingo Git credential helper, and writes `.flamingo.json` (git-excluded automatically) so `flamingo dev` and `flamingo deploy` work immediately.

## Templates in Your Organization

Every organization has a **Templates** folder with a site for each whole app (`board`, `issue-tracker`, `polls`, `charts`, and more), ready to open. Flamingo keeps them up to date: when a new version of Flamingo changes a template, its site gets the change.

- **Make one yours:** push a change to its code and Flamingo stops updating it. Records you add or edit are never touched, by updates either.
- **Not interested?** Delete the site. It does not come back.

## Deploy a Fresh Copy From Any Site Repository

To spin up a staging copy or fork an internal tool for another team:

```sh
# 1. Clone a source repo (either a Flamingo site or any Git repository with flamingo.jsonc)
npx @semistrict/flamingo clone site_source ./my-copy
cd my-copy

# 2. Create a brand-new site from this repo (and optionally seed initial records from seed.jsonc)
npx @semistrict/flamingo deploy --create --name "billing-staging" --seed
```

What gets copied when you deploy a new site from Git:

- `flamingo.rules` (Security Rules) and `flamingo.jsonc` (`indexes`, `indexedFields`, `fullTextFields`, `vectorFields`, `schedules`, `triggers`)
- Static site code (`site/` and `site.build` output)
- Outside API manifests (`apis/*.jsonc`, with secrets kept out of Git — enter them on the new site via `npx @semistrict/flamingo apis request-secret` or approve shared org connections)
- Stored bindings (`bindings/*.ts`)
- Initial records from `seed.jsonc` when `--seed` is passed

Runtime data, site roles, agent sessions, checkpoints, `$secret` values, and `$identity` stamps stay isolated per site. To copy runtime data between sites, export and import records explicitly:

```sh
npx @semistrict/flamingo records export snapshot.ndjson --site site_source
npx @semistrict/flamingo records import snapshot.ndjson --site site_target --checkpoint
```
