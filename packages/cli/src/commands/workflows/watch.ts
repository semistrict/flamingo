import {
  DEFAULT_LIVE_QUERY_LIMIT,
  FlamingoError,
  MAX_LIVE_QUERY_LIMIT,
  OrderByClauseSchema,
  parseLiveQueryLimit,
  QueryWhereSchema,
  type OrderByClause,
  type QueryWhere,
} from "@flamingo/protocol";
import { z } from "zod";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { readJsonInput } from "../../records.ts";
import { threadContext } from "../sessions.ts";
import { parseDurationMs, parseEventFilter, watchRecords } from "../../watch.ts";
import { parsePositiveInt, parseNonNegInt, withProcessSignals } from "./shared.ts";

const watchCommand: CliCommand = {
  path: ["watch"],
  category: "Realtime Watch",
  summary: "Watch live changes (collections, collection groups, recursive subtrees, long-polling)",
  description: [
    "Subscribes to a Flamingo LiveQuery WebSocket stream — supporting exact collections, --collection-group, and --recursive subtrees (use '*' with --recursive for the entire database).",
    "Streams NDJSON frames by default, or pass --collect for one aggregated JSON object at exit.",
    "For agent long-polling, combine --timeout <duration> with --once (returns immediately when initial data exists or on the first live event) and pass --after-seq <lastSeq> on the next call for gapless catch-up.",
  ].join("\n\n"),
  positionals: [{ name: "target", optional: true }],
  options: {
    collection: { type: "string", valueName: "path", description: "Collection path or subtree prefix (same as positional <target>)" },
    recursive: { type: "boolean", short: "r", description: "Watch the entire nested subtree under <target> (or '*' for whole DB)" },
    "collection-group": { type: "boolean", description: "Watch all nested subcollections with this name" },
    where: { type: "string", valueName: "json", description: "Filter predicate (JSON, @<file>, or -)" },
    "order-by": { type: "string", valueName: "json", description: "Sort order array (JSON, @<file>, or -)" },
    limit: {
      type: "string", valueName: "number",
      description: `Max records in initial snapshot (default ${DEFAULT_LIVE_QUERY_LIMIT}, max ${MAX_LIVE_QUERY_LIMIT})`,
    },
    "changes-only": { type: "boolean", description: "Skip the initial snapshot and only watch new live events" },
    "after-seq": { type: "string", valueName: "seq", description: "Resume gaplessly after sequence number (replays missed changes)" },
    events: { type: "string", valueName: "list", description: "Comma-separated transitions to match (create,update,delete,enter,leave)" },
    timeout: { type: "string", valueName: "duration", description: "Stop cleanly after duration (e.g. 500ms, 10s, 2m, or bare seconds)" },
    once: { type: "boolean", description: "Long-poll: return as soon as initial data or the first matching event arrives" },
    count: { type: "string", valueName: "number", description: "Stop after receiving N matching live events" },
    collect: { type: "boolean", description: "Emit one aggregated JSON summary at exit instead of streaming NDJSON lines" },
    "max-events-per-sec": { type: "string", valueName: "number", description: "Server burst rate cap (1..1000, default 250)" },
    session: { type: "string", valueName: "id", description: "Bind the subscription to an AgentSession ID" },
  },
  async run(ctx, { positionals: [posTarget], options }) {
    const databaseId = await requireDatabaseId(ctx);
    const recursive = options.recursive === true;
    const collectionGroup = options["collection-group"] === true;
    const rawTarget = posTarget ?? (typeof options.collection === "string" ? options.collection : undefined);
    const collection = rawTarget ?? (recursive ? "*" : undefined);
    if (!collection) {
      throw new FlamingoError("INVALID_QUERY", "Specify a collection path (e.g. 'npx @semistrict/flamingo watch tasks') or pass --recursive.", {
        hint: "Examples: 'npx @semistrict/flamingo watch tasks --timeout 10s --once' or 'npx @semistrict/flamingo watch channels/dev --recursive'.",
      });
    }

    let where: QueryWhere | undefined;
    if (typeof options.where === "string") {
      const parsed = QueryWhereSchema.safeParse(await readJsonInput(options.where, "--where"));
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", `Invalid --where:\n${z.prettifyError(parsed.error)}`);
      }
      where = parsed.data;
    }

    let orderBy: OrderByClause[] | undefined;
    if (typeof options["order-by"] === "string") {
      const parsed = z.array(OrderByClauseSchema).max(4).safeParse(await readJsonInput(options["order-by"], "--order-by"));
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", `Invalid --order-by:\n${z.prettifyError(parsed.error)}`);
      }
      orderBy = parsed.data;
    }

    const limit = parseLiveQueryLimit(typeof options.limit === "string" ? options.limit : undefined);
    const afterSeq = parseNonNegInt(options["after-seq"], "after-seq");
    const count = parsePositiveInt(options.count, "count");
    const maxEventsPerSecond = parsePositiveInt(options["max-events-per-sec"], "max-events-per-sec");
    const timeoutMs = typeof options.timeout === "string" ? parseDurationMs(options.timeout) : undefined;
    const events = typeof options.events === "string" ? parseEventFilter(options.events) : undefined;
    const collect = options.collect === true;

    const orgId = await ctx.resolveOrgId();
    const token = await ctx.resolveToken();
    const { signal, dispose } = withProcessSignals(ctx.signal);

    const runWatch = (bearerToken: string) =>
      watchRecords({
        serverUrl: ctx.requireServerUrl(),
        orgId,
        databaseId,
        token: bearerToken,
        thread: threadContext(ctx.io.env),
        sessionId: typeof options.session === "string" ? options.session : undefined,
        collection,
        collectionGroup,
        recursive,
        where,
        orderBy,
        limit,
        includeInitial: options["changes-only"] === true ? false : undefined,
        afterSeq,
        maxEventsPerSecond,
        events,
        timeoutMs,
        once: options.once === true,
        count,
        onFrame: collect ? undefined : (frame) => ctx.io.stdout(JSON.stringify(frame)),
        signal,
        webSocketFactory: ctx.webSocketFactory,
      });

    try {
      let result;
      try {
        result = await runWatch(token);
      } catch (err) {
        // If using stored OAuth credentials and the handshake failed with UNAUTHENTICATED, refresh once and retry.
        if (!ctx.token && err instanceof FlamingoError && err.code === "UNAUTHENTICATED") {
          const refreshed = await ctx.resolveToken({ refresh: true });
          result = await runWatch(refreshed);
        } else {
          throw err;
        }
      }
      if (collect) printJson(ctx.io, result);
    } finally {
      dispose();
    }
  },
};

export const WATCH_COMMANDS = [watchCommand] as const;
