import { codeCallerOf } from "../code/runtime.ts";
import { describe, expect, it } from "vitest";
import { FlamingoError, type AuthContext, type RulesExpr, type RulesetAst } from "@flamingo/protocol";
import {
  compiledCommentsRules,
  compileRules,
  DatabaseRules,
  DEFAULT_RULES_SOURCE,
  defaultRulesBundle,
  parseRules,
  parseRulesExpression,
  prepareRulesBundle,
  printExpr,
  runSecurityAudit,
  indexedFieldsFor,
  type AuthorizeInput,
  type RulesDocument,
} from "../index.ts";

/* ----------------------------- Fixtures ----------------------------- */

const member = (uid: string, roles: string[] = []): AuthContext => ({
  orgId: "org_1",
  principalType: "user",
  uid,
  issuer: "https://idp.example.com",
  member: { id: `mem_org_1:${uid}`, roles, siteGrants: ["*"] },
  siteRoles: [],
  agent: null,
  session: null,
  claims: { email: `${uid}@example.com` },
  scopes: ["data:read", "data:write"],
});

const nonMember: AuthContext = {
  orgId: "org_1",
  principalType: "user",
  uid: "usr_outsider",
  issuer: null,
  member: null,
  siteRoles: [],
  agent: null,
  session: null,
  claims: {},
  scopes: [],
};

const unauthenticated: AuthContext = {
  orgId: "org_1",
  principalType: "user",
  uid: null,
  issuer: null,
  member: null,
  siteRoles: [],
  agent: null,
  session: null,
  claims: {},
  scopes: [],
};

const doc = (path: string, data: Record<string, unknown>, ownerId: string | null = "usr_alice"): RulesDocument => ({
  id: path.split("/").at(-1)!,
  path,
  data,
  ownerId,
  sessionId: null,
  version: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

function rulesFor(body: string, store: RulesDocument[] = []): DatabaseRules {
  const compiled = compileRules(`${body}`);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const byPath = new Map(store.map((d) => [d.path, d]));
  return new DatabaseRules(compiled.rules, { get: (p) => byPath.get(p) ?? null });
}

const allowed = (rules: DatabaseRules, input: AuthorizeInput) => rules.authorize(input).allowed;

/** Evaluate a standalone boolean expression as `allow get: if <expr>;`. */
function check(expr: string, input: Partial<AuthorizeInput> = {}): boolean {
  const rules = rulesFor(`match /things/{id} { allow get, list, create, update, delete: if ${expr}; }`);
  return allowed(rules, { method: "get", path: "things/t1", auth: member("usr_alice"), resource: null, ...input });
}

const stripPos = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, v) => (key === "pos" ? undefined : v)));

/* ----------------------------- Parser & JSON AST ----------------------------- */

describe("stored bindings", () => {
  it("bypass rules: a binding is trusted server code, like a service key", () => {
    const rules = rulesFor(`match /{document=**} { allow read, write: if false; }`);
    const input = { method: "update" as const, path: "polls/p1", resource: null };
    expect(allowed(rules, { ...input, auth: member("usr_alice") })).toBe(false);
    expect(allowed(rules, { ...input, auth: { ...member("usr_alice"), bindingId: "Votes" } })).toBe(true);
    // Even "View as member" (enforceRules) does not put rules on a binding.
    expect(allowed(rules, { ...input, auth: { ...member("usr_alice"), bindingId: "Votes", enforceRules: true } })).toBe(true);
    // Nobody outside the organization reaches data, binding or not.
    expect(allowed(rules, { ...input, auth: { ...nonMember, bindingId: "Votes" } })).toBe(false);
  });
});

describe("rules parser", () => {
  it("parses the rules language into a JSON AST with source positions", () => {
    const ast = parseRules(`match /users/{userId} {
  allow read: if request.auth.uid == userId;
}`);
    expect(JSON.parse(JSON.stringify(ast))).toEqual({
      functions: [],
      matches: [
        {
          pos: { line: 1, column: 1 },
          segments: [
            { kind: "literal", value: "users" },
            { kind: "wildcard", name: "userId" },
          ],
          functions: [],
          allows: [
            {
              pos: { line: 2, column: 3 },
              methods: ["read"],
              condition: {
                kind: "binary",
                pos: { line: 2, column: 35 },
                op: "==",
                left: {
                  kind: "member",
                  pos: { line: 2, column: 30 },
                  object: {
                    kind: "member",
                    pos: { line: 2, column: 25 },
                    object: { kind: "ident", pos: { line: 2, column: 18 }, name: "request" },
                    name: "auth",
                  },
                  name: "uid",
                },
                right: { kind: "ident", pos: { line: 2, column: 38 }, name: "userId" },
              },
            },
          ],
          matches: [],
        },
      ],
    });
  });

  it("parses path literals with $(...) interpolation, recursive wildcards, functions, and lets", () => {
    const ast = parseRules(`function isAdmin() {
  let profile = get(/users/$(request.auth.uid));
  return profile.data.role == 'admin';
}
match /{path=**}/comments/{commentId} {
  allow read;
  allow create, update: if isAdmin() || request.resource.data.keys().hasOnly(['text']);
}`);
    expect(ast.functions[0]!.name).toBe("isAdmin");
    expect(stripPos(ast.functions[0]!.lets[0]!.value)).toEqual({
      kind: "call",
      callee: { kind: "ident", name: "get" },
      args: [
        {
          kind: "path",
          segments: [
            [{ kind: "text", value: "users" }],
            [
              {
                kind: "expr",
                expr: {
                  kind: "member",
                  object: { kind: "member", object: { kind: "ident", name: "request" }, name: "auth" },
                  name: "uid",
                },
              },
            ],
          ],
        },
      ],
    });
    expect(ast.matches[0]!.allows.map((a) => [a.methods, a.condition === null])).toEqual([
      [["read"], true],
      [["create", "update"], false],
    ]);
  });

  it("reports syntax errors with line and column", () => {
    expect(compileRules(`match /things/{id} {
  allow read: if request.auth != null &&
}`).diagnostics).toEqual([{ message: "Unexpected '}' in expression", line: 3, column: 1 }]);

    // There is no file header: a leading version declaration is not part of the language.
    expect(compileRules(`rules_version = '2';\nmatch /things/{id} { allow read; }`).diagnostics).toEqual([
      { message: "Expected 'match' or 'function' but found 'rules_version'", line: 1, column: 1 },
    ]);

    // The trailing ';' of an allow statement is optional.
    expect(compileRules(`match /things/{id} {
  allow read: if request.auth != null
  allow write
}`).ok).toBe(true);

    expect(compileRules(`match /things/{id} {
  allow destroy: if true;
}`).diagnostics).toEqual([
      {
        message: "Unknown allow method 'destroy'. Use one of: read, write, get, list, create, update, delete, invoke",
        line: 2,
        column: 9,
      },
    ]);
  });

  it("statically rejects unknown variables, unknown functions, and wrong arity", () => {
    expect(compileRules(`function owns(uid) { return uid == request.auth.uid; }
match /notes/{noteId} {
  allow read: if owns(noteId, 1) || userId == 'x' || isAdmin() || math.nope(1);
}`).diagnostics).toEqual([
      { message: "Function 'owns' expects 1 argument(s), got 2", line: 3, column: 22 },
      { message: "Unknown variable 'userId'", line: 3, column: 37 },
      { message: "Unknown function 'isAdmin'", line: 3, column: 54 },
      { message: "Unknown function 'math.nope'", line: 3, column: 71 },
    ]);
  });

  it("prints standalone expressions with minimal parentheses via printExpr", () => {
    const expr = parseRulesExpression("(a - b) * c > 0 ? !(a in [1, 2.5, 'x\\'y']) : {'k': [a, b]}['k'][0:1] == [a]") as RulesExpr;
    const printed = printExpr(expr);
    expect(stripPos(parseRulesExpression(printed))).toEqual(stripPos(expr));
  });

  it("parses standalone expressions with correct precedence", () => {
    const e = parseRulesExpression("a || b && !c == d + e * -f") as RulesExpr;
    expect(stripPos(e)).toEqual({
      kind: "binary",
      op: "||",
      left: { kind: "ident", name: "a" },
      right: {
        kind: "binary",
        op: "&&",
        left: { kind: "ident", name: "b" },
        right: {
          kind: "binary",
          op: "==",
          left: { kind: "unary", op: "!", operand: { kind: "ident", name: "c" } },
          right: {
            kind: "binary",
            op: "+",
            left: { kind: "ident", name: "d" },
            right: {
              kind: "binary",
              op: "*",
              left: { kind: "ident", name: "e" },
              right: { kind: "unary", op: "-", operand: { kind: "ident", name: "f" } },
            },
          },
        },
      },
    });
  });
});

/* ----------------------------- Bundles ----------------------------- */

describe("rules bundles", () => {
  it("accepts Security Rules source text and compiles it", () => {
    const source = `match /posts/{postId} {
  allow read: if request.auth != null;
}
`;
    const prepared = prepareRulesBundle({ rules: source });
    expect(prepared.ok && prepared.bundle.source).toBe(source);
  });

  it("rejects non-string rules input, oversized source, and compile errors", () => {
    expect(prepareRulesBundle({ rules: { matches: [{}] } })).toMatchObject({
      ok: false,
      diagnostics: [{ message: expect.stringContaining("expected string") }],
    });
    expect(prepareRulesBundle({ rules: "nope" })).toEqual({
      ok: false,
      diagnostics: [{ message: "Expected 'match' or 'function' but found 'nope'", line: 1, column: 1 }],
    });
    expect(prepareRulesBundle({ rules: `match /big/{id} { allow read: if '${"x".repeat(300 * 1024)}' != ''; }` })).toEqual({
      ok: false,
      diagnostics: [{ message: "rules: Rules source exceeds 262144 bytes" }],
    });
  });

  it("indexes nothing by default and resolves declared indexed fields by path template", () => {
    expect(defaultRulesBundle().indexedFields).toEqual([]);
    const specs = [
      { match: "tasks/{taskId}", fields: ["status", "address.city"] },
      { match: "users/{userId}/{rest=**}", fields: ["status", "kind"] },
    ];
    expect(indexedFieldsFor(specs, "tasks/t1")).toEqual(["status", "address.city"]);
    expect(indexedFieldsFor(specs, "users/u1/notes/n1")).toEqual(["status", "kind"]);
    expect(indexedFieldsFor(specs, "other/o1")).toEqual([]);
  });

  it("rejects invalid indexed field declarations with diagnostics", () => {
    const result = prepareRulesBundle({
      rules: "match /{document=**} { allow read: if true; }",
      indexedFields: [{ match: "tasks/{taskId}", fields: ["ok", "a..b", "meta.$x", "createdAt", "embedding"] }],
      vectorFields: [{ match: "tasks/{taskId}", fields: { embedding: { dimensions: 3 } } }],
    });
    expect(result).toEqual({
      ok: false,
      diagnostics: [
        { message: "indexedFields.0.fields.1: 'a..b' has an empty path segment." },
        { message: "indexedFields.0.fields.2: 'meta.$x' has a segment starting with '$'." },
        { message: "indexedFields.0.fields.3: 'createdAt' is a system field, not document data." },
        { message: "indexedFields.0.fields.4: 'embedding' is declared as a vector field." },
      ],
    });
  });
});

