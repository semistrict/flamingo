# Explainer Doc (Diagrams + Live Widgets)

A mostly-static technical RFC / architecture explainer with three
Mermaid diagrams (flowchart, sequence diagram, state diagram) and a few live parts
(sync status, rollout checklist, reviewer sign-offs, open Q&A). It is a React page that Flamingo
compiles itself: no `package.json`, no build.

## Project Layout

- `flamingo.jsonc` — manifest configuring rules, seed data, and `pages/`. (Built-in Flamingo Comments support text highlights and diagram pins out of the box.)
- `flamingo.rules` — Security Rules allowing org members to read the doc, toggle checklist items, record their own sign-off, and post questions.
- `seed.jsonc` — initial RFC metadata, checklist items, sign-offs, and sample questions.
- `pages/app.jsx` — the page: its sections, in order, and the table of contents made from them.
- `pages/prose.jsx` & `pages/diagrams.js` — the text, and the diagrams in the Mermaid language, drawn by `<Diagram>`.
- `pages/checklist.jsx`, `sign-offs.jsx`, `questions.jsx`, `header.jsx` — the live parts: `useLive()` follows a collection, `useAction()` writes.

## Make your own

```sh
npx @semistrict/flamingo init my-explainer-doc --template explainer-doc
cd my-explainer-doc
npx @semistrict/flamingo dev --seed               # look at it locally first
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```
