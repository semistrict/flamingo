import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, useParams, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  Bot,
  Building2,
  KeyRound,
  Palette,
  Plug,
  ScrollText,
  Shield,
  Sparkles,
  Terminal,
  Users,
} from "lucide-react";
import type { ResolvedOrgTheme } from "@flamingo/protocol";
import type {
  ConsoleOverview,
  ConsoleSettingsSection as ConsoleSettingsSectionId,
  PublicSessionUser,
  PublicSignInInfo,
  SettingsSectionState,
} from "@/server/console-fns.ts";
import { ConnectionsPanel } from "./connections-panel";
import { ConsoleHeader } from "@/components/console-header";
import { useOrgWatcher, type OrgChangeArea } from "@/components/home/use-org-watcher";
import { OrgThemeCard } from "@/components/org-theme-card";
import { AuditLogPanel } from "@/components/audit-log-panel";
import { AccountUsagePanel, ConnectMcpPanel } from "@/components/settings/settings-panels";
import { TeamsPanel } from "@/components/settings/teams-panel";
import { GeneralPanel } from "@/components/settings/general-panel";
import { AgentsPanel } from "@/components/settings/agents-panel";
import { ApiKeysPanel } from "@/components/settings/api-keys-panel";

export { AgentsPanel } from "@/components/settings/agents-panel";
export { ApiKeysPanel } from "@/components/settings/api-keys-panel";
export { GeneralPanel } from "@/components/settings/general-panel";
export { OrgMembersPanel } from "@/components/settings/org-members-panel";
export { StatusBannerAlert, type StatusBanner } from "@/components/settings/status-banner";

export type SettingsTab = ConsoleSettingsSectionId;

export const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTab;
  label: string;
  icon: typeof Sparkles;
}> = [
  { id: "general", label: "General", icon: Building2 },
  { id: "teams", label: "Teams", icon: Users },
  { id: "connect", label: "Connect & MCP", icon: Terminal },
  { id: "connections", label: "Connections", icon: Plug },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "keys", label: "API Keys", icon: KeyRound },
  { id: "audit", label: "Audit Log", icon: ScrollText },
  { id: "account", label: "Account & Usage", icon: Shield },
];

interface SettingsShellContextValue {
  origin: string;
  signIn: PublicSignInInfo;
  session: PublicSessionUser;
  initialOverview: ConsoleOverview;
  trackRequest: <T>(fn: () => Promise<T>) => Promise<T>;
  signingOut: boolean;
  setSigningOut: (value: boolean) => void;
}

const SettingsShellContext = createContext<SettingsShellContextValue | null>(null);

function useSettingsShell(): SettingsShellContextValue {
  const ctx = useContext(SettingsShellContext);
  if (!ctx) {
    throw new Error("ConsoleSettingsSection must be rendered inside ConsoleSettingsShell.");
  }
  return ctx;
}

interface ConsoleSettingsShellProps {
  activeTab: SettingsTab;
  origin: string;
  signIn: PublicSignInInfo;
  session: PublicSessionUser;
  initialOverview: ConsoleOverview;
  children: ReactNode;
}

export function ConsoleSettingsShell({
  activeTab,
  origin,
  signIn,
  session,
  initialOverview,
  children,
}: ConsoleSettingsShellProps) {
  const routeParams = useParams({ strict: false }) as { section?: string };
  const router = useRouter();
  const effectiveTab: SettingsTab = routeParams.section === "teams" ? "teams" : activeTab;
  const [activeRequests, setActiveRequests] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const invalidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (invalidateTimerRef.current !== null) {
        clearTimeout(invalidateTimerRef.current);
      }
    };
  }, []);

  const handleOrgChange = useCallback(
    (areas: OrgChangeArea[]) => {
      const relevant = areas.some(
        (area) =>
          area === "teams" ||
          area === "theme" ||
          area === "access" ||
          area === "databases" ||
          area === "connections",
      );
      if (!relevant) return;
      if (invalidateTimerRef.current !== null) {
        clearTimeout(invalidateTimerRef.current);
      }
      invalidateTimerRef.current = setTimeout(() => {
        invalidateTimerRef.current = null;
        void router.invalidate();
      }, 250);
    },
    [router],
  );

  useOrgWatcher({
    initialSeq: initialOverview.orgEventsSeq,
    initialEpoch: initialOverview.orgEventsEpoch,
    onChange: handleOrgChange,
  });

  const trackRequest = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    setActiveRequests((n) => n + 1);
    return fn().finally(() => setActiveRequests((n) => Math.max(0, n - 1)));
  }, []);

  const isBusy = activeRequests > 0 || signingOut;
  const visibleTabs = useMemo(
    () =>
      SETTINGS_TABS.filter((tab) =>
        tab.id === "agents" ? signIn.capabilities.manageClients : true,
      ),
    [signIn.capabilities.manageClients],
  );
  const ctxValue = useMemo<SettingsShellContextValue>(
    () => ({
      origin,
      signIn,
      session,
      initialOverview,
      trackRequest,
      signingOut,
      setSigningOut,
    }),
    [origin, signIn, session, initialOverview, trackRequest, signingOut],
  );

  return (
    <SettingsShellContext.Provider value={ctxValue}>
      <div className="flex min-h-screen flex-col">
        {isBusy && (
          <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
        )}

        <ConsoleHeader
          orgName={initialOverview.name}
          orgId={initialOverview.orgId}
          active="settings"
          unreadInboxCount={initialOverview.unreadInboxCount}
          impersonating={session.impersonating}
          databases={initialOverview.databases}
        />

        <main className="mx-auto w-full max-w-5xl flex-1 px-4 pt-6 pb-20 sm:px-5 sm:pt-8">
          <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
            <aside className="space-y-4 md:sticky md:top-20">
              <div className="space-y-1 md:px-1">
                <Link
                  to="/console"
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ArrowLeft className="size-3.5" />
                  <span>Databases</span>
                </Link>
                <h1 className="text-2xl font-semibold tracking-tight text-foreground">Settings</h1>
              </div>

              <nav
                aria-label="Settings sections"
                className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 md:mx-0 md:flex-col md:overflow-visible md:px-0 md:pb-0"
              >
                {visibleTabs.map(({ id, label, icon: Icon }) => {
                  const isActive = effectiveTab === id;
                  return (
                    <Link
                      key={id}
                      to="/console/settings/$section"
                      params={{ section: id }}
                      className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium whitespace-nowrap transition-colors ${
                        isActive
                          ? "bg-primary/15 text-primary ring-1 ring-primary/35 dark:text-pink-100"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span>{label}</span>
                    </Link>
                  );
                })}
              </nav>
            </aside>

            <div className="min-w-0 space-y-5 pt-0">{children}</div>
          </div>
        </main>
      </div>
    </SettingsShellContext.Provider>
  );
}

