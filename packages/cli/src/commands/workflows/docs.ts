import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { FlamingoError } from "@flamingo/protocol";
import { printJson, type CliCommand } from "../../cli-command.ts";
import {
  EMBEDDED_DOCS,
  EMBEDDED_SKILLS,
  formatDocsIndex,
  formatSkillsIndex,
  requireEmbeddedDoc,
  requireEmbeddedSkill,
  searchEmbeddedDocs,
} from "../../docs.ts";
import { parsePositiveInt } from "./shared.ts";

const docsCommand: CliCommand = {
  path: ["docs"],
  category: "Docs & Agent Skills (Offline)",
  summary: "List embedded guides offline, read one by slug, or dump all (--all)",
  description:
    "Reads Flamingo's complete documentation embedded inside the CLI package — no network or sign-in required. Run 'npx @semistrict/flamingo docs' to list guides, 'npx @semistrict/flamingo docs <slug>' to read one, 'npx @semistrict/flamingo docs --all [--section <name>]' to print every guide, or 'npx @semistrict/flamingo docs search <query>' to search.",
  positionals: [{ name: "slug", optional: true }],
  options: {
    all: { type: "boolean", description: "Print all embedded guides concatenated" },
    section: { type: "string", valueName: "name", description: "Filter --all to one section (e.g. 'Core Building Blocks')" },
    json: { type: "boolean", description: "Output as JSON" },
  },
  async run(ctx, { positionals: [slug], options }) {
    if (options.all === true) {
      const filter = typeof options.section === "string" ? options.section.trim().toLowerCase() : undefined;
      const docs = filter ? EMBEDDED_DOCS.filter((d) => d.section.toLowerCase().includes(filter)) : EMBEDDED_DOCS;
      if (docs.length === 0) {
        throw new FlamingoError("NOT_FOUND", `No guides matched section '${options.section}'.`);
      }
      if (options.json === true) {
        printJson(ctx.io, docs);
        return;
      }
      ctx.io.stdout(
        docs
          .map((d) => `<!-- flamingo-doc: ${d.slug} -->\n${d.markdown.trimEnd()}`)
          .join("\n\n---\n\n"),
      );
      return;
    }
    if (slug) {
      const doc = requireEmbeddedDoc(slug);
      if (options.json === true) printJson(ctx.io, doc);
      else ctx.io.stdout(doc.markdown.trimEnd());
      return;
    }
    if (options.json === true) {
      printJson(
        ctx.io,
        EMBEDDED_DOCS.map(({ slug: s, title, section, description }) => ({ slug: s, title, section, description })),
      );
      return;
    }
    ctx.io.stdout(formatDocsIndex());
  },
};

const docsSearchCommand: CliCommand = {
  path: ["docs", "search"],
  category: "Docs & Agent Skills (Offline)",
  summary: "Search across all embedded Flamingo guides (offline)",
  positionals: [{ name: "query" }],
  options: {
    limit: { type: "string", valueName: "number", description: "Maximum number of matches (default 15)" },
    json: { type: "boolean", description: "Output matches as JSON" },
  },
  async run(ctx, { positionals: [query], options }) {
    const limit = parsePositiveInt(options.limit, "limit") ?? 15;
    const hits = searchEmbeddedDocs(query!, limit);
    if (options.json === true) {
      printJson(ctx.io, { query: query!, hits });
      return;
    }
    if (hits.length === 0) {
      ctx.io.stderr(`No matches for '${query}'. Run 'npx @semistrict/flamingo docs' to list all guides.`);
      return 1;
    }
    const lines = hits.map((h) => {
      const loc = h.heading ? `${h.slug} (${h.heading}, L${h.line})` : `${h.slug} (L${h.line})`;
      return `${loc}\n  ${h.snippet}`;
    });
    ctx.io.stdout(lines.join("\n\n"));
  },
};

const skillCommand: CliCommand = {
  path: ["skill"],
  category: "Docs & Agent Skills (Offline)",
  summary: "Print or install an embedded Flamingo agent SKILL.md (offline)",
  description:
    "Outputs a self-contained SKILL.md directly from the CLI package so agents know everything they can do with Flamingo (hosted sites, outside APIs, Security Rules, realtime watch, assets, data model) without visiting the site or cloning source code.",
  positionals: [{ name: "name", optional: true }],
  options: {
    list: { type: "boolean", description: "List all embedded agent skills" },
    write: { type: "string", valueName: "file", description: "Write the skill Markdown directly to a local file" },
    json: { type: "boolean", description: "Output as JSON" },
  },
  async run(ctx, { positionals: [name], options }) {
    if (options.list === true) {
      if (options.json === true) {
        printJson(
          ctx.io,
          EMBEDDED_SKILLS.map(({ name: n, title, description }) => ({ name: n, title, description })),
        );
      } else {
        ctx.io.stdout(formatSkillsIndex());
      }
      return;
    }
    const skill = requireEmbeddedSkill(name ?? "flamingo");
    if (typeof options.write === "string") {
      await mkdir(dirname(options.write), { recursive: true });
      await writeFile(options.write, `${skill.markdown.trimEnd()}\n`, "utf8");
      ctx.io.stderr(`Wrote skill '${skill.name}' to ${options.write}.`);
      return;
    }
    if (options.json === true) {
      printJson(ctx.io, skill);
    } else {
      ctx.io.stdout(skill.markdown.trimEnd());
    }
  },
};

export const DOCS_COMMANDS = [docsCommand, docsSearchCommand, skillCommand] as const;
