import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname } from "node:path";
import { GIT_ENV, git, type Workspace } from "./git.ts";
import type { GitServer } from "./servers.ts";

/** Git's own Smart HTTP server (`git http-backend`): what Flamingo's answers are compared with. */
export async function startReferenceServer(workspace: Workspace): Promise<GitServer> {
  const repos = new Map<string, string>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://reference");
    const [, name = "", ...rest] = url.pathname.split("/");
    const repo = repos.get(name);
    if (!repo) {
      res.writeHead(404).end();
      return;
    }
    runHttpBackend(repo, `/${rest.join("/")}`, url.search.slice(1), req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    name: "git http-backend",
    async createRepo() {
      const dir = await workspace.initRepo("reference.git", ["--bare"]);
      // Flamingo has no checked-out branch to protect, so its default branch can be deleted.
      await git(dir, ["config", "receive.denyDeleteCurrent", "ignore"]);
      await git(dir, ["config", "http.receivepack", "true"]);
      await git(dir, ["config", "gc.auto", "0"]);
      await git(dir, ["config", "receive.autogc", "false"]);
      const name = basename(dir);
      repos.set(name, dir);
      return { url: `http://127.0.0.1:${port}/${name}`, headers: {} };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function runHttpBackend(
  repo: string,
  path: string,
  query: string,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const header = (name: string) => req.headers[name] as string | undefined;
  const child = spawn("git", ["http-backend"], {
    env: {
      ...GIT_ENV,
      GIT_PROJECT_ROOT: dirname(repo),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${basename(repo)}${path}`,
      QUERY_STRING: query,
      REQUEST_METHOD: req.method,
      REMOTE_ADDR: "127.0.0.1",
      ...(header("content-type") && { CONTENT_TYPE: header("content-type") }),
      ...(header("content-length") && { CONTENT_LENGTH: header("content-length") }),
      ...(header("content-encoding") && { HTTP_CONTENT_ENCODING: header("content-encoding") }),
      ...(header("git-protocol") && { GIT_PROTOCOL: header("git-protocol") }),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.stdin.on("error", () => {});
  req.pipe(child.stdin);

  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.on("close", () => {
    // A CGI answer: headers, an empty line, then the body.
    const answer = Buffer.concat(chunks);
    const split = answer.indexOf("\r\n\r\n");
    if (split === -1) {
      res.writeHead(500).end();
      return;
    }
    let status = 200;
    for (const line of answer.subarray(0, split).toString("latin1").split("\r\n")) {
      const colon = line.indexOf(":");
      const [name, value] = [line.slice(0, colon), line.slice(colon + 1).trim()];
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else res.setHeader(name, value);
    }
    res.writeHead(status).end(answer.subarray(split + 4));
  });
}
