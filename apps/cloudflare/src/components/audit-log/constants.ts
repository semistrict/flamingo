import type { AuditAction, AuditLogEntry } from "@flamingo/protocol";
import type { AuditDatePreset } from "@/lib/audit-export.ts";

export const ACTION_LABELS: Record<AuditAction, string> = {
  "database.create": "Created database",
  "database.rename": "Renamed database",
  "database.slug": "Updated URL slug",
  "database.move": "Moved database",
  "database.delete": "Deleted database",
  "database.clone": "Cloned database",
  "database.template.set": "Shared template",
  "database.template.unset": "Unshared template",
  "folder.create": "Created folder",
  "folder.rename": "Renamed folder",
  "folder.delete": "Deleted folder",
  "folder.role.set": "Updated folder access",
  "org.access.set": "Updated default DB access",
  "org.theme.set": "Updated theme",
  "org.theme.reset": "Reset theme",
  "api_key.create": "Created API key",
  "api_key.revoke": "Revoked API key",
  "agent.register": "Registered agent",
  "device_login.create": "Signed in a device",
  "device_login.revoke": "Signed out a device",
  "rules.apply": "Applied rules",
  "role.set": "Updated role",
  "checkpoint.create": "Created checkpoint",
  "checkpoint.rollback": "Rolled back DB",
  "pages.publish": "Published page",
  "pages.delete": "Deleted page",
  "connection.manage": "Managed API connection",
  "apis.install": "Installed API",
  "apis.remove": "Removed API",
  "bindings.install": "Installed binding",
  "bindings.remove": "Removed binding",
  "git.push": "Pushed Git refs",
  "git.deploy": "Deployed Git commit",
};

export const ORG_FILTER_ACTIONS: AuditAction[] = [
  "database.create",
  "database.rename",
  "database.slug",
  "database.move",
  "database.delete",
  "database.template.set",
  "database.template.unset",
  "folder.create",
  "folder.rename",
  "folder.delete",
  "folder.role.set",
  "org.access.set",
  "org.theme.set",
  "org.theme.reset",
  "api_key.create",
  "agent.register",
  "device_login.create",
  "device_login.revoke",
];

export const DB_FILTER_ACTIONS: AuditAction[] = [
  "database.create",
  "database.rename",
  "database.slug",
  "database.move",
  "database.clone",
  "database.template.set",
  "database.template.unset",
  "pages.publish",
  "pages.delete",
  "connection.manage",
  "apis.install",
  "apis.remove",
  "bindings.install",
  "bindings.remove",
  "rules.apply",
  "role.set",
  "checkpoint.create",
  "checkpoint.rollback",
  "git.push",
  "git.deploy",
];

export const DATE_PRESET_OPTIONS: ReadonlyArray<{ value: AuditDatePreset; label: string }> = [
  { value: "all", label: "All time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom range" },
];

export function actionTone(action: AuditAction): string {
  if (action.endsWith(".delete") || action.endsWith(".remove") || action.endsWith(".revoke")) {
    return "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-200";
  }
  if (
    action.endsWith(".create") ||
    action === "pages.publish" ||
    action === "apis.install" ||
    action === "bindings.install" ||
    action === "agent.register" ||
    action === "git.push" ||
    action === "git.deploy"
  ) {
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200";
  }
  if (
    action.endsWith(".move") ||
    action.endsWith(".rename") ||
    action === "database.slug" ||
    action === "checkpoint.rollback"
  ) {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200";
  }
  return "border-border bg-secondary/70 text-foreground";
}

