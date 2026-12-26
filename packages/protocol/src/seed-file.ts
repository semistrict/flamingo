import { z } from "zod";
import { FlamingoError } from "./errors.ts";
import { parseJsonc } from "./project.ts";

/** A record to create: what each one in a seed file comes to, wherever it is nested there. */
export const ProjectSeedDocumentSchema = z
  .object({
    /** Its collection's whole path, such as `channels/dev/threads`. */
    collection: z.string().min(1),
    id: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ProjectSeedDocument = z.infer<typeof ProjectSeedDocumentSchema>;

/** What starts the name of a collection inside a record, as in the nested `match /threads/{thread}` of Security Rules. */
const SUBCOLLECTION = "/";

const HINT =
  'A seed file has records by collection and ID, and a record\'s own collections inside it, their names starting with "/": ' +
  '{ "channels": { "dev": { "title": "Development", "/threads": { "t_1": { "title": "Paint the fence" } } } } }. ' +
  'Records that need no ID can be a list: { "tasks": [{ "title": "Paint the fence" }] }.';

type Invalid = (reason: string) => FlamingoError;

/** The records in the text of a seed file (`seed.jsonc`). `name` is for the errors. */
export function parseSeedFile(source: string, name: string): ProjectSeedDocument[] {
  let file: unknown;
  try {
    file = parseJsonc(source, name);
  } catch (err) {
    throw invalidSeed(name)(err instanceof Error ? err.message : String(err));
  }
  return seedRecords(file, name);
}

/**
 * The records in a parsed seed file, each after the one it is nested in:
 * `{ channels: { dev: { title: "Development", "/threads": { t_1: { … } } } } }`.
 */
export function seedRecords(file: unknown, name: string): ProjectSeedDocument[] {
  const invalid = invalidSeed(name);
  const list = flatList(file);
  if (list) return flatRecords(list, invalid);
  if (!isObject(file)) throw invalid("it is not an object with a collection under each name.");
  return Object.entries(file).flatMap(([collection, records]) => {
    if (collection.includes("/")) throw invalid(`'${collection}' is not the name of a collection. Nest a record's own collections inside it.`);
    return collectionRecords(collection, records, invalid);
  });
}

function invalidSeed(name: string): Invalid {
  return (reason) => new FlamingoError("INVALID_QUERY", `Invalid seed file '${name}': ${reason}`, { hint: HINT });
}

function collectionRecords(collection: string, records: unknown, invalid: Invalid): ProjectSeedDocument[] {
  if (Array.isArray(records)) return records.map((record, i) => recordWithoutId(collection, record, i, invalid));
  if (!isObject(records)) throw invalid(`the collection '${collection}' is neither records by ID nor a list of them.`);
  return Object.entries(records).flatMap(([id, record]) => recordAndItsCollections(collection, id, record, invalid));
}

function recordAndItsCollections(collection: string, id: string, record: unknown, invalid: Invalid): ProjectSeedDocument[] {
  const path = `${collection}/${id}`;
  if (!isObject(record)) throw invalid(`the record '${path}' is not an object of its fields.`);
  const { fields, collections } = splitRecord(record);
  const nested = collections.flatMap(([key, records]) => {
    const name = key.slice(SUBCOLLECTION.length);
    if (!name || name.includes("/")) throw invalid(`'${key}' in '${path}' is not "/" and the name of a collection.`);
    return collectionRecords(`${path}/${name}`, records, invalid);
  });
  // With collections and no fields, it only says where those are: it need not exist.
  const isOnlyAPlace = collections.length > 0 && fields.length === 0;
  return isOnlyAPlace ? nested : [{ collection, id, data: Object.fromEntries(fields) }, ...nested];
}

function recordWithoutId(collection: string, record: unknown, index: number, invalid: Invalid): ProjectSeedDocument {
  const which = `record ${index + 1} of '${collection}'`;
  if (!isObject(record)) throw invalid(`${which} is not an object of its fields.`);
  const { fields, collections } = splitRecord(record);
  if (collections.length > 0) throw invalid(`${which} needs an ID to have a collection '${collections[0]![0]}' of its own.`);
  return { collection, data: Object.fromEntries(fields) };
}

function splitRecord(record: Record<string, unknown>) {
  const entries = Object.entries(record);
  return {
    fields: entries.filter(([key]) => !key.startsWith(SUBCOLLECTION)),
    collections: entries.filter(([key]) => key.startsWith(SUBCOLLECTION)),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ----------------------------- Files from before records were nested ----------------------------- */

/**
 * Seed files were once a flat list of `{ collection, id, data }`, alone or as `documents`, and sites
 * still have them. A collection that is itself called `documents` holds no such records.
 */
function flatList(file: unknown): unknown[] | null {
  if (Array.isArray(file)) return file;
  if (!isObject(file) || Object.keys(file).length !== 1 || !Array.isArray(file.documents)) return null;
  const isFlat = file.documents.some((record) => isObject(record) && typeof record.collection === "string" && isObject(record.data));
  return isFlat ? file.documents : null;
}

function flatRecords(list: unknown[], invalid: Invalid): ProjectSeedDocument[] {
  const parsed = z.array(ProjectSeedDocumentSchema).safeParse(list);
  if (parsed.success) return parsed.data;
  const [first] = parsed.error.issues;
  const [index, ...field] = first!.path;
  throw invalid(`record ${Number(index) + 1}${field.length ? `, '${field.join(".")}'` : ""}: ${first!.message}.`);
}
