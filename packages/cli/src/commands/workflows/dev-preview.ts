import { constants, existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { findCommand, type CommandOutput } from "@flamingo/commands";
import { findChrome, findRunningEmulator } from "@flamingo/emulator";
import { FlamingoError } from "@flamingo/protocol";
import type { CliCommand, CliContext } from "../../cli-command.ts";
import { connectFlamingo, type FlamingoConnection } from "../../connection.ts";
import { readProjectManifestOnly } from "../../project/build.ts";
import {
  buildProjectSite,
  existingProjectDir,
  projectDataDir,
  seedEmulatorProject,
  startProjectEmulator,
} from "../../project/local-emulator.ts";
import { executeServerCommand } from "../server/execution.ts";
import { buildCommandOptions, bundledInputFields } from "../server/schema-options.ts";

const PATH = ["dev", "preview"] as const;
const sitePreview = findCommand("site_preview")!;
const fields = bundledInputFields(sitePreview);
const previewOptions = buildCommandOptions(
  sitePreview,
  // The site is the project's own.
  fields.filter(({ field }) => field !== "siteId"),
);

/** An emulator to preview on, and what to do once done with it. */
interface PreviewTarget {
  url: string;
  siteId: string;
  token: string;
  /** Whether its address still works after this command. */
  lasting: boolean;
  close(): Promise<void>;
}

interface ProjectOptions {
  projectDir: string;
  dataDir: string;
  siteDir: string | undefined;
  upstream: string | undefined;
  build: boolean;
  seed: boolean;
}

/**
 * An emulator of its own on a copy of the project's local data: previews can run side by side, and
 * what `--actions` does to the data is gone afterwards.
 */
async function startTemporary(ctx: CliContext, options: ProjectOptions): Promise<PreviewTarget> {
  const { projectDir, siteDir, upstream, build } = options;
  const dataDir = await mkdtemp(join(tmpdir(), "flamingo-preview-"));
  const removeData = () => rm(dataDir, { recursive: true, force: true });
  try {
    if (existsSync(options.dataDir)) {
      await cp(options.dataDir, dataDir, { recursive: true, mode: constants.COPYFILE_FICLONE });
    }
    const { emulator, close: closeEmulator } = await startProjectEmulator({
      io: ctx.io, projectDir, siteDir, upstream, build, dataDir, port: 0, watch: false,
    });
    const close = async () => {
      await closeEmulator();
      await removeData();
    };
    try {
      if (options.seed) await seedEmulatorProject(emulator, projectDir);
    } catch (err) {
      await close();
      throw err;
    }
    return {
      url: emulator.url,
      siteId: emulator.siteId,
      token: emulator.asUser("owner").oauthToken,
      lasting: false,
      close,
    };
  } catch (err) {
    await removeData();
    throw err;
  }
}

async function previewTarget(ctx: CliContext, options: ProjectOptions): Promise<PreviewTarget> {
  // Another site directory or dev server than the running emulator's needs an emulator of its own.
  const running = options.siteDir || options.upstream ? null : await findRunningEmulator(options.dataDir);
  if (!running) return startTemporary(ctx, options);
  const { projectDir } = options;
  ctx.io.stderr(`Using the 'flamingo dev' running at ${running.url}.`);
  if (options.build && !running.upstream) {
    await buildProjectSite(ctx.io, projectDir, (await readProjectManifestOnly(projectDir))?.manifest);
  }
  if (options.seed) {
    ctx.io.stderr("--seed is ignored: that emulator has its own data. Restart it with --seed to add the records.");
  }
  return { ...running, token: running.ownerToken, lasting: true, close: async () => {} };
}

async function connectTo(target: PreviewTarget): Promise<FlamingoConnection> {
  const connection = await connectFlamingo(
    new StreamableHTTPClientTransport(new URL("/mcp", target.url), {
      requestInit: { headers: { Authorization: `Bearer ${target.token}` } },
    }),
    { serverUrl: target.url, helpCommandFor: () => PATH.join(" ") },
  );
  if (target.lasting) return connection;
  return {
    ...connection,
    call: async (name, input) => {
      const output = (await connection.call(name, input)) as CommandOutput<typeof name>;
      // An address nobody can open any more by the time it is read.
      if (typeof output === "object" && output !== null) delete (output as { siteUrl?: string }).siteUrl;
      return output;
    },
  };
}

export const devPreviewCommand: CliCommand = {
  path: PATH,
  category: "Local Emulator & Dev",
  summary: "Take a screenshot of a page of the local project with the Chrome on this machine, before deploying it",
  description: [
    "Renders a page of the project in <dir> (default '.') as `flamingo dev` serves it, in the Chrome, Chromium, Edge or Brave installed on this machine (CHROME_PATH names another one), and reports its height, console output, page errors, and failed requests. Nothing is deployed and nobody else can see the page.",
    "It uses the `flamingo dev` already running for the project, or starts an emulator for this one screenshot on a copy of the project's local data.",
    "Example: npx @semistrict/flamingo dev preview --device mobile --color-scheme light --out mobile.png",
    `A screenshot after each step: --actions '[{"op":"click","selector":"#add"},{"op":"screenshot"},{"op":"click","selector":"#done"}]' --out steps.png writes steps-1.png, and steps.png at the end.`,
  ].join("\n\n"),
  supportsDryRun: true,
  positionals: [{ name: "dir", optional: true }],
  options: {
    ...previewOptions,
    "data-dir": { type: "string", valueName: "dir", description: "The --data-dir that `flamingo dev` was started with" },
    "site-dir": { type: "string", valueName: "dir", description: "Static site directory (default: site.dir in flamingo.jsonc, or site/, or pages/)" },
    upstream: { type: "string", valueName: "url", description: "Local dev server to render from (e.g. http://localhost:5173)" },
    "no-build": { type: "boolean", description: "Skip running site.build from flamingo.jsonc first" },
    seed: { type: "boolean", description: "Insert missing records from seed.jsonc / seed.json first" },
  },
  async run(ctx, args) {
    const { options } = args;
    const text = (name: string) => {
      const value = options[name];
      return typeof value === "string" && value.trim() ? value.trim() : undefined;
    };
    const projectDir = await existingProjectDir(ctx.cwd, args.positionals[0]);
    const dataDirOption = text("data-dir");
    const siteDirOption = text("site-dir");

    const preview = (previewCtx: CliContext) =>
      executeServerCommand({ command: sitePreview, fields, path: PATH }, previewCtx, { ...args, positionals: [] });
    if (options["dry-run"] === true) return preview({ ...ctx, defaultSiteId: undefined });

    if (!findChrome(ctx.io.env)) {
      throw new FlamingoError(
        "NOT_FOUND",
        "Found no Chrome, Chromium, Edge or Brave on this machine to render the page with.",
        {
          hint: "Install Chrome, or set CHROME_PATH to a Chromium-based browser. Or run 'npx @semistrict/flamingo dev' and open the address it prints in any browser.",
        },
      );
    }
    const target = await previewTarget(ctx, {
      projectDir,
      dataDir: dataDirOption ? resolve(ctx.cwd, dataDirOption) : await projectDataDir(projectDir, ctx.io.env),
      siteDir: siteDirOption ? resolve(projectDir, siteDirOption) : undefined,
      upstream: text("upstream"),
      build: options["no-build"] !== true,
      seed: options.seed === true,
    });
    try {
      const connection = await connectTo(target);
      try {
        return await preview({ ...ctx, defaultSiteId: target.siteId, connect: async () => connection });
      } finally {
        await connection.close();
      }
    } finally {
      await target.close();
    }
  },
};
