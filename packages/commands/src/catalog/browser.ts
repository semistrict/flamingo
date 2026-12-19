import { z } from "zod";
import { PREVIEW_DEVICE_PRESETS } from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { READ_ONLY } from "./shared.ts";
import {
  BROWSER_ACTION,
  browserAsRoles,
  browserAsUser,
  browserElementRef,
  browserSessionId,
} from "./browser-shared.ts";

/* ----------------------------- Interactive Preview Browser (Playwright-MCP style) ----------------------------- */

export const BROWSER_INTERACTION_COMMANDS = [
  defineCommand({
    name: "browser_navigate",
    title: "Navigate Preview Browser",
    description: [
      "Open (or reuse) a persistent headless preview browser session and navigate to a Flamingo hosted page ({ databaseId, route }), draft HTML inside a database sandbox ({ databaseId, html }), standalone inline HTML ({ html }), or a Flamingo site URL ({ url }).",
      "Returns a structured ARIA accessibility snapshot with [ref=eN] element references for subsequent browser_* calls.",
      "By default interacts as the logged-in user; database owners can pass asRoles (and optional asUser) to test the site as another role.",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      databaseId: z.string().min(1).optional().describe("Target database ID (required for saved pages or draft HTML with createSiteClient())."),
      route: z.string().min(1).max(2048).optional().describe("Database-relative route (e.g. '/' or '/tasks?tab=open')."),
      html: z.string().min(1).max(512_000).optional().describe("Inline HTML document to render (draft inside databaseId sandbox, or standalone without databaseId)."),
      url: z.string().min(1).max(2048).optional().describe("Same-origin Flamingo site URL (/sites/<orgId>/<databaseId>/...) or relative route within the active database tab."),
      device: z.enum(PREVIEW_DEVICE_PRESETS).optional().describe("Simulated device preset (desktop, mobile, mobile-landscape, tablet, tablet-landscape)."),
      width: z.number().int().min(240).max(1920).optional().describe("Viewport width in CSS pixels (240..1920)."),
      height: z.number().int().min(240).max(2400).optional().describe("Viewport height in CSS pixels (240..2400)."),
      deviceScaleFactor: z.number().min(1).max(3).optional().describe("Device pixel ratio (1..3)."),
      isMobile: z.boolean().optional().describe("Emulate mobile viewport and browser mode."),
      hasTouch: z.boolean().optional().describe("Emulate touch input."),
      userAgent: z.string().min(1).max(512).optional().describe("Custom User-Agent header."),
      colorScheme: z.enum(["dark", "light"]).optional().describe("Emulated prefers-color-scheme ('dark' or 'light')."),
      hideChrome: z.boolean().optional().describe("Hide the Flamingo top bar chrome (default true)."),
      asRoles: browserAsRoles,
      asUser: browserAsUser,
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserNavigate(auth, input),
  }),

  defineCommand({
    name: "browser_navigate_back",
    title: "Navigate Back",
    description: "Go back to the previous page in the active preview browser tab's history and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserNavigateBack(auth, input),
  }),

  defineCommand({
    name: "browser_navigate_forward",
    title: "Navigate Forward",
    description: "Go forward to the next page in the active preview browser tab's history and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserNavigateForward(auth, input),
  }),

  defineCommand({
    name: "browser_reload",
    title: "Reload Page",
    description: "Reload the current page in the active preview browser tab and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({ sessionId: browserSessionId }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserReload(auth, input),
  }),

  defineCommand({
    name: "browser_snapshot",
    title: "Page Accessibility Snapshot",
    description:
      "Capture a structured ARIA accessibility tree snapshot of the current preview page with [ref=eN] element references. Prefer this over screenshots for finding and interacting with elements.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      onlyInteractive: z
        .boolean()
        .optional()
        .describe("Only include interactive elements like buttons, links, inputs, and clickable controls (default false)."),
      includePatterns: z
        .array(z.string().min(1))
        .optional()
        .describe('Only include snapshot lines matching these case-insensitive patterns (e.g. ["button", "textbox", "Save"]).'),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserSnapshot(auth, input),
  }),

  defineCommand({
    name: "browser_click",
    title: "Click Element",
    description: "Click (or double-click / right-click / modifier-click) an element referenced by [ref=eN] from browser_snapshot, then return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      doubleClick: z.boolean().optional().describe("Perform a double click instead of a single click."),
      button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button to click (default 'left')."),
      modifiers: z
        .array(z.enum(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]))
        .optional()
        .describe("Modifier keys to hold during the click."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserClick(auth, input),
  }),

  defineCommand({
    name: "browser_hover",
    title: "Hover Element",
    description: "Hover the mouse pointer over an element referenced by [ref=eN] from browser_snapshot and return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: browserElementRef,
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserHover(auth, input),
  }),

  defineCommand({
    name: "browser_drag",
    title: "Drag and Drop",
    description: "Perform drag and drop between two elements referenced by startRef and endRef from browser_snapshot, then return an updated ARIA snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      startElement: z.string().min(1).describe("Human-readable source element description."),
      startRef: z.string().min(1).describe("Source element reference from browser_snapshot."),
      endElement: z.string().min(1).describe("Human-readable target element description."),
      endRef: z.string().min(1).describe("Target element reference from browser_snapshot."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserDrag(auth, input),
  }),

  defineCommand({
    name: "browser_type",
    title: "Type Text",
    description: "Type or fill text into an editable element referenced by [ref=eN] from browser_snapshot, optionally pressing Enter to submit.",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      text: z.string().describe("Text to enter into the element."),
      submit: z.boolean().optional().describe("Press Enter after typing to submit."),
      slowly: z
        .boolean()
        .optional()
        .describe("Type one character at a time (triggers per-keystroke handlers); default fills immediately."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserType(auth, input),
  }),

  defineCommand({
    name: "browser_fill_form",
    title: "Fill Form Fields",
    description: "Fill multiple form fields (textbox, checkbox, radio, combobox, slider) in a single call using element refs from browser_snapshot.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      fields: z
        .array(
          z.object({
            name: z.string().min(1).describe("Human-readable field name."),
            type: z.enum(["textbox", "checkbox", "radio", "combobox", "slider"]).describe("Control type."),
            ref: z.string().min(1).describe("Exact field reference from browser_snapshot."),
            value: z
              .string()
              .describe("Value to set ('true'/'false' for checkbox/radio; option value or label for combobox)."),
          }),
        )
        .min(1)
        .max(50),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserFillForm(auth, input),
  }),

  defineCommand({
    name: "browser_select_option",
    title: "Select Dropdown Option",
    description: "Select one or more options by value or visible label in a <select> dropdown referenced by [ref=eN].",
    requiredScopes: ["data:read"],
    input: browserElementRef.extend({
      values: z.array(z.string()).describe("Option values or visible labels to select."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserSelectOption(auth, input),
  }),

  defineCommand({
    name: "browser_press_key",
    title: "Press Keyboard Key",
    description: "Press a key or key combination on the keyboard (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown', 'Control+a').",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      key: z.string().min(1).describe("Key name or combo (e.g. 'Enter', 'ArrowLeft', 'a', 'Shift+Tab')."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserPressKey(auth, input),
  }),

  defineCommand({
    name: "browser_mouse_move_xy",
    title: "Move Mouse to Coordinates",
    description: "Move the mouse cursor to viewport coordinates (x, y).",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      element: z.string().optional().describe("Human-readable description of the target area."),
      x: z.number().describe("X coordinate in CSS pixels."),
      y: z.number().describe("Y coordinate in CSS pixels."),
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => backend.browserMouseMoveXy(auth, input),
  }),

  defineCommand({
    name: "browser_mouse_click_xy",
    title: "Click at Coordinates",
    description: "Click the mouse at viewport coordinates (x, y). Prefer browser_click with snapshot refs when possible.",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      element: z.string().optional().describe("Human-readable description of the target area."),
      x: z.number().describe("X coordinate in CSS pixels."),
      y: z.number().describe("Y coordinate in CSS pixels."),
      button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button (default 'left')."),
      doubleClick: z.boolean().optional().describe("Double-click at the coordinates."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserMouseClickXy(auth, input),
  }),

  defineCommand({
    name: "browser_mouse_drag_xy",
    title: "Drag Mouse Between Coordinates",
    description: "Drag the left mouse button from (startX, startY) to (endX, endY).",
    requiredScopes: ["data:read"],
    input: z.object({
      sessionId: browserSessionId,
      element: z.string().optional().describe("Human-readable description of the drag operation."),
      startX: z.number().describe("Start X coordinate in CSS pixels."),
      startY: z.number().describe("Start Y coordinate in CSS pixels."),
      endX: z.number().describe("End X coordinate in CSS pixels."),
      endY: z.number().describe("End Y coordinate in CSS pixels."),
    }),
    annotations: BROWSER_ACTION,
    run: (backend, auth, input) => backend.browserMouseDragXy(auth, input),
  }),
] as const;
