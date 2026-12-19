import { z } from "zod";
import {
  findCommand,
  type CommandAnnotations,
  type FlamingoCommandSpec,
  type ScopeRequirement,
} from "@flamingo/commands";
import { FlamingoError } from "@flamingo/protocol";
import {
  printJson,
  type CliCommand,
  type CliCommandCategory,
  type CliOptionSpec,
  type CliPositional,
} from "../../cli-command.ts";
import { allowedFieldsForAction, mergeCliCommands, SERVER_COMMANDS } from "../server-commands.ts";
import { WORKFLOW_COMMANDS } from "../workflows.ts";
import { parsePositiveInt } from "./shared.ts";

export interface SearchResultItem {
  command: string;
  summary: string;
  category: CliCommandCategory;
  mcpTool?: string;
  fixedAction?: string;
  requiredScopes?: readonly ScopeRequirement[];
}

export interface SchemaOptionMetadata {
  name: string;
  type: "string" | "boolean";
  short?: string;
  valueName?: string;
  description: string;
}

export interface CommandSchemaOutput {
  command: string;
  kind: "server" | "workflow";
  category: CliCommandCategory;
  summary: string;
  description?: string;
  mcpTool?: string;
  fixedAction?: string;
  requiredScopes?: readonly ScopeRequirement[];
  annotations?: CommandAnnotations;
  dispatchValues?: string[];
  positionals: readonly CliPositional[];
  options: SchemaOptionMetadata[];
  inputSchema?: Record<string, unknown>;
}

