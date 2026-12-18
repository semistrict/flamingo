import { FlamingoError } from "@flamingo/protocol";

export const RULES_OPTION = { type: "string", valueName: "file", description: "Rules file (default flamingo.rules)" } as const;
export const INDEXES_OPTION = {
  type: "string",
  valueName: "file",
  description: "Indexes file (default flamingo.indexes.json)",
} as const;

export function parsePositiveInt(raw: string | boolean | undefined, flag: string): number | undefined {
  if (typeof raw !== "string") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new FlamingoError("INVALID_QUERY", `--${flag} must be a positive integer.`);
  return n;
}

export function parseNonNegInt(raw: string | boolean | undefined, flag: string): number | undefined {
  if (typeof raw !== "string") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a non-negative integer.`);
  }
  return n;
}

/** Combine an optional external AbortSignal with SIGINT/SIGTERM for clean terminal cancellation. */
export function withProcessSignals(parent?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  parent?.addEventListener("abort", abort, { once: true });
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  return {
    signal: controller.signal,
    dispose: () => {
      parent?.removeEventListener("abort", abort);
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    },
  };
}
