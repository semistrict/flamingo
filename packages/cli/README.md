# Flamingo CLI

Run the CLI with Node.js 22 or newer. No global install is needed.

```sh
npx @semistrict/flamingo --help
npx @semistrict/flamingo init my-app
cd my-app
npx @semistrict/flamingo dev           # local SQLite emulator + live site from disk
npx @semistrict/flamingo dev preview   # a screenshot of the page, before anything is deployed
npx @semistrict/flamingo login --server https://flamingo.semistrict.com
npx @semistrict/flamingo deploy --create
```

`init` starts you with `pages/index.tsx`, a page in React with live data. React, TypeScript and Tailwind come with
Flamingo: there is nothing to install and no build to set up. Save a file, and `dev` reloads the page.
`npx @semistrict/flamingo init --list-templates` lists what else a project can start from.
`npx @semistrict/flamingo status` says when a newer version of the CLI is out.

## Using npm packages: eject

A site in built-in React can import `react`, `react-dom`, `flamingo/react` and its own files.
When you need an npm package, run this once in the project:

```sh
npx @semistrict/flamingo eject
pnpm install
npx @semistrict/flamingo dev
```

`eject` gives the project a `package.json`, a Vite build and an `index.html` of its own: the same that every
other build makes in a temporary directory.
Your code stays as it is, and `dev` and `deploy` stay the commands.
There is no command to go back, so commit first: `eject` refuses to run with uncommitted changes.
`eject --dry-run` lists the files it would write.

## Signing in

`login` always requires an explicit server base URL (`--server <url>`, positional `<url>`, or `FLAMINGO_URL`) and saves it to your user config so subsequent commands use it automatically.

The CLI discovers commands, flags, and help from the selected Flamingo server on each invocation.
Run `flamingo --help --server https://flamingo.semistrict.com` to see the deployed commands.
Use `FLAMINGO_DISCOVERY=0` for the bundled command definitions. Offline guides and native file workflows ship with the package.

When your browser is on another machine (SSH, a container, a remote agent), use
`npx @semistrict/flamingo login --device --server https://flamingo.semistrict.com`
and approve the code it prints there.

For a temporary workspace without browser sign-in, use
`npx @semistrict/flamingo login --temporary --server https://flamingo.semistrict.com`.

Run `npx @semistrict/flamingo docs cli` for the embedded guide or `npx @semistrict/flamingo skill` for agent instructions.
See the [Flamingo documentation](https://flamingo.semistrict.com/docs/cli) for more examples.
