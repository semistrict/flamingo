import { BINDING_NAME_RE, FlamingoError, FORBIDDEN_SCHEDULE_METHODS, RESERVED_ENV_NAMES, SCHEDULE_METHOD_RE } from "@flamingo/protocol";

/** Methods of a binding that Flamingo never calls by itself (schedules and triggers). */
const UNCALLABLE_METHODS: ReadonlySet<string> = new Set([...FORBIDDEN_SCHEDULE_METHODS, "then", "fetch"]);

export const isCallableMethod = (method: string): boolean => SCHEDULE_METHOD_RE.test(method) && !UNCALLABLE_METHODS.has(method);

/**
 * The source of a run that calls a method of a stored binding, for the Dynamic Worker Loader:
 * `body` calls it as `call(...args)`. Both names are checked, since they become code.
 */
export function bindingCallSource(bindingName: string, method: string, body: readonly string[]): string {
  if (!BINDING_NAME_RE.test(bindingName) || RESERVED_ENV_NAMES.has(bindingName)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding name '${bindingName}'.`);
  }
  if (!isCallableMethod(method)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding method '${method}'.`);
  }
  return [
    "export default async function (env) {",
    `  const binding = env[${JSON.stringify(bindingName)}];`,
    `  if (!binding) throw new Error("Stored binding ${bindingName} is not available in env.");`,
    `  const call = (...args) => binding[${JSON.stringify(method)}](...args);`,
    ...body.map((line) => `  ${line}`),
    "}",
  ].join("\n");
}