/** Curated intent synonyms expanding natural developer queries to Flamingo CLI terminology. */
const INTENT_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  logs: ["logs", "tail", "errors", "console", "request", "debug"],
  logging: ["logs", "tail", "errors", "console"],
  tail: ["logs", "follow", "watch", "stream"],
  errors: ["logs", "sites", "check", "console"],
  console: ["logs", "browser", "console", "messages", "sites", "check"],
  tables: ["records", "query", "mutate", "collection", "import", "export", "get"],
  table: ["records", "query", "mutate", "collection"],
  rows: ["records", "query", "mutate", "import", "export"],
  documents: ["records", "query", "mutate", "get", "create", "update", "delete"],
  sql: ["records", "query", "collection"],
  crud: ["records", "get", "create", "update", "delete", "mutate"],
  deploy: ["pages", "push", "sync", "sites", "preview"],
  publish: ["pages", "push", "sync", "sites"],
  hosting: ["pages", "push", "pull", "list", "sites", "preview"],
  website: ["pages", "push", "sites", "preview"],
  static: ["pages", "push", "sync", "assets"],
  site: ["pages", "sites", "preview", "check"],
  theme: ["theme", "org", "inspect", "push", "pull", "set", "colors", "stylesheets"],
  branding: ["theme", "org", "push", "pull", "set"],
  colors: ["theme", "org", "inspect", "set"],
  css: ["theme", "pages", "stylesheets"],
  team: ["teams", "list", "create", "update", "delete", "org", "inspect", "members", "roles"],
  teams: ["teams", "list", "create", "update", "delete", "org", "members"],
  members: ["teams", "add", "remove", "connections", "inspect", "org"],
  rbac: ["rules", "roles", "apply", "set", "audit", "teams"],
  roles: ["rules", "roles", "set", "list", "revoke", "teams"],
  permissions: ["rules", "roles", "auth", "scopes", "teams"],
  oauth: ["login", "auth", "scopes", "connections", "connect", "status"],
  auth: ["login", "logout", "auth", "scopes", "status"],
  signin: ["login", "auth", "status"],
  token: ["login", "auth", "scopes", "status"],
  whoami: ["status", "auth", "scopes", "org", "inspect"],
  secret: ["apis", "connections", "secret", "rotate", "request", "create"],
  secrets: ["apis", "connections", "secret", "rotate", "request"],
  apikey: ["apis", "connections", "secret", "create", "rotate"],
  credentials: ["login", "logout", "auth", "scopes", "connections", "apis", "rotate"],
  integration: ["connections", "apis", "catalog", "connect", "grant", "fetch"],
  webhook: ["apis", "connections", "bindings"],
  folder: ["database", "folder", "create", "rename", "delete"],
  folders: ["database", "folder", "create", "rename", "delete"],
  backup: ["database", "checkpoint", "rollback", "clone", "records", "export", "pull"],
  restore: ["database", "rollback", "checkpoint", "records", "import"],
  snapshot: ["database", "checkpoint", "browser", "snapshot"],
  checkpoint: ["database", "checkpoint", "rollback"],
  rollback: ["database", "rollback", "checkpoint"],
  dump: ["records", "export", "pull"],
  realtime: ["watch", "poll", "livequery", "stream"],
  subscribe: ["watch", "poll", "livequery"],
  websocket: ["watch", "livequery"],
  files: ["assets", "put", "download", "read", "edit", "pages"],
  upload: ["assets", "put", "pages", "push"],
  download: ["assets", "download", "pages", "pull"],
  storage: ["assets", "put", "download", "read"],
  blob: ["assets", "put", "download"],
  security: ["rules", "apply", "plan", "push", "pull", "audit", "test"],
  audit: ["rules", "audit", "org", "database"],
  index: ["rules", "push", "pull", "apply", "plan", "status"],
  indexes: ["rules", "push", "pull", "apply", "plan", "status"],
  browser: ["browser", "tabs", "pages", "preview", "view", "sites", "check", "open"],
  doctor: ["doctor", "status", "auth", "scopes"],
  diagnose: ["doctor", "status", "logs", "sites", "check"],
  health: ["doctor", "status", "sites", "check"],
  open: ["open", "view", "sites", "pages"],
  launch: ["open", "starters", "launch", "init"],
  screenshot: ["pages", "preview", "browser", "take", "screenshot"],
  code: ["code", "execute", "describe", "run", "types", "bindings"],
  script: ["code", "execute", "describe", "run", "bindings"],
  binding: ["bindings", "list", "get", "push", "install", "delete", "code", "describe"],
  bindings: ["bindings", "list", "get", "push", "install", "delete", "code", "describe"],
  notifications: ["inbox", "list", "notify", "watch", "mark", "archive"],
  inbox: ["inbox", "list", "notify", "watch", "star", "unstar", "mute", "unmute"],
  session: ["session", "sessions", "start", "status", "ls", "end", "create", "close"],
  agent: ["skill", "docs", "session", "sessions", "search", "schema"],
  completion: ["complete"],
  autocomplete: ["complete"],
  shell: ["complete"],
  starter: ["starters", "list", "launch", "template", "init", "database"],
  starters: ["starters", "list", "launch", "template", "init"],
  gallery: ["starters", "list", "launch", "template"],
  example: ["starters", "list", "launch", "init"],
  examples: ["starters", "list", "launch", "init"],
  template: ["starters", "list", "launch", "database", "create", "update"],
  templates: ["starters", "list", "launch", "org", "inspect", "database"],
  quickstart: ["starters", "list", "launch", "init", "login"],
  demo: ["starters", "list", "launch", "init"],
  help: ["search", "schema", "docs", "skill"],
  discover: ["search", "schema", "docs", "connections"],
};

type ServerCliCommand = CliCommand & { toolName?: string; fixedAction?: string; dispatchValues?: string[] };

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/** Optimal String Alignment (Damerau-Levenshtein) distance so adjacent transpositions count as 1 edit. */
function editDistance(left: string, right: string): number {
  const m = left.length;
  const n = right.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + 1);
      }
      dp[i]![j] = val;
    }
  }
  return dp[m]![n]!;
}

interface IndexedCommandDoc {
  command: ServerCliCommand;
  commandText: string;
  spec?: FlamingoCommandSpec;
  fields: Array<{ tokens: string[]; freq: Map<string, number>; weight: number }>;
  allUniqueTokens: Set<string>;
}

