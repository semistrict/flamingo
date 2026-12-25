/** `flamingo/editor`. */
import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, Field, FieldDescription, FieldLabel, Stack } from "../src/index.ts";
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
    <Card>
      <CardHeader>
        <CardTitle>Writing</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack>
          <Field><FieldLabel>Description</FieldLabel><Editor value={text} onChange={setText} /></Field>
          <Field>
            <FieldLabel>Note</FieldLabel>
            <Editor value={note} onChange={setNote} placeholder="What happened?" />
            <FieldDescription>Everyone here sees it</FieldDescription>
          </Field>
          <output data-testid="note" hidden>{note}</output>
          <Field><FieldLabel>With HTML</FieldLabel><Editor value="Press <kbd>K</kbd>" onChange={() => {}} /></Field>
        </Stack>
      </CardContent>
    </Card>
  );
}
