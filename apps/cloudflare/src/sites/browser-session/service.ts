import type {
  AuthContext,
  BrowserClickInput,
  BrowserCloseResult,
  BrowserConsoleMessagesInput,
  BrowserConsoleResult,
  BrowserDialogResult,
  BrowserDragInput,
  BrowserEvaluateInput,
  BrowserEvaluateResult,
  BrowserFileUploadInput,
  BrowserFillFormInput,
  BrowserHandleDialogInput,
  BrowserHoverInput,
  BrowserMouseClickInput,
  BrowserMouseDragInput,
  BrowserMouseMoveInput,
  BrowserNavigateInput,
  BrowserNetworkRequestsInput,
  BrowserNetworkResult,
  BrowserPressKeyInput,
  BrowserResizeInput,
  BrowserScreenshotResult,
  BrowserSelectOptionInput,
  BrowserSessionInput,
  BrowserSetRoleInput,
  BrowserSnapshotInput,
  BrowserSnapshotResult,
  BrowserTabsInput,
  BrowserTabsResult,
  BrowserTakeScreenshotInput,
  BrowserTypeInput,
  BrowserWaitForInput,
} from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import { defaultConnector, type PreviewBrowserConnector } from "./connector.ts";
import * as diagnostics from "./diagnostics.ts";
import * as interactions from "./interactions.ts";
import { PreviewSessionRunner, type PreviewBrowserServiceOptions } from "./lease-runner.ts";
import * as navigation from "./navigation.ts";
import { tabs as runTabs } from "./tabs.ts";

export class PreviewBrowserService {
  private readonly runner: PreviewSessionRunner;

  constructor(
    env: Env,
    origin: string,
    connector: PreviewBrowserConnector = defaultConnector,
    options?: PreviewBrowserServiceOptions,
  ) {
    this.runner = new PreviewSessionRunner(env, origin, connector, options);
  }

  /* ----------------------------- Navigation ----------------------------- */

  navigate(auth: AuthContext, input: BrowserNavigateInput): Promise<BrowserSnapshotResult> {
    return navigation.navigate(this.runner, auth, input);
  }

  navigateBack(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult> {
    return navigation.navigateBack(this.runner, auth, input);
  }

  navigateForward(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult> {
    return navigation.navigateForward(this.runner, auth, input);
  }

  reload(auth: AuthContext, input: BrowserSessionInput): Promise<BrowserSnapshotResult> {
    return navigation.reload(this.runner, auth, input);
  }

  /* ----------------------------- Snapshot & Interaction ----------------------------- */

  snapshot(auth: AuthContext, input: BrowserSnapshotInput): Promise<BrowserSnapshotResult> {
    return interactions.snapshot(this.runner, auth, input);
  }

  click(auth: AuthContext, input: BrowserClickInput): Promise<BrowserSnapshotResult> {
    return interactions.click(this.runner, auth, input);
  }

  hover(auth: AuthContext, input: BrowserHoverInput): Promise<BrowserSnapshotResult> {
    return interactions.hover(this.runner, auth, input);
  }

  drag(auth: AuthContext, input: BrowserDragInput): Promise<BrowserSnapshotResult> {
    return interactions.drag(this.runner, auth, input);
  }

  type(auth: AuthContext, input: BrowserTypeInput): Promise<BrowserSnapshotResult> {
    return interactions.type(this.runner, auth, input);
  }

  fillForm(auth: AuthContext, input: BrowserFillFormInput): Promise<BrowserSnapshotResult> {
    return interactions.fillForm(this.runner, auth, input);
  }

  selectOption(auth: AuthContext, input: BrowserSelectOptionInput): Promise<BrowserSnapshotResult> {
    return interactions.selectOption(this.runner, auth, input);
  }

  pressKey(auth: AuthContext, input: BrowserPressKeyInput): Promise<BrowserSnapshotResult> {
    return interactions.pressKey(this.runner, auth, input);
  }

  /* ----------------------------- Coordinate Mouse Tools ----------------------------- */

  mouseMoveXy(auth: AuthContext, input: BrowserMouseMoveInput): Promise<BrowserSnapshotResult> {
    return interactions.mouseMoveXy(this.runner, auth, input);
  }

  mouseClickXy(auth: AuthContext, input: BrowserMouseClickInput): Promise<BrowserSnapshotResult> {
    return interactions.mouseClickXy(this.runner, auth, input);
  }

  mouseDragXy(auth: AuthContext, input: BrowserMouseDragInput): Promise<BrowserSnapshotResult> {
    return interactions.mouseDragXy(this.runner, auth, input);
  }

  /* ----------------------------- Screenshot, Console, Network, Evaluate ----------------------------- */

  takeScreenshot(auth: AuthContext, input: BrowserTakeScreenshotInput): Promise<BrowserScreenshotResult> {
    return diagnostics.takeScreenshot(this.runner, auth, input);
  }

  consoleMessages(auth: AuthContext, input: BrowserConsoleMessagesInput): Promise<BrowserConsoleResult> {
    return diagnostics.consoleMessages(this.runner, auth, input);
  }

  networkRequests(auth: AuthContext, input: BrowserNetworkRequestsInput): Promise<BrowserNetworkResult> {
    return diagnostics.networkRequests(this.runner, auth, input);
  }

  evaluate(auth: AuthContext, input: BrowserEvaluateInput): Promise<BrowserEvaluateResult> {
    return diagnostics.evaluate(this.runner, auth, input);
  }

  waitFor(auth: AuthContext, input: BrowserWaitForInput): Promise<BrowserSnapshotResult> {
    return diagnostics.waitFor(this.runner, auth, input);
  }

  /* ----------------------------- Dialogs, File Upload, Resize, Roles, Tabs, Close ----------------------------- */

  handleDialog(auth: AuthContext, input: BrowserHandleDialogInput): Promise<BrowserDialogResult> {
    return interactions.handleDialog(this.runner, auth, input);
  }

  fileUpload(auth: AuthContext, input: BrowserFileUploadInput): Promise<BrowserSnapshotResult> {
    return interactions.fileUpload(this.runner, auth, input);
  }

  resize(auth: AuthContext, input: BrowserResizeInput): Promise<BrowserSnapshotResult> {
    return interactions.resize(this.runner, auth, input);
  }

  setRole(auth: AuthContext, input: BrowserSetRoleInput): Promise<BrowserSnapshotResult> {
    return interactions.setRole(this.runner, auth, input);
  }

  tabs(auth: AuthContext, input: BrowserTabsInput): Promise<BrowserTabsResult> {
    return runTabs(this.runner, auth, input);
  }

  close(auth: AuthContext, input: BrowserSessionInput = {}): Promise<BrowserCloseResult> {
    return this.runner.close(auth, input);
  }
}
