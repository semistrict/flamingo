import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import { bindingModule } from "@flamingo/core";
import { databaseCodeRunner, databaseCodeRuntime } from "../../code/service.ts";
import { bindingCallSource, isCallableMethod } from "../binding-call.ts";
import { serviceAuth } from "../service-auth.ts";
import {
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

/** The source of a run that calls `env[bindingName][method](...args)`. */
export function buildScheduleRunnerSource(bindingName: string, method: string, args: readonly unknown[]): string {
  return bindingCallSource(bindingName, method, [`return await call(...JSON.parse(${JSON.stringify(JSON.stringify(args))}));`]);
}

export function buildScheduleServiceAuth(
  orgId: string,
  schedule: { id: string; name: string },
): AuthContext {
  return serviceAuth({
    orgId,
    uid: `sys_schedule:${schedule.id}`,
    name: `Schedule: ${schedule.name}`,
    scopes: ["data:read", "data:write", "code:execute"],
  });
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

  if (!isCallableMethod(method)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Method '${method}' cannot be scheduled on binding '${bindingName}'.`,
      {
        details: { bindingName, method },
        hint: "Choose an exported domain method on the binding class (not 'then' or 'fetch').",
      },
    );
  }

  const storedBindings = await deps.listCodeBindings(auth);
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

  const schedulableMethods = inspected.methods.filter(isCallableMethod);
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