/* ----------------------------- Evaluation ----------------------------- */

describe("rules evaluation", () => {
  it("denies by default and ORs every matching allow across match blocks", () => {
    const rules = rulesFor(`
    match /posts/{postId} { allow read: if resource.data.published == true; }
    match /{document=**} { allow read: if request.auth.uid == 'usr_admin'; }
    match /posts/{postId}/comments/{c} { allow read; }`);
    const draft = doc("posts/p1", { published: false });
    expect(allowed(rules, { method: "get", path: "posts/p1", auth: member("usr_alice"), resource: draft })).toBe(false);
    expect(allowed(rules, { method: "get", path: "posts/p1", auth: member("usr_admin"), resource: draft })).toBe(true);
    expect(
      allowed(rules, { method: "get", path: "posts/p1", auth: member("usr_alice"), resource: doc("posts/p1", { published: true }) }),
    ).toBe(true);
    // Match blocks never cascade to subcollections; the subcollection has its own rule.
    expect(allowed(rules, { method: "get", path: "posts/p1/comments/c1", auth: member("usr_bob"), resource: null })).toBe(true);
    // Unauthenticated and non-org-member callers are always denied, even when a rule is `allow read;`.
    expect(allowed(rules, { method: "get", path: "posts/p1/comments/c1", auth: unauthenticated, resource: null })).toBe(false);
    expect(allowed(rules, { method: "get", path: "posts/p1/comments/c1", auth: nonMember, resource: null })).toBe(false);
    // No rule grants writes.
    expect(
      allowed(rules, { method: "create", path: "posts/p2", auth: member("usr_admin"), resource: null, requestData: {} }),
    ).toBe(false);
  });

  it("binds wildcards in nested matches and recursive wildcards as paths (zero or more segments)", () => {
    const rules = rulesFor(`
    match /users/{userId} {
      allow get: if request.auth.uid == userId;
      match /{sub=**} {
        allow get: if request.auth.uid == userId && sub[0] == 'notes';
      }
    }`);
    const alice = member("usr_alice");
    expect(allowed(rules, { method: "get", path: "users/usr_alice", auth: alice, resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path: "users/usr_bob", auth: alice, resource: null })).toBe(false);
    expect(allowed(rules, { method: "get", path: "users/usr_alice/notes/n1", auth: alice, resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path: "users/usr_alice/notes/n1/tags/t1", auth: alice, resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path: "users/usr_alice/drafts/d1", auth: alice, resource: null })).toBe(false);
  });

  it("matches mid-path recursive wildcards for collection-group rules", () => {
    const rules = rulesFor(`
    match /{path=**}/comments/{commentId} {
      allow read: if path.size() <= 2 && commentId != 'hidden';
    }`);
    const auth = member("usr_alice");
    expect(allowed(rules, { method: "list", path: "comments/c1", auth, resource: null })).toBe(true);
    expect(allowed(rules, { method: "list", path: "posts/p1/comments/c1", auth, resource: null })).toBe(true);
    expect(allowed(rules, { method: "list", path: "posts/p1/comments/hidden", auth, resource: null })).toBe(false);
    expect(allowed(rules, { method: "list", path: "a/1/b/2/comments/c1", auth, resource: null })).toBe(false);
    expect(allowed(rules, { method: "list", path: "posts/p1", auth, resource: null })).toBe(false);

    // A trailing recursive wildcard can also hand the remaining segments to nested blocks.
    const nested = rulesFor(`
    match /{prefix=**} {
      allow get: if prefix.size() == 2 && prefix[0] == 'open';
      match /posts/{postId} {
        allow get: if prefix.size() == 0 || prefix[0] == 'orgs';
      }
    }`);
    expect(allowed(nested, { method: "get", path: "posts/p1", auth, resource: null })).toBe(true);
    expect(allowed(nested, { method: "get", path: "orgs/t1/posts/p1", auth, resource: null })).toBe(true);
    expect(allowed(nested, { method: "get", path: "open/o1", auth, resource: null })).toBe(true);
    expect(allowed(nested, { method: "get", path: "closed/c1/posts/p1", auth, resource: null })).toBe(false);
    expect(compileRules(`match /{a=**}/x/{b=**} { allow read; }`).diagnostics).toEqual([
      { message: "A match path can contain at most one recursive wildcard '{name=**}'", line: 1, column: 7 },
    ]);
  });

  it("matches namespaced collections in match paths and path literals", () => {
    const rules = rulesFor(`match /crm:contacts/{contactId} {
  allow get: if exists(/crm:owners/$(request.auth.uid)) && contactId != 'x';
  allow list: if true ? request.path == /crm:contacts/$(contactId): false;
}`, [doc("crm:owners/usr_alice", {})]);
    const auth = member("usr_alice");
    expect(allowed(rules, { method: "get", path: "crm:contacts/c1", auth, resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path: "crm:contacts/c1", auth: member("usr_bob"), resource: null })).toBe(false);
    expect(allowed(rules, { method: "list", path: "crm:contacts/c1", auth, resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path: "contacts/c1", auth, resource: null })).toBe(false);
    const ast = parseRules("match /flamingo:apis/{apiId} { allow invoke; }");
    expect(ast.matches[0]!.segments[0]).toEqual({ kind: "literal", value: "flamingo:apis" });
  });

  it("expands read/write into get, list, create, update, delete", () => {
    const rules = rulesFor(`match /a/{id} { allow read; } match /b/{id} { allow write; }`);
    const auth = member("usr_alice");
    const methods = ["get", "list", "create", "update", "delete"] as const;
    expect(methods.map((m) => allowed(rules, { method: m, path: "a/1", auth, resource: null, requestData: {} }))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(methods.map((m) => allowed(rules, { method: m, path: "b/1", auth, resource: null, requestData: {} }))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  it("treats errors as denials but absorbs them in || and &&", () => {
    // request.auth.token.flamingo.agent is null for human users, so .id errors.
    expect(check("request.auth.token.flamingo.agent.id == 'x'")).toBe(false);
    expect(check("request.auth.token.flamingo.agent.id == 'x' || true")).toBe(true);
    expect(check("true || request.auth.token.flamingo.agent.id == 'x'")).toBe(true);
    expect(check("!(request.auth.token.flamingo.agent.id == 'x' && false)")).toBe(true);
    expect(check("resource.data.missing == 1", { resource: doc("things/t1", {}) })).toBe(false);
    expect(check("'not a bool'")).toBe(false);
  });

  it("returns a trace of evaluated allow statements with their errors", () => {
    const rules = rulesFor(`match /things/{id} {
      allow get: if request.auth.token.flamingo.agent.id == 'x';
      allow get: if false;
    }`);
    expect(rules.authorize({ method: "get", path: "things/t1", auth: member("usr_alice"), resource: null })).toEqual({
      allowed: false,
      bypass: null,
      evaluations: [
        {
          match: "/things/{id}",
          methods: ["get"],
          line: 2,
          column: 7,
          result: false,
          error: "Cannot read property 'id' of null (line 2, column 54)",
        },
        {
          match: "/things/{id}",
          methods: ["get"],
          line: 3,
          column: 7,
          result: false,
        },
      ],
    });
  });

  it("supports the standard library: strings, lists, maps, sets, numbers, timestamps, durations, paths", () => {
    const resource = doc("things/t1", {
      title: "Hello World",
      tags: ["a", "b"],
      count: 3,
      ratio: 0.5,
      meta: { nested: { deep: true } },
      dueAt: { $ts: "2026-12-25T10:30:00.000Z" },
    });
    const ok = (expr: string) => check(expr, { resource });
    expect(ok("resource.data.title.size() == 11")).toBe(true);
    expect(ok("resource.data.title.lower() == 'hello world' && resource.data.title.upper() == 'HELLO WORLD'")).toBe(true);
    expect(ok("resource.data.title.matches('Hello.*') && !resource.data.title.matches('World')")).toBe(true);
    expect(ok("resource.data.title.split(' ') == ['Hello', 'World']")).toBe(true);
    expect(ok("resource.data.title.replace('o', '0') == 'Hell0 W0rld'")).toBe(true);
    expect(ok("resource.data.title[0] == 'H' && resource.data.title[0:5] == 'Hello'")).toBe(true);
    expect(ok("'a' in resource.data.tags && !('z' in resource.data.tags)")).toBe(true);
    expect(ok("resource.data.tags.hasAll(['a']) && resource.data.tags.hasAny(['z', 'b']) && resource.data.tags.hasOnly(['a', 'b', 'c'])")).toBe(true);
    expect(ok("resource.data.tags.concat(['c']).size() == 3 && resource.data.tags.removeAll(['a']) == ['b']")).toBe(true);
    expect(ok("resource.data.tags.join(',') == 'a,b' && resource.data.tags.toSet() == ['b', 'a'].toSet()")).toBe(true);
    expect(ok("resource.data.tags.toSet().union(['c']).size() == 3 && resource.data.tags.toSet().difference(['a']) == ['b'].toSet()")).toBe(true);
    expect(ok("'nested' in resource.data.meta && resource.data.meta.get(['nested', 'deep'], false) == true")).toBe(true);
    expect(ok("resource.data.get('absent', 'fallback') == 'fallback' && resource.data.meta.keys() == ['nested']")).toBe(true);
    expect(ok("resource.data.count is int && resource.data.ratio is float && resource.data.count is number")).toBe(true);
    expect(ok("resource.data.count == 3.0 && 7 / 2 == 3 && 7.0 / 2 == 3.5 && 7 % 4 == 3")).toBe(true);
    expect(ok("int('42') == 42 && float(1) == 1.0 && string(12) == '12' && math.abs(-3) == 3 && math.floor(2.7) == 2")).toBe(true);
    expect(ok("resource.data.dueAt is timestamp && resource.data.dueAt.year() == 2026 && resource.data.dueAt.month() == 12")).toBe(true);
    expect(ok("resource.data.dueAt.day() == 25 && resource.data.dueAt.hours() == 10 && resource.data.dueAt.minutes() == 30")).toBe(true);
    expect(ok("resource.data.dueAt > timestamp.date(2026, 12, 24) && resource.data.dueAt - duration.value(2, 'd') < timestamp.date(2026, 12, 24)")).toBe(true);
    expect(ok("request.time is timestamp && request.time > timestamp.value(0)")).toBe(true);
    expect(ok("resource.__name__ == /things/$(id) && resource.id == ', '.replace(', ', 't1')")).toBe(true);
    expect(ok("path('/a/b') == /a/b")).toBe(true);
    expect(ok("debug(1) == 1 && [1, 2] + [3] == [1, 2, 3] && 'a' + 'b' == 'ab'")).toBe(true);
    expect(ok("{'a': 1}.size() == 1 && ({'a': 1}).a == 1")).toBe(true);
  });

  it("evaluates user functions with lets, enclosing wildcards, and a call depth limit", () => {
    const rules = rulesFor(`
    function isOwner(uid) {
      let me = request.auth.uid;
      return me == uid;
    }
    function loop(n) { return loop(n); }
    match /users/{userId}/notes/{noteId} {
      function canEdit() { return isOwner(userId) && noteId.size() > 0; }
      allow update: if canEdit();
      allow delete: if loop(1);
    }`);
    const auth = member("usr_alice");
    expect(allowed(rules, { method: "update", path: "users/usr_alice/notes/n1", auth, resource: null, requestData: {} })).toBe(true);
    expect(allowed(rules, { method: "update", path: "users/usr_bob/notes/n1", auth, resource: null, requestData: {} })).toBe(false);
    expect(rules.authorize({ method: "delete", path: "users/usr_alice/notes/n1", auth, resource: null }).evaluations[0]!.error).toBe(
      "Exceeded the maximum function call depth of 20 (line 6, column 35)",
    );
  });

  it("guards writes with request.resource and map diffs (replacing write-protected fields)", () => {
    const rules = rulesFor(`match /tasks/{taskId} {
      allow create: if request.resource.data.keys().hasOnly(['title', 'status'])
                    && request.resource.data.title is string
                    && request.resource.flamingo.owner_id == request.auth.uid;
      allow update: if request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status']);
    }`);
    const auth = member("usr_alice");
    const existing = doc("tasks/t1", { title: "Ship", status: "open", approved: false });
    expect(allowed(rules, { method: "create", path: "tasks/t2", auth, resource: null, requestData: { title: "x", status: "open" } })).toBe(true);
    expect(allowed(rules, { method: "create", path: "tasks/t2", auth, resource: null, requestData: { title: 1 } })).toBe(false);
    expect(allowed(rules, { method: "create", path: "tasks/t2", auth, resource: null, requestData: { title: "x", approved: true } })).toBe(false);
    expect(
      allowed(rules, { method: "update", path: "tasks/t1", auth, resource: existing, requestData: { ...existing.data, status: "done" } }),
    ).toBe(true);
    expect(
      allowed(rules, { method: "update", path: "tasks/t1", auth, resource: existing, requestData: { ...existing.data, approved: true } }),
    ).toBe(false);
  });

  it("reads other documents with get(), exists(), and getAfter()", () => {
    const store = [doc("admins/usr_root", { level: 2 }), doc("rooms/r1", { members: ["usr_alice"] })];
    const rules = rulesFor(
      `match /rooms/{roomId}/messages/{msgId} {
        allow read: if request.auth.uid in get(/rooms/$(roomId)).data.members
                    || exists(/admins/$(request.auth.uid));
        allow create: if getAfter(/rooms/$(roomId)/messages/$(msgId)).data.text.size() < 5;
        allow delete: if get(/admins).data.level > 1;
      }`,
      store,
    );
    const path = "rooms/r1/messages/m1";
    expect(allowed(rules, { method: "get", path, auth: member("usr_alice"), resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path, auth: member("usr_root"), resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path, auth: member("usr_eve"), resource: null })).toBe(false);
    expect(allowed(rules, { method: "create", path, auth: member("usr_eve"), resource: null, requestData: { text: "hi" } })).toBe(true);
    expect(allowed(rules, { method: "create", path, auth: member("usr_eve"), resource: null, requestData: { text: "hello!" } })).toBe(false);
    expect(rules.authorize({ method: "delete", path, auth: member("usr_eve"), resource: null }).evaluations[0]!.error).toBe(
      "'/admins' is not a document path (/collection/docId/...) (line 5, column 29)",
    );
  });

  it("exposes Flamingo identity under request.auth.token.flamingo and metadata under resource.flamingo", () => {
    const rules = rulesFor(`match /sessions/{sessionId}/tasks/{taskId} {
      allow get: if request.auth.token.flamingo.session.id == sessionId
                 && request.auth.uid in request.auth.token.flamingo.session.participants;
      allow update: if resource.flamingo.owner_id == request.auth.uid;
      allow delete: if 'editor' in request.auth.token.flamingo.roles && request.auth.token.email.matches('.*@example[.]com');
      allow list: if request.auth.token.flamingo.principal_type == 'agent' && request.auth.token.flamingo.agent.kind == 'runtime';
    }`);
    const inSession: AuthContext = {
      ...member("usr_alice"),
      session: { id: "ses_1", agentId: "agt_1", participants: ["usr_alice"], status: "active" },
    };
    const path = "sessions/ses_1/tasks/t1";
    expect(allowed(rules, { method: "get", path, auth: inSession, resource: null })).toBe(true);
    expect(allowed(rules, { method: "get", path: "sessions/ses_2/tasks/t1", auth: inSession, resource: null })).toBe(false);
    expect(allowed(rules, { method: "get", path, auth: member("usr_alice"), resource: null })).toBe(false);

    const owned = doc(path, {}, "usr_alice");
    expect(allowed(rules, { method: "update", path, auth: member("usr_alice"), resource: owned, requestData: {} })).toBe(true);
    expect(allowed(rules, { method: "update", path, auth: member("usr_bob"), resource: owned, requestData: {} })).toBe(false);
    expect(allowed(rules, { method: "delete", path, auth: member("usr_bob", ["editor"]), resource: owned })).toBe(true);
    expect(allowed(rules, { method: "delete", path, auth: member("usr_bob"), resource: owned })).toBe(false);

    const agent: AuthContext = {
      ...member("agt_1"),
      principalType: "agent",
      agent: { id: "agt_1", kind: "runtime", scopes: ["data:read"] },
    };
    expect(allowed(rules, { method: "list", path, auth: agent, resource: owned })).toBe(true);

    // A caller-supplied `flamingo` claim cannot spoof server identity.
    const spoof: AuthContext = { ...member("usr_bob"), claims: { flamingo: { roles: ["editor"] } } };
    expect(allowed(rules, { method: "delete", path, auth: spoof, resource: owned })).toBe(false);
  });

  it("lets database owners, admins, and service principals bypass rules", () => {
    const rules = rulesFor(`match /{document=**} { allow read, write: if false; }`);
    const input = { method: "delete" as const, path: "x/1", resource: null };
    expect(rules.authorize({ ...input, auth: { ...member("usr_owner"), siteRoles: ["owner"] } })).toEqual({
      allowed: true,
      bypass: "owner",
      evaluations: [],
    });
    expect(allowed(rules, { ...input, auth: member("usr_admin", ["admin"]) })).toBe(true);
    expect(allowed(rules, { ...input, auth: { ...unauthenticated, principalType: "service", uid: "key_1" } })).toBe(true);
    expect(allowed(rules, { ...input, auth: member("usr_alice") })).toBe(false);
    // Any other role is the database's own, which rules judge like everyone else: there is no
    // 'developer' role.
    expect(allowed(rules, { ...input, auth: { ...member("usr_dev"), siteRoles: ["developer", "editor"] } })).toBe(false);
    // Even stale dbRoles cannot bypass rules if the caller is not an org member.
    expect(allowed(rules, { ...input, auth: { ...nonMember, siteRoles: ["owner"] } })).toBe(false);
  });

  it("throws self-healing RULE_DENIED errors with a rule trace for org members only", () => {
    const rules = rulesFor(`match /things/{id} { allow get: if false; }`);
    const denied = (auth: AuthContext) => {
      try {
        rules.assertAllowed({ method: "get", path: "things/t1", auth, resource: null });
      } catch (err) {
        return err as FlamingoError;
      }
      throw new Error("expected RULE_DENIED");
    };
    const signedIn = denied(member("usr_alice"));
    expect(signedIn.code).toBe("RULE_DENIED");
    expect(signedIn.message).toBe("Operation 'get' on 'things/t1' denied by rules: no 'allow get' condition evaluated to true.");
    expect(signedIn.details).toEqual({
      path: "things/t1",
      method: "get",
      evaluations: [
        { match: "/things/{id}", methods: ["get"], line: 1, column: 22, result: false },
      ],
    });
    expect(denied(unauthenticated).details).toEqual({ path: "things/t1", method: "get" });
    expect(denied(nonMember).details).toEqual({ path: "things/t1", method: "get" });

    expect(() => rules.assertAllowed({ method: "delete", path: "other/o1", auth: member("usr_alice"), resource: null })).toThrow(
      "Operation 'delete' on 'other/o1' denied by rules: no 'allow delete' statement matches 'other/o1'.",
    );
  });

  it("applies query semantics: rules are not filters", () => {
    const rules = rulesFor(`match /notes/{noteId} {
      allow list: if resource.data.owner == request.auth.uid;
    }
    match /public/{id} { allow list: if request.auth != null; }`);
    const alice = member("usr_alice");
    const mine = doc("notes/n1", { owner: "usr_alice" });
    const theirs = doc("notes/n2", { owner: "usr_bob" });
    const constrained = { limit: 25, where: { owner: "usr_alice" } };
    const unconstrained = { limit: 25 };

    expect(() => rules.assertQueryAllowed({ auth: alice, scope: "notes", collectionPath: "notes", documents: [mine], query: constrained })).not.toThrow();
    expect(() => rules.assertQueryAllowed({ auth: alice, scope: "notes", collectionPath: "notes", documents: [], query: constrained })).not.toThrow();
    let err: FlamingoError | null = null;
    try {
      rules.assertQueryAllowed({ auth: alice, scope: "notes", collectionPath: "notes", documents: [mine, theirs], query: constrained });
    } catch (e) {
      err = e as FlamingoError;
    }
    expect(err?.code).toBe("RULE_DENIED");
    // The denial names the collection, never the private document that failed the rule.
    expect(err?.message).toBe("Operation 'list' on 'notes' denied by rules: no 'allow list' condition evaluated to true.");
    expect(err?.details).toEqual({
      path: "notes",
      method: "list",
      evaluations: [
        { match: "/notes/{noteId}", methods: ["list"], line: 2, column: 7, result: false },
      ],
    });
    expect(err?.hint).toBe(
      "Rules are not filters: constrain the query (e.g. with a `where` filter) so every matching document satisfies `allow list`, then retry.",
    );

    // Unconstrained queries fail statically even when 0 documents match (no existence oracle).
    expect(() => rules.assertQueryAllowed({ auth: alice, scope: "notes", collectionPath: "notes", documents: [], query: unconstrained })).toThrow(
      "Operation 'list' on 'notes' denied by rules: no 'allow list' condition evaluated to true.",
    );
    expect(() => rules.assertQueryAllowed({ auth: alice, scope: "notes", collectionPath: "notes", documents: [mine], query: unconstrained })).toThrow(
      "Operation 'list' on 'notes' denied by rules: no 'allow list' condition evaluated to true.",
    );
    expect(() => rules.assertQueryAllowed({ auth: unauthenticated, scope: "public", collectionPath: "public", documents: [], query: unconstrained })).toThrow(
      "Operation 'list' on 'public' denied by rules: a signed-in member of this organization is required.",
    );
    expect(() => rules.assertQueryAllowed({ auth: nonMember, scope: "public", collectionPath: "public", documents: [], query: unconstrained })).toThrow(
      "Operation 'list' on 'public' denied by rules: a signed-in member of this organization is required.",
    );
    expect(() => rules.assertQueryAllowed({ auth: alice, scope: "secret", collectionPath: "secret", documents: [], query: unconstrained })).toThrow(
      "Operation 'list' on 'secret' denied by rules: no 'allow list' statement matches 'secret'.",
    );
  });

  it("proves a list rule about a person from the query's filter on that person", () => {
    const rules = rulesFor(`match /tasks/{taskId} { allow list: if resource.data.assignee['$user'] == request.auth.uid; }`);
    const alice = member("usr_alice");
    const list = (assignee: unknown) => () =>
      rules.assertQueryAllowed({ auth: alice, scope: "tasks", collectionPath: "tasks", documents: [], query: { where: { assignee } } });
    expect(list({ $user: "usr_alice" })).not.toThrow();
    expect(list({ $eq: { $user: "usr_alice", name: "Alice" } })).not.toThrow();
    expect(list({ $user: "usr_bob" })).toThrow("denied by rules");
    expect(list({ $ne: { $user: "usr_bob" } })).toThrow("denied by rules");
    // Of the person, only who they are is known: a rule about their name has no proof.
    const named = rulesFor(`match /tasks/{taskId} { allow list: if !('name' in resource.data.assignee); }`);
    expect(() =>
      named.assertQueryAllowed({ auth: alice, scope: "tasks", collectionPath: "tasks", documents: [], query: { where: { assignee: { $user: "usr_alice" } } } }),
    ).toThrow("denied by rules");
  });

  it("requires static proof for wildcard-dependent rules instead of admitting unconstrained empty queries", () => {
    // Listing by document ID wildcard requires constraining `id` to the caller's uid.
    const own = rulesFor(`match /profiles/{uid} { allow list: if uid == request.auth.uid; }`);
    expect(() =>
      own.assertQueryAllowed({ auth: member("usr_alice"), scope: "profiles", collectionPath: "profiles", documents: [], query: {} }),
    ).toThrow("denied by rules");
    expect(() =>
      own.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: "profiles",
        collectionPath: "profiles",
        documents: [],
        query: { where: { id: "usr_alice" } },
      }),
    ).not.toThrow();
    expect(() =>
      own.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: "profiles",
        collectionPath: "profiles",
        documents: [],
        query: { where: { id: "usr_bob" } },
      }),
    ).toThrow("denied by rules");
    // A part that does not involve the ID still decides on its own.
    const closed = rulesFor(`match /profiles/{uid} { allow list: if uid == request.auth.uid && request.time == null; }`);
    expect(() =>
      closed.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: "profiles",
        collectionPath: "profiles",
        documents: [],
        query: { where: { id: "usr_alice" } },
      }),
    ).toThrow("denied by rules");
  });

  it("requires full wildcard span coverage for collection-group and subtree queries", () => {
    const query = { limit: 25 };
    const none = rulesFor(`match /{document=**} { allow get: if true; }`);
    expect(() =>
      none.assertQueryAllowed({ auth: member("usr_alice"), scope: "threads", collectionPath: null, documents: [], query }),
    ).toThrow("Operation 'list' on 'threads' denied by rules");
    // A single-location rule does NOT cover a whole collection group or subtree (uncovered paths exist).
    const narrow = rulesFor(`match /channels/{c}/threads/{t} { allow list: if request.auth != null; }`);
    const groupQuery = (rules: DatabaseRules, collectionId: string) => () =>
      rules.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: collectionId,
        collectionPath: null,
        span: { kind: "group", collectionId },
        documents: [],
        query,
      });
    expect(groupQuery(narrow, "threads")).toThrow("Operation 'list' on 'threads' denied by rules");
    // Collection-group queries require wildcard coverage across all depths (e.g. `/{path=**}/threads/{t}`).
    const groupWildcard = rulesFor(`match /{path=**}/threads/{t} { allow list: if request.auth != null; }`);
    expect(groupQuery(groupWildcard, "threads")).not.toThrow();
    expect(groupQuery(groupWildcard, "secrets")).toThrow("Operation 'list' on 'secrets' denied by rules");
    // Rules for a single top-level collection do not cover collection groups or deeper subtrees.
    const elsewhere = rulesFor(`match /public/{id} { allow list: if true; }`);
    expect(groupQuery(elsewhere, "secrets")).toThrow("Operation 'list' on 'secrets' denied by rules");
    expect(groupQuery(elsewhere, "public")).toThrow("Operation 'list' on 'public' denied by rules");
    // Subtree queries require recursive wildcard coverage under the queried prefix.
    const subtreeWildcard = rulesFor(`match /channels/{c}/{doc=**} { allow list: if request.auth != null; }`);
    const subtree = (rules: DatabaseRules, prefix: string) => () =>
      rules.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: prefix,
        collectionPath: null,
        span: { kind: "subtree", prefix },
        documents: [],
        query,
      });
    expect(subtree(subtreeWildcard, "channels/c1")).not.toThrow();
    expect(subtree(narrow, "channels/c1")).toThrow("denied by rules");
    expect(subtree(subtreeWildcard, "private")).toThrow("denied by rules");
    expect(subtree(subtreeWildcard, "*")).toThrow("denied by rules");
    // A list rule that can never hold is no grant (it would otherwise reveal whether data exists).
    const denyAll = rulesFor(`match /{document=**} { allow list: if false; allow list: if request.auth.uid == 'nobody'; }`);
    expect(() =>
      denyAll.assertQueryAllowed({ auth: member("usr_alice"), scope: "threads", collectionPath: null, documents: [], query }),
    ).toThrow("Operation 'list' on 'threads' denied by rules");
  });

  it("denies empty queries whose check runs out of work budget", () => {
    // Enough nested recursive wildcards that matching the span's paths exceeds the budget.
    const nested = "match /{a=**} { match /{b=**} { match /{c=**} { match /{d=**} { match /{e=**} { match /{f=**} { allow list: if resource.data.open == true; } } } } } }";
    const rules = rulesFor(nested);
    expect(() =>
      rules.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: "threads",
        collectionPath: null,
        span: { kind: "group", collectionId: "threads" },
        documents: [],
        query: {},
      }),
    ).toThrow("denied by rules");
  });

  it("requires an id constraint when a rule matches only one fixed document", () => {
    const rules = rulesFor(`match /settings/global { allow list: if request.auth != null; }`);
    expect(() =>
      rules.assertQueryAllowed({ auth: member("usr_alice"), scope: "settings", collectionPath: "settings", documents: [], query: {} }),
    ).toThrow("denied by rules");
    expect(() =>
      rules.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: "settings",
        collectionPath: "settings",
        documents: [],
        query: { where: { id: "global" } },
      }),
    ).not.toThrow();
    expect(() =>
      rules.assertQueryAllowed({
        auth: unauthenticated,
        scope: "settings",
        collectionPath: "settings",
        documents: [],
        query: { where: { id: "global" } },
      }),
    ).toThrow("denied by rules");
    expect(() =>
      rules.assertQueryAllowed({
        auth: nonMember,
        scope: "settings",
        collectionPath: "settings",
        documents: [],
        query: { where: { id: "global" } },
      }),
    ).toThrow("denied by rules");
  });

  it("stops evaluating alternative allows once request work is exhausted", () => {
    const rules = rulesFor(`match /tasks/{t} {
      allow get: if resource.data.items.toSet().size() == 0;
      allow get: if true;
    }`);
    const items = Array.from({ length: 2_000 }, (_, i) => [i]);
    const result = rules.authorize({
      method: "get", path: "tasks/t", auth: member("usr_alice"), resource: doc("tasks/t", { items }),
    });
    expect(result.allowed).toBe(false);
    expect(result.evaluations[0]?.error).toContain("work units");
  });

  it("shares regex work across documents while giving each query a fresh budget", () => {
    const rules = rulesFor("match /tasks/{t} { allow list: if resource.data.name.matches('a+'); }");
    const name = "a".repeat(100_000);
    const input = { auth: member("usr_alice"), scope: "tasks", collectionPath: "tasks", query: { where: { name } } };
    const documents = ["a", "b", "c"].map((id) => doc(`tasks/${id}`, { name }));
    expect(() => rules.assertQueryAllowed({ ...input, documents })).toThrow("denied by rules");
    for (const document of documents) {
      expect(() => rules.assertQueryAllowed({ ...input, documents: [document] })).not.toThrow();
    }
  });

  it("shares one get()/exists() budget across a query's documents, reading each document once", () => {
    const projects = Array.from({ length: 11 }, (_, i) => doc(`projects/p${i}`, { open: true }));
    const shared = doc("settings/global", { open: true });
    const rules = rulesFor(
      `match /tasks/{t} {
        allow list: if get(/settings/global).data.open && get(/projects/$(resource.data.project)).data.open;
      }`,
      [...projects, shared],
    );
    const tasks = (n: number) => Array.from({ length: n }, (_, i) => doc(`tasks/t${i}`, { project: `p${i}` }));
    const run = (documents: RulesDocument[]) => () =>
      rules.assertQueryAllowed({
        auth: member("usr_alice"),
        scope: "tasks",
        collectionPath: "tasks",
        documents,
        query: { where: { project: { $in: documents.map((d) => d.data.project as string) } } },
      });
    // settings/global (read once) + 9 projects = 10 distinct documents (cached across probe + doc checks).
    expect(run(tasks(9))).not.toThrow();
    expect(run(tasks(10))).toThrow("denied by rules");
  });

  it("treats NaN as unordered instead of equal", () => {
    expect(check("(0.0 / 0.0) <= 1.0")).toBe(false);
    expect(check("(0.0 / 0.0) >= 1.0")).toBe(false);
    expect(check("!((0.0 / 0.0) <= 1.0)")).toBe(false);
  });

  it("bounds the ways nested recursive wildcards can match a path", () => {
    const rules = rulesFor(`match /{a=**} { match /{b=**} { match /{c=**} { match /{d=**} { allow get: if true; } } } }`);
    const deep = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? `c${i}` : `d${i}`)).join("/");
    const result = rules.authorize({ method: "get", path: deep, auth: member("usr_alice"), resource: null });
    expect(result.allowed).toBe(false);
    expect(result.evaluations[0]?.error).toContain("ways to match the path");
  });

  it("exposes request.query on list requests", () => {
    expect(check("request.query.limit <= 10", { method: "list", query: { limit: 10 } })).toBe(true);
    expect(check("request.query.limit <= 10", { method: "list", query: { limit: 50 } })).toBe(false);
  });
});

