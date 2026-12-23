import { MAX_LOG_MESSAGE_LENGTH } from "@flamingo/protocol";
import SANDBOX_BOOTSTRAP_JS from "../../../dist-browser/sandbox-bootstrap.js?raw";
import { PAGE_BRIDGE_SCRIPT_URL } from "../bundles.ts";
import { jsonForScript } from "./shared.ts";

export {
  classifySiteLink,
  decodeInitFrameName,
  encodeInitFrameName,
  extractInitialSitePath,
  isReservedShellHash,
  MAX_HISTORY_STATE_BYTES,
  RESERVED_SHELL_HASH_RE,
  resolveSiteHistoryUrl,
  sanitizeSiteState,
  stripReservedShellHash,
  type ClassifiedSiteLink,
  type ResolvedSiteRoute,
  type SiteRouteContext,
} from "@flamingo/protocol";

const INLINE_BOOTSTRAP_BODY = SANDBOX_BOOTSTRAP_JS.trim().replace(/<\/(script)/gi, "<\\/$1");

/** Generate the inline `<head>` bootstrap script injected into every sandboxed HTML page. */
export function buildSandboxBootstrapScript(bases: {
  siteBase: string;
  sandboxBase: string;
  pageBridge?: boolean;
}): string {
  const pageBridgeTag = bases.pageBridge ? `<script src="${PAGE_BRIDGE_SCRIPT_URL}" defer></script>` : "";
  const pageBridgeUrlJson = jsonForScript(PAGE_BRIDGE_SCRIPT_URL);
  return `<script>(() => {
const SITE_BASE = ${jsonForScript(bases.siteBase)};
const SANDBOX_BASE = ${jsonForScript(bases.sandboxBase)};
${INLINE_BOOTSTRAP_BODY}
__flBoot.initSandboxBootstrap({siteBase:SITE_BASE,sandboxBase:SANDBOX_BASE,pageBridgeUrl:${pageBridgeUrlJson},pageBridge:${Boolean(bases.pageBridge)},maxLogMessageLength:${MAX_LOG_MESSAGE_LENGTH}});
})();</script>${pageBridgeTag}`;
}
