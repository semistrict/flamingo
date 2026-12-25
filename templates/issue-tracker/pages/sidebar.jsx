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
import { Dot } from "./issue-marks.jsx";
import { inScope, VIEWS } from "./issues.js";
import { useWorkspace } from "./workspace.jsx";

export function Places({ team, onTeam, scope, onScope, onCreate, onCommand }) {
  const { site } = useSite();
  const { teams, projects, cycles, labels, issues, me } = useWorkspace();

  const within = (kind, id) => issues.records.filter((issue) => inScope(issue, { kind, id }, me));
  const place = (kind, id) => ({
    current: scope.kind === kind && scope.id === id,
    onClick: () => onScope({ kind, id }),
  });

  return (
    <Sidebar aria-label="Workspace">
      <SidebarHeader>
        <div className="workspace">
          <span className="workspace-mark">{site.info.siteName[0]?.toUpperCase()}</span>
          <span className="workspace-name">{site.info.siteName}</span>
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
                <div className="cycle-bar">
                  <span style={{ width: `${percent}%` }} />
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
        <div className="workspace-status">
          <LiveStatus of={[teams, projects, cycles, labels, issues]} />
          <Kbd>⌘K</Kbd>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}

function Group({ title, children }) {
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{title}</SidebarGroupLabel>
      <SidebarMenu>{children}</SidebarMenu>
    </SidebarGroup>
  );
}

function Item({ icon, label, note, current, onClick, children }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={current} onClick={onClick}>
        <span className="place-icon">{icon}</span>
        <span>{label}</span>
      </SidebarMenuButton>
      <SidebarMenuBadge>{note}</SidebarMenuBadge>
      {children}
    </SidebarMenuItem>
  );
}
