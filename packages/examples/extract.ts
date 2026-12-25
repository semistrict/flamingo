// Extracts each example into a Git history of its own with `git subtree split`: what a clone of just
// that directory would hold. A split's commits depend on nothing but the example's own history, so
// an example nobody touched keeps its commit from one build to the next, and a changed one descends
// from the commit it had before: importing it is an ordinary fast-forward.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseJsonc, PROJECT_MANIFEST_FILENAME, SiteProjectManifestSchema } from "@flamingo/protocol";

const run = promisify(execFile);
const MAX_PACK_BYTES = 16 * 1024 * 1024;

export interface ExtractedExample {
  name: string;
  title: string;
  commit: string;
  /** The packfile, base64. */
  pack: string;
}

export interface ExtractOptions {
  /** The repository's root, the one holding `examples/`. */
  repo: string;
  /** Where to keep extracted examples between builds (a split takes seconds). */
  cacheDir: string;
}

/** The first page's title, as `flamingo.jsonc` gives it, names the imported site. */
function exampleTitle(name: string, manifestSource: string): string {
  const manifest = SiteProjectManifestSchema.parse(
    parseJsonc(manifestSource, `examples/${name}/${PROJECT_MANIFEST_FILENAME}`),
  );
  return manifest.site?.routes?.["/"]?.title ?? manifest.name ?? name;
}

function assertWholeHistory(git: (...args: string[]) => string): void {
  let shallow: string;
  try {
    shallow = git("rev-parse", "--is-shallow-repository").trim();
  } catch (error) {
    throw new Error(
      "Bundling examples/ needs this repository's Git history, and git cannot read one here. " +
        "Build from a clone, or set FLAMINGO_BUNDLE_EXAMPLES=false to build without the examples.",
      { cause: error },
    );
  }
  if (shallow === "true") {
    // A split of part of the history has other commits, which would not descend from the ones imported before.
    throw new Error(
      "Bundling examples/ needs this repository's whole Git history, and this is a shallow clone. " +
        "Run `git fetch --unshallow` (in GitHub Actions: `fetch-depth: 0`), or set " +
        "FLAMINGO_BUNDLE_EXAMPLES=false to build without the examples.",
    );
  }
}

/** Every example at `HEAD`, in name order. Uncommitted changes are not part of it. */
export async function extractExamples({ repo, cacheDir }: ExtractOptions): Promise<ExtractedExample[]> {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assertWholeHistory(git);
  const head = git("rev-parse", "HEAD").trim();
  const names = git("ls-tree", "-d", "--name-only", `${head}:examples`).split("\n").filter(Boolean).sort();
  mkdirSync(cacheDir, { recursive: true });

  const extract = async (name: string): Promise<ExtractedExample> => {
    const dir = `examples/${name}`;
    // The last commit to touch the example decides its history, so it decides the split too.
    const lastChange = git("rev-list", "-1", head, "--", dir).trim();
    const cached = join(cacheDir, `${name}-${lastChange}.json`);
    if (existsSync(cached)) return JSON.parse(readFileSync(cached, "utf8")) as ExtractedExample;

    const title = exampleTitle(name, git("show", `${head}:${dir}/${PROJECT_MANIFEST_FILENAME}`));
    const split = await run("git", ["subtree", "split", "-q", `--prefix=${dir}`, head], { cwd: repo });
    const commit = split.stdout.trim();
    const pack = execFileSync("git", ["pack-objects", "--revs", "--stdout", "-q"], {
      cwd: repo,
      input: `${commit}\n`,
      maxBuffer: MAX_PACK_BYTES,
    });
    const example = { name, title, commit, pack: pack.toString("base64") };
    writeFileSync(`${cached}.tmp`, JSON.stringify(example));
    renameSync(`${cached}.tmp`, cached);
    return example;
  };

  const examples = new Map<string, ExtractedExample>();
  const queue = [...names];
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) examples.set(name, await extract(name));
  };
  await Promise.all(Array.from({ length: Math.min(names.length, availableParallelism()) }, worker));
  return names.map((name) => examples.get(name)!);
}
