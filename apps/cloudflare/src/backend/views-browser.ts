import type { FlamingoBackend } from "@flamingo/commands";
import { createId, FlamingoError } from "@flamingo/protocol";
import { PreviewBrowserService } from "../sites/browser-session.ts";
import { preparePageExpression } from "../sites/page-expression.ts";
import { requireFlamingoSignIn } from "../trusted-issuers/issuers.ts";
import type { BackendContext } from "./helpers.ts";

type ViewsBrowserMethods = Pick<
  FlamingoBackend,
  | "views"
  | "agentSessions"
  | "thread"
  | "sessionsManage"
  | "browserNavigate"
  | "browserNavigateBack"
  | "browserNavigateForward"
  | "browserReload"
  | "browserSnapshot"
  | "browserClick"
  | "browserHover"
  | "browserDrag"
  | "browserType"
  | "browserFillForm"
  | "browserSelectOption"
  | "browserPressKey"
  | "browserMouseMoveXy"
  | "browserMouseClickXy"
  | "browserMouseDragXy"
  | "browserTakeScreenshot"
  | "browserConsoleMessages"
  | "browserNetworkRequests"
  | "browserEvaluate"
  | "browserWaitFor"
  | "browserHandleDialog"
  | "browserFileUpload"
  | "browserResize"
  | "browserTabs"
  | "browserSetRole"
  | "browserClose"
>;

export function buildViewsBrowserBackend(ctx: BackendContext): ViewsBrowserMethods {
  const { env, origin, thread, dbStub } = ctx;
  const previewBrowser = new PreviewBrowserService(env, origin);

  return {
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
          evaluate: (expression, timeoutMs, ref) => db.directView(auth, name, {
            action: "eval", expression: preparePageExpression(expression), timeoutMs, ref,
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
    sessionsManage: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      switch (input.action) {
        case "create":
          return db.createSession(auth, {
            id: input.sessionId,
            agentId: input.agentId ?? auth.uid ?? createId("agent"),
            participants: input.participants ?? [],
            metadata: input.metadata ?? {},
          });
        case "get":
          if (!input.sessionId) {
            throw new FlamingoError("INVALID_QUERY", "sessionId is required for action='get'.");
          }
          return db.getSession(auth, input.sessionId);
        case "add_participant":
          if (!input.sessionId || !input.participantId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "sessionId and participantId are required for action='add_participant'.",
            );
          }
          return db.addSessionParticipant(auth, input.sessionId, input.participantId);
        case "remove_participant":
          if (!input.sessionId || !input.participantId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "sessionId and participantId are required for action='remove_participant'.",
            );
          }
          return db.removeSessionParticipant(auth, input.sessionId, input.participantId);
        case "close":
          if (!input.sessionId) {
            throw new FlamingoError("INVALID_QUERY", "sessionId is required for action='close'.");
          }
          return db.closeSession(auth, input.sessionId);
      }
    },
    browserNavigate: (auth, input) => previewBrowser.navigate(auth, input),
    browserNavigateBack: (auth, input) => previewBrowser.navigateBack(auth, input),
    browserNavigateForward: (auth, input) => previewBrowser.navigateForward(auth, input),
    browserReload: (auth, input) => previewBrowser.reload(auth, input),
    browserSnapshot: (auth, input) => previewBrowser.snapshot(auth, input),
    browserClick: (auth, input) => previewBrowser.click(auth, input),
    browserHover: (auth, input) => previewBrowser.hover(auth, input),
    browserDrag: (auth, input) => previewBrowser.drag(auth, input),
    browserType: (auth, input) => previewBrowser.type(auth, input),
    browserFillForm: (auth, input) => previewBrowser.fillForm(auth, input),
    browserSelectOption: (auth, input) => previewBrowser.selectOption(auth, input),
    browserPressKey: (auth, input) => previewBrowser.pressKey(auth, input),
    browserMouseMoveXy: (auth, input) => previewBrowser.mouseMoveXy(auth, input),
    browserMouseClickXy: (auth, input) => previewBrowser.mouseClickXy(auth, input),
    browserMouseDragXy: (auth, input) => previewBrowser.mouseDragXy(auth, input),
    browserTakeScreenshot: (auth, input) => previewBrowser.takeScreenshot(auth, input),
    browserConsoleMessages: (auth, input) => previewBrowser.consoleMessages(auth, input),
    browserNetworkRequests: (auth, input) => previewBrowser.networkRequests(auth, input),
    browserEvaluate: (auth, input) => previewBrowser.evaluate(auth, {
      ...input, function: preparePageExpression(input.function),
    }),
    browserWaitFor: (auth, input) => previewBrowser.waitFor(auth, input),
    browserHandleDialog: (auth, input) => previewBrowser.handleDialog(auth, input),
    browserFileUpload: (auth, input) => previewBrowser.fileUpload(auth, input),
    browserResize: (auth, input) => previewBrowser.resize(auth, input),
    browserTabs: (auth, input) => previewBrowser.tabs(auth, input),
    browserSetRole: (auth, input) => previewBrowser.setRole(auth, input),
    browserClose: (auth, input) => previewBrowser.close(auth, input),
  };
}
