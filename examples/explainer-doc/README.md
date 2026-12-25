# Explainer Doc (Mermaid + Lightweight Live Widgets)

A mostly-static technical RFC / architecture explainer with three
Mermaid diagrams (flowchart, sequence diagram, state diagram) and minimal live interactivity
(status badge, rollout checklist, reviewer sign-offs, open Q&A) powered by `@flamingo/client`'s
`collection.live()` with **zero frontend framework**.

## Project Layout

- `flamingo.jsonc` — manifest configuring rules, seed data, and `pages/`. (Built-in Flamingo Comments support text highlights and diagram pins out of the box.)
- `flamingo.rules` — Security Rules allowing org members to read the doc, toggle checklist items, record their own sign-off, and post questions.
- `seed.jsonc` — initial RFC metadata, checklist items, sign-offs, and sample questions.
- `pages/index.html` & `pages/styles.css` — standard HTML + `/npm/mermaid@11.4.1/+esm` + vanilla JS using `collection.live()`.

## Make your own

```sh
npx @semistrict/flamingo init my-explainer-doc --template explainer-doc
cd my-explainer-doc
npx @semistrict/flamingo dev --seed               # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```
