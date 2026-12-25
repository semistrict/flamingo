import { hostname } from "node:os";
import { FlamingoError } from "@flamingo/protocol";
import { resolveAgentName } from "../../agent-context.ts";
import { finishDeviceLogin, startDeviceLogin } from "../../auth/device-login.ts";
import { introduceSignIn } from "../../auth/introduce.ts";
import { login, temporaryLogin } from "../../auth/login.ts";
import { printJson, type CliArgs, type CliCommand, type CliContext } from "../../cli-command.ts";
import { parseServerUrl, updateConfigFile } from "../../config.ts";

interface LoginServer {
  serverUrl: string;
  mcpUrl: string;
}

function resolveExplicitLoginServer(args: {
  positional?: string;
  flag?: string;
  env?: string;
  configured?: string;
}): LoginServer {
  const pos = args.positional?.trim() || undefined;
  const flag = args.flag?.trim() || undefined;
  if (pos && flag) {
    throw new FlamingoError("INVALID_QUERY", "Pass the server URL either as a positional argument or with --server, not both.", {
      details: { flag: "server" },
      hint: "Example: npx @semistrict/flamingo login --server https://flamingo.semistrict.com",
    });
  }
  const explicit = pos ?? flag ?? (args.env?.trim() || undefined);
  if (!explicit) {
    const hint = args.configured
      ? `Pass an explicit server URL, for example: npx @semistrict/flamingo login --server ${args.configured}`
      : "Pass an explicit server URL with --server <url> (for example: npx @semistrict/flamingo login --server https://flamingo.semistrict.com), as a positional argument, or via FLAMINGO_URL.";
    throw new FlamingoError(
      "INVALID_QUERY",
      "Missing explicit server URL: 'login' requires --server <url>, a positional server URL, or FLAMINGO_URL.",
      {
        details: { flag: "server" },
        hint,
      },
    );
  }
  const serverUrl = parseServerUrl(explicit);
  return { serverUrl, mcpUrl: new URL("/mcp", serverUrl).toString() };
}

/** `--agent`, `FLAMINGO_AGENT_NAME` or the detected agent, else the CLI itself. */
function clientName(ctx: CliContext, options: CliArgs["options"]): string {
  return resolveAgentName(typeof options.agent === "string" ? options.agent : undefined, ctx.io.env) ?? "Flamingo CLI";
}

/** Options that only make sense with one way of signing in. */
function assertCompatibleOptions(options: CliArgs["options"]): void {
  if (options.temporary && options.connections) {
    throw new Error("Connection management requires a permanent user login.");
  }
  const conflict = options.device && (["temporary", "connections", "no-browser"] as const).find((name) => options[name]);
  if (conflict) {
    throw new FlamingoError("INVALID_QUERY", `--device cannot be combined with --${conflict}.`, {
      hint:
        conflict === "connections"
          ? "Managing API connections needs 'login --connections' on a machine with a browser, or the Console."
          : "Pass only --device: it never opens a browser on this machine.",
    });
  }
  if (options["no-wait"] && !options.device) {
    throw new FlamingoError("INVALID_QUERY", "--no-wait only works with --device.");
  }
}

async function saveServer(ctx: CliContext, serverUrl: string): Promise<void> {
  await updateConfigFile(ctx.resolvedConfig.userConfigPath, { server: serverUrl });
}

async function reportSignedIn(ctx: CliContext, { serverUrl, mcpUrl }: LoginServer): Promise<void> {
  const [{ account, organization }] = await Promise.all([
    introduceSignIn(mcpUrl, ctx.store, ctx.fetch),
    saveServer(ctx, serverUrl),
  ]);
  const who = `${account ? ` as ${account}` : ""}${organization ? ` in ${organization}` : ""}`;
  const profileNote = ctx.profile !== "default" ? ` (profile '${ctx.profile}')` : "";
  ctx.io.stderr(`Signed in to ${serverUrl}${who}${profileNote} (saved as default server).`);
}

