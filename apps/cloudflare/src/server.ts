import startHandler from "@tanstack/react-start/server-entry";
import { withDurableObjects, type WorkerBindings } from "./env.ts";
import { handleSsrGate } from "./ssr-gate.ts";
import { handleWorkerApiRequest } from "./worker-api.ts";

export { OrgDO } from "./dos/org-do.ts";
export { UserDO } from "./dos/user-do.ts";
export { MemberDO } from "./dos/member-do.ts";
export { DatabaseDO } from "./dos/database-do.ts";

export default {
  async fetch(request: Request, bindings: WorkerBindings, ctx: ExecutionContext): Promise<Response> {
    const env = withDurableObjects(bindings, ctx.exports);
    const apiResponse = await handleWorkerApiRequest(request, env, ctx);
    if (apiResponse) {
      return apiResponse;
    }

    const gated = handleSsrGate(request, env);
    if (gated) {
      return gated;
    }

    // Server functions get the Worker's `Env` from `serverFnEnv()` (`server/env.server.ts`).
    return await startHandler.fetch(request);
  },
} satisfies ExportedHandler<WorkerBindings>;
