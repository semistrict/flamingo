import { spawn } from "node:child_process";
import { hostname } from "node:os";
import path from "node:path";
import { bootstrapOrg } from "./support/flamingo.ts";
import { expect, test } from "./support/fixtures.ts";
import { REPO_DIR, WorkerProcess } from "./support/worker-process.ts";

/** The CLI on a "remote" machine: a process of its own that never opens a browser. */
function remoteCli(configDir: string, ...args: string[]) {
  const child = spawn(process.execPath, [path.join(REPO_DIR, "packages/cli/src/bin.ts"), ...args], {
    env: { PATH: process.env.PATH, FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_AGENT_NAME: "Remote Agent" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { output: () => output, exited };
}

test("signs a remote CLI in with a code entered in a browser elsewhere, on a server without Bouncer", async ({ page, stateRoot }) => {
  const server = await WorkerProcess.start({
    name: "no-bouncer",
    stateDir: path.join(stateRoot, "state"),
    logFile: path.join(stateRoot, "worker.log"),
    env: { BOUNCER_ORIGIN_SEED: "" },
  });
  try {
    const org = await bootstrapOrg(server.url, "Device Login Org");
    const configDir = path.join(stateRoot, "cli");
    const cli = (...args: string[]) => remoteCli(configDir, ...args);

    // An agent asks for the link, and gives it to its user.
    const started = cli("login", "--device", "--no-wait", "--server", server.url);
    expect(await started.exited, started.output()).toBe(0);
    const { verificationUrl, userCode } = JSON.parse(started.output()) as { verificationUrl: string; userCode: string };

    // The same login, now waiting for the user.
    const waiting = cli("login", "--device", "--server", server.url);
    await expect.poll(waiting.output).toContain(userCode);

    await page.goto(verificationUrl);
    await page.getByLabel("Enter the code shown in your terminal.").fill(userCode.toLowerCase());
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText(userCode)).toBeVisible();
    await expect(page.getByText(`Remote Agent on ${hostname()}`)).toBeVisible();
    // The page offers this site's sign-in whatever that is, and other credentials beside it.
    const returnTo = encodeURIComponent(`/device?user_code=${userCode}`);
    await expect(page.getByText("Sign in to approve")).toHaveAttribute("href", `/auth/login?return_to=${returnTo}`);
    await page.getByText("Or use an API key or ID token").click();
    await page.getByLabel("API key or ID token").fill("flg_wrong");
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByRole("alert")).toHaveText("This is not a valid API key or token.");
    await page.getByLabel("API key or ID token").fill(org.ownerApiKey);
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByRole("status")).toContainText("is signed in");

    expect(await waiting.exited, waiting.output()).toBe(0);
    const inspect = cli("org", "inspect");
    expect(await inspect.exited, inspect.output()).toBe(0);
    expect(inspect.output()).toContain(org.orgId);

    const logout = cli("logout");
    expect(await logout.exited, logout.output()).toBe(0);
    const after = cli("org", "inspect");
    expect(await after.exited).toBe(1);
    expect(after.output()).toContain("--device");

    // A used code is refused, and the page asks for another.
    await page.goto(`${verificationUrl}?user_code=${userCode}`);
    await expect(page.getByLabel("Enter the code shown in your terminal.")).toBeVisible();
  } finally {
    await server.stop();
  }
});
