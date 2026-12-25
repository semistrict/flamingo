import { findCommand } from "@flamingo/commands";
import { FlamingoError } from "@flamingo/protocol";
import { printJson, type CliContext } from "../../cli-command.ts";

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

/** The site named by `--site` itself, not by the environment, configuration or Git remote. */
export function parseExplicitSiteFlag(raw: string | boolean | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "--site must be a non-empty site name or ID.", {
      details: { field: "site", value: raw },
    });
  }
  return trimmed;
}

/**
 * Shared offline `--dry-run` validator and JSON printer for CLI workflow commands backed by an MCP tool.
 */
export function printCommandDryRun(
  ctx: CliContext,
  command: string,
  toolName: string,
  payload: Record<string, unknown>,
  options: {
    requiresSiteId?: boolean;
    includeConfirmSiteId?: boolean;
    confirmSiteId?: string;
    validateSchema?: boolean;
  } = {},
): void {
  const requiresSiteId = options.requiresSiteId === true;
  const previewSite = ctx.defaultSiteId?.trim();

  if (options.validateSchema === false) {
    printJson(ctx.io, {
      command,
      toolName,
      dryRun: true,
      validated: true,
      input: {
        ...(requiresSiteId && previewSite ? { siteId: previewSite } : {}),
        ...payload,
      },
    });
    return;
  }

  const spec = findCommand(toolName);
  if (!spec) {
    throw new FlamingoError("INTERNAL_ERROR", `Missing command definition for '${toolName}'.`);
  }
  const inputForValidation: Record<string, unknown> = {
    ...(requiresSiteId ? { siteId: previewSite || "<siteId>" } : {}),
    ...payload,
    ...(options.includeConfirmSiteId
      ? { confirmSiteId: options.confirmSiteId ?? (previewSite || "<siteId>") }
      : {}),
  };
  const parsed = spec.input.safeParse(inputForValidation);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    throw new FlamingoError("INVALID_QUERY", `Invalid input for ${toolName}: ${issues.join("; ")}`, {
      details: {
        command: toolName,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema ${toolName}' for exact input schema.`,
    });
  }
  const data = parsed.data as Record<string, unknown>;
  let validated: Record<string, unknown>;
  if (requiresSiteId && !previewSite) {
    const { siteId: _site, confirmSiteId: _confirm, ...rest } = data;
    validated = rest;
  } else {
    validated = data;
  }
  printJson(ctx.io, {
    command,
    toolName,
    dryRun: true,
    validated: true,
    input: validated,
  });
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
