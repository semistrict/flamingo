import type { FlamingoBackend } from "@flamingo/commands";
import {
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  parseDocumentPath,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { absolutizeAssetUrls } from "../asset-urls.ts";
import { getEmbeddedDoc } from "../docs-bundle.ts";
import type { BackendContext } from "./helpers.ts";

type RecordsRulesMethods = Pick<
  FlamingoBackend,
  | "logsQuery"
  | "logsWatch"
  | "rulesGet"
  | "rulesPlan"
  | "rulesApply"
  | "rulesTest"
  | "rolesList"
  | "rolesSet"
  | "securityAudit"
  | "recordsGet"
  | "recordsQuery"
  | "recordsWatch"
  | "recordsMutate"
  | "assetsUpload"
  | "assetsReadText"
  | "assetsEdit"
  | "docsGet"
>;

export function buildRecordsRulesBackend(ctx: BackendContext): RecordsRulesMethods {
  const { origin, dbStub } = ctx;

  return {
    logsQuery: (auth, { databaseId, ...query }) => dbStub(auth, databaseId).queryLogs(auth, query),
    logsWatch: (auth, { databaseId, ...watch }) => dbStub(auth, databaseId).watchLogs(auth, watch),
    rulesGet: (auth, input) => dbStub(auth, input.databaseId).rulesGet(auth),
    rulesPlan: (auth, input) => dbStub(auth, input.databaseId).rulesPlan(auth, input.bundle),
    rulesApply: (auth, input) =>
      dbStub(auth, input.databaseId).rulesApply(auth, input.bundle, {
        idempotencyKey: input.idempotencyKey,
      }),
    rulesTest: (auth, { databaseId, ...input }) => dbStub(auth, databaseId).rulesTest(auth, input),
    rolesList: async (auth, input) => ({
      roles: await dbStub(auth, input.databaseId).listPrincipalRoles(auth),
    }),
    rolesSet: (auth, input) =>
      dbStub(auth, input.databaseId).setPrincipalRoles(auth, input.principalId, input.roles),
    securityAudit: (auth, input) => dbStub(auth, input.databaseId).securityAudit(auth),
    recordsGet: async (auth, input) => {
      const parsed = parseDocumentPath(input.path);
      const record = (await dbStub(auth, input.databaseId).getRecord(
        auth,
        parsed.documentPath,
      )) as RecordEnvelope | null;
      if (!record) {
        throw new FlamingoError("NOT_FOUND", `Record '${parsed.documentPath}' not found.`);
      }
      return absolutizeAssetUrls(record, origin);
    },
    recordsQuery: async (auth, input) =>
      absolutizeAssetUrls(await dbStub(auth, input.databaseId).queryRecords(auth, input.query), origin),
    recordsWatch: async (auth, input) =>
      absolutizeAssetUrls(await dbStub(auth, input.databaseId).watchRecords(auth, input.watch), origin),
    recordsMutate: async (auth, input) =>
      absolutizeAssetUrls(
        await dbStub(auth, input.databaseId).batch(auth, input.operations, {
          idempotencyKey: input.idempotencyKey,
          ignoreHtmlErrors: input.ignoreHtmlErrors,
        }),
        origin,
      ),
    assetsUpload: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      if (input.contentBase64 !== undefined && input.contentText !== undefined) {
        throw new FlamingoError("INVALID_QUERY", "Pass only one of 'contentText' or 'contentBase64', not both.");
      }
      if (input.contentText !== undefined) {
        const binary = new TextEncoder().encode(input.contentText);
        if (binary.byteLength >= MAX_PROXY_ASSET_BYTES) {
          throw new FlamingoError(
            "ASSET_TOO_LARGE",
            "Inline upload is limited to <1 MiB; omit contentText and pass sizeBytes to get an upload URL.",
          );
        }
        return db.uploadSmallAsset(auth, { filename: input.filename, mimeType: input.mimeType, bytes: binary });
      }
      if (input.contentBase64 !== undefined) {
        const binary = Uint8Array.from(atob(input.contentBase64), (c) => c.charCodeAt(0));
        if (binary.byteLength >= MAX_PROXY_ASSET_BYTES) {
          throw new FlamingoError(
            "ASSET_TOO_LARGE",
            "Inline upload is limited to <1 MiB; omit contentBase64 and pass sizeBytes to get an upload URL.",
          );
        }
        return db.uploadSmallAsset(auth, { filename: input.filename, mimeType: input.mimeType, bytes: binary });
      }
      if (!input.sizeBytes) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide contentText (<1 MiB), contentBase64 (<1 MiB), or sizeBytes for an upload intent.",
        );
      }
      return absolutizeAssetUrls(
        await db.createAssetIntent(auth, {
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
        }),
        origin,
      );
    },
    assetsReadText: (auth, input) =>
      dbStub(auth, input.databaseId).readRecordAssetText(auth, {
        path: input.path,
        field: input.field ?? "asset",
        startLine: input.startLine,
        endLine: input.endLine,
        query: input.query,
        caseSensitive: input.caseSensitive,
      }),
    assetsEdit: (auth, input) =>
      dbStub(auth, input.databaseId).editRecordAsset(auth, {
        path: input.path,
        field: input.field ?? "asset",
        edits: input.edits,
        ifVersion: input.ifVersion,
        ignoreHtmlErrors: input.ignoreHtmlErrors,
      }),
    docsGet: async (slug) => ({ slug, markdown: getEmbeddedDoc(slug) }),
  };
}
