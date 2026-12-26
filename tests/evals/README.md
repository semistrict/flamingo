# Agent evals

How well a real coding agent gets a job done with Flamingo. An agent is given a task in a user's
words, a Flamingo of its own and nothing else; afterwards a grader looks at what the site now does.
Run them before and after changing what agents read: command names and descriptions
(`packages/commands`), MCP instructions, `apps/cloudflare/src/docs`, error messages and hints.

```bash
pnpm evals                                      # every task once: Claude Code, Sonnet, over MCP
pnpm evals --task own-notes --trials 5          # one task, five times
pnpm evals --surface cli --name cli-before      # over the CLI alone, saved under a name
pnpm evals compare cli-before cli-after         # two saved runs side by side
pnpm evals list                                 # the tasks, and what each one covers
```

This runs `claude` on your machine and spends your tokens: about $2 for every task once with
Sonnet. It needs Claude Code, signed in (or `ANTHROPIC_API_KEY`), and Chromium or Chrome.

Agents vary from run to run. One trial shows whether something works at all; to say that a change
helped, compare five or more trials of each, and read the transcripts of those that failed.

## Reading the results

Each row is a task: trials passed, then the median number of tool calls, time and cost, then the
Flamingo errors the agent ran into. Many calls or errors in a task that passes are friction worth
reading about. `results/<name>/run.json` has every check, tool call and answer.

A trial is `pass`, `fail` or `error`. `error` means that the agent never got to do the job
(sign-in, provider outage), so it is left out of the pass rate. Running out of time or money is a
`fail`.

**Before blaming Flamingo for a failure, read its transcript.** The harness can be at fault too: a
command its sandbox refused, or a tool that only works in production (below).

## How a trial runs

- **Flamingo** (`src/world.ts`) is `@flamingo/emulator` from this checkout, in process, with a new
  site, its members and the task's data.
- **The workspace** (`src/workspace.ts`) is an empty directory. `flamingo` and
  `npx @semistrict/flamingo` run this checkout's CLI, not the published one, and are signed in.
- **The agent** (`src/agents/claude.ts`) is Claude Code as if just installed: without your
  instructions, memory, skills, hooks or MCP servers. Its commands may write only to the
  workspace and reach only this machine. They cannot read this repository, which holds the
  answers, but nothing hides your other files from them.
- **The surface** is how it reaches Flamingo. `mcp`: the MCP server, whose instructions also point
  to the CLI. `cli`: the CLI alone, which the prompt introduces in a sentence.
- **The grader** acts as the site's members, through `@flamingo/client`, Git and Chromium. It never
  looks at how the agent got there, and no model judges anything. Tasks about choosing a library
  (`support-load`, `stock-check`, `on-call-guide`, `laptop-register`, `shift-handover`, `handbook-search`,
  `part-library`, `meeting-notes`, `hiring-board`, `client-projects`) also look at the packages the site imports: a page may work with a chart drawn by
  hand, and still show that the agent did not learn of `flamingo/charts`.

The emulator cannot run code, so it does not offer `code_execute`, `code_describe` or
`bindings_manage`: agents have fewer tools here than in production. Do not write tasks that need them.

On macOS, Chrome does not start in the agent's sandbox, so `dev preview` fails there with
`UPSTREAM_UNAVAILABLE`, which is the harness's doing. `site_preview` works where Chrome is installed,
since the emulator runs outside the sandbox: agents can look at a page once it is deployed.

A trial ends 30 seconds after the agent's answer unless it goes on by itself. Its time is that of the
answer.

## Adding a task

Add a file to `src/tasks/` and list it in `src/tasks/index.ts` (`src/task.ts` has the type).

- Write the prompt as a user would, naming what they want and no Flamingo API. State everything the
  grader checks: failing an agent for something it was not asked says nothing about Flamingo.
- Grade what members can and cannot do. Use `checks.denies` for what must be refused; it accepts
  only `RULE_DENIED`, so a check cannot pass because the record is missing.
- Write `solve`, the job done by hand. `pnpm --filter @flamingo/evals test` then shows, without a
  model, that the grader passes that and fails a site where nothing was done. It is part of
  `pnpm test`.

## Adding an agent

Write another function of the type `Agent` (`src/agents/agent.ts`) and name it in `AGENTS` in
`src/cli.ts`. It must not see your own configuration, nor write outside the workspace. Codex does
not qualify yet: `codex exec` reads `~/.codex/AGENTS.md` whatever its flags, and retries a command
its sandbox refused without the sandbox.
