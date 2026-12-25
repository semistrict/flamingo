// Extracts each template into a Git history of its own with `git subtree split`: what a clone of just
// that directory would hold. A split's commits depend on nothing but the template's own history, so
// a template nobody touched keeps its commit from one build to the next, and a changed one descends
// from the commit it had before: importing it is an ordinary fast-forward.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseJsonc, PROJECT_MANIFEST_FILENAME, SiteProjectManifestSchema, type SiteTemplate } from "@flamingo/protocol";

const run = promisify(execFile);
const MAX_PACK_BYTES = 16 * 1024 * 1024;

export interface ExtractedTemplate extends SiteTemplate {
  commit: string;
  /** The packfile, base64. */
  pack: string;
}

export interface ExtractOptions {
  /** The repository's root, the one holding `templates/`. */
  repo: string;
  /** Where to keep extracted templates between builds (a split takes seconds). */
  cacheDir: string;
}

/** What `flamingo.jsonc` says of the template. The first page's title names the sites made from it. */
function describeTemplate(name: string, manifestSource: string): SiteTemplate {
  const manifest = SiteProjectManifestSchema.parse(
    parseJsonc(manifestSource, `templates/${name}/${PROJECT_MANIFEST_FILENAME}`),
  );
  return {
    name,
    title: manifest.site?.routes?.["/"]?.title ?? manifest.name ?? name,
    description: manifest.description ?? "",
  };
}

function assertWholeHistory(git: (...args: string[]) => string): void {
  let shallow: string;
  try {
    shallow = git("rev-parse", "--is-shallow-repository").trim();
  } catch (error) {
    throw new Error(
      "Bundling templates/ needs this repository's Git history, and git cannot read one here. " +
        "Build from a clone, or set FLAMINGO_BUNDLE_TEMPLATES=false to build without the templates.",
      { cause: error },
    );
  }
  if (shallow === "true") {
    // A split of part of the history has other commits, which would not descend from the ones imported before.
    throw new Error(
      "Bundling templates/ needs this repository's whole Git history, and this is a shallow clone. " +
        "Run `git fetch --unshallow` (in GitHub Actions: `fetch-depth: 0`), or set " +
        "FLAMINGO_BUNDLE_TEMPLATES=false to build without the templates.",
    );
  }
}

/** Every template at `HEAD`, in name order. Uncommitted changes are not part of it. */
export async function extractTemplates({ repo, cacheDir }: ExtractOptions): Promise<ExtractedTemplate[]> {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assertWholeHistory(git);
  const head = git("rev-parse", "HEAD").trim();
  const names = git("ls-tree", "-d", "--name-only", `${head}:templates`).split("\n").filter(Boolean).sort();
  mkdirSync(cacheDir, { recursive: true });

  const extract = async (name: string): Promise<ExtractedTemplate> => {
    const dir = `templates/${name}`;
    // The last commit to touch the template decides its history, so it decides the split too.
    const lastChange = git("rev-list", "-1", head, "--", dir).trim();
    const cached = join(cacheDir, `${name}-${lastChange}.json`);
    if (existsSync(cached)) return JSON.parse(readFileSync(cached, "utf8")) as ExtractedTemplate;

    const about = describeTemplate(name, git("show", `${head}:${dir}/${PROJECT_MANIFEST_FILENAME}`));
    const split = await run("git", ["subtree", "split", "-q", `--prefix=${dir}`, head], { cwd: repo });
    const commit = split.stdout.trim();
    const pack = execFileSync("git", ["pack-objects", "--revs", "--stdout", "-q"], {
      cwd: repo,
      input: `${commit}\n`,
      maxBuffer: MAX_PACK_BYTES,
    });
    const template = { ...about, commit, pack: pack.toString("base64") };
    writeFileSync(`${cached}.tmp`, JSON.stringify(template));
    renameSync(`${cached}.tmp`, cached);
    return template;
  };

  const templates = new Map<string, ExtractedTemplate>();
  const queue = [...names];
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) templates.set(name, await extract(name));
  };
  await Promise.all(Array.from({ length: Math.min(names.length, availableParallelism()) }, worker));
  return names.map((name) => templates.get(name)!);
}
