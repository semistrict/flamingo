import {
  BINDING_NAME_RE,
  FORBIDDEN_SCHEDULE_METHODS,
  FlamingoError,
  RESERVED_ENV_NAMES,
  SCHEDULE_METHOD_RE,
  doNames,
  type AuthContext,
} from "@flamingo/protocol";
import { bindingModule, type StoredBinding } from "@flamingo/core";
import { databaseCodeRunner, databaseCodeRuntime } from "../../code/service.ts";
import {
  DISALLOWED_SCHEDULE_METHODS,
  MAX_RESULT_PREVIEW_LENGTH,
  safeParseArgs,
  type DatabaseSchedulesDependencies,
  type DatabaseSchedulesMeta,
  type ScheduleRow,
} from "./types.ts";

export function formatResultPreview(value: unknown): string | null {
  if (value === undefined) return null;
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      const serialized = JSON.stringify(value);
      text = serialized === undefined ? String(value) : serialized;
    } catch {
      text = String(value);
    }
  }
  if (text.length <= MAX_RESULT_PREVIEW_LENGTH) return text;
  return `${text.slice(0, MAX_RESULT_PREVIEW_LENGTH - 1)}…`;
}

/**
 * Build a minimal, injection-safe ESM runner module that invokes `env[bindingName][method](...args)`
 * inside the Dynamic Worker Loader isolate.
 */
export function buildScheduleRunnerSource(
  bindingName: string,
  method: string,
  args: readonly unknown[],
): string {
  if (!BINDING_NAME_RE.test(bindingName) || RESERVED_ENV_NAMES.has(bindingName)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding name '${bindingName}'.`);
  }
  if (
    !SCHEDULE_METHOD_RE.test(method) ||
    FORBIDDEN_SCHEDULE_METHODS.has(method) ||
    DISALLOWED_SCHEDULE_METHODS.has(method)
  ) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding method '${method}'.`);
  }
  const bindingLiteral = JSON.stringify(bindingName);
  const methodLiteral = JSON.stringify(method);
  const argsJson = JSON.stringify(args);
  return [
    "export default async function (env) {",
    `  const binding = env[${bindingLiteral}];`,
    "  if (!binding) {",
    `    throw new Error(\`Stored binding \${${bindingLiteral}} is not available in env.\`);`,
    "  }",
    `  const args = JSON.parse(${JSON.stringify(argsJson)});`,
    `  return await binding[${methodLiteral}](...args);`,
    "}",
  ].join("\n");
}

export function buildScheduleServiceAuth(
  orgId: string,
  schedule: { id: string; name: string },
): AuthContext {
  return {
    orgId,
    principalType: "service",
    uid: `sys_schedule:${schedule.id}`,
    issuer: null,
    member: null,
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: {
      name: `Schedule: ${schedule.name}`,
      actorType: "system",
    },
    scopes: ["data:read", "data:write", "code:execute"],
    bindingId: null,
  };
}

function assertBindingExistsSync(deps: DatabaseSchedulesDependencies, bindingName: string): void {
  if (!deps.hasStoredBindingSync(bindingName)) {
    throw new FlamingoError(
      "NOT_FOUND",
      `Stored binding '${bindingName}' does not exist in this database.`,
      {
        details: { bindingName },
        hint: "Create the binding in flamingo:bindings before scheduling it.",
      },
    );
  }
}

export async function assertBindingMethodExists(
  deps: DatabaseSchedulesDependencies,
  meta: DatabaseSchedulesMeta,
  auth: AuthContext,
  bindingName: string,
  method: string,
): Promise<void> {
  assertBindingExistsSync(deps, bindingName);

  if (DISALLOWED_SCHEDULE_METHODS.has(method)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Method '${method}' cannot be scheduled on binding '${bindingName}'.`,
      {
        details: { bindingName, method },
        hint: "Choose an exported domain method on the binding class (not 'then' or 'fetch').",
      },
    );
  }

  const dbStub = deps.env.DATABASE_DO.getByName(doNames.database(meta.orgId, meta.databaseId));
  const rawBindings = await dbStub.listCodeBindings(auth);
  let storedBindings: StoredBinding[];
  try {
    storedBindings = structuredClone(rawBindings) as StoredBinding[];
  } finally {
    (rawBindings as Partial<Disposable> | null)?.[Symbol.dispose]?.();
  }

  const stored = storedBindings.find((entry) => entry.name === bindingName);
  if (!stored) {
    throw new FlamingoError(
      "NOT_FOUND",
      `Stored binding '${bindingName}' does not exist in this database.`,
      {
        details: { bindingName },
        hint: "Create the binding in flamingo:bindings before scheduling it.",
      },
    );
  }

  const runtime = databaseCodeRuntime(deps.env, {
    orgId: meta.orgId,
    databaseId: meta.databaseId,
  });
  const inspected = await runtime.inspect(await bindingModule(stored.definition.source));
  if ("thrown" in inspected) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Binding '${bindingName}' does not load: ${inspected.thrown.name}: ${inspected.thrown.message}`,
      {
        details: { bindingName, method },
        hint: "Fix the binding module before scheduling it.",
      },
    );
  }

  const schedulableMethods = inspected.methods.filter(
    (name) => !DISALLOWED_SCHEDULE_METHODS.has(name),
  );
  if (!schedulableMethods.includes(method)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Binding '${bindingName}' does not export a schedulable method named '${method}'.`,
      {
        details: { bindingName, method, availableMethods: schedulableMethods },
        hint:
          schedulableMethods.length > 0
            ? `Available methods on ${bindingName}: ${schedulableMethods.join(", ")}.`
            : `Binding '${bindingName}' has no schedulable exported methods.`,
      },
    );
  }
}

export async function invokeScheduledBinding(
  deps: DatabaseSchedulesDependencies,
  meta: DatabaseSchedulesMeta,
  serviceAuth: AuthContext,
  row: ScheduleRow,
): Promise<string | null> {
  const args = safeParseArgs(row.args_json);
  const runnerSource = buildScheduleRunnerSource(row.binding_name, row.method, args);
  const runner = databaseCodeRunner(deps.env, deps.env.PUBLIC_ORIGIN, {
    orgId: meta.orgId,
    databaseId: meta.databaseId,
  });
  const outcome = await runner.execute(serviceAuth, runnerSource);
  return formatResultPreview(outcome.result);
}
