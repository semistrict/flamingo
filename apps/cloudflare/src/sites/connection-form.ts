import {
  ConnectionChangeSchema, findProviderById, FlamingoError, type ConnectionChange, type Provider,
} from "@flamingo/protocol";
import { denied, registrationFrom, type Registration } from "../dos/connections.ts";

/** Reads one field of a form, trimmed, as "" when the form does not have it. */
type ReadField = (name: string) => string;

const OAUTH_TEXT_FIELDS = [
  "grantType", "authorizeUrl", "tokenUrl", "refreshUrl", "userInfoUrl", "issuer", "tokenAuthMethod", "tokenBodyFormat",
  "scopeSeparator", "subjectField", "labelField",
];

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);
const allWords = (form: FormData, name: string) => form.getAll(name).flatMap(item => words(String(item)));

/** The one secret a connection seals, from the inputs its kind has. "" when none was entered. */
function secretFromForm(form: FormData, value: ReadField): string {
  const direct = value("secret");
  if (direct) return direct;
  if (form.has("awsAccessKeyId") || form.has("awsSecretAccessKey")) {
    const [accessKeyId, secretAccessKey] = [value("awsAccessKeyId"), value("awsSecretAccessKey")];
    return accessKeyId || secretAccessKey ? JSON.stringify({ accessKeyId, secretAccessKey }) : "";
  }
  if (form.has("basicUsername") || form.has("basicPassword")) {
    return JSON.stringify({
      username: String(form.get("basicUsername") ?? ""),
      password: String(form.get("basicPassword") ?? ""),
    });
  }
  const headerNames = form.getAll("headerName").map(v => String(v).trim());
  const headerValues = form.getAll("headerValue").map(v => String(v));
  if (headerNames.length > 0 && headerNames.length === headerValues.length) {
    const entries = Object.fromEntries(
      headerNames.map((name, i) => [name, headerValues[i]!] as const).filter(([name]) => name),
    );
    if (Object.keys(entries).length > 0) return JSON.stringify(entries);
  }
  return "";
}

function defaultHeadersFrom(value: ReadField): Record<string, string> | undefined {
  const raw = value("defaultHeaders");
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Invalid defaultHeaders JSON.");
  }
}

function kindFrom(value: ReadField, provider: Provider | undefined): string {
  const mode = value("kind") || value("authMode");
  if (mode === "service") return "header";
  if (mode === "oauth") return "oauth2";
  if (mode) return mode;
  if (provider?.aws) return "aws_oidc";
  return provider?.oauth ? "oauth2" : "header";
}

/** The settings only one kind of registration has. */
function kindFields(kind: string, form: FormData, value: ReadField, provider: Provider | undefined): Record<string, unknown> {
  switch (kind) {
    case "aws_access_key":
      return { region: value("region") };
    case "aws_oidc": {
      const [duration, audience] = [value("durationSeconds"), value("audience")];
      return {
        region: value("region"),
        roleArn: value("roleArn"),
        ...(duration ? { durationSeconds: Number(duration) } : {}),
        ...(audience ? { audience } : {}),
      };
    }
    case "oauth2": {
      const [pkce, defaultScopes] = [value("pkce"), value("defaultScopes")];
      return {
        clientId: value("clientId") || value("field"),
        ...Object.fromEntries(OAUTH_TEXT_FIELDS.filter(key => value(key)).map(key => [key, value(key)])),
        ...(pkce === "true" || pkce === "false" ? { pkce: pkce === "true" } : {}),
        ...(defaultScopes ? { defaultScopes: words(defaultScopes) } : {}),
      };
    }
    case "headers": {
      const fields = form.getAll("headerName").map(v => String(v).trim()).filter(Boolean);
      return { fields: fields.length ? fields : allWords(form, "fields") };
    }
    case "header":
    case "query": {
      const service = kind === "header" ? provider?.service : undefined;
      return {
        field: value("field") || service?.field,
        valuePrefix: form.has("valuePrefix") ? String(form.get("valuePrefix")) : service?.valuePrefix,
      };
    }
    default:
      return {};
  }
}

function registrationFromForm(form: FormData, value: ReadField): Registration {
  const preset = value("preset");
  const provider = preset ? findProviderById(preset) : undefined;
  const kind = kindFrom(value, provider);
  const signsForAws = kind === "aws_oidc" || kind === "aws_access_key";
  const hosts = [...allWords(form, "host"), ...allWords(form, "hosts")];
  const defaultHeaders = defaultHeadersFrom(value);
  const probePath = value("probePath");
  return registrationFrom({
    // An AWS connection without hosts takes its region's own default.
    ...(hosts.length ? { hosts } : signsForAws ? {} : { hosts: provider?.hosts }),
    kind,
    ...(preset && { preset }),
    ...(defaultHeaders && { defaultHeaders }),
    ...(!signsForAws && probePath && { probePath }),
    ...kindFields(kind, form, value, provider),
  });
}

/** What a submitted connection form (Settings, or a site's setup dialog) asks to change, checked as if a command had asked. */
export function connectionChangeFromForm(form: FormData, uid: string): ConnectionChange {
  const value: ReadField = (name) => String(form.get(name) ?? "").trim();
  if (value("uid") !== uid) denied("Reload this page with your current account.");
  const action = value("action");
  const input: Record<string, unknown> = { action };
  if (action === "discover") input.issuer = value("issuer");
  else input.name = value("name");
  if (action !== "discover" && value("revision")) input.revision = value("revision");
  switch (action) {
    case "rotate":
      input.secret = secretFromForm(form, value);
      break;
    case "create": {
      const registration = registrationFromForm(form, value);
      input.registration = registration;
      if (registration.kind !== "aws_oidc") input.secret = secretFromForm(form, value);
      break;
    }
    case "maintainers":
      input.members = words(value("members"));
      break;
    case "grant":
      Object.assign(input, {
        siteId: value("site"), api: value("alias"), generation: value("generation"), automated: value("automated") === "yes",
      });
      break;
    case "revoke":
      input.grant = value("grant");
      break;
  }
  const parsed = ConnectionChangeSchema.safeParse(input);
  if (!parsed.success) throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]!.message);
  return parsed.data;
}
