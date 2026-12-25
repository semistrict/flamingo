import { z } from "zod";
import {
  FlamingoError,
  MAX_PREVIEW_STEP_SCREENSHOTS,
  PREVIEW_DEVICE_PRESETS,
  PreviewRoleUserInputSchema,
} from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { READ_ONLY } from "./shared.ts";

const previewAsRoles = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Site owner only: test the site under these exact roles (e.g. ['member'], ['viewer'], ['editor'], or []) with Security Rules enforced. Omit to interact as the logged-in user.",
  );

const previewAsUser = PreviewRoleUserInputSchema.optional().describe(
  "Site owner only: optionally simulate a different viewer UID/displayName/principalType alongside asRoles (defaults roles to ['member'] if asRoles is omitted).",
);

export const SITE_PREVIEW_COMMANDS = [
  defineCommand({
    name: "site_preview",
    title: "Preview HTML / Hosted Site",
    description: [
      "Render a deployed hosted site route or inline HTML in headless Chromium and return a PNG screenshot, contentHeight, console output, uncaught pageErrors, and failed/blocked requests so you can visually verify layout and fix runtime errors before sharing a site.",
      "Pass { siteId, route } to render a deployed hosted site with live database data (createSiteClient()), /npm/, /fonts/, and Security Rules.",
      "Pass { siteId, html } to preview unsaved draft HTML inside that site's live Flamingo sandbox (createSiteClient() and sibling deployed site assets work).",
      "Pass { html } without siteId to preview standalone inline HTML in the same network-less sandbox (/npm/ and /fonts/ work).",
      "Follow org_inspect({ section: 'theme' }) styling & layout rules (transparent html/body/outer wrappers, fluid widths, fixed pixel heights for charts, content-driven height without vh/height:100% on html/body, and :root CSS variables).",
    ].join(" "),
    requiredScopes: ["data:read"],
    needs: "browser",
    input: z.object({
      siteId: z
        .string()
        .min(1)
        .optional()
        .describe("Target site ID. Required for a deployed route; optional for inline html."),
      route: z
        .string()
        .min(1)
        .max(2048)
        .optional()
        .describe("Deployed site route (e.g. '/' or '/tasks?tab=open'). Defaults to '/' when siteId is given without html."),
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
        .describe("Capture full scrollable height up to 12000px (default true); false captures only the initial viewport."),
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
              selector: z.string().min(1).describe("CSS selector inside the page to click. `button:has-text(\"Save\")` finds one by its text."),
            }),
            z.object({
              op: z.literal("fill"),
              selector: z.string().min(1).describe("CSS selector of the field to fill."),
              value: z.string().describe("Text value to enter."),
            }),
            z.object({
              op: z.literal("wait"),
              ms: z.number().int().min(0).max(5000).optional().describe("Wait duration in ms (0..5000)."),
              selector: z.string().min(1).optional().describe("Optional CSS selector to wait for."),
            }),
            z.object({ op: z.literal("screenshot") }).describe("Also take a screenshot at this point."),
          ]),
        )
        .max(20)
        .optional()
        .describe(
          `Optional interactive steps (click, fill, wait, screenshot) executed inside the page after initial load, before the final screenshot. Put { op: 'screenshot' } after a step to see the page as that step left it (at most ${MAX_PREVIEW_STEP_SCREENSHOTS}).`,
        ),
      asRoles: previewAsRoles,
      asUser: previewAsUser,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input) => {
      if (!input.siteId && !input.html) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide 'siteId' (to preview a deployed site route) or 'html' (to preview inline HTML).",
          {
            hint: "Pass { siteId, route: '/' } for a deployed site route, { siteId, html } for draft HTML in that site's sandbox, or { html } for standalone HTML.",
          },
        );
      }
      if (input.route !== undefined && !input.siteId) {
        throw new FlamingoError("INVALID_QUERY", "'route' requires 'siteId'.", {
          hint: "Pass siteId alongside route, or pass html alone for a standalone preview.",
        });
      }
      const screenshots = input.actions?.filter((action) => action.op === "screenshot").length ?? 0;
      if (screenshots > MAX_PREVIEW_STEP_SCREENSHOTS) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `'actions' takes ${screenshots} screenshots; at most ${MAX_PREVIEW_STEP_SCREENSHOTS} are allowed.`,
          { hint: "Keep the ones that show something new. The final screenshot is always taken." },
        );
      }
      return backend.sitePreview(auth, input);
    },
    formatResult: (result) => {
      const { screenshotBase64, steps, ...meta } = result;
      const image = (data: string) => ({ type: "image" as const, data, mimeType: result.mimeType });
      // The final screenshot is the first image, then one for each entry of `steps`.
      return [
        {
          type: "text",
          text: JSON.stringify(
            steps ? { ...meta, steps: steps.map(({ action, height }) => ({ action, height })) } : meta,
            null,
            2,
          ),
        },
        image(screenshotBase64),
        ...(steps ?? []).map((step) => image(step.screenshotBase64)),
      ];
    },
  }),
] as const;
