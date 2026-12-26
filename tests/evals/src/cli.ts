import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SURFACES, type Agent, type Surface } from "./agents/agent.ts";
import { runClaude } from "./agents/claude.ts";
import { closeBrowser } from "./browser.ts";
import { formatComparison, formatRun, type Run } from "./report.ts";
import type { EvalTask } from "./task.ts";
import { TASKS } from "./tasks/index.ts";
import { runTrial, type Trial } from "./trial.ts";
import { installBuildTools } from "./build-tools.ts";
import { REPO_ROOT } from "./workspace.ts";

const RESULTS_DIR = fileURLToPath(new URL("../results/", import.meta.url));
const AGENTS: Record<string, Agent> = { claude: runClaude };

const USAGE = `Usage: pnpm evals [options]            run the evals
       pnpm evals compare BEFORE AFTER  two saved runs side by side
       pnpm evals list                  the tasks

Options:
  --task ID          only this task (repeatable; default: all)
  --trials N         times each task runs (default 1)
  --model NAME       the agent's model (default sonnet)
  --surface NAME     mcp or cli (default mcp)
  --name NAME        name of the saved run (default: the time)
  --concurrency N    trials at once (default 3)
  --timeout SECONDS  longest a trial's agent may take (default 600)
  --max-cost USD     most a trial's agent may spend (default 5; agents that see it run out act differently)`;

async function main(argv: string[]): Promise<number> {
  // pnpm passes the `--` in `pnpm evals -- --task x` through.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args[0] === "list") {
    for (const { id, covers } of TASKS) console.log(`${id}\n  ${covers}`);
    return 0;
  }
  if (args[0] === "compare" && args.length === 3) {
    console.log(formatComparison(await loadRun(args[1]!), await loadRun(args[2]!)));
    return 0;
  }
  const { values } = parseArgs({
    args,
    options: {
      task: { type: "string", multiple: true },
      trials: { type: "string", default: "1" },
      agent: { type: "string", default: "claude" },
      model: { type: "string", default: "sonnet" },
      surface: { type: "string", default: "mcp" },
      name: { type: "string" },
      concurrency: { type: "string", default: "3" },
      timeout: { type: "string", default: "600" },
      "max-cost": { type: "string", default: "5" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const tasks = (values.task ?? TASKS.map(({ id }) => id)).map(findTask);
  const agent = AGENTS[values.agent] ?? fail(`No agent '${values.agent}'. There is: ${Object.keys(AGENTS).join(", ")}.`);
  const surface = SURFACES.find((name) => name === values.surface) ?? fail(`--surface is one of ${SURFACES.join(", ")}.`);
  const options = {
    agent,
    model: values.model,
    surface: surface satisfies Surface,
    timeoutMs: positive("timeout", values.timeout) * 1000,
    maxCostUsd: positive("max-cost", values["max-cost"]),
  };
  const startedAt = new Date().toISOString();
  const run: Run = {
    name: values.name ?? startedAt.slice(0, 19).replaceAll(":", "-"),
    startedAt,
    commit: currentCommit(),
    agent: values.agent,
    model: values.model,
    surface,
    trials: [],
  };
  const dir = join(RESULTS_DIR, run.name);
  await mkdir(dir, { recursive: true });
  await installBuildTools();

  const trialsPerTask = positive("trials", values.trials);
  const queue = Array.from({ length: trialsPerTask }, (_, i) => tasks.map((task) => ({ task, trial: i + 1 }))).flat();
  const total = queue.length;
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const trial = await runTrial(next.task, next.trial, options);
      run.trials.push(trial);
      // After every trial: an interrupted run keeps what it has.
      await writeFile(join(dir, "run.json"), JSON.stringify(run, null, 2));
      console.error(progress(trial, run.trials.length, total));
    }
  };
  try {
    await Promise.all(Array.from({ length: positive("concurrency", values.concurrency) }, worker));
  } finally {
    await closeBrowser();
  }

  run.trials.sort((a, b) => tasks.findIndex(({ id }) => id === a.task) - tasks.findIndex(({ id }) => id === b.task) || a.trial - b.trial);
  await writeFile(join(dir, "run.json"), JSON.stringify(run, null, 2));
  console.log(`\n${formatRun(run)}\n\nSaved, with every tool call, in ${relative(process.cwd(), join(dir, "run.json"))}`);
  return 0;
}

function progress({ task, trial, outcome, transcript }: Trial, done: number, total: number): string {
  return `[${done}/${total}] ${outcome.padEnd(5)} ${task} #${trial}  ${Math.round(transcript.durationMs / 1000)} s  $${transcript.costUsd.toFixed(2)}`;
}

async function loadRun(name: string): Promise<Run> {
  return JSON.parse(await readFile(join(RESULTS_DIR, name, "run.json"), "utf8")) as Run;
}

function findTask(id: string): EvalTask {
  return TASKS.find((task) => task.id === id) ?? fail(`No task '${id}'. There are: ${TASKS.map((task) => task.id).join(", ")}.`);
}

function positive(option: string, raw: string): number {
  const value = Number(raw);
  return value > 0 ? value : fail(`--${option} takes a number above 0, not '${raw}'.`);
}

function currentCommit(): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  return git("rev-parse", "--short", "HEAD") + (git("status", "--porcelain") ? "+changes" : "");
}

/** The caller's mistake: said without a stack trace. */
class UsageError extends Error {}

function fail(message: string): never {
  throw new UsageError(message);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  const usage = err instanceof UsageError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  if (!usage) throw err;
  console.error(`${(err as Error).message}\n\n${USAGE}`);
  process.exitCode = 2;
}
