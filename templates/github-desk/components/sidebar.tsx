import { useState } from "react";
import {
  Input,
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  UserAvatar,
  type LoadResult,
} from "flamingo/react";
import { Link } from "flamingo/router";
import BookMarked from "flamingo/icons/book-marked";
import Inbox from "flamingo/icons/inbox";
import Lock from "flamingo/icons/lock";
import { usePins } from "@/components/pins";
import type { Account } from "@/lib/account";

/** The inbox and the repositories: beside the content, or where there is no room, a menu. */
export function Places({ account }: { account: LoadResult<Account> }) {
  const { me, repos = [] } = account.data ?? {};
  const pins = usePins();
  const [filter, setFilter] = useState("");
  const pinned = pins.records.map((pin) => pin.data.repo).sort((a, b) => a.localeCompare(b));
  const found = repos.filter((repo) => repo.full_name.toLowerCase().includes(filter.trim().toLowerCase())).slice(0, 60);
  const link = (name: string, isPrivate = false) => <RepoLink key={name} name={name} login={me?.login} isPrivate={isPrivate} />;

  return (
    <Sidebar aria-label="Desk" className="[--fl-sidebar-width:280px]">
      <SidebarHeader>
        <div className="flex items-center gap-2.5">
          <UserAvatar of={me?.login} />
          <div>
            <b>{me?.login ?? (account.loading ? "Loading…" : "Not connected")}</b>
            {me && <div className="text-xs text-muted-foreground">{me.public_repos + (me.total_private_repos ?? 0)} repositories</div>}
          </div>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup role="navigation" aria-label="Desk">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton render={<Link to="/" activeOptions={{ exact: true }} />}>
                <Inbox /> <span>Inbox</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup role="navigation" aria-label="Pinned">
          <SidebarGroupLabel>Pinned</SidebarGroupLabel>
          <SidebarMenu>{pinned.map((name) => link(name))}</SidebarMenu>
          {pinned.length === 0 && <span className="px-2 text-xs text-muted-foreground">{pins.error?.message ?? "Pin repos to keep them here."}</span>}
        </SidebarGroup>
        <SidebarGroup role="navigation" aria-label="Repositories">
          <SidebarGroupLabel>Repositories</SidebarGroupLabel>
          <Input size="sm" aria-label="Filter repositories" placeholder="Filter repositories…" value={filter} onChange={(event) => setFilter(event.target.value)} />
          <SidebarMenu>{found.map((repo) => link(repo.full_name, repo.private))}</SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}

function RepoLink({ name, login, isPrivate }: { name: string; login?: string; isPrivate: boolean }) {
  const [owner, repo] = name.split("/");
  return (
    <SidebarMenuItem>
      <SidebarMenuButton render={<Link to="/repository" search={{ name }} />}>
        <BookMarked /> <span>{owner === login ? repo : name}</span>
        {isPrivate && <Lock aria-label="Private" />}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
