import { describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@flamingo/protocol";
import { createFlamingoMcpServer, type FlamingoMcpBackend } from "./index.ts";

describe("@flamingo/mcp", () => {
  it("registers scope-gated progressive-disclosure tools cleanly", () => {
    const backend = {
      tenantOverview: vi.fn(),
      databaseCreate: vi.fn(),
      templatesList: vi.fn(),
      databaseTemplateSet: vi.fn(),
      databaseDelete: vi.fn(),
      databaseCheckpoint: vi.fn(),
      databaseRollback: vi.fn(),
      rulesGet: vi.fn(),
      rulesPlan: vi.fn(),
      rulesApply: vi.fn(),
      rulesTest: vi.fn(),
      securityAudit: vi.fn(),
      recordsQuery: vi.fn(),
      recordsMutate: vi.fn(),
      sessionsManage: vi.fn(),
      assetsUpload: vi.fn(),
      assetsReadText: vi.fn(),
      assetsEdit: vi.fn(),
      usageReport: vi.fn(),
      docsGet: vi.fn(),
      apisList: vi.fn(),
      apisInstall: vi.fn(),
      apisRemove: vi.fn(),
      apisFetch: vi.fn(),
      secretsRequest: vi.fn(),
    } satisfies FlamingoMcpBackend;

    const fullAuth: AuthContext = {
      tenantId: "tnt_1",
      principalType: "agent",
      uid: "agt_1",
      issuer: null,
      member: { id: "mem_tnt_1:agt_1", roles: ["admin"], dbGrants: ["*"] },
      dbRoles: ["owner"],
      agent: { id: "agt_1", kind: "coding", scopes: ["*"] },
      session: null,
      claims: {},
      scopes: ["*"],
    };

    const server = createFlamingoMcpServer({ backend, auth: fullAuth });
    expect(server).toBeDefined();
  });
});
