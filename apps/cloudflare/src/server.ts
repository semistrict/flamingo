import startHandler from "@tanstack/react-start/server-entry";
import type { Env } from "./env.ts";
import { handleWorkerApiRequest } from "./worker-api.ts";

export { OrgDO } from "./dos/org-do.ts";
export { UserDO } from "./dos/user-do.ts";
export { MemberDO } from "./dos/member-do.ts";
export { DatabaseDO } from "./dos/database-do.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const apiResponse = await handleWorkerApiRequest(request, env, ctx);
    if (apiResponse) {
      return apiResponse;
    }
    return await startHandler.fetch(request);
  },
} satisfies ExportedHandler<Env>;