function buildDoc(command: ServerCliCommand): IndexedCommandDoc {
  const spec = command.toolName ? findCommand(command.toolName) : undefined;
  const pathTokens = [
    ...command.path.flatMap(tokenize),
    ...(command.dispatchValues ?? []).flatMap(tokenize),
  ];
  const toolTokens = command.toolName ? tokenize(command.toolName) : [];
  const summaryTokens = tokenize(command.summary);
  const categoryTokens = tokenize(command.category ?? "");
  const optionTokens = Object.entries(command.options ?? {})
    .filter(([, s]) => !s.hidden)
    .flatMap(([name, s]) => [...tokenize(name), ...tokenize(s.description)]);
  const bodyTokens = [...tokenize(command.description ?? ""), ...optionTokens];

  const makeField = (tokens: string[], weight: number) => {
    const freq = new Map<string, number>();
    for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
    return { tokens, freq, weight };
  };

  const fields = [
    makeField(pathTokens, 4.0),
    makeField(toolTokens, 3.0),
    makeField(summaryTokens, 2.5),
    makeField(categoryTokens, 1.5),
    makeField(bodyTokens, 1.0),
  ];
  const allUniqueTokens = new Set<string>();
  for (const field of fields) {
    for (const t of field.freq.keys()) allUniqueTokens.add(t);
  }
  return {
    command,
    commandText: command.path.join(" "),
    spec,
    fields,
    allUniqueTokens,
  };
}

/**
 * Zero-dependency weighted BM25 + prefix + typo-tolerant scorer across bundled CLI commands.
 */
export function searchCliCommands(
  rawQuery: string,
  commands: readonly ServerCliCommand[],
  limit = 5,
): SearchResultItem[] {
  const queryText = rawQuery.trim().toLowerCase();
  const rawTerms = tokenize(queryText);
  if (rawTerms.length === 0) return [];

  const docs = commands.map(buildDoc);
  const totalDocs = docs.length;
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.allUniqueTokens) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }

  const avgFieldLengths = [0, 1, 2, 3, 4].map((idx) => {
    const sum = docs.reduce((acc, doc) => acc + doc.fields[idx]!.tokens.length, 0);
    return Math.max(1, sum / Math.max(1, totalDocs));
  });

  const idf = (term: string): number => {
    const docFreq = df.get(term) ?? 0;
    return Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
  };

  // Expand query with curated synonyms at discounted weight so direct matches always rank above synonyms.
  const weightedTerms = new Map<string, { weight: number; exactOnly: boolean }>();
  for (const term of rawTerms) {
    weightedTerms.set(term, { weight: 1.0, exactOnly: false });
    const synonyms = INTENT_SYNONYMS[term];
    if (synonyms) {
      for (const syn of synonyms) {
        if (!weightedTerms.has(syn)) {
          weightedTerms.set(syn, { weight: 0.45, exactOnly: true });
        }
      }
    }
  }

  const k1 = 1.2;
  const b = 0.75;

  const scored: Array<{ doc: IndexedCommandDoc; score: number }> = [];
  for (const doc of docs) {
    let score = 0;

    // Exact phrase / prefix boost on the command path itself.
    if (doc.commandText === queryText) score += 25;
    else if (doc.commandText.startsWith(queryText) && queryText.length >= 2) score += 10;
    else if (doc.command.toolName && doc.command.toolName.toLowerCase() === queryText) score += 25;

    for (const [term, { weight: termWeight, exactOnly }] of weightedTerms) {
      let bestTermScore = 0;

      for (let idx = 0; idx < doc.fields.length; idx++) {
        const field = doc.fields[idx]!;
        const dl = field.tokens.length;
        if (dl === 0) continue;
        const avgdl = avgFieldLengths[idx]!;

        // 1. Exact BM25 match.
        const exactTf = field.freq.get(term) ?? 0;
        if (exactTf > 0) {
          const bm25 = ((exactTf * (k1 + 1)) / (exactTf + k1 * (1 - b + (b * dl) / avgdl))) * idf(term);
          bestTermScore = Math.max(bestTermScore, bm25 * field.weight * termWeight);
          continue;
        }

        if (exactOnly || term.length < 2) continue;

        // 2. Prefix match + typo-tolerant edit distance match.
        const maxDist = term.length >= 6 ? 2 : term.length >= 3 ? 1 : 0;
        for (const candidate of field.freq.keys()) {
          if (candidate.startsWith(term)) {
            const ratio = term.length / candidate.length;
            const prefixScore = (0.6 + 0.35 * ratio) * idf(candidate) * field.weight * termWeight;
            bestTermScore = Math.max(bestTermScore, prefixScore);
            continue;
          }
          if (maxDist > 0 && Math.abs(candidate.length - term.length) <= maxDist) {
            const dist = editDistance(term, candidate);
            if (dist <= maxDist) {
              const sim = 1 - dist / Math.max(term.length, candidate.length);
              const fuzzyScore = sim * 0.6 * idf(candidate) * field.weight * termWeight;
              bestTermScore = Math.max(bestTermScore, fuzzyScore);
            }
          }
        }
      }

      score += bestTermScore;
    }

    if (score > 0) scored.push({ doc, score });
  }

  scored.sort((a, bItem) => {
    if (bItem.score !== a.score) return bItem.score - a.score;
    if (a.doc.command.path.length !== bItem.doc.command.path.length) {
      return a.doc.command.path.length - bItem.doc.command.path.length;
    }
    return a.doc.commandText.localeCompare(bItem.doc.commandText);
  });

  return scored.slice(0, limit).map(({ doc }) => ({
    command: doc.commandText,
    summary: doc.command.summary,
    category: doc.command.category ?? "Orgs, Databases & Sessions",
    ...(doc.command.toolName ? { mcpTool: doc.command.toolName } : {}),
    ...(doc.command.fixedAction ? { fixedAction: doc.command.fixedAction } : {}),
    ...(doc.spec ? { requiredScopes: doc.spec.requiredScopes } : {}),
  }));
}

