/** `flamingo/editor`. */
import { useState } from "react";
import { Card, Field, Stack } from "../src/index.ts";
import { Editor } from "../src/editor/index.ts";

const TEXT = `## Painting the fence

We **need** more *paint*, and \`brushes\`: see [the shop](https://example.com).

- [x] Measure it
- [ ] Buy paint
  - [ ] Blue

1. Sand
2. Paint

> Not when it rains.

\`\`\`sh
npx @semistrict/flamingo dev
\`\`\`

| Color | Tins |
| --- | --: |
| Blue | 3 |
| White | 12 |`;

export function Writing() {
  const [text, setText] = useState(TEXT);
  const [note, setNote] = useState("");
  return (
    <Card title="Writing">
      <Stack>
        <Field label="Description"><Editor value={text} onChange={setText} /></Field>
        <Field label="Note" hint="Everyone here sees it"><Editor value={note} onChange={setNote} placeholder="What happened?" /></Field>
        <output data-testid="note" hidden>{note}</output>
        <Field label="With HTML"><Editor value="Press <kbd>K</kbd>" onChange={() => {}} /></Field>
      </Stack>
    </Card>
  );
}
