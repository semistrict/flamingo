import {
  FlamingoError,
  toFlamingoError,
  type AuthContext,
} from "@flamingo/protocol";
import { databaseCodeRunner } from "../../code/service.ts";
import type { Env } from "../../env.ts";
import {
  GATEKEEPER_DISCOVERY_TIMEOUT_MS,
  MISSING_LIST_RESOURCES_RE,
  type DatabaseScope,
  type DiscoveryResult,
} from "./types.ts";
import {
  sanitizeGatekeeperErrorMessage,
  sanitizeGatekeeperResources,
} from "./validation.ts";

export async function discoverGatekeeperResources(
  env: Env,
  origin: string,
  scope: DatabaseScope,
  auth: AuthContext,
  bindingName: string,
  kind: string,
): Promise<DiscoveryResult> {
  const missingMsg = `Gatekeeper binding '${bindingName}' does not expose listResources(kind).`;
  const timeoutMsg = `Gatekeeper binding '${bindingName}' timed out while listing resources.`;
  const runner = databaseCodeRunner(env, origin, scope);
  let conn: Awaited<ReturnType<typeof runner.connect>> | null = null;
  try {
    conn = await runner.connect(auth);
    if (!conn.bindings.includes(bindingName)) {
      return { ok: false, error: missingMsg };
    }
    const binding = (await conn.binding(bindingName)) as {
      listResources?: (kind: string) => Promise<unknown>;
    };
    if (typeof binding?.listResources !== "function") {
      return { ok: false, error: missingMsg };
    }

    let rawResult: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const rpcCall = Promise.resolve(binding.listResources(kind));
      rpcCall.then(
        (lateResult) => {
          if (timedOut && lateResult && (typeof lateResult === "object" || typeof lateResult === "function")) {
            (lateResult as Partial<Disposable>)[Symbol.dispose]?.();
          }
        },
        () => {},
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new FlamingoError("CODE_TIMEOUT", timeoutMsg));
        }, GATEKEEPER_DISCOVERY_TIMEOUT_MS);
      });
      rawResult = await Promise.race([rpcCall, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    let cloned: unknown;
    try {
      cloned = structuredClone(rawResult);
    } catch {
      return { ok: false, error: `Gatekeeper binding '${bindingName}' returned an invalid resource list.` };
    } finally {
      if (rawResult && (typeof rawResult === "object" || typeof rawResult === "function")) {
        (rawResult as Partial<Disposable>)[Symbol.dispose]?.();
      }
    }

    if (!Array.isArray(cloned)) {
      return { ok: false, error: `Gatekeeper binding '${bindingName}' returned an invalid resource list.` };
    }
    return { ok: true, items: sanitizeGatekeeperResources(cloned) };
  } catch (err) {
    const flg = toFlamingoError(err);
    const msg = flg.message || "";
    if (
      (err instanceof TypeError || flg.code === "CODE_ERROR" || flg.code === "INTERNAL_ERROR") &&
      MISSING_LIST_RESOURCES_RE.test(msg)
    ) {
      return { ok: false, error: missingMsg };
    }
    if (flg.code === "CODE_TIMEOUT") {
      return { ok: false, error: timeoutMsg };
    }
    if (flg.code === "FORBIDDEN_SCOPE") {
      return { ok: false, error: flg.message };
    }
    return { ok: false, error: sanitizeGatekeeperErrorMessage(bindingName, msg) };
  } finally {
    await conn?.close().catch(() => undefined);
  }
}
