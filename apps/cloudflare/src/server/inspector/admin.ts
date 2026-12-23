import { createServerFn } from "@tanstack/react-start";
import type {
  RulesTestInput,
  RulesTestResult,
  SecurityAuditReport,
} from "@flamingo/protocol";
import { rollbackDatabase } from "../../rollback.ts";
import { formatErr, requireInspectorContext } from "./context.ts";

/** Simulate a request against the active rules or a draft source (Rules Playground). */
export const testInspectorRules = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; test: RulesTestInput }) => input)
  .handler(
    async ({ data }): Promise<{ ok: true; result: RulesTestResult } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to test rules." };
        }
        const result = (await dbStub.rulesTest(auth, data.test)) as unknown as RulesTestResult;
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const runInspectorAudit = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; report: SecurityAuditReport } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to run security audit." };
        }
        const report = (await dbStub.securityAudit(auth)) as unknown as SecurityAuditReport;
        return { ok: true, report };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const createInspectorCheckpoint = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; label?: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<
      | {
          ok: true;
          checkpoint: {
            checkpointId: string;
            bookmark: string;
            label: string | null;
            createdAt: string;
          };
        }
      | { ok: false; error: string }
    > => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to create a checkpoint." };
        }
        const chk = (await dbStub.createCheckpoint(auth, data.label?.trim() || undefined)) as unknown as {
          checkpointId: string;
          bookmark: string;
          label: string | null;
          createdAt: string;
        };
        return { ok: true, checkpoint: chk };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const rollbackInspectorCheckpoint = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; checkpointId: string }) => input)
  .handler(async ({ data }): Promise<{ ok: true; bookmark: string } | { ok: false; error: string }> => {
    try {
      const { env, auth } = await requireInspectorContext(data.databaseId);
      if (!auth) {
        return { ok: false, error: "Sign in with Bouncer to restore a checkpoint." };
      }
      const res = await rollbackDatabase(env, auth, data.databaseId, data.checkpointId);
      return { ok: true, bookmark: res.bookmark };
    } catch (err) {
      return { ok: false, error: formatErr(err) };
    }
  });