function formatOptionMetadata(options?: Readonly<Record<string, CliOptionSpec>>): SchemaOptionMetadata[] {
  if (!options) return [];
  return Object.entries(options)
    .filter(([, spec]) => !spec.hidden)
    .map(([name, spec]) => ({
      name,
      type: spec.type,
      ...(spec.short ? { short: spec.short } : {}),
      ...(spec.valueName ? { valueName: spec.valueName } : {}),
      description: spec.description,
    }));
}

function narrowActionInputSchema(
  rawSchema: Record<string, unknown>,
  toolName: string,
  fixedAction: string,
): Record<string, unknown> {
  const allowed = allowedFieldsForAction(toolName, fixedAction);
  const properties = rawSchema.properties as Record<string, Record<string, unknown>> | undefined;
  const nextProperties = properties
    ? {
        ...Object.fromEntries(
          Object.entries(properties).filter(([field]) => field !== "action" && (!allowed || allowed.has(field))),
        ),
        action: {
          ...(properties.action ? Object.fromEntries(Object.entries(properties.action).filter(([k]) => k !== "enum")) : {}),
          type: "string",
          const: fixedAction,
        },
      }
    : undefined;
  const required = Array.isArray(rawSchema.required)
    ? rawSchema.required.filter((field) => field !== "action" && (!allowed || allowed.has(field)))
    : undefined;
  return {
    ...rawSchema,
    ...(nextProperties ? { properties: nextProperties } : {}),
    ...(required ? { required } : {}),
  };
}

function allBundledCommands(): readonly ServerCliCommand[] {
  return mergeCliCommands(WORKFLOW_COMMANDS, SERVER_COMMANDS);
}

