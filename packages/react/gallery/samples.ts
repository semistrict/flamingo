export const MARKDOWN = `# What changed

The **fence** is now _blue_, see [the task](/tasks/42) and \`paint()\`. Thanks, @ada.

1. Sand it
2. Paint it
   - two coats
   - let it dry

- [x] Buy paint
- [ ] Clean the brushes

> Measure twice.

| Coat | Paint | Dry after |
| :--- | :---: | ---: |
| First | Primer | 4 hours |
| Second | Blue | 12 hours |

\`\`\`js
const coats = ["primer", "blue"];
\`\`\`

---

<p align="center"><b>HTML</b> of a README, H<sub>2</sub>O and <kbd>Ctrl</kbd></p>

Here ![an image from elsewhere](https://example.com/a.png) is a link.

<details open><summary>How to <em>sand</em></summary>

Along the **grain**:

- slowly
- twice

</details>
`;

export const SOURCE = `
import { useLive } from "flamingo/react";
const LIMIT = 50; // enough for a team

export function useTasks(done: boolean) {
  return useLive<Task>("tasks", { where: { done: { $eq: done } }, limit: LIMIT, orderBy: [{ field: "createdAt", dir: "desc" }] });
}
`;

export const DIAGRAMS = {
  Flowchart: `
    flowchart LR
      subgraph site [Your site]
        app[app.jsx] -->|useLive| db[(Database)]
      end
      db --> rules{Allowed?}
      rules -->|yes| viewer([Viewer])
      rules -->|no| refused[Refused]`,
  Sequence: `
    sequenceDiagram
      Ada->>Site: Add a task
      Site-->>Bob: Here it is
      Note over Bob: No reload`,
  Pie: `
    pie title Tasks
      "Open" : 12
      "Done" : 30
      "Dropped" : 4`,
  Timeline: `
    timeline
      Monday : Sand : Clean
      Tuesday : Paint
      Wednesday : Rest`,
  "Git graph": `
    gitGraph
      commit
      branch blue
      commit
      checkout main
      merge blue`,
  Broken: "flowchart LR\n  a -->",
};
