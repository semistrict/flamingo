export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "TOKEN_EXPIRED",
  "FORBIDDEN_SCOPE",
  "ORG_MISMATCH",
  "SESSION_FORBIDDEN",
  "IDENTITY_FORGERY",
  "RULE_DENIED",
  "NOT_FOUND",
  "VERSION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "REF_RESTRICTED",
  "INVALID_QUERY",
  "INVALID_RULES",
  "INDEX_REQUIRED",
  "SCAN_LIMIT_EXCEEDED",
  "INDEX_REBUILDING",
  "DOCUMENT_TOO_LARGE",
  "ASSET_TOO_LARGE",
  "ASSET_NOT_UPLOADED",
  "QUOTA_EXCEEDED",
  "RATE_LIMITED",
  "SUBSCRIPTION_OVERFLOW",
  "STORAGE_LIMIT_EXCEEDED",
  "API_NOT_CONNECTED",
  "UPSTREAM_UNAVAILABLE",
  "TOOL_ERROR",
  "TOOL_TIMEOUT",
  "ENCRYPTION_KEY_UNAVAILABLE",
  "ENCRYPTION_KEY_ACCESS_DENIED",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_META: Record<ErrorCode, { status: number; retryable: boolean; defaultHint: string }> = {
  UNAUTHENTICATED: {
    status: 401,
    retryable: false,
    defaultHint: "Refresh your OAuth 2.1 or OIDC bearer token and retry.",
  },
  TOKEN_EXPIRED: {
    status: 401,
    retryable: true,
    defaultHint: "Re-issue a fresh token (or send an auth frame on WebSocket) and retry.",
  },
  FORBIDDEN_SCOPE: {
    status: 403,
    retryable: false,
    defaultHint: "Inspect details.requiredScope and request a token or grant with that scope.",
  },
  ORG_MISMATCH: {
    status: 403,
    retryable: false,
    defaultHint: "Verify orgId and databaseId via org_inspect.",
  },
  SESSION_FORBIDDEN: {
    status: 403,
    retryable: false,
    defaultHint: "Add caller to session participants via sessions_manage or omit X-Flamingo-Session.",
  },
  IDENTITY_FORGERY: {
    status: 403,
    retryable: false,
    defaultHint: "Pass { \"$identity\": true } (or op.identity()) within an active AgentSession; sealed identity values cannot be forged or copied across records/fields.",
  },
  RULE_DENIED: {
    status: 403,
    retryable: false,
    defaultHint: "Call rules_inspect({ action: 'test', ... }) with the current auth and record to verify permissions.",
  },
  NOT_FOUND: {
    status: 404,
    retryable: false,
    defaultHint: "Verify the path or ID via records_query or org_inspect.",
  },
  VERSION_CONFLICT: {
    status: 409,
    retryable: true,
    defaultHint: "Re-read the latest record version, merge changes, and retry with updated ifVersion.",
  },
  IDEMPOTENCY_CONFLICT: {
    status: 409,
    retryable: false,
    defaultHint: "Generate a fresh Idempotency-Key for distinct mutation payloads.",
  },
  REF_RESTRICTED: {
    status: 409,
    retryable: false,
    defaultHint: "Inspect details.referencingPaths and unlink or delete referencing records first.",
  },
  INVALID_QUERY: {
    status: 400,
    retryable: false,
    defaultHint: "Check collection path, filter operators, and query limits in docs/data-model.md.",
  },
  INVALID_RULES: {
    status: 400,
    retryable: false,
    defaultHint: "Fix the rules at each details.diagnostics line/column, re-validate with rules_inspect({ action: 'plan' }), then retry rules_manage({ action: 'apply' }).",
  },
  INDEX_REQUIRED: {
    status: 400,
    retryable: false,
    defaultHint: "Apply details.requiredIndex via rules_inspect({ action: 'plan' }) and rules_manage({ action: 'apply' }), then re-run the query.",
  },
  SCAN_LIMIT_EXCEEDED: {
    status: 400,
    retryable: false,
    defaultHint:
      "Declare details.suggestedIndexedFields in the rules bundle's indexedFields (rules_inspect({ action: 'plan' }), then rules_manage({ action: 'apply' })), or add an equality filter on one of details.indexableFields, or query a narrower (sub)collection.",
  },
  INDEX_REBUILDING: {
    status: 503,
    retryable: true,
    defaultHint:
      "The database is rebuilding its indexes after a change to its indexed, full-text or vector fields (or to its encryption), and this query cannot be answered completely until that finishes. Retry with backoff; it usually takes seconds to minutes.",
  },
  DOCUMENT_TOO_LARGE: {
    status: 413,
    retryable: false,
    defaultHint: "Move binary or large payloads (>1 MiB) into an $asset field.",
  },
  ASSET_TOO_LARGE: {
    status: 413,
    retryable: false,
    defaultHint:
      "Use the 2-phase upload (/assets/intents, then PUT to uploadUrl or upload its multipart parts) for files >= 1 MiB; files are limited to 5 GiB.",
  },
  ASSET_NOT_UPLOADED: {
    status: 400,
    retryable: true,
    defaultHint:
      "Complete the PUT to uploadUrl, or upload every part of a multipart intent and complete it (or create a new intent if expired), before committing.",
  },
  QUOTA_EXCEEDED: {
    status: 429,
    retryable: true,
    defaultHint: "Inspect details.{metric, used, limit, resetsAt} and org_inspect({ section: 'usage' }) before continuing.",
  },
  RATE_LIMITED: {
    status: 429,
    retryable: true,
    defaultHint: "Respect Retry-After with exponential backoff and jitter.",
  },
  SUBSCRIPTION_OVERFLOW: {
    status: 429,
    retryable: true,
    defaultHint:
      "Subscription skipped updates due to rate limit or backlog expiry. Re-subscribe with includeInitial: true (or narrow your prefix/where filter) to resync.",
  },
  STORAGE_LIMIT_EXCEEDED: {
    status: 507,
    retryable: false,
    defaultHint: "Delete obsolete records/assets or create a new database via database_manage({ action: 'create' }).",
  },
  API_NOT_CONNECTED: {
    status: 409,
    retryable: false,
    defaultHint:
      "This outside API signs in with OAuth and has no connection yet: open details.connectUrl (in a page, call site.apis.connect(apiId)) and retry.",
  },
  UPSTREAM_UNAVAILABLE: {
    status: 502,
    retryable: true,
    defaultHint: "The outside API could not be reached; retry with backoff.",
  },
  TOOL_ERROR: {
    status: 422,
    retryable: false,
    defaultHint:
      "The tool's own code threw: read details.tool, details.stack and details.logs (or logs_read({ sources: ['tool'] })), fix the input or the tool's source (tools_manage({ action: 'get' })), and retry.",
  },
  TOOL_TIMEOUT: {
    status: 504,
    retryable: true,
    defaultHint:
      "The tool did not finish within details.timeoutMs (or used up its CPU time). Make it do less per call (narrower queries, fewer outside API calls), or split the work across calls.",
  },
  ENCRYPTION_KEY_UNAVAILABLE: {
    status: 503,
    retryable: true,
    defaultHint:
      "The organization's encryption key could not be reached, or its provider is throttling requests. Retry with backoff; if it persists, check the key provider's service health for the key's region.",
  },
  ENCRYPTION_KEY_ACCESS_DENIED: {
    status: 403,
    retryable: false,
    defaultHint:
      "The organization's encryption key refused Flamingo. Check that the key is enabled and not pending deletion, that its key policy lets the role encrypt and decrypt with it (kms:Encrypt, kms:Decrypt), and that the role trusts Flamingo's issuer, subject and audience shown in the organization's encryption settings. Then retry.",
  },
  INTERNAL_ERROR: {
    status: 500,
    retryable: true,
    defaultHint: "Retry idempotently using the same Idempotency-Key (max 3 attempts with backoff).",
  },
};

