import type { ReactNode } from "react";
import {
  Button,
  Kbd,
  LiveStatus,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSite,
} from "flamingo/react";
import IterationCw from "flamingo/icons/iteration-cw";
import Plus from "flamingo/icons/plus";
import Search from "flamingo/icons/search";
import Users from "flamingo/icons/users";
import { Dot } from "@/components/issue-marks";
import { inScope, VIEWS, type Scope } from "@/lib/issues";
import { useWorkspace } from "@/components/workspace";

interface PlacesProps {
  /** The ID of the team whose issues show, or `null` for every team's. */
  team: string | null;
  onTeam(team: string | null): void;
  scope: Scope;
  onScope(scope: Scope): void;
  onCreate(): void;
  onCommand(): void;
}

export function Places({ team, onTeam, scope, onScope, onCreate, onCommand }: PlacesProps) {
  const { site } = useSite();
  const { teams, projects, cycles, labels, issues, me } = useWorkspace();

  const within = (kind: Scope["kind"], id: string) => issues.records.filter((issue) => inScope(issue, { kind, id }, me));
  const place = (kind: Scope["kind"], id: string) => ({
    current: scope.kind === kind && scope.id === id,
    onClick: () => onScope({ kind, id }),
  });

  return (
    <Sidebar aria-label="Workspace">
      <SidebarHeader>
        <div className="flex items-center gap-2 text-sm font-semibold">
          <span className="grid size-5.5 flex-none place-items-center rounded-md bg-primary text-xs font-bold text-primary-foreground">{site.info.siteName[0]?.toUpperCase()}</span>
          <span className="min-w-0 flex-1 truncate">{site.info.siteName}</span>
          <Button variant="ghost" size="icon-sm" aria-label="Find a command or issue (⌘K)" onClick={onCommand}><Search /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="New issue (C)" onClick={onCreate}><Plus /></Button>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <Group title="Views">
          {VIEWS.map(({ id, label, Icon }) => (
            <Item key={id} icon={<Icon />} label={label} note={within("view", id).length} {...place("view", id)} />
          ))}
        </Group>
        <Group title="Teams">
          <Item icon={<Users />} label="All Teams" current={team === null} onClick={() => onTeam(null)} />
          {teams.records.map(({ id, data }) => (
            <Item key={id} icon={data.icon ?? "•"} label={data.name} note={data.key} current={team === id} onClick={() => onTeam(id)} />
          ))}
        </Group>
        <Group title="Cycles">
          {cycles.records.map(({ id, data }) => {
            const all = within("cycle", id);
            const done = all.filter((issue) => issue.data.status === "done");
            const percent = all.length ? Math.round((done.length / all.length) * 100) : 0;
            return (
              <Item key={id} icon={<IterationCw />} label={data.name} note={`${percent}%`} {...place("cycle", id)}>
                <div className="mx-2 mt-0.5 mb-1.5 h-0.75 overflow-hidden rounded-full bg-border">
                  <div className="h-full bg-primary transition-[width] duration-500 ease-soft" style={{ width: `${percent}%` }} />
                </div>
              </Item>
            );
          })}
        </Group>
        <Group title="Projects">
          {projects.records.map(({ id, data }) => (
            <Item key={id} icon={<Dot color={data.color} />} label={data.name} note={within("project", id).length} {...place("project", id)} />
          ))}
        </Group>
      </SidebarContent>
      <SidebarFooter>
        <div className="flex items-center justify-between">
          <LiveStatus of={[teams, projects, cycles, labels, issues]} />
          <Kbd>⌘K</Kbd>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{title}</SidebarGroupLabel>
      <SidebarMenu>{children}</SidebarMenu>
    </SidebarGroup>
  );
}

interface ItemProps {
  icon: ReactNode;
  label: string;
  /** To the right, such as how many issues there are. */
  note?: ReactNode;
  current: boolean;
  onClick(): void;
  children?: ReactNode;
}

function Item({ icon, label, note, current, onClick, children }: ItemProps) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={current} onClick={onClick}>
        <span className="grid w-4 flex-none place-items-center">{icon}</span>
        <span>{label}</span>
      </SidebarMenuButton>
      <SidebarMenuBadge>{note}</SidebarMenuBadge>
      {children}
    </SidebarMenuItem>
  );
}
