import { FlamingoError } from "@flamingo/protocol";

/** One thing a grader looked at, and why it failed if it did. */
export interface CheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

/**
 * What a grader found. Every check runs whatever the others found, so a failed trial shows
 * everything that is wrong, not only the first thing.
 */
export class Checklist {
  readonly results: CheckResult[] = [];

  /** Passes unless `probe` throws or rejects. */
  async check(name: string, probe: () => unknown): Promise<void> {
    try {
      await probe();
      this.results.push({ name, ok: true });
    } catch (err) {
      this.results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The caller may do this. */
  allows(name: string, call: () => Promise<unknown>): Promise<void> {
    return this.check(name, call);
  }

  /** Security Rules refuse this. Failing for any other reason (a missing record, a bad query) is not a refusal. */
  denies(name: string, call: () => Promise<unknown>): Promise<void> {
    return this.check(name, async () => {
      try {
        await call();
      } catch (err) {
        if (err instanceof FlamingoError && err.code === "RULE_DENIED") return;
        throw new Error(`expected RULE_DENIED, got ${err instanceof Error ? err.message : String(err)}`);
      }
      throw new Error("expected RULE_DENIED, but it was allowed");
    });
  }

  get passed(): boolean {
    return this.results.length > 0 && this.results.every((result) => result.ok);
  }
}
