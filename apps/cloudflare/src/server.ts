import startHandler from "@tanstack/react-start/server-entry";
import { withDurableObjects, type WorkerBindings } from "./env.ts";
import { handleInboundSyncSocket } from "./sync/handler.ts";
import { handleWorkerApiRequest } from "./worker-api.ts";

export { OrgDO } from "./dos/org-do.ts";
export { UserDO } from "./dos/user-do.ts";
export { MemberDO } from "./dos/member-do.ts";
export { DatabaseDO } from "./dos/database-do.ts";

export default {
  async fetch(request: Request, bindings: WorkerBindings, ctx: ExecutionContext): Promise<Response> {
    const apiResponse = await handleWorkerApiRequest(request, withDurableObjects(bindings, ctx.exports), ctx);
    if (apiResponse) {
      return apiResponse;
    }
    // Server functions get the Worker's `Env` from `serverFnEnv()` (`server/env.server.ts`).
    return await startHandler.fetch(request);
  },
  async connect(socket: Socket, bindings: WorkerBindings, ctx: ExecutionContext): Promise<void> {
    await handleInboundSyncSocket(socket, withDurableObjects(bindings, ctx.exports), ctx);
  },
} satisfies ExportedHandler<WorkerBindings>;