/* ----------------------------- Default rules & audit ----------------------------- */

describe("default rules", () => {
  const bundle = defaultRulesBundle();
  const rules = new DatabaseRules(bundle.compiled, { get: () => null });

  const WRITES = ["create", "update", "delete"] as const;
  const editor: AuthContext = { ...member("usr_ed"), siteRoles: ["editor"] };
  const viewer: AuthContext = { ...member("usr_view"), siteRoles: ["viewer"] };
  const alice = member("usr_alice");
  const may = (site: DatabaseRules, method: AuthorizeInput["method"], path: string, auth: AuthContext) =>
    allowed(site, { method, path, auth, resource: null, requestData: {} });

  it("lets every organization member read everything, and the site's editors write it", () => {
    for (const path of ["tasks/t1", "users/u1/notes/n1", "crm:contacts/c1"]) {
      for (const auth of [alice, viewer, editor]) {
        expect(may(rules, "get", path, auth)).toBe(true);
        expect(may(rules, "list", path, auth)).toBe(true);
      }
      for (const method of WRITES) {
        expect(may(rules, method, path, editor)).toBe(true);
        expect(may(rules, method, path, viewer)).toBe(false);
        expect(may(rules, method, path, alice)).toBe(false);
      }
    }
  });

  /** A site's rules, with the defaults where they say nothing. */
  const siteRules = (source: string) => {
    const prepared = prepareRulesBundle({ rules: source });
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.diagnostics));
    return new DatabaseRules(prepared.bundle.compiled, { get: () => null });
  };

  it("holds wherever a site's own rules say nothing", () => {
    const site = siteRules(`
      match /tasks/{id} { allow create: if true; }
      match /salaries/{id} { allow read: if 'hr' in request.auth.token.flamingo.roles; }`);
    expect(may(site, "get", "notes/n1", alice)).toBe(true);
    expect(may(site, "create", "notes/n1", editor)).toBe(true);
    expect(may(site, "create", "notes/n1", alice)).toBe(false);
    // Rules about writing leave reading as it is, and the other way round.
    expect(may(site, "get", "tasks/t1", alice)).toBe(true);
    expect(may(site, "create", "salaries/s1", editor)).toBe(true);
    expect(siteRules("// Nothing yet").authorize({ method: "get", path: "a/1", auth: alice, resource: null }).allowed).toBe(true);
  });

  it("gives way to a rule: what that leaves out is refused", () => {
    const site = siteRules(`
      match /salaries/{id} { allow read: if 'hr' in request.auth.token.flamingo.roles; }
      match /tasks/{id} { allow create: if true; }
      match /codes/{id} { allow get: if true; }`);
    expect(may(site, "get", "salaries/s1", alice)).toBe(false);
    expect(may(site, "get", "salaries/s1", member("usr_hr", ["hr"]))).toBe(true);
    expect(may(site, "create", "tasks/t1", alice)).toBe(true);
    expect(may(site, "delete", "tasks/t1", editor)).toBe(false);
    expect(may(site, "get", "codes/c1", alice)).toBe(true);
    expect(may(site, "list", "codes/c1", alice)).toBe(false);
  });

  it("gives way below a document with a rule too, so that nothing private is open underneath", () => {
    const site = siteRules(`
      match /users/{uid} { allow read, write: if uid == request.auth.uid; }
      match /{path=**}/drafts/{id} { allow read: if false; }
      match /open/{id} { match /inner/{x} { allow read: if false; } }`);
    expect(may(site, "get", "users/usr_alice", alice)).toBe(true);
    expect(may(site, "get", "users/usr_bob/notes/n1", alice)).toBe(false);
    expect(may(site, "create", "users/usr_bob/notes/n1/tags/t1", editor)).toBe(false);
    expect(may(site, "get", "posts/p1/drafts/d1/comments/c1", alice)).toBe(false);
    expect(may(site, "get", "posts/p1/comments/c1", alice)).toBe(true);
    // A rule closes nothing above it or beside it.
    expect(may(site, "get", "open/o1", alice)).toBe(true);
    expect(may(site, "get", "open/o1/other/x1", alice)).toBe(true);
    expect(may(site, "get", "open/o1/inner/x1", alice)).toBe(false);
  });

  const INVOCABLE = ["flamingo:apis/gh", "flamingo:bindings/BOARD"];

  it("lets everyone who can open the site use its outside APIs and bindings", () => {
    for (const site of [rules, siteRules(""), siteRules("match /{document=**} { allow read, write: if false; }")]) {
      for (const path of INVOCABLE) for (const auth of [alice, viewer, editor]) expect(may(site, "invoke", path, auth)).toBe(true);
    }
  });

  it("gives way to a rule about one API or binding, or about them all", () => {
    const one = siteRules("match /flamingo:apis/gh { allow invoke: if 'dev' in request.auth.token.flamingo.roles; }");
    expect(may(one, "invoke", "flamingo:apis/gh", alice)).toBe(false);
    expect(may(one, "invoke", "flamingo:apis/gh", member("usr_dev", ["dev"]))).toBe(true);
    for (const path of ["flamingo:apis/weather", "flamingo:bindings/BOARD"]) expect(may(one, "invoke", path, alice)).toBe(true);
    const all = siteRules("match /{document=**} { allow invoke: if false; }");
    for (const path of INVOCABLE) expect(may(all, "invoke", path, editor)).toBe(false);
    expect(may(all, "get", "tasks/t1", alice)).toBe(true);
  });

  it("opens nothing to anyone who cannot open the site, whatever the rules say", () => {
    for (const site of [siteRules(""), siteRules("match /{document=**} { allow read, write, invoke: if true; }")]) {
      for (const auth of [unauthenticated, nonMember]) {
        for (const method of ["get", "list", ...WRITES] as const) expect(may(site, method, "tasks/t1", auth)).toBe(false);
        for (const path of INVOCABLE) expect(may(site, "invoke", path, auth)).toBe(false);
      }
    }
  });

  it("lets everyone write what a rule opens with `if true`", () => {
    const site = siteRules("match /tasks/{id} { allow write: if true; }");
    for (const method of WRITES) expect(may(site, method, "tasks/t1", alice)).toBe(true);
    expect(may(site, "create", "notes/n1", alice)).toBe(false);
  });

  it("says that a default decided, not a line of the site's rules", () => {
    const site = siteRules("match /tasks/{id} { allow create: if true; }");
    const input = { method: "create" as const, path: "notes/n1", auth: alice, resource: null, requestData: {} };
    expect(site.authorize(input).evaluations).toEqual([{ match: "/{document=**}", methods: ["write"], result: false, default: true }]);
    expect(() => site.assertAllowed(input)).toThrow(
      "Operation 'create' on 'notes/n1' denied by rules: no rule is about it, and then only the site's editors and owners may write.",
    );
  });

  describe("in queries, where whatever a rule closes must close what could find it", () => {
    const site = siteRules(`
      match /users/{uid} { allow read: if uid == request.auth.uid; }
      match /settings/billing { allow read: if false; }
      match /{path=**}/secrets/{id} { allow read: if false; }
      match /secrets/{id} { allow read: if true; }
      match /channels/{c}/threads/{t} { allow create: if true; }`);
    type Query = Omit<Parameters<DatabaseRules["assertQueryAllowed"]>[0], "auth" | "documents" | "query">;
    const collection = (path: string): Query => ({ scope: path, collectionPath: path });
    const group = (collectionId: string): Query => ({ scope: collectionId, collectionPath: null, span: { kind: "group", collectionId } });
    const subtree = (prefix: string): Query => ({ scope: prefix, collectionPath: null, span: { kind: "subtree", prefix } });

    it.each([
      ["a collection without a rule", collection("notes")],
      ["a collection with a rule about writing only", collection("channels/c1/threads")],
      ["a collection with an open rule", collection("secrets")],
    ])("allows %s", (_what, query) => {
      expect(() => site.assertQueryAllowed({ ...query, auth: alice, documents: [], query: {} })).not.toThrow();
    });

    it.each([
      ["a closed collection", collection("users")],
      ["a collection below a closed document", collection("users/usr_bob/notes")],
      ["a collection with one closed document", collection("settings")],
      ["a group that may be below a closed document", group("notes")],
      ["a group with a closed part, though its top level is open", group("secrets")],
      ["everything", subtree("*")],
      ["a subtree that a closed group may be in", subtree("channels/c1")],
      ["a subtree below a closed document", subtree("users/usr_bob")],
    ])("refuses %s, before reading anything", (_what, query) => {
      expect(() => site.assertQueryAllowed({ ...query, auth: alice, documents: [], query: {} })).toThrow("denied by rules");
    });

    it("allows groups and subtrees that no rule closes a part of", () => {
      const board = siteRules("match /channels/{c}/threads/{t} { allow create: if true; }\nmatch /keys/{id} { allow read: if false; }");
      for (const query of [subtree("channels/c1"), subtree("channels")]) {
        expect(() => board.assertQueryAllowed({ ...query, auth: alice, documents: [], query: {} })).not.toThrow();
      }
      // Threads could be below a key.
      expect(() => board.assertQueryAllowed({ ...group("threads"), auth: alice, documents: [], query: {} })).toThrow("denied by rules");
      const open = siteRules("match /channels/{c}/threads/{t} { allow create: if true; }");
      expect(() => open.assertQueryAllowed({ ...group("threads"), auth: alice, documents: [], query: {} })).not.toThrow();
    });

    it("allows a query for the ID of an open document beside a closed one", () => {
      const byId = (id: string) => () =>
        site.assertQueryAllowed({ ...collection("settings"), auth: alice, documents: [], query: { where: { id } } });
      expect(byId("theme")).not.toThrow();
      expect(byId("billing")).toThrow("denied by rules");
    });
  });

  it("does not hold for rules from before there were defaults", () => {
    const prepared = prepareRulesBundle({ rules: "match /tasks/{id} { allow read; }", defaults: false });
    if (!prepared.ok) throw new Error("Did not compile.");
    const site = new DatabaseRules(prepared.bundle.compiled, { get: () => null });
    expect(may(site, "get", "tasks/t1", alice)).toBe(true);
    expect(may(site, "get", "claims/c1", alice)).toBe(false);
    expect(may(site, "create", "claims/c1", editor)).toBe(false);
  });

  it("leaves APIs and bindings to the owners in rules from before the default for them", () => {
    const prepared = prepareRulesBundle({ rules: "", invokeDefault: false });
    if (!prepared.ok) throw new Error("Did not compile.");
    const site = new DatabaseRules(prepared.bundle.compiled, { get: () => null });
    for (const path of INVOCABLE) {
      expect(may(site, "invoke", path, editor)).toBe(false);
      expect(may(site, "invoke", path, { ...alice, siteRoles: ["owner"] })).toBe(true);
    }
    expect(may(site, "get", "tasks/t1", alice)).toBe(true);
    expect(may(site, "create", "tasks/t1", editor)).toBe(true);
  });

  it("tells rules whether the caller acts as the owner via is_owner", () => {
    // Built-in comments rules judge even owners (no bypass), so the claim itself decides here.
    const compiled = compileRules(`
      match /notes/{id} {
        allow create: if request.auth.token.flamingo.is_owner == true;
      }
    `);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    const strict = new DatabaseRules(compiled.rules, { get: () => null }, { bypassOwners: false });
    const owner: AuthContext = { ...member("usr_owner"), siteRoles: ["owner"] };
    const editor: AuthContext = { ...member("usr_ed"), siteRoles: ["editor"] };
    const input = { method: "create" as const, path: "notes/n1", resource: null, requestData: {} };
    expect(strict.authorize({ ...input, auth: owner }).allowed).toBe(true);
    expect(strict.authorize({ ...input, auth: editor }).allowed).toBe(false);
  });

  it("lets the database owner write everything by bypassing rules", () => {
    const owner: AuthContext = { ...member("usr_owner"), siteRoles: ["owner"] };
    expect(rules.authorize({ method: "create", path: "tasks/t1", auth: owner, resource: null, requestData: {} })).toEqual({
      allowed: true,
      bypass: "owner",
      evaluations: [],
    });
  });

  it("enforces Security Rules under roleSimulation for owners and service principals", () => {
    const customRules = rulesFor(`
      match /tasks/{id} {
        allow read: if "viewer" in request.auth.token.flamingo.roles || "editor" in request.auth.token.flamingo.roles;
        allow create: if "editor" in request.auth.token.flamingo.roles && request.auth.token.flamingo.is_owner == false;
        allow delete: if resource.data.ownerId == request.auth.uid;
      }
    `);

    // Owner simulating ["viewer"]: loses the owner bypass, can read, cannot create
    const ownerAsViewer: AuthContext = {
      ...member("usr_owner", ["admin"]),
      siteRoles: ["owner"],
      roleSimulation: { roles: ["viewer"], authorizedByUid: "usr_owner" },
    };
    expect(customRules.authorize({ method: "get", path: "tasks/t1", auth: ownerAsViewer, resource: null })).toMatchObject({
      allowed: true,
      bypass: null,
    });
    expect(
      customRules.authorize({ method: "create", path: "tasks/t1", auth: ownerAsViewer, resource: null, requestData: {} }),
    ).toMatchObject({ allowed: false, bypass: null });

    // Owner simulating ["editor"] with a different simulated UID: can create, cannot delete owner's record
    const ownerAsAliceEditor: AuthContext = {
      ...member("usr_alice", []),
      uid: "usr_alice",
      siteRoles: ["editor"],
      roleSimulation: { roles: ["editor"], uid: "usr_alice", displayName: "Alice", authorizedByUid: "usr_owner" },
    };
    expect(
      customRules.authorize({ method: "create", path: "tasks/t1", auth: ownerAsAliceEditor, resource: null, requestData: {} }),
    ).toMatchObject({ allowed: true, bypass: null });
    expect(
      customRules.authorize({
        method: "delete",
        path: "tasks/t1",
        auth: ownerAsAliceEditor,
        resource: { id: "t1", path: "tasks/t1", data: { ownerId: "usr_owner" }, ownerId: "usr_owner", sessionId: null },
      }),
    ).toMatchObject({ allowed: false, bypass: null });
    expect(
      customRules.authorize({
        method: "delete",
        path: "tasks/t2",
        auth: ownerAsAliceEditor,
        resource: { id: "t2", path: "tasks/t2", data: { ownerId: "usr_alice" }, ownerId: "usr_alice", sessionId: null },
      }),
    ).toMatchObject({ allowed: true, bypass: null });

    // Even a service principal simulating ["viewer"] does not bypass rules
    const serviceAsViewer: AuthContext = {
      ...member("svc_1"),
      principalType: "service",
      roleSimulation: { roles: ["viewer"], authorizedByUid: "svc_1" },
    };
    expect(
      customRules.authorize({ method: "create", path: "tasks/t1", auth: serviceAsViewer, resource: null, requestData: {} }),
    ).toMatchObject({ allowed: false, bypass: null });
  });

  it("denies unauthenticated callers and signed-in non-members even under permissive rules", () => {
    const permissive = rulesFor(`match /{document=**} { allow read, write, invoke: if true; }`);
    for (const auth of [unauthenticated, nonMember]) {
      expect(allowed(rules, { method: "get", path: "tasks/t1", auth, resource: null })).toBe(false);
      expect(allowed(rules, { method: "get", path: "flamingo:pages/p1", auth, resource: null })).toBe(false);
      expect(allowed(permissive, { method: "get", path: "tasks/t1", auth, resource: null })).toBe(false);
      expect(allowed(permissive, { method: "create", path: "tasks/t1", auth, resource: null, requestData: {} })).toBe(false);
      expect(allowed(permissive, { method: "get", path: "flamingo:pages/p1", auth, resource: null })).toBe(false);
      expect(allowed(permissive, { method: "invoke", path: "flamingo:apis/gh", auth, resource: null })).toBe(false);
    }
  });

  it("passes the security audit", () => {
    expect(runSecurityAudit(DEFAULT_RULES_SOURCE)).toEqual({
      version: "3.0.0",
      state: "pass",
      checks: [{ id: "audit.clean", title: "Rules compile and pass baseline security checks", state: "pass" }],
    });
  });
});

