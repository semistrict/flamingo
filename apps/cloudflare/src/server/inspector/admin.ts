import { createServerFn } from "@tanstack/react-start";
import {
  toFlamingoError,
  type ActiveRulesBundle,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type RulesDiagnostic,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import { auditActorFromAuth } from "@/auth.ts";
import { assertDatabaseOwner, setDatabaseTemplate } from "@/templates.ts";
import { rollbackDatabase } from "../../rollback.ts";
import { formatErr, requireInspectorContext } from "./context.ts";

/** Publish new rules source, keeping the database's current index and search field settings. */
export const applyInspectorRules = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; rules: string }) => input)
  .handler(
    async ({
      data,
    }): Promise<
      | { ok: true; rules: ActiveRulesBundle }
      | { ok: false; error: string; diagnostics: RulesDiagnostic[] }
    > => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to update rules.", diagnostics: [] };
        }
        const current = (await dbStub.rulesGet(auth)) as unknown as ActiveRulesBundle;
        await dbStub.rulesApply(auth, {
          rules: data.rules,
          indexes: current.indexes,
          indexedFields: current.indexedFields,
          fullTextFields: current.fullTextFields,
          vectorFields: current.vectorFields,
        });
        return { ok: true, rules: (await dbStub.rulesGet(auth)) as unknown as ActiveRulesBundle };
      } catch (err) {
        const { details } = toFlamingoError(err);
        const diagnostics = Array.isArray(details.diagnostics) ? (details.diagnostics as RulesDiagnostic[]) : [];
        return { ok: false, error: formatErr(err), diagnostics };
      }
    },
  );

/** Share this database as an organization template, edit its title/description, or stop sharing (`null`). */
export const saveInspectorTemplate = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; template: DatabaseTemplateInput | null }) => input)
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; template: DatabaseTemplateInfo | null } | { ok: false; error: string }> => {
      try {
        const { env, auth } = await requireInspectorContext(data.databaseId);
        if (!auth) {
          return { ok: false, error: "Sign in with Bouncer to share this database as a template." };
        }
        await assertDatabaseOwner(env, auth, data.databaseId);
        const template = await setDatabaseTemplate(
          env,
          auth.orgId,
          data.databaseId,
          data.template,
          undefined,
          auditActorFromAuth(auth, "console"),
        );
        return { ok: true, template };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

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