interface ConsoleSettingsSectionProps {
  activeTab: SettingsTab;
  sectionData: SettingsSectionState;
}

export function ConsoleSettingsSection({
  activeTab,
  sectionData,
}: ConsoleSettingsSectionProps) {
  const { origin, signIn, session, initialOverview, trackRequest, signingOut, setSigningOut } =
    useSettingsShell();

  const [orgTheme, setOrgTheme] = useState<ResolvedOrgTheme | null>(sectionData.orgTheme);
  useEffect(() => {
    setOrgTheme(sectionData.orgTheme);
  }, [sectionData.orgTheme]);

  const quotaPct = useMemo(() => {
    if (!initialOverview.quota.opsLimit) return 0;
    return Math.min(
      100,
      Math.round((initialOverview.quota.opsUsed / initialOverview.quota.opsLimit) * 100),
    );
  }, [initialOverview.quota.opsLimit, initialOverview.quota.opsUsed]);

  const orgName = session.orgName ?? initialOverview.name;

  return (
    <>
      {activeTab === "connections" && (
        <ConnectionsPanel key={session.orgId + session.userId} session={session} origin={origin} />
      )}
      {activeTab === "teams" && (
        <TeamsPanel
          orgName={orgName}
          currentUserId={session.userId}
          isOrgAdmin={initialOverview.isOrgAdmin || session.roles.includes("admin")}
          isGuest={Boolean(sectionData.isGuest || initialOverview.isGuest)}
          sessionId={session.sessionId}
          initialTeams={sectionData.teams}
          initialMembers={sectionData.resolvedMembers}
          trackRequest={trackRequest}
        />
      )}
      {activeTab === "connect" && (
        <ConnectMcpPanel origin={origin} issuer={signIn.issuer} />
      )}
      {activeTab === "general" && (
        <GeneralPanel
          orgName={orgName}
          session={session}
          canManageOrgs={signIn.capabilities.manageOrgs}
          initialOrgs={sectionData.bouncerOrgs}
          initialMembers={sectionData.orgMembers}
          initialInvitations={sectionData.orgInvitations}
          initialDefaultDbAccess={initialOverview.defaultSiteAccess}
          trackRequest={trackRequest}
        />
      )}
      {activeTab === "appearance" && orgTheme && (
        <OrgThemeCard
          orgName={orgName}
          isOrgAdmin={session.roles.includes("admin")}
          initialTheme={orgTheme}
          onThemeChange={setOrgTheme}
        />
      )}
      {activeTab === "agents" && signIn.capabilities.manageClients && (
        <AgentsPanel
          sessionId={session.sessionId}
          initialAgents={sectionData.bouncerClients}
          bouncerClientsError={sectionData.bouncerClientsError}
          trackRequest={trackRequest}
        />
      )}
      {activeTab === "keys" && (
        <ApiKeysPanel sessionId={session.sessionId} trackRequest={trackRequest} />
      )}
      {activeTab === "audit" && <AuditLogPanel scope="org" />}
      {activeTab === "account" && (
        <AccountUsagePanel
          overview={initialOverview}
          session={session}
          providerName={signIn.name}
          quotaPct={quotaPct}
          signingOut={signingOut}
          onSignOut={() => setSigningOut(true)}
        />
      )}
    </>
  );
}