describe("security audit", () => {
  const wrap = (body: string) => `${body}`;

  it("has nothing against `if true`, which is everyone who can open the site", () => {
    const report = runSecurityAudit(
      wrap(`match /posts/{id} { allow read; allow write: if true; }
    match /drafts/{id} { allow create: if true; }
    match /users/{uid}/{document=**} { allow write: if true; }
    match /{document=**} { allow read, invoke: if true; }`),
    );
    expect(report.checks.map((c) => [c.id, c.state])).toEqual([["audit.clean", "pass"]]);
  });

  it("warns of writes opened for every collection there is and will be", () => {
    const report = runSecurityAudit(wrap(`match /posts/{id} { allow read; }\nmatch /{document=**} { allow read, create: if true; }`));
    expect(report.state).toBe("warn");
    expect(report.checks.map((c) => [c.id, c.line])).toEqual([["rules.open_write./{document=**}.2", 2]]);
  });

  it("names the APIs and bindings that rules from before the default for them open once they change", () => {
    const invocable = ["flamingo:apis/gh", "flamingo:apis/weather", "flamingo:bindings/BOARD"];
    const rules = "match /flamingo:apis/gh { allow invoke: if false; }";
    const targets = (invokeDefault: boolean) => runSecurityAudit(rules, { invokeDefault, invocable }).checks.map((c) => [c.state, c.target]);
    expect(targets(false)).toEqual([["warn", "flamingo:apis/weather"], ["warn", "flamingo:bindings/BOARD"]]);
    expect(targets(true)).toEqual([["pass", undefined]]);
  });

  it("warns that rules from before the defaults open what they leave out once they change", () => {
    const before = (rules: string) => runSecurityAudit(rules, { defaults: false }).checks.map((c) => [c.id, c.state]);
    expect(before("match /tasks/{id} { allow read; }")).toEqual([["rules.before_defaults", "warn"]]);
    expect(before("")).toEqual([["rules.before_defaults", "warn"], ["rules.deny_all", "warn"]]);
    // A rule for everything decides about everything, before and after.
    expect(before("match /{document=**} { allow read; }")).toEqual([["audit.clean", "pass"]]);
  });

  it("has nothing against rules that say nothing, and fails on compile errors", () => {
    expect(runSecurityAudit(wrap("")).checks.map((c) => [c.id, c.state])).toEqual([["audit.clean", "pass"]]);
    expect(runSecurityAudit("nope").checks).toEqual([
      {
        id: "rules.compile.1.1",
        title: "Rules compile",
        state: "fail",
        line: 1,
        warning: "Expected 'match' or 'function' but found 'nope'",
        solution: "Fix the rules source and validate it with rules_inspect({ action: 'plan' }).",
      },
    ]);
  });
});