async function runTemporaryLogin(ctx: CliContext, { serverUrl, mcpUrl }: LoginServer, options: CliArgs["options"]) {
  const existing = await ctx.store.get(mcpUrl);
  if ((ctx.token || existing.tokens) && options.force !== true) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Already signed in to ${serverUrl}; refusing to overwrite credentials with a temporary workspace.`,
      {
        hint: "Run 'npx @semistrict/flamingo logout' first (or pass --force to replace the stored login with a temporary workspace).",
      },
    );
  }
  const result = await temporaryLogin({
    mcpUrl,
    store: ctx.store,
    workspaceName: typeof options["workspace-name"] === "string" ? options["workspace-name"].trim() || undefined : undefined,
    agentName: clientName(ctx, options),
    issuer: ctx.io.env.BOUNCER_ISSUER,
    fetch: ctx.fetch,
    signal: ctx.signal,
    onProgress: (msg) => ctx.io.stderr(msg),
  });
  await saveServer(ctx, serverUrl);
  ctx.io.stderr(
    [
      `Temporary workspace created on ${serverUrl} (expires ${result.expiresAt}; saved as default server).`,
      `Claim it permanently in your browser:`,
      "",
      `  ${result.claimUrl}`,
      "",
    ].join("\n"),
  );
  printJson(ctx.io, {
    server: serverUrl,
    profile: ctx.profile,
    temporary: true,
    claimUrl: result.claimUrl,
    expiresAt: result.expiresAt,
    ...(result.bouncerOrgId ? { bouncerOrgId: result.bouncerOrgId } : {}),
  });
}

async function runDeviceLogin(ctx: CliContext, { serverUrl, mcpUrl }: LoginServer, options: CliArgs["options"]) {
  const target = { mcpUrl, store: ctx.store, fetch: ctx.fetch };
  const pending = await startDeviceLogin(target, `${clientName(ctx, options)} on ${hostname()}`);
  const profileFlag = ctx.profile !== "default" ? ` --profile ${ctx.profile}` : "";
  const sameCommand = `npx @semistrict/flamingo login --device --server ${serverUrl}${profileFlag}`;

  if (options["no-wait"] === true) {
    printJson(ctx.io, {
      server: serverUrl,
      profile: ctx.profile,
      status: "pending",
      verificationUrl: pending.verificationUrl,
      userCode: pending.userCode,
      expiresAt: pending.expiresAt,
      next: `Ask the user to open verificationUrl, enter userCode and approve. Then run: ${sameCommand}`,
    });
    return;
  }
  ctx.io.stderr(
    [
      "Open this page in a browser on any machine:",
      "",
      `  ${pending.verificationUrl}`,
      "",
      "and enter this code:",
      "",
      `  ${pending.userCode}`,
      "",
      `Waiting until ${pending.expiresAt}. If this command is interrupted, run it again to keep waiting.`,
    ].join("\n"),
  );
  await finishDeviceLogin(target, pending, ctx.signal);
  await reportSignedIn(ctx, { serverUrl, mcpUrl });
}

async function runBrowserLogin(ctx: CliContext, { serverUrl, mcpUrl }: LoginServer, options: CliArgs["options"]) {
  await login({
    connections: options.connections === true,
    mcpUrl,
    store: ctx.store,
    showAuthorizationUrl: (url) => {
      if (options["no-browser"] === true) {
        ctx.io.stderr(
          `Open this URL in your browser to sign in:\n\n  ${url}\n\nThe browser must run on this machine. If it does not, use 'login --device' instead.`,
        );
      } else {
        ctx.io.stderr(`Opening your browser to sign in. If it does not open, visit:\n\n  ${url}\n`);
        ctx.io.openUrl?.(url.toString());
      }
    },
  });
  await reportSignedIn(ctx, { serverUrl, mcpUrl });
}

export const loginCommand: CliCommand = {
  path: ["login"],
  category: "Setup & Context",
  summary: "Sign in with your browser (--device when it is on another machine, or --temporary) and save the server URL",
  description:
    "Requires an explicit Flamingo server base URL (--server <url>, a positional <server> argument, or FLAMINGO_URL) and saves it to your user config on success. By default it opens a browser on this machine and receives the sign-in there (OAuth 2.1 authorization code + PKCE). Over SSH, in a container or on a remote agent, pass --device: it prints a link and a code to enter there in a browser on any machine. An agent that can only show output once a command ends should pass --device --no-wait, give the user the link and the code, then run the same command without --no-wait. Pass --temporary to provision an instant temporary workspace via Proof-of-Work without a browser and receive a single-use Claim URL for a human to take permanent ownership later.",
  positionals: [{ name: "server", optional: true }],
  options: {
    device: {
      type: "boolean",
      description: "Print a link and a code to enter there in a browser on any machine (for SSH, containers and remote agents)",
    },
    "no-wait": {
      type: "boolean",
      description: "With --device: print the link and code as JSON and exit; run again without it to finish signing in",
    },
    connections: { type: "boolean", description: "Also request permission to manage API connections" },
    "no-browser": {
      type: "boolean",
      description: "Print the authorize URL to stderr without launching a browser (it must still be opened on this machine)",
    },
    temporary: {
      type: "boolean",
      description: "Provision an instant temporary workspace without a browser (solves a PoW challenge and prints a Claim URL)",
    },
    "workspace-name": {
      type: "string",
      valueName: "name",
      description: "Initial workspace name when using --temporary (1-80 chars)",
    },
  },
  async run(ctx, { positionals: [positionalServer], options }) {
    const server = resolveExplicitLoginServer({
      positional: positionalServer,
      flag: typeof options.server === "string" ? options.server : undefined,
      env: ctx.io.env.FLAMINGO_URL,
      configured: ctx.resolvedConfig.server.value,
    });
    assertCompatibleOptions(options);
    if (options.temporary === true) return runTemporaryLogin(ctx, server, options);
    if (options.device === true) return runDeviceLogin(ctx, server, options);
    return runBrowserLogin(ctx, server, options);
  },
};
