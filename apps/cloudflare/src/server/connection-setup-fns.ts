import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { toFlamingoError } from "@flamingo/protocol";
import { connectionToSetUp, type ConnectionsDashboard } from "@/sites/connections.ts";
import { toPublicSessionUser, type PublicSessionUser } from "./console-fns.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession, resolveServerFnAuth } from "./session.server.ts";
import { siteFramedPageHeaders } from "./site-framed-page.server.ts";

export type SiteConnectionSetupState =
  | { status: "signed_out" }
  | { status: "failed"; message: string }
  /** The connection exists by now: only the site's access to it may still be missing. */
  | { status: "exists" }
  | {
      status: "needed";
      session: PublicSessionUser;
      origin: string;
      workloadIssuer: string;
      request: ConnectionsDashboard["requests"][number];
    };

/** The form that sets up the connection one site asks for, shown in that site's own dialog. */
export const getSiteConnectionSetup = createServerFn({ method: "GET" })
  .validator((input: { siteId: string; apiId: string }) => ({
    siteId: String(input.siteId),
    apiId: String(input.apiId),
  }))
  .handler(async ({ data }): Promise<SiteConnectionSetupState> => {
    const env = serverFnEnv();
    siteFramedPageHeaders(env);
    const request = getRequest();
    const { origin } = new URL(request.url);
    try {
      const session = await readServerFnSession(request, env);
      if (!session) return { status: "signed_out" };
      const auth = await resolveServerFnAuth(request, env, session);
      const setup = await connectionToSetUp(env, origin, auth, data.siteId, data.apiId);
      if (!setup.request) return { status: "exists" };
      return {
        status: "needed",
        session: toPublicSessionUser(session),
        origin,
        workloadIssuer: setup.workloadIdentityIssuer,
        request: setup.request,
      };
    } catch (err) {
      const { message, hint } = toFlamingoError(err);
      return { status: "failed", message: hint ? `${message} ${hint}` : message };
    }
  });
