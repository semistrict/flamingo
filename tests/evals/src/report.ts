import type { Surface } from "./agents/agent.ts";
import { flamingoError } from "./transcript.ts";
import type { Trial } from "./trial.ts";

/** One run of the evals, as saved in `results/<name>/run.json`. */
export interface Run {
  name: string;
  startedAt: string;
  commit: string;
  agent: string;
  /** The model asked for; each trial's transcript has the one that answered. */
  model: string;
  surface: Surface;
  trials: Trial[];
}

interface TaskSummary {
  task: string;
  passed: number;
  /** Trials that say something: those that ended in an `error` do not count. */
  graded: number;
  errored: number;
  toolCalls: number;
  flamingoErrors: Map<string, number>;
  costUsd: number;
  seconds: number;
}

function summarize(trials: readonly Trial[]): TaskSummary[] {
  return [...Map.groupBy(trials, ({ task }) => task)].map(([task, all]) => {
    const graded = all.filter(({ outcome }) => outcome !== "error");
    const codes = graded.flatMap(({ transcript }) => transcript.toolCalls.flatMap((call) => flamingoError(call) ?? []));
    return {
      task,
      passed: graded.filter(({ outcome }) => outcome === "pass").length,
      graded: graded.length,
      errored: all.length - graded.length,
      toolCalls: median(graded.map(({ transcript }) => transcript.toolCalls.length)),
      flamingoErrors: new Map([...Map.groupBy(codes, (code) => code)].map(([code, hits]) => [code, hits.length])),
      costUsd: median(graded.map(({ transcript }) => transcript.costUsd)),
      seconds: median(graded.map(({ transcript }) => transcript.durationMs / 1000)),
    };
  });
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const score = ({ passed, graded, errored }: TaskSummary) => `${passed}/${graded}${errored ? ` (+${errored} errored)` : ""}`;
const errorsOf = ({ flamingoErrors }: TaskSummary) =>
  [...flamingoErrors].map(([code, count]) => (count > 1 ? `${code} ×${count}` : code)).join(", ");

/** What happened: a row for each task (medians over its trials), then every check that failed and why. */
export function formatRun(run: Run): string {
  const summaries = summarize(run.trials);
  const cost = run.trials.reduce((sum, { transcript }) => sum + transcript.costUsd, 0);
  const rows = summaries.map((summary) => [
    summary.task,
    score(summary),
    String(summary.toolCalls),
    `${Math.round(summary.seconds)} s`,
    `$${summary.costUsd.toFixed(2)}`,
    errorsOf(summary),
  ]);
  const failures = run.trials.flatMap((trial) => {
    const where = `${trial.task} #${trial.trial}`;
    if (trial.outcome === "error") return [`${where}: the agent did not run: ${trial.transcript.reason}`];
    return trial.checks.filter(({ ok }) => !ok).map(({ name, detail }) => `${where}: ${name}\n    ${firstLine(detail)}`);
  });
  return [
    `${run.agent} (${run.model}) over ${run.surface}, commit ${run.commit}, $${cost.toFixed(2)} in all`,
    "",
    table([["task", "passed", "calls", "time", "cost", "Flamingo errors met"], ...rows]),
    ...(failures.length > 0 ? ["", "Failed:", ...failures.map((line) => `  ${line}`)] : []),
  ].join("\n");
}

/** Two runs side by side, for the tasks both have. */
export function formatComparison(before: Run, after: Run): string {
  const earlier = new Map(summarize(before.trials).map((summary) => [summary.task, summary]));
  const rows = summarize(after.trials).flatMap((now) => {
    const then = earlier.get(now.task);
    if (!then) return [];
    return [
      [
        now.task,
        `${score(then)} → ${score(now)}`,
        `${then.toolCalls} → ${now.toolCalls}`,
        `${Math.round(then.seconds)} → ${Math.round(now.seconds)} s`,
        `$${then.costUsd.toFixed(2)} → $${now.costUsd.toFixed(2)}`,
      ],
    ];
  });
  const label = ({ name, model, surface, commit }: Run) => `${name}: ${model} over ${surface}, commit ${commit}`;
  return [
    `before  ${label(before)}`,
    `after   ${label(after)}`,
    "",
    table([["task", "passed", "calls", "time", "cost"], ...rows]),
  ].join("\n");
}

function firstLine(text = ""): string {
  return text.split("\n", 1)[0]!.slice(0, 300);
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}