export interface FlamingoErrorBody {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details: Record<string, unknown>;
  hint: string;
}

export interface FlamingoErrorEnvelope {
  error: FlamingoErrorBody;
}

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

/** The body of a canonical error envelope (`{ error: { code, message, ... } }`), or `null`. */
export function parseErrorEnvelope(value: unknown): FlamingoErrorBody | null {
  if (value === null || typeof value !== "object") return null;
  const body = (value as { error?: unknown }).error;
  if (body === null || typeof body !== "object") return null;
  const { code, message, retryable, details, hint } = body as Record<string, unknown>;
  if (typeof code !== "string" || !ERROR_CODE_SET.has(code) || typeof message !== "string") return null;
  return {
    code: code as ErrorCode,
    message,
    retryable: typeof retryable === "boolean" ? retryable : ERROR_META[code as ErrorCode].retryable,
    details: details !== null && typeof details === "object" ? (details as Record<string, unknown>) : {},
    hint: typeof hint === "string" ? hint : ERROR_META[code as ErrorCode].defaultHint,
  };
}

export class FlamingoError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;
  readonly hint: string;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      details?: Record<string, unknown>;
      hint?: string;
      retryable?: boolean;
      status?: number;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "FlamingoError";
    const meta = ERROR_META[code];
    this.code = code;
    this.status = options?.status ?? meta.status;
    this.retryable = options?.retryable ?? meta.retryable;
    this.details = options?.details ?? {};
    this.hint = options?.hint ?? meta.defaultHint;
  }

  /** The error a canonical envelope body describes (e.g. one received over HTTP, RPC or MCP). */
  static fromBody(body: FlamingoErrorBody, options?: { status?: number }): FlamingoError {
    return new FlamingoError(body.code, body.message, {
      retryable: body.retryable,
      details: body.details,
      hint: body.hint,
      ...(options?.status !== undefined ? { status: options.status } : {}),
    });
  }

  toEnvelope(): FlamingoErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        details: this.details,
        hint: this.hint,
      },
    };
  }
}

