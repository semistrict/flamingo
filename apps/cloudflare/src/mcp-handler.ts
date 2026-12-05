import { createMcpHandler } from "agents/mcp/server";
import { createFlamingoMcpServer, type FlamingoMcpBackend } from "@flamingo/mcp";
import {
  createId,
  doNames,
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  MAX_QUERY_LIMIT,
  RESERVED_APIS_COLLECTION,
  type AuthContext,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { buildAssetObjectKey, sha256Hex } from "@flamingo/core";
import type { Env } from "./env.ts";
import {
  assertDatabaseDeveloper,
  createDatabaseFromTemplate,
  listVisibleTemplates,
  setDatabaseTemplate,
} from "./templates.ts";
import { resolveAuthContext } from "./auth.ts";
import { getEmbeddedDoc } from "./docs-bundle.ts";
import { API_OAUTH_CALLBACK_PATH, callInstalledApi } from "./sites/apis.ts";
import { secretRequestUrl } from "./sites/secret-requests.ts";

const MAX_API_FETCH_BODY_BYTES = 64 * 1024;

/** Read at most `limit` bytes of a body as text, cancelling the rest (bodies may be huge or endless). */
async function readBoundedText(res: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size >= limit) {
    truncated = true;
    await reader.cancel();
  }
  const bytes = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.byteLength - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
    if (offset >= bytes.byteLength) break;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

function buildMcpBackend(env: Env, origin: string): FlamingoMcpBackend {
  const tenantStub = (auth: AuthContext) =>
    env.ORG_DO.getByName(doNames.org(auth.tenantId));
  const dbStub = (auth: AuthContext, databaseId: string) => {
    // MCP authenticates once per request, without a database: check the grant per call.
    if (auth.member && !auth.member.dbGrants.includes("*") && !auth.member.dbGrants.includes(databaseId)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Principal '${auth.uid}' lacks access grant for database '${databaseId}'.`, {
        details: { databaseId },
      });
    }
    return env.DATABASE_DO.getByName(doNames.database(auth.tenantId, databaseId));
  };

  return {
    tenantOverview: (auth) => tenantStub(auth).getOverview(),
    databaseCreate: (auth, input) =>
      input.template
        ? createDatabaseFromTemplate(env, auth, { template: input.template, name: input.name, id: input.id })
        : tenantStub(auth).createDatabase({ name: input.name, id: input.id, ownerId: auth.uid }),
    templatesList: (auth) => listVisibleTemplates(env, auth),
    databaseTemplateSet: async (auth, input) => {
      await assertDatabaseDeveloper(env, auth, input.databaseId);
      return setDatabaseTemplate(env, auth.tenantId, input.databaseId, input.template, "org");
    },
    databaseDelete: (auth, input) => tenantStub(auth).deleteDatabase(input),
    databaseCheckpoint: (auth, input) =>
      dbStub(auth, input.databaseId).createCheckpoint(auth, input.label),
    databaseRollback: (auth, input) =>
      dbStub(auth, input.databaseId).rollbackToCheckpoint(auth, input.checkpointId),
    rulesGet: (auth, input) => dbStub(auth, input.databaseId).rulesGet(auth),
    rulesPlan: (auth, input) => dbStub(auth, input.databaseId).rulesPlan(auth, input.bundle),
    rulesApply: (auth, input) =>
      dbStub(auth, input.databaseId).rulesApply(auth, input.bundle, {
        idempotencyKey: input.idempotencyKey,
      }),
    rulesTest: (auth, { databaseId, ...input }) => dbStub(auth, databaseId).rulesTest(auth, input),
    securityAudit: (auth, input) => dbStub(auth, input.databaseId).securityAudit(auth),
    recordsQuery: (auth, input) => dbStub(auth, input.databaseId).queryRecords(auth, input.query),
    recordsMutate: (auth, input) =>
      dbStub(auth, input.databaseId).batch(auth, input.operations, {
        idempotencyKey: input.idempotencyKey,
      }),
    sessionsManage: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      switch (input.action) {
        case "create":
          return db.createSession(auth, {
            id: input.sessionId,
            agentId: input.agentId ?? auth.uid ?? createId("agent"),
            participants: input.participants ?? [],
            metadata: input.metadata ?? {},
          });
        case "get":
          if (!input.sessionId) {
            throw new FlamingoError("INVALID_QUERY", "sessionId is required for action='get'.");
          }
          return db.getSession(auth, input.sessionId);
        case "add_participant":
          if (!input.sessionId || !input.participantId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "sessionId and participantId are required for action='add_participant'.",
            );
          }
          return db.addSessionParticipant(auth, input.sessionId, input.participantId);
        case "remove_participant":
          if (!input.sessionId || !input.participantId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "sessionId and participantId are required for action='remove_participant'.",
            );
          }
          return db.removeSessionParticipant(auth, input.sessionId, input.participantId);
        case "close":
          if (!input.sessionId) {
            throw new FlamingoError("INVALID_QUERY", "sessionId is required for action='close'.");
          }
          return db.closeSession(auth, input.sessionId);
      }
    },
    assetsUpload: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      if (input.contentBase64) {
        const binary = Uint8Array.from(atob(input.contentBase64), (c) => c.charCodeAt(0));
        if (binary.byteLength >= MAX_PROXY_ASSET_BYTES) {
          throw new FlamingoError(
            "ASSET_TOO_LARGE",
            "Inline MCP upload is limited to <1 MiB; omit contentBase64 and pass sizeBytes to get a presigned PUT URL.",
          );
        }
        const assetId = createId("asset");
        const objectKey = buildAssetObjectKey(auth.tenantId, input.databaseId, assetId);
        const sha256 = await sha256Hex(binary);
        await env.ASSETS_BUCKET.put(objectKey, binary, {
          httpMetadata: { contentType: input.mimeType },
        });
        return db.registerVerifiedProxyAsset(auth, {
          assetId,
          objectKey,
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: binary.byteLength,
          sha256,
        });
      }
      if (!input.sizeBytes) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide either contentBase64 (<1 MiB) or sizeBytes for a presigned PUT intent.",
        );
      }
      return db.createAssetIntent(auth, {
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
      });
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
      }),
    usageReport: (auth, input) => tenantStub(auth).getUsageReport({ databaseId: input.databaseId }),
    apisList: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      // Workers RPC stub types cannot express `Record<string, unknown>` document data.
      const [installed, statuses] = await Promise.all([
        db.queryRecords(auth, {
          collection: RESERVED_APIS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: MAX_QUERY_LIMIT,
          explain: false,
        }) as Promise<QueryResponse>,
        db.listPageApis(auth),
      ]);
      return {
        callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}`,
        apis: installed.records.map((r) => ({
          id: r.id,
          ...r.data,
          status: statuses.find((s) => s.id === r.id) ?? null,
        })),
      };
    },
    apisInstall: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      const path = `${RESERVED_APIS_COLLECTION}/${input.id}`;
      const data = input.api as unknown as Record<string, unknown>;
      const existing = (await db.getRecord(auth, path)) as RecordEnvelope | null;
      const record = (existing
        ? await db.updateRecord(auth, path, {
            // Replace the document: drop top-level fields the new definition omits.
            ...Object.fromEntries(Object.keys(existing.data).map((k) => [k, { $unset: true }])),
            ...data,
          })
        : await db.createRecord(auth, RESERVED_APIS_COLLECTION, data, { id: input.id })) as RecordEnvelope;
      const auth2 = input.api.auth;
      const unsetSecrets =
        auth2.type === "oauth2"
          ? auth2.clientSecret === null
            ? ["auth.clientSecret"]
            : []
          : auth2.type === "headers"
            ? [
                ...Object.entries(auth2.headers).filter(([, v]) => v === null).map(([k]) => `auth.headers.${k}`),
                ...Object.entries(auth2.query).filter(([, v]) => v === null).map(([k]) => `auth.query.${k}`),
              ]
            : [];
      return {
        id: record.id,
        path: record.path,
        api: record.data,
        unsetSecrets,
        ...(unsetSecrets.length > 0
          ? { next: `Call secrets_request for each unset secret field (path '${record.path}').` }
          : {}),
        ...(auth2.type === "oauth2" ? { callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}` } : {}),
      };
    },
    apisRemove: (auth, input) => dbStub(auth, input.databaseId).deleteRecord(auth, `${RESERVED_APIS_COLLECTION}/${input.id}`),
    apisFetch: async (auth, input) => {
      dbStub(auth, input.databaseId); // checks the database grant
      const res = await callInstalledApi(
        env,
        auth,
        { tenantId: auth.tenantId, databaseId: input.databaseId },
        new Request(input.url, {
          method: input.method,
          headers: input.headers,
          body: input.method === "GET" || input.method === "HEAD" ? undefined : input.body,
        }),
      );
      const { text, truncated } = await readBoundedText(res, MAX_API_FETCH_BODY_BYTES);
      return { status: res.status, headers: Object.fromEntries(res.headers), body: text, truncated };
    },
    secretsRequest: async (auth, input) => {
      const request = await dbStub(auth, input.databaseId).createSecretRequest(auth, {
        path: input.path,
        field: input.field,
        label: input.label,
      });
      return {
        ...request,
        url: secretRequestUrl(origin, auth.tenantId, input.databaseId, request.id),
        expiresAt: new Date(request.expiresAt).toISOString(),
      };
    },
    docsGet: async (slug) => ({ slug, markdown: getEmbeddedDoc(slug) }),
    recordToolCall: async (auth, _toolName, databaseId) => {
      await tenantStub(auth).ingestUsageBatch([
        {
          eventId: createId("event"),
          tenantId: auth.tenantId,
          databaseId: databaseId ?? null,
          principalId: auth.uid,
          sessionId: auth.session?.id ?? null,
          metric: "mcp.tool_call",
          units: 1,
          ts: Date.now(),
        },
      ]);
    },
  };
}

/**
 * Handle `/mcp` over Streamable HTTP using Cloudflare `createMcpHandler` + MCP SDK v2.
 * Enforces OAuth 2.1 bearer tokens ONLY (rejects API keys and anonymous callers).
 */
export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const authHeader = request.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const sessionId = request.headers.get("X-Flamingo-Session") ?? undefined;
  const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource/mcp`;

  let auth: AuthContext;
  try {
    auth = await resolveAuthContext(env, {
      token,
      origin: url.origin,
      resource: `${url.origin}/mcp`,
      sessionId,
      requireOAuthOnly: true,
    });
  } catch (err) {
    const flg = err instanceof FlamingoError ? err : new FlamingoError("UNAUTHENTICATED", String(err));
    return Response.json(flg.toEnvelope(), {
      status: flg.status,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
      },
    });
  }

  const backend = buildMcpBackend(env, url.origin);
  const handler = createMcpHandler(
    () => createFlamingoMcpServer({ backend, auth }),
    { route: "/mcp" },
  );
  return handler(request, env, ctx);
}
