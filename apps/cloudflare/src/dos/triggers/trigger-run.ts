import { FlamingoError, toFlamingoError, type AuthContext } from "@flamingo/protocol";
import type { TriggerEvent } from "@flamingo/core";
import { databaseCodeRunner } from "../../code/service.ts";
import type { Env } from "../../env.ts";
import { bindingCallSource } from "../binding-call.ts";
import { serviceAuth } from "../service-auth.ts";

/** A run starts no further call after this long, well before the time limit of a run. */
const RUN_BUDGET_MS = 30_000;

const TRIGGER_UID_PREFIX = "sys_trigger:";

/** Who a trigger's calls run for. */
export function triggerAuth(orgId: string, trigger: string): AuthContext {
  return serviceAuth({
    orgId,
    uid: `${TRIGGER_UID_PREFIX}${trigger}`,
    name: `Trigger: ${trigger}`,
    scopes: ["data:read", "data:write", "code:execute"],
  });
}

/** The trigger whose call writes as `auth`, if one does. */
export function callingTrigger(auth: AuthContext): string | null {
  return auth.principalType === "service" && auth.uid?.startsWith(TRIGGER_UID_PREFIX) ? auth.uid.slice(TRIGGER_UID_PREFIX.length) : null;
}

/** How one call went. */
export type TriggerOutcome = { status: "ok" } | { status: "error"; message: string } | { status: "not-run" };

/** Call `env[bindingName][method](event)` for each event, in order, in one run. Never throws. */
export async function runTriggerCalls(
  env: Env,
  site: { orgId: string; databaseId: string },
  call: { trigger: string; bindingName: string; method: string },
  events: readonly TriggerEvent[],
): Promise<TriggerOutcome[]> {
  try {
    const source = bindingCallSource(call.bindingName, call.method, [
      `const events = JSON.parse(${JSON.stringify(JSON.stringify(events))});`,
      `const stopAt = Date.now() + ${RUN_BUDGET_MS};`,
      "const outcomes = [];",
      "for (const event of events) {",
      '  if (outcomes.length > 0 && Date.now() > stopAt) { outcomes.push({ status: "not-run" }); continue; }',
      "  try {",
      "    await call(event);",
      '    outcomes.push({ status: "ok" });',
      "  } catch (err) {",
      "    const message = String((err && err.message) || err);",
      "    console.error(`${event.trigger} failed for ${event.path} (attempt ${event.attempt}): ${message}`);",
      '    outcomes.push({ status: "error", message });',
      "  }",
      "}",
      "return outcomes;",
    ]);
    const { result } = await databaseCodeRunner(env, env.PUBLIC_ORIGIN, site).execute(triggerAuth(site.orgId, call.trigger), source);
    if (!Array.isArray(result) || result.length !== events.length) {
      throw new FlamingoError("INTERNAL_ERROR", "The run did not say how its calls went.");
    }
    return result as TriggerOutcome[];
  } catch (err) {
    const { message } = toFlamingoError(err);
    return events.map(() => ({ status: "error", message }));
  }
}