describe("failing condition trace (#16590)", () => {
  it("#16590: trace mode reports which function or sub-condition made an allow line false", () => {
    const rules = rulesFor(`
      function isOrgMember() {
        return request.auth != null && request.auth.token.flamingo.org_member == true;
      }
      function isAgent() {
        return request.auth.token.flamingo.actor_agent != null;
      }
      function canConclude() {
        return !isAgent() && request.resource.data.status == 'closed';
      }
      match /issues/{issueId} {
        allow update: if isOrgMember() && canConclude();
      }
    `);

    const codingAgentAuth: AuthContext = {
      ...member("usr_alice"),
      actorAgent: { id: "mcp_robin", name: "Robin", handle: "robin", kind: "coding" },
    };
    const res = rules.authorize({
      method: "update",
      path: "issues/i1",
      auth: codingAgentAuth,
      resource: doc("issues/i1", { status: "open" }),
      requestData: { status: "closed" },
      trace: true,
    });
    expect(res.allowed).toBe(false);
    expect(res.evaluations).toHaveLength(1);
    const ev = res.evaluations[0]!;
    expect(ev.condition).toBe("isOrgMember() && canConclude()");
    expect(ev.checks).toEqual([
      { expr: "isOrgMember()", result: true, fn: "isOrgMember" },
      {
        expr: "canConclude()",
        result: false,
        fn: "canConclude",
        details: [
          {
            expr: "!isAgent()",
            result: false,
            fn: "isAgent",
            details: [{ expr: "isAgent()", result: true, fn: "isAgent" }],
          },
        ],
      },
    ]);
  });
});