/** The error an HTTP response carries: its canonical envelope, or a generic error naming its status. */
export async function errorFromResponse(res: Response): Promise<FlamingoError> {
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: a generic error below.
  }
  const e = parseErrorEnvelope(body);
  if (e) return FlamingoError.fromBody(e, { status: res.status });
  return new FlamingoError("INTERNAL_ERROR", `HTTP ${res.status}: ${text}`, { status: res.status });
}

export function isFlamingoError(err: unknown): err is FlamingoError {
  return err instanceof FlamingoError;
}

export function toFlamingoError(err: unknown): FlamingoError {
  if (err instanceof FlamingoError) return err;
  if (err instanceof Error) {
    // Unwrap structured FlamingoErrorEnvelope transmitted across Workers RPC or Cap'n Web
    const trimmed = err.message.trim();
    if (trimmed.startsWith("{")) {
      try {
        const e = parseErrorEnvelope(JSON.parse(trimmed));
        if (e) return FlamingoError.fromBody(e);
      } catch {
        // fall through to standard error handling
      }
    }
    if (err.message.includes("SQLITE_FULL")) {
      return new FlamingoError("STORAGE_LIMIT_EXCEEDED", "Database reached its 10 GiB SQLite storage ceiling.", {
        cause: err,
      });
    }
    return new FlamingoError("INTERNAL_ERROR", err.message, { cause: err });
  }
  return new FlamingoError("INTERNAL_ERROR", String(err));
}

/** Throw a structured FlamingoError that survives Cloudflare Workers RPC serialization intact. */
export function throwRpcError(
  code: ErrorCode,
  message: string,
  options?: {
    details?: Record<string, unknown>;
    hint?: string;
    retryable?: boolean;
    status?: number;
  },
): never {
  const err = new FlamingoError(code, message, options);
  throw new Error(JSON.stringify(err.toEnvelope()));
}