export function buildCommandSchema(rawTokens: readonly string[]): CommandSchemaOutput {
  const words = rawTokens.flatMap((token) => token.trim().split(/\s+/)).filter(Boolean);
  const commands = allBundledCommands();
  const joined = words.join(" ");

  const matched =
    commands.find((c) => c.path.length === words.length && c.path.every((w, i) => w === words[i])) ??
    (words.length === 1
      ? commands.find((c) => c.toolName === words[0] && !c.fixedAction)
      : undefined);

  if (matched) {
    const spec = matched.toolName ? findCommand(matched.toolName) : undefined;
    if (spec) {
      const rawInputSchema = z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
      const inputSchema = matched.fixedAction
        ? narrowActionInputSchema(rawInputSchema, spec.name, matched.fixedAction)
        : rawInputSchema;
      return {
        command: matched.path.join(" "),
        kind: "server",
        category: matched.category ?? "Orgs, Databases & Sessions",
        summary: matched.summary,
        description: spec.description,
        mcpTool: spec.name,
        ...(matched.fixedAction ? { fixedAction: matched.fixedAction } : {}),
        requiredScopes: spec.requiredScopes,
        annotations: spec.annotations,
        ...(matched.dispatchValues && matched.dispatchValues.length > 0
          ? { dispatchValues: matched.dispatchValues }
          : {}),
        positionals: matched.positionals ?? [],
        options: formatOptionMetadata(matched.options),
        inputSchema,
      };
    }
    return {
      command: matched.path.join(" "),
      kind: "workflow",
      category: matched.category ?? "Orgs, Databases & Sessions",
      summary: matched.summary,
      ...(matched.description ? { description: matched.description } : {}),
      ...(matched.dispatchValues && matched.dispatchValues.length > 0
        ? { dispatchValues: matched.dispatchValues }
        : {}),
      positionals: matched.positionals ?? [],
      options: formatOptionMetadata(matched.options),
    };
  }

  // Also support looking up any MCP tool (including overridden or expanded tools like `database_manage`) by exact name.
  if (words.length === 1) {
    const spec = findCommand(words[0]!);
    if (spec) {
      return {
        command: spec.name.replaceAll("_", " "),
        kind: "server",
        category: "Orgs, Databases & Sessions",
        summary: spec.title,
        description: spec.description,
        mcpTool: spec.name,
        requiredScopes: spec.requiredScopes,
        annotations: spec.annotations,
        positionals: [],
        options: [],
        inputSchema: z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>,
      };
    }
  }

  throw new FlamingoError("NOT_FOUND", `Unknown command '${joined}'.`, {
    details: { command: joined },
    hint: "Run 'npx @semistrict/flamingo schema --list' or 'npx @semistrict/flamingo search <query>' to discover available commands.",
  });
}

const searchCommand: CliCommand = {
  path: ["search"],
  category: "Docs & Agent Skills (Offline)",
  summary: "Search all CLI commands by intent, keyword, or typo-tolerant query (offline)",
  description:
    "Ranks every bundled workflow and server command locally with BM25, prefix matching, typo tolerance, and curated Flamingo intent synonyms. Zero network and zero credentials required.",
  positionals: [{ name: "query", variadic: true }],
  options: {
    limit: { type: "string", valueName: "number", description: "Maximum number of matching commands to return (default 5)" },
  },
  async run(ctx, { positionals, options }) {
    const query = positionals.join(" ").trim();
    if (!query) {
      throw new FlamingoError("INVALID_QUERY", "Provide a search query.", {
        hint: "Example: npx @semistrict/flamingo search deploy static site",
      });
    }
    const limit = parsePositiveInt(options.limit, "limit") ?? 5;
    const results = searchCliCommands(query, allBundledCommands(), limit);
    printJson(ctx.io, results);
  },
};

const schemaCommand: CliCommand = {
  path: ["schema"],
  category: "Docs & Agent Skills (Offline)",
  summary: "Print exact offline JSON Schema and metadata for any command (or --list all)",
  description:
    "Emits exact machine-readable JSON Schema for bundled server commands and structured option/positional metadata for workflow commands, including requiredScopes, annotations, and mcpTool. Zero network and zero credentials required.",
  positionals: [{ name: "command", optional: true, variadic: true }],
  options: {
    list: { type: "boolean", description: "Print a compact summary of every available command" },
  },
  async run(ctx, { positionals, options }) {
    if (options.list === true || positionals.length === 0) {
      const commands = allBundledCommands().map((cmd) => {
        const spec = cmd.toolName ? findCommand(cmd.toolName) : undefined;
        return {
          command: cmd.path.join(" "),
          kind: spec ? "server" : "workflow",
          category: cmd.category ?? "Orgs, Databases & Sessions",
          summary: cmd.summary,
          ...(cmd.fixedAction ? { fixedAction: cmd.fixedAction } : {}),
          ...(spec
            ? {
                mcpTool: spec.name,
                requiredScopes: spec.requiredScopes,
                annotations: spec.annotations,
              }
            : {}),
        };
      });
      printJson(ctx.io, { commands });
      return;
    }

    printJson(ctx.io, buildCommandSchema(positionals));
  },
};

export const CLI_META_COMMANDS = [searchCommand, schemaCommand] as const;