describe("organization team claims", () => {
  const auth: AuthContext = {
    ...member("usr_ada"),
    teams: [
      { id: "tm_1", slug: "engineering", role: "lead" },
      { id: "tm_2", slug: "design", role: "member" },
    ],
    isGuest: true,
    siteRoles: ["viewer"],
    claims: { flamingo: { teams: ["finance"], team_leads: ["design"], is_guest: false } },
  };

  it("uses the same server-controlled team and guest claims for rules and code", () => {
    const claims = "request.auth.token.flamingo";
    expect(check(`${claims}.teams.hasAny(['design']) && ${claims}.is_guest`, { auth })).toBe(true);
    expect(check(`'engineering' in ${claims}.team_leads`, { auth })).toBe(true);
    expect(check(`'finance' in ${claims}.teams || 'design' in ${claims}.team_leads`, { auth })).toBe(false);
    expect(codeCallerOf(auth)).toMatchObject({
      teams: ["engineering", "design"], team_leads: ["engineering"], is_guest: true,
    });
    expect(check(`${claims}.teams.size() == 0 && ${claims}.team_leads.size() == 0 && !${claims}.is_guest`)).toBe(true);
  });

  it("accepts a team-restricted write in the rules audit", () => {
    const rules = "match /notes/{id} { allow write: if request.auth.token.flamingo.teams.hasAny(['engineering']); }";
    expect(runSecurityAudit(rules).state).toBe("pass");
  });
});

