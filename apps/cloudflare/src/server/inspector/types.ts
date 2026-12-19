import type {
  ActiveRulesBundle,
  DatabaseAgentInfo,
  DatabaseTemplateInfo,
} from "@flamingo/protocol";
import type { PublicSessionUser } from "../console-fns.ts";
import type { InspectorRecordsPage } from "../inspector-query.ts";

export interface InspectorOverviewDto {
  database: {
    id: string;
    orgId: string;
    name: string;
    slug: string | null;
    siteUrl: string;
    seq: number;
    rulesVersion: number;
    quotaOpsRemaining: number;
    hasSite: boolean;
    siteRoute: string | null;
  };
  orgSlug: string | null;
  siteSubdomainBase: string | null;
  origin: string;
  isOwner: boolean;
  currentUserId?: string;
  isOrgAdmin?: boolean;
  sessionId?: string | null;
  /** Current user's workspace flags for this database (star / mute). */
  workspace: {
    starred: boolean;
    muted: boolean;
  };
  agents: DatabaseAgentInfo[];
  totalRecords: number;
  openCommentCount: number;
  collections: Array<{
    path: string;
    count: number;
    lastUpdatedAt: string;
  }>;
  activePresence: Array<{
    id: string;
    uid: string | null;
    name: string;
    initials: string;
    page: string;
    tabs: number;
    joinedAt: number;
  }>;
  /** Active rules (owners only): source text, JSON AST, and index settings. */
  rules?: ActiveRulesBundle;
  /** Template settings (owners only); `null` when the database is not a template. */
  template?: DatabaseTemplateInfo | null;
  roles?: Array<{
    principalId: string;
    roles: string[];
    updatedAt: string;
  }>;
  checkpoints?: Array<{
    checkpointId: string;
    bookmark: string;
    label: string | null;
    createdAt: string;
  }>;
  assets?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    status: string;
    refCount: number;
    createdAt: number;
  }>;
  sessions?: Array<{
    id: string;
    agentId: string;
    status: string;
    participants: string[];
    createdAt: string;
  }>;
  indexes?: Array<{
    collectionPath: string;
    field: string;
    entries: number;
  }>;
}

export interface InspectorPageData {
  authenticated: boolean;
  origin: string;
  session: PublicSessionUser | null;
  overview: InspectorOverviewDto | null;
  selectedCollection: string | null;
  records: InspectorRecordsPage;
  /** Why the selected collection's documents could not be listed (message and hint). */
  recordsError: string | null;
  error: string | null;
}