export function formatDetails(entry: AuditLogEntry): string {
  const d = entry.details;
  switch (entry.action) {
    case "database.move": {
      const from = typeof d.fromFolderName === "string" && d.fromFolderName ? d.fromFolderName : "Unfiled";
      const to = typeof d.toFolderName === "string" && d.toFolderName ? d.toFolderName : "Unfiled";
      const reason = d.reason === "folder_deleted" ? " (folder deleted)" : "";
      return `${from} → ${to}${reason}`;
    }
    case "database.rename":
    case "folder.rename": {
      const prev = typeof d.previousName === "string" ? d.previousName : "?";
      const next = typeof d.name === "string" ? d.name : entry.resourceName ?? "?";
      return `"${prev}" → "${next}"`;
    }
    case "database.slug": {
      const prev = typeof d.previousSlug === "string" ? d.previousSlug : "?";
      const next = typeof d.slug === "string" ? d.slug : "?";
      return `"${prev}" → "${next}"`;
    }
    case "database.create": {
      const parts: string[] = [];
      if (typeof d.folderName === "string" && d.folderName) parts.push(`in ${d.folderName}`);
      if (typeof d.template === "string" && d.template) parts.push(`from ${d.template}`);
      if (typeof d.clonedFrom === "string" && d.clonedFrom) parts.push(`cloned from ${d.clonedFrom}`);
      return parts.join(" · ") || "Unfiled";
    }
    case "database.clone":
      return [typeof d.cloneName === "string" ? d.cloneName : "", typeof d.cloneId === "string" ? d.cloneId : ""]
        .filter(Boolean)
        .join(" · ");
    case "database.delete": {
      return typeof d.previousFolderName === "string" && d.previousFolderName
        ? `was in ${d.previousFolderName}`
        : "Unfiled";
    }
    case "folder.delete": {
      const count = typeof d.unfiledCount === "number" ? d.unfiledCount : 0;
      return count === 0 ? "empty folder" : `${count} ${count === 1 ? "database" : "databases"} moved to Unfiled`;
    }
    case "pages.publish": {
      const route = typeof d.route === "string" ? d.route : entry.resourceName ?? "";
      const op = d.op === "create" ? "created" : "updated";
      const storage = typeof d.storage === "string" ? d.storage : "";
      return [route, op, storage].filter(Boolean).join(" · ");
    }
    case "pages.delete":
      return typeof d.route === "string" ? d.route : "";
    case "apis.install": {
      const parts: string[] = [];
      if (typeof d.baseUrl === "string") parts.push(d.baseUrl);
      if (typeof d.authType === "string") parts.push(d.authType);
      return parts.join(" · ");
    }
    case "rules.apply": {
      const v = typeof d.version === "number" ? `v${d.version}` : "";
      const idx = typeof d.indexesCount === "number" && d.indexesCount > 0 ? `${d.indexesCount} indexes` : "";
      return [v, idx].filter(Boolean).join(" · ");
    }
    case "role.set": {
      const roles = Array.isArray(d.roles) ? (d.roles as string[]).join(", ") : "";
      return roles || "none";
    }
    case "checkpoint.create":
    case "checkpoint.rollback":
      return typeof d.label === "string" && d.label ? d.label : entry.resourceId;
    case "database.template.set":
      return [typeof d.title === "string" ? d.title : "", typeof d.visibility === "string" ? d.visibility : ""]
        .filter(Boolean)
        .join(" · ");
    case "org.theme.set":
    case "org.theme.reset":
      return typeof d.version === "number" ? `v${d.version}` : "";
    case "git.deploy": {
      const sha = typeof d.commit === "string" ? d.commit.slice(0, 12) : "";
      const ref = typeof d.ref === "string" ? d.ref : "";
      return [ref, sha].filter(Boolean).join(" · ");
    }
    case "git.push": {
      const refs = Array.isArray(d.refs) ? d.refs : [];
      return refs
        .map((r) => {
          const item = r as { ref?: string; newOid?: string };
          return item.ref ? `${item.ref}${item.newOid ? ` (${item.newOid.slice(0, 8)})` : ""}` : "";
        })
        .filter(Boolean)
        .join(", ");
    }
    default:
      return Object.keys(d).length > 0 ? JSON.stringify(d) : "";
  }
}

export function formatTimestamp(iso: string): string {
  return iso.replace("T", " ").slice(0, 19) + "Z";
}
