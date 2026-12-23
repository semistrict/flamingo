import { z } from "zod";
import { FlamingoError, PREVIEW_DEVICE_PRESETS, PreviewRoleUserInputSchema } from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { READ_ONLY } from "./shared.ts";

const previewAsRoles = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Database owner only: test the site under these exact roles (e.g. ['member'], ['viewer'], ['editor'], or []) with Security Rules enforced. Omit to interact as the logged-in user.",
  );

const previewAsUser = PreviewRoleUserInputSchema.optional().describe(
  "Database owner only: optionally simulate a different viewer UID/displayName/principalType alongside asRoles (defaults roles to ['member'] if asRoles is omitted).",
);

export const PAGES_PREVIEW_COMMANDS = [
  defineCommand({
    name: "pages_preview",
    title: "Preview HTML / Hosted Page",
    description: [
      "Render a deployed hosted site route or inline HTML in headless Chromium and return a PNG screenshot, contentHeight, console output, uncaught pageErrors, and failed/blocked requests so you can visually verify layout and fix runtime errors before sharing a site.",
      "Pass { databaseId, route } to render a deployed hosted page with live database data (createSiteClient()), /npm/, /fonts/, and Security Rules.",
      "Pass { databaseId, html } to preview unsaved draft HTML inside that database's live Flamingo sandbox (createSiteClient() and sibling deployed site assets work).",
      "Pass { html } without databaseId to preview standalone inline HTML in the same network-less sandbox (/npm/ and /fonts/ work).",
      "Follow org_inspect({ section: 'theme' }) styling & layout rules (transparent html/body/outer wrappers, fluid widths, fixed pixel heights for charts, content-driven height without vh/height:100% on html/body, and :root CSS variables).",
    ].join(" "),
    requiredScopes: ["data:read"],
    input: z.object({
      databaseId: z
        .string()
        .min(1)
        .optional()
        .describe("Target database ID. Required for a saved route; optional for inline html."),
      route: z
        .string()
        .min(1)
        .max(2048)
        .optional()
        .describe("Saved flamingo:pages route (e.g. '/' or '/tasks?tab=open'). Defaults to '/' when databaseId is given without html."),
      html: z
        .string()
        .min(1)
        .max(512_000)
        .optional()
        .describe("Inline HTML document to render (up to 512 KiB)."),
      device: z
        .enum(PREVIEW_DEVICE_PRESETS)
        .default("desktop")
        .describe(
          "Simulated device preset: 'desktop' (1280x800, 1x), 'mobile' (390x844, 2x, touch + mobile UA), 'mobile-landscape' (844x390), 'tablet' (820x1180, 2x, touch), or 'tablet-landscape' (1180x820). Explicit width/height/deviceScaleFactor/isMobile/hasTouch/userAgent override the preset.",
        ),
      width: z
        .number()
        .int()
        .min(240)
        .max(1920)
        .optional()
        .describe("Viewport width in CSS pixels (240..1920; overrides the device preset)."),
      height: z
        .number()
        .int()
        .min(240)
        .max(2400)
        .optional()
        .describe("Initial viewport height in CSS pixels (240..2400; overrides the device preset)."),
      deviceScaleFactor: z
        .number()
        .min(1)
        .max(3)
        .optional()
        .describe("Device pixel ratio (1..3; overrides the device preset, e.g. 2 for Retina/mobile)."),
      isMobile: z
        .boolean()
        .optional()
        .describe("Emulate mobile viewport meta tag and mobile browser mode (overrides the device preset)."),
      hasTouch: z
        .boolean()
        .optional()
        .describe("Emulate touch input and coarse pointer media queries (overrides the device preset)."),
      userAgent: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe("Custom User-Agent header (overrides the device preset)."),
      fullPage: z
        .boolean()
        .default(true)
        .describe("Capture full scrollable height up to 4000px (default true); false captures only the initial viewport."),
      colorScheme: z
        .enum(["dark", "light"])
        .default("dark")
        .describe("Emulated prefers-color-scheme ('dark' or 'light', default 'dark')."),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(5000)
        .default(250)
        .describe("Extra settle delay in ms after load (0..5000, default 250) for async createSiteClient() renders."),
      hideChrome: z
        .boolean()
        .default(true)
        .describe("Hide the Flamingo top bar in the preview screenshot (default true)."),
      actions: z
        .array(
          z.discriminatedUnion("op", [
            z.object({
              op: z.literal("click"),
              selector: z.string().min(1).describe("CSS selector inside the page to click."),
            }),
            z.object({
              op: z.literal("fill"),
              selector: z.string().min(1).describe("CSS selector of an input, textarea, or select to fill."),
              value: z.string().describe("Text value to enter."),
            }),
            z.object({
              op: z.literal("wait"),
              ms: z.number().int().min(0).max(5000).optional().describe("Wait duration in ms (0..5000)."),
              selector: z.string().min(1).optional().describe("Optional CSS selector to wait for."),
            }),
          ]),
        )
        .max(20)
        .optional()
        .describe(
          "Optional interactive steps (click, fill, wait) executed inside the page after initial load before taking the screenshot.",
        ),
      asRoles: previewAsRoles,
      asUser: previewAsUser,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => {
      if (!input.databaseId && !input.html) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide 'databaseId' (to preview a hosted flamingo:pages route) or 'html' (to preview inline HTML).",
          {
            hint: "Pass { databaseId, route: '/' } for a saved site page, { databaseId, html } for draft HTML in that database's sandbox, or { html } for standalone HTML.",
          },
        );
      }
      if (input.route !== undefined && !input.databaseId) {
        throw new FlamingoError("INVALID_QUERY", "'route' requires 'databaseId'.", {
          hint: "Pass databaseId alongside route, or pass html alone for a standalone preview.",
        });
      }
      return backend.pagesPreview(auth, input);
    },
    formatResult: (result) => {
      const { screenshotBase64, ...meta } = result;
      return [
        { type: "text", text: JSON.stringify(meta, null, 2) },
        { type: "image", data: screenshotBase64, mimeType: result.mimeType },
      ];
    },
  }),
] as const;
