import { z } from "zod";
import { FlamingoError } from "./errors.ts";
import { parseJsonc } from "./project.ts";

export const ProjectSeedDocumentSchema = z
  .object({
    collection: z.string().min(1),
    id: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ProjectSeedDocument = z.infer<typeof ProjectSeedDocumentSchema>;

const HINT =
  'A seed file is a list of records, each with its collection and, if you like, its ID: { "documents": [{ "collection": "tasks", "id": "task_1", "data": { "title": "Paint the fence" } }] }.';

/** The records in a seed file (`seed.jsonc`): `{ documents: [...] }`, or the list alone. `name` is for the errors. */
export function parseSeedFile(source: string, name: string): ProjectSeedDocument[] {
  const invalid = (reason: string) => new FlamingoError("INVALID_QUERY", `Invalid seed file '${name}': ${reason}`, { hint: HINT });
  let file: unknown;
  try {
    file = parseJsonc(source, name);
  } catch (err) {
    throw invalid(err instanceof Error ? err.message : String(err));
  }
  const list = Array.isArray(file) ? file : (file as { documents?: unknown } | null)?.documents;
  if (!Array.isArray(list)) throw invalid("it is not a list of records.");
  const parsed = z.array(ProjectSeedDocumentSchema).safeParse(list);
  if (parsed.success) return parsed.data;
  const [first] = parsed.error.issues;
  const [index, ...field] = first!.path;
  throw invalid(`record ${Number(index) + 1}${field.length ? `, '${field.join(".")}'` : ""}: ${first!.message}.`);
}
