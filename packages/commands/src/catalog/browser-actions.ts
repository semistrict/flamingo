import { z } from "zod";
import { PREVIEW_DEVICE_PRESETS, PreviewRoleUserInputSchema } from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { READ_ONLY } from "./shared.ts";
import {
  BROWSER_ACTION,
  browserAsRoles,
  browserAsUser,
  browserElementRef,
  browserSessionId,
} from "./browser-shared.ts";

export const BROWSER_INSPECT_SESSION_COMMANDS = [
  defineCommand({
    name: "browser_take_screenshot",
    title: "Take Browser Screenshot",
    description:
      "Capture a PNG or JPEG screenshot of the current preview viewport, the full scrollable page (fullPage: true), or a specific element by [ref=eN]. Use browser_snapshot for interactive refs.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      type: z.enum(["png", "jpeg"]).optional().describe("Image format ('png' default, or 'jpeg')."),
      raw: z.boolean().optional().describe("Return uncompressed PNG (overrides type)."),
      fullPage: z.boolean().optional().describe("Capture full scrollable height up to 12000px (cannot combine with ref)."),
      element: z.string().optional().describe("Human-readable element description when capturing a specific element."),
      ref: z.string().min(1).optional().describe("Exact target element ref from browser_snapshot to screenshot only that element."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserTakeScreenshot(auth, input),
    formatResult: (result) => {
      const { screenshotBase64, ...meta } = result;
      return [
        { type: "text", text: JSON.stringify(meta, null, 2) },
        { type: "image", data: screenshotBase64, mimeType: result.mimeType },
      ];
    },
  }),

  defineCommand({
    name: "browser_console_messages",
    title: "Get Browser Console Messages",
    description: "Return console logs and uncaught pageErrors captured in the active preview browser tab.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      level: z
        .enum(["error", "warning", "info", "debug"])
        .optional()
        .describe("Minimum severity level to return ('error', 'warning', 'info' default, or 'debug')."),
      clear: z.boolean().optional().describe("Clear buffered console messages after returning them."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserConsoleMessages(auth, input),
  }),

  defineCommand({
    name: "browser_network_requests",
    title: "List Browser Network Requests",
    description:
      "Return network requests recorded in the active preview browser tab (including HTTP failures and sandbox-blocked requests with redacted sandbox tokens).",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      includeStatic: z
        .boolean()
        .optional()
        .describe("Include successful static assets (images, fonts, scripts, styles). Defaults to false (dynamic + failed/blocked only)."),
      clear: z.boolean().optional().describe("Clear recorded network requests after returning them."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserNetworkRequests(auth, input),
  }),

  defineCommand({
    name: "browser_evaluate",
    title: "Evaluate JavaScript in Page",
    description:
      "Evaluate JavaScript with top-level await, multiple statements or a function expression (`() => ...` or `(element) => ...` when ref is provided) strictly inside the sandboxed preview page frame and return its JSON result.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      function: z.string().min(1).describe("JavaScript function expression: `() => { ... }` or `(element) => { ... }` when ref is provided."),
      element: z.string().optional().describe("Human-readable element description when ref is provided."),
      ref: z.string().min(1).optional().describe("Optional target element ref from browser_snapshot passed as the argument."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserEvaluate(auth, input),
  }),

  defineCommand({
    name: "browser_wait_for",
    title: "Wait For Condition",
    description: "Wait for text to appear, text to disappear, or a specified number of seconds to pass, then return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      time: z.number().min(0).max(30).optional().describe("Duration to wait in seconds (0..30)."),
      text: z.string().min(1).optional().describe("Visible text to wait for to appear."),
      textGone: z.string().min(1).optional().describe("Visible text to wait for to disappear."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserWaitFor(auth, input),
  }),

  defineCommand({
    name: "browser_handle_dialog",
    title: "Configure / Handle Dialog",
    description:
      "Configure how the next JavaScript alert/confirm/prompt dialog triggered during a subsequent browser tool action on the active preview tab is handled (accept or dismiss, with optional promptText). Applies to dialogs raised while attached during tool turns, not asynchronous timers firing while disconnected.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      accept: z.boolean().describe("True to accept the dialog, false to dismiss it."),
      promptText: z.string().optional().describe("Text to enter when accepting a prompt() dialog."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserHandleDialog(auth, input),
  }),

  defineCommand({
    name: "browser_file_upload",
    title: "Upload Files to File Input",
    description: "Populate an <input type=\"file\"> referenced by [ref=eN] with base64-encoded file payloads and dispatch input/change events.",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      files: z
        .array(
          z.object({
            name: z.string().min(1).describe("Filename (e.g. 'avatar.png')."),
            mimeType: z.string().min(1).describe("MIME type (e.g. 'image/png' or 'text/plain')."),
            contentBase64: z.string().describe("Base64-encoded file bytes."),
          }),
        )
        .min(1)
        .max(10),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserFileUpload(auth, input),
  }),

  defineCommand({
    name: "browser_resize",
    title: "Resize Preview Viewport",
    description: "Resize the preview browser viewport (or switch device preset / colorScheme) and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      width: z.number().int().min(240).max(1920).optional().describe("New viewport width in CSS pixels (240..1920)."),
      height: z.number().int().min(240).max(2400).optional().describe("New viewport height in CSS pixels (240..2400)."),
      device: z.enum(PREVIEW_DEVICE_PRESETS).optional().describe("Switch to a simulated device preset."),
      colorScheme: z.enum(["dark", "light"]).optional().describe("Switch emulated prefers-color-scheme ('dark' or 'light')."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.browserResize(auth, input),
  }),

  defineCommand({
    name: "browser_tabs",
    title: "Manage Preview Browser Tabs",
    description: "List, open, select, or close tabs in the active preview browser session.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      action: z.enum(["list", "new", "select", "close"]).describe("Tab operation: 'list', 'new', 'select', or 'close'."),
      index: z.number().int().min(0).optional().describe("Zero-based tab index (required for 'select', optional for 'close')."),
      databaseId: z.string().min(1).optional().describe("Optional target database ID when opening a new tab."),
      route: z.string().min(1).max(2048).optional().describe("Optional database-relative route when opening a new tab."),
      html: z.string().min(1).max(512_000).optional().describe("Optional inline HTML when opening a new tab."),
      url: z.string().min(1).max(2048).optional().describe("Optional Flamingo site URL when opening a new tab."),
      asRoles: browserAsRoles,
      asUser: browserAsUser,
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserTabs(auth, input),
  }),

  defineCommand({
    name: "browser_set_role",
    title: "Switch Preview Role (Test As User/Role)",
    description: [
      "Database owner only: switch the active preview tab to interact as another role (e.g. roles: ['member'], ['viewer'], ['editor'], or []) and optional simulated user identity, reloading the page with Security Rules enforced.",
      "Pass roles: null to reset back to the real logged-in user's identity and roles.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      roles: z
        .array(z.string().min(1))
        .nullable()
        .describe("Exact roles to simulate (e.g. ['member'], ['viewer'], ['editor']), or null to reset to the logged-in user."),
      user: PreviewRoleUserInputSchema.optional().describe("Optional simulated viewer UID, displayName, and principalType (ignored when roles is null)."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.browserSetRole(auth, input),
  }),

  defineCommand({
    name: "browser_close",
    title: "Close Preview Browser",
    description: "Close the active preview browser session and release its remote Chromium resources.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: (backend, auth, input) => backend.browserClose(auth, input),
  }),
] as const;
