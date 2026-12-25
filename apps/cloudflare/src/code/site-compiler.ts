import type { SiteCompiler } from "@flamingo/core";
import { FlamingoError } from "@flamingo/protocol";
import { compilerIsolate } from "./compiler-isolate.ts";
import { isCpuLimitError, plain } from "./isolate-rpc.ts";

/** Compiles the modules of sites' apps in the compiler isolate. */
export function siteCompiler(loader: WorkerLoader | undefined): SiteCompiler {
  return {
    async compileSite(files, allPaths) {
      if (!loader) throw cannotCompile();
      try {
        return plain(await compilerIsolate(loader).compileSite(files, allPaths));
      } catch (err) {
        throw compilerFailure(err);
      }
    },
  };
}

function cannotCompile(): FlamingoError {
  return new FlamingoError("NOT_FOUND", "This Flamingo server cannot compile a site's app.jsx or app.tsx.", {
    details: { missingFeature: "code" },
    hint: "Deploy with `npx @semistrict/flamingo deploy --no-push`, which compiles it on your machine and uploads the result. An operator turns this on with a Dynamic Worker Loader binding named LOADER.",
  });
}

/** The isolate itself failed: what is wrong with the site's files comes back as a result. */
function compilerFailure(err: unknown): FlamingoError {
  const message = err instanceof Error ? err.message : String(err);
  if (isCpuLimitError(message)) {
    return new FlamingoError("CODE_TIMEOUT", "Compiling this site took too long.", {
      details: { reason: "cpu", cause: message },
      hint: "Make its largest modules smaller: keep data in the site's records, and name files that are not the site's in 'site.ignore' of flamingo.jsonc.",
    });
  }
  return new FlamingoError("CODE_ERROR", `Flamingo could not compile this site: ${message}`, {
    details: { reason: "compiler" },
    hint: "This is no error in the site's files. Push again; if it keeps failing, `npx @semistrict/flamingo deploy --no-push` compiles the site on your machine and uploads the result.",
  });
}