describe("built-in flamingo:comments rules", () => {
  const commentsRules = new DatabaseRules(compiledCommentsRules(), { get: () => null }, { bypassOwners: false });
  const shellAlice: AuthContext = { ...member("usr_alice"), surface: "comments" };
  const shellBob: AuthContext = { ...member("usr_bob"), surface: "comments" };
  const shellOwner: AuthContext = { ...member("usr_owner"), siteRoles: ["owner"], surface: "comments" };
  const pageAlice: AuthContext = { ...member("usr_alice"), surface: null };
  const namedAgent: AuthContext = {
    ...member("usr_alice"),
    agent: { id: "agt_codex", name: "Codex", kind: "coding", scopes: [] },
  };
  const unnamedAgent: AuthContext = {
    ...member("usr_alice"),
    agent: { id: "agt_cli", name: "flamingo-cli", kind: "coding", scopes: [] },
  };
  const threadDoc = (authorId = "usr_alice", isOwner = false): RulesDocument =>
    doc(
      "flamingo:comments/thr_1",
      {
        author: { id: authorId, isOwner },
        body: "Hello",
        route: "/",
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
      },
      authorId,
    );

  it("allows org members to read, blocks page scripts from writing, and permits shell comments & named agents", () => {
    const humanPayload = { author: { id: "usr_alice", isOwner: false }, body: "Hi", route: "/", status: "open" };
    const agentPayload = {
      author: { id: "usr_alice", isOwner: false, agentName: "Codex" },
      body: "Hi from agent",
      route: "/",
      status: "open",
    };
    expect(allowed(commentsRules, { method: "list", path: "flamingo:comments/thr_1", auth: pageAlice, resource: null })).toBe(true);
    expect(allowed(commentsRules, { method: "create", path: "flamingo:comments/thr_1", auth: pageAlice, resource: null, requestData: humanPayload })).toBe(false);
    expect(allowed(commentsRules, { method: "create", path: "flamingo:comments/thr_1", auth: unnamedAgent, resource: null, requestData: humanPayload })).toBe(false);
    expect(allowed(commentsRules, { method: "create", path: "flamingo:comments/thr_1", auth: shellAlice, resource: null, requestData: humanPayload })).toBe(true);
    expect(allowed(commentsRules, { method: "create", path: "flamingo:comments/thr_1", auth: namedAgent, resource: null, requestData: agentPayload })).toBe(true);
    // Forging another author.id or isOwner fails even from shell comments
    expect(allowed(commentsRules, { method: "create", path: "flamingo:comments/thr_1", auth: shellBob, resource: null, requestData: humanPayload })).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_1",
        auth: shellAlice,
        resource: null,
        requestData: { ...humanPayload, author: { id: "usr_alice", isOwner: true } },
      }),
    ).toBe(false);
  });

  it("enforces author/owner edits, resolve/reopen, replies, route validation, and per-user reactions", () => {
    const existing = threadDoc("usr_alice");
    const existingReply = doc(
      "flamingo:comments/thr_1/replies/rep_1",
      { author: { id: "usr_alice", isOwner: false }, body: "Original reply" },
      "usr_alice",
    );
    const consoleOwner: AuthContext = { ...member("usr_owner"), siteRoles: ["owner"], surface: null };
    const longNamedAgent: AuthContext = {
      ...member("usr_alice"),
      agent: { id: "agt_long", name: "A".repeat(120), kind: "coding", scopes: [] },
    };

    // Bob cannot edit Alice's body, but CAN resolve the thread with his own resolvedBy stamp
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1",
        auth: shellBob,
        resource: existing,
        requestData: { ...existing.data, body: "Tampered" },
      }),
    ).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1",
        auth: shellBob,
        resource: existing,
        requestData: {
          ...existing.data,
          status: "resolved",
          resolvedBy: { id: "usr_bob", isOwner: false },
          resolvedAt: "2026-01-02T00:00:00.000Z",
        },
      }),
    ).toBe(true);
    // Forging another user's resolvedBy.id is rejected
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1",
        auth: shellBob,
        resource: existing,
        requestData: {
          ...existing.data,
          status: "resolved",
          resolvedBy: { id: "usr_alice", isOwner: false },
          resolvedAt: "2026-01-02T00:00:00.000Z",
        },
      }),
    ).toBe(false);

    // M1: Owner CANNOT rewrite another user's comment body (thread or reply)
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1",
        auth: shellOwner,
        resource: existing,
        requestData: { ...existing.data, body: "Owner rewrote Alice's text" },
      }),
    ).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1/replies/rep_1",
        auth: shellOwner,
        resource: existingReply,
        requestData: { ...existingReply.data, body: "Owner rewrote Alice's reply" },
      }),
    ).toBe(false);

    // Original author CAN edit their own thread even after someone else resolved it
    const resolvedByBob = doc(
      "flamingo:comments/thr_1",
      { ...existing.data, status: "resolved", resolvedBy: { id: "usr_bob", isOwner: false }, resolvedAt: "2026-01-02T00:00:00.000Z" },
      "usr_alice",
    );
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1",
        auth: shellAlice,
        resource: resolvedByBob,
        requestData: { ...resolvedByBob.data, body: "Clarified typo" },
      }),
    ).toBe(true);

    // M3: Owner CAN delete and resolve/reopen directly from Console (surface: null)
    expect(
      allowed(commentsRules, {
        method: "delete",
        path: "flamingo:comments/thr_1",
        auth: consoleOwner,
        resource: existing,
      }),
    ).toBe(true);
    expect(
      allowed(commentsRules, {
        method: "delete",
        path: "flamingo:comments/thr_1/replies/rep_1",
        auth: consoleOwner,
        resource: existingReply,
      }),
    ).toBe(true);
    expect(
      allowed(commentsRules, {
        method: "update",
        path: "flamingo:comments/thr_1",
        auth: consoleOwner,
        resource: existing,
        requestData: {
          ...existing.data,
          status: "resolved",
          resolvedBy: { id: "usr_owner", isOwner: true },
          resolvedAt: "2026-01-02T00:00:00.000Z",
        },
      }),
    ).toBe(true);

    // L3: Human cannot spoof agentName; named agent with truncated name succeeds
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_fake_agent",
        auth: shellAlice,
        resource: null,
        requestData: { author: { id: "usr_alice", isOwner: false, agentName: "Deploy Bot" }, body: "Hi", route: "/" },
      }),
    ).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_long_agent",
        auth: longNamedAgent,
        resource: null,
        requestData: { author: { id: "usr_alice", isOwner: false, agentName: "A".repeat(80) }, body: "Hi", route: "/" },
      }),
    ).toBe(true);

    // L1: Traversal and unsafe routes are rejected on thread create & update
    for (const badRoute of ["/../../api/secret", "//evil.com/path", "no-slash", "/page?q=1", "/page#hash", "/a\\b"]) {
      expect(
        allowed(commentsRules, {
          method: "create",
          path: "flamingo:comments/thr_bad_route",
          auth: shellAlice,
          resource: null,
          requestData: { author: { id: "usr_alice", isOwner: false }, body: "Hi", route: badRoute },
        }),
      ).toBe(false);
      expect(
        allowed(commentsRules, {
          method: "update",
          path: "flamingo:comments/thr_1",
          auth: shellAlice,
          resource: existing,
          requestData: { ...existing.data, route: badRoute },
        }),
      ).toBe(false);
    }

    // L6: Per-user reactions only for own uid, with strict { emojis: list(<=20) } schema
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_1/reactions/usr_bob",
        auth: shellBob,
        resource: null,
        requestData: { emojis: ["👍"] },
      }),
    ).toBe(true);
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_1/reactions/usr_alice",
        auth: shellBob,
        resource: null,
        requestData: { emojis: ["👍"] },
      }),
    ).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_1/reactions/usr_bob",
        auth: shellBob,
        resource: null,
        requestData: { emojis: ["👍"], extra: "nope" },
      }),
    ).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_1/reactions/usr_bob",
        auth: shellBob,
        resource: null,
        requestData: { emojis: Array.from({ length: 21 }, (_, i) => `e${i}`) },
      }),
    ).toBe(false);
    expect(
      allowed(commentsRules, {
        method: "create",
        path: "flamingo:comments/thr_1/replies/rep_1/reactions/usr_bob",
        auth: shellBob,
        resource: null,
        requestData: { emojis: "not-a-list" },
      }),
    ).toBe(false);
  });
});

