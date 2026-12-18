#!/usr/bin/env node
import { runCli } from "./cli.ts";

process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});
process.stderr.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") return;
  throw err;
});

process.exitCode = await runCli(process.argv.slice(2));
