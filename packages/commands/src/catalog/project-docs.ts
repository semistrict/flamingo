import { z } from "zod";
import { DOC_SLUGS } from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { READ_ONLY } from "./shared.ts";

export const PROJECT_DOCS_COMMANDS = [
  defineCommand({
    name: "docs_get",
    title: "Read Flamingo Docs",
    description:
      `Fetch concise Flamingo developer & agent documentation by slug (${DOC_SLUGS.join(", ")}).`,
    requiredScopes: [],
    input: z.object({ slug: z.enum(DOC_SLUGS) }),
    annotations: READ_ONLY,
    run: (backend, _auth, input) => backend.docsGet(input.slug),
  }),
] as const;