describe("query static proving (zero hidden-document oracle)", () => {
  it("produces identical RULE_DENIED for Mallory regardless of whether Bob's document matches or is absent", () => {
    const rules = rulesFor(`match /salaries/{id} {
      allow get, list: if resource.data.owner == request.auth.uid;
    }`);
    const bob = member("usr_bob");
    const mallory = member("usr_mallory");
    const bobDoc = doc("salaries/s_bob", { owner: "usr_bob", amount: 182000 });

    const captureCode = (auth: AuthContext, where: Record<string, unknown> | undefined, documents: RulesDocument[]) => {
      try {
        rules.assertQueryAllowed({
          auth,
          scope: "salaries",
          collectionPath: "salaries",
          documents,
          query: { limit: 25, ...(where ? { where } : {}) },
        });
        return "ALLOWED";
      } catch (err) {
        return (err as FlamingoError).code;
      }
    };

    // Every unauthorized query by Mallory must yield RULE_DENIED identically for [bobDoc] AND [].
    const malloryQueries: Array<Record<string, unknown> | undefined> = [
      undefined,
      { owner: "usr_bob", amount: { $gt: 150000 } },
      { owner: "usr_bob", amount: { $gt: 200000 } },
      { amount: { $gt: 150000 } },
      { amount: { $gt: 200000 } },
      { owner: { $eq: "usr_bob" }, amount: { $gt: 200000 } },
      { owner: { $in: ["usr_mallory", "usr_bob"] } },
      { owner: { $in: [] } },
      { owner: { $startsWith: "usr_" } },
      { owner: { $ne: "usr_alice" } },
      { $or: [{ owner: "usr_mallory" }, { amount: { $gt: 200000 } }] },
    ];
    for (const where of malloryQueries) {
      expect(captureCode(mallory, where, [bobDoc])).toBe("RULE_DENIED");
      expect(captureCode(mallory, where, [])).toBe("RULE_DENIED");
    }

    // Bob's properly constrained queries succeed whether matching docs exist or not.
    expect(captureCode(bob, { owner: "usr_bob", amount: { $gt: 150000 } }, [bobDoc])).toBe("ALLOWED");
    expect(captureCode(bob, { owner: "usr_bob", amount: { $gt: 200000 } }, [])).toBe("ALLOWED");
    expect(captureCode(bob, { owner: { $eq: "usr_bob" }, amount: { $gt: 200000 } }, [])).toBe("ALLOWED");
    expect(captureCode(bob, { owner: { $in: ["usr_bob"] } }, [])).toBe("ALLOWED");
    expect(captureCode(bob, { $and: [{ owner: "usr_bob" }, { amount: { $gt: 200000 } }] }, [])).toBe("ALLOWED");
  });

  it("supports $eq, $in, dotted nested fields, $ts timestamps, system fields, and 3-valued || with request.query", () => {
    const bob = member("usr_bob");
    const mallory = member("usr_mallory");

    // Dotted nested field paths
    const nested = rulesFor(`match /records/{id} {
      allow list: if resource.data.meta.owner == request.auth.uid;
    }`);
    expect(() =>
      nested.assertQueryAllowed({
        auth: bob,
        scope: "records",
        collectionPath: "records",
        documents: [],
        query: { where: { "meta.owner": "usr_bob" } },
      }),
    ).not.toThrow();
    expect(() =>
      nested.assertQueryAllowed({
        auth: mallory,
        scope: "records",
        collectionPath: "records",
        documents: [],
        query: { where: { "meta.owner": "usr_bob" } },
      }),
    ).toThrow("denied by rules");
    expect(() =>
      nested.assertQueryAllowed({
        auth: bob,
        scope: "records",
        collectionPath: "records",
        documents: [],
        query: { where: { "meta.other": "x" } },
      }),
    ).toThrow("denied by rules");

    // $in with multiple allowed values vs one disallowed value
    const tagged = rulesFor(`match /posts/{id} {
      allow list: if resource.data.status in ['published', 'featured'];
    }`);
    expect(() =>
      tagged.assertQueryAllowed({
        auth: mallory,
        scope: "posts",
        collectionPath: "posts",
        documents: [],
        query: { where: { status: { $in: ["published", "featured"] } } },
      }),
    ).not.toThrow();
    expect(() =>
      tagged.assertQueryAllowed({
        auth: mallory,
        scope: "posts",
        collectionPath: "posts",
        documents: [],
        query: { where: { status: { $in: ["published", "draft"] } } },
      }),
    ).toThrow("denied by rules");
    // Oversized $in (> 64 combinations) falls back to unconstrained -> denied
    expect(() =>
      tagged.assertQueryAllowed({
        auth: mallory,
        scope: "posts",
        collectionPath: "posts",
        documents: [],
        query: { where: { status: { $in: Array.from({ length: 65 }, () => "published") } } },
      }),
    ).toThrow("denied by rules");

    // 3-valued || with request.query.limit
    const posts = rulesFor(`match /posts/{id} {
      allow list: if resource.data.public == true || request.query.limit <= 10;
    }`);
    expect(() =>
      posts.assertQueryAllowed({
        auth: mallory,
        scope: "posts",
        collectionPath: "posts",
        documents: [],
        query: { limit: 5 },
      }),
    ).not.toThrow();
    expect(() =>
      posts.assertQueryAllowed({
        auth: mallory,
        scope: "posts",
        collectionPath: "posts",
        documents: [],
        query: { limit: 50 },
      }),
    ).toThrow("denied by rules");
    expect(() =>
      posts.assertQueryAllowed({
        auth: mallory,
        scope: "posts",
        collectionPath: "posts",
        documents: [],
        query: { limit: 50, where: { public: true } },
      }),
    ).not.toThrow();

    // $ts timestamp equality
    const dated = rulesFor(`match /events/{id} {
      allow list: if resource.data.at == timestamp.date(2026, 1, 1);
    }`);
    expect(() =>
      dated.assertQueryAllowed({
        auth: bob,
        scope: "events",
        collectionPath: "events",
        documents: [],
        query: { where: { at: { $eq: { $ts: "2026-01-01T00:00:00.000Z" } } } },
      }),
    ).not.toThrow();
    expect(() =>
      dated.assertQueryAllowed({
        auth: bob,
        scope: "events",
        collectionPath: "events",
        documents: [],
        query: { where: { at: { $eq: { $ts: "2026-01-02T00:00:00.000Z" } } } },
      }),
    ).toThrow("denied by rules");

    // Unknown resource.id / resource.flamingo / map.get() / 'in' must NOT bypass rules!
    const byId = rulesFor(`match /items/{id} { allow list: if resource.id == request.auth.uid; }`);
    expect(() =>
      byId.assertQueryAllowed({ auth: bob, scope: "items", collectionPath: "items", documents: [], query: {} }),
    ).toThrow("denied by rules");
    expect(() =>
      byId.assertQueryAllowed({
        auth: bob,
        scope: "items",
        collectionPath: "items",
        documents: [],
        query: { where: { id: "usr_bob" } },
      }),
    ).not.toThrow();

    const byOwnerMeta = rulesFor(`match /items/{id} { allow list: if resource.flamingo.owner_id == request.auth.uid; }`);
    expect(() =>
      byOwnerMeta.assertQueryAllowed({ auth: bob, scope: "items", collectionPath: "items", documents: [], query: {} }),
    ).toThrow("denied by rules");
    expect(() =>
      byOwnerMeta.assertQueryAllowed({
        auth: bob,
        scope: "items",
        collectionPath: "items",
        documents: [],
        query: { where: { ownerId: "usr_bob" } },
      }),
    ).not.toThrow();

    // Partial map guards: get(key, default) and !(key in resource.data) must NOT treat unconstrained keys as absent!
    const byDefault = rulesFor(`match /docs/{id} { allow list: if resource.data.get('restricted', false) == false; }`);
    expect(() =>
      byDefault.assertQueryAllowed({ auth: mallory, scope: "docs", collectionPath: "docs", documents: [], query: {} }),
    ).toThrow("denied by rules");
    expect(() =>
      byDefault.assertQueryAllowed({
        auth: mallory,
        scope: "docs",
        collectionPath: "docs",
        documents: [],
        query: { where: { restricted: false } },
      }),
    ).not.toThrow();

    const byAbsent = rulesFor(`match /docs/{id} { allow list: if !('secret' in resource.data); }`);
    expect(() =>
      byAbsent.assertQueryAllowed({ auth: mallory, scope: "docs", collectionPath: "docs", documents: [], query: {} }),
    ).toThrow("denied by rules");

    // Subtree '*' must NOT allow bypassing a restricted collection when another collection is public!
    const mixed = rulesFor(`
      match /public/{id} { allow list: if true; }
      match /salaries/{id} { allow list: if resource.data.owner == request.auth.uid; }
    `);
    expect(() =>
      mixed.assertQueryAllowed({
        auth: mallory,
        scope: "*",
        collectionPath: null,
        span: { kind: "subtree", prefix: "*" },
        documents: [],
        query: { where: { amount: { $gt: 200000 } } },
      }),
    ).toThrow("denied by rules");
    // H1: match /public/{id} does NOT cover nested paths under public (e.g. public/x/secrets/y),
    // nor sibling collections, nor collection-group queries — all must fail statically.
    const publicOnly = rulesFor(`match /public/{id} { allow list: if true; }`);
    for (const span of [
      { kind: "subtree", prefix: "*" } as const,
      { kind: "subtree", prefix: "public" } as const,
      { kind: "group", collectionId: "secrets" } as const,
      { kind: "group", collectionId: "public" } as const,
    ]) {
      expect(() =>
        publicOnly.assertQueryAllowed({
          auth: mallory,
          scope: span.kind === "group" ? span.collectionId : span.prefix,
          collectionPath: null,
          span,
          documents: [],
          query: {},
        }),
      ).toThrow("denied by rules");
    }
    const publicSubtree = rulesFor(`match /public/{document=**} { allow list: if true; }`);
    expect(() =>
      publicSubtree.assertQueryAllowed({
        auth: mallory,
        scope: "public",
        collectionPath: null,
        span: { kind: "subtree", prefix: "public" },
        documents: [],
        query: {},
      }),
    ).not.toThrow();

    // M1: Dotted field paths containing a `$`-prefixed segment (e.g. "a.$ts") must stay unconstrained
    // so they cannot fabricate a partial map where stored values are timestamps or markers.
    const tsFieldRule = rulesFor(`match /events/{id} {
      allow list: if resource.data.at['$ts'] == '2026-01-01T00:00:00.000Z';
    }`);
    expect(() =>
      tsFieldRule.assertQueryAllowed({
        auth: bob,
        scope: "events",
        collectionPath: "events",
        documents: [],
        query: { where: { "at.$ts": "2026-01-01T00:00:00.000Z" } },
      }),
    ).toThrow("denied by rules");
  });
});
