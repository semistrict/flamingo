import type { FlamingoBackend } from "@flamingo/commands";
import { FlamingoError } from "@flamingo/protocol";
import { preparePageExpression } from "../sites/page-expression.ts";
import { previewPage } from "../sites/preview.ts";
import { submitSitePreview } from "../sites/submit-preview.ts";
import { requireFlamingoSignIn } from "../trusted-issuers/issuers.ts";
import type { BackendContext } from "./helpers.ts";

type ViewsBrowserMethods = Pick<FlamingoBackend, "views" | "agentSessions" | "thread" | "sitePreview" | "siteSetPreview">;

export function buildViewsBrowserBackend(ctx: BackendContext): ViewsBrowserMethods {
  const { env, origin, thread, dbStub } = ctx;

  return {
    sitePreview: (auth, input) => previewPage(env, origin, auth, input),
    siteSetPreview: (auth, input) => submitSitePreview(env, auth, input),
    views: (auth, databaseId) => {
      if (!thread || !auth.session) throw new FlamingoError("NOT_FOUND", "Start a session in this thread first.");
      const db = dbStub(auth, databaseId);
      return {
        open: async (route, name, control) => {
          requireFlamingoSignIn(env, auth, "Opening a page in a browser of its own");
          const base = "/sites/" + encodeURIComponent(auth.orgId) + "/" + encodeURIComponent(databaseId);
          const url = new URL(base + route, origin);
          const { invitation, ...view } = await db.inviteView(auth, url.pathname.slice(base.length), name, control);
          url.hash = "flamingo-view=" + invitation;
          return { ...view, url: url.href };
        },
        list: () => db.listViews(auth),
        current: (name) => ({
          read: () => db.directView(auth, name, { action: "read" }),
          snapshot: () => db.directView(auth, name, { action: "snapshot" }),
          click: (target) => db.directView(auth, name, { ...target, action: "click" }),
          evaluate: (expression, timeoutMs, ref) =>
            db.directView(auth, name, {
              action: "eval",
              expression: preparePageExpression(expression),
              timeoutMs,
              ref,
            }),
          edit: (edit) => db.directView(auth, name, { action: "edit", edit }),
          point: (target) => db.directView(auth, name, { ...target, action: "point" }),
        }),
      };
    },
    agentSessions: (auth, databaseId) => dbStub(auth, databaseId).listAgentSessions(auth),
    thread: (auth, databaseId) => {
      if (!thread) {
        throw new FlamingoError("INVALID_QUERY", "No harness thread detected.", {
          hint: "Set FLAMINGO_SESSION to a stable, unique name for this thread.",
        });
      }
      const db = dbStub(auth, databaseId);
      return {
        start: (name) => db.startThread(auth, thread, name),
        status: () => db.threadStatus(auth, thread),
        end: () => db.endThread(auth, thread),
      };
    },
  };
}
