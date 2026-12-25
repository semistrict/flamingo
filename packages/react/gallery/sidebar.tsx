/** The sidebar, around a page of its own. */
import {
  LiveStatus,
  Page,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarTrigger,
  Row,
  useLive,
  useLocation,
  User,
} from "../src/index.ts";
import { Icon } from "../src/components/icon.tsx";

const PLACES = [
  { path: "/", name: "Inbox", count: 12 },
  { path: "/archive", name: "Archive", count: 128 },
  { path: "/long", name: "A place whose name is so long that it does not fit", count: 3 },
];

export function WithSidebar() {
  const { path } = useLocation();
  const tasks = useLive("tasks");
  const here = PLACES.find((place) => place.path === path) ?? PLACES[0]!;
  return (
    <SidebarProvider>
      <title>Sidebar</title>
      <Sidebar aria-label="Workspace">
        <SidebarHeader>
          <Row between nowrap>
            <strong>Fence works</strong>
            <LiveStatus of={tasks} />
          </Row>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>Places</SidebarGroupLabel>
            <SidebarGroupAction aria-label="Add a place">+</SidebarGroupAction>
            <SidebarGroupContent>
              <SidebarMenu>
                {PLACES.map(({ path, name, count }) => (
                  <SidebarMenuItem key={path}>
                    <SidebarMenuButton isActive={path === here.path} render={<a href={path} />}>
                      <Icon name="calendar" />
                      <span>{name}</span>
                    </SidebarMenuButton>
                    <SidebarMenuBadge>{count}</SidebarMenuBadge>
                  </SidebarMenuItem>
                ))}
                <SidebarMenuItem>
                  <SidebarMenuButton>
                    <Icon name="search" /> Search
                  </SidebarMenuButton>
                  <SidebarMenuSub>
                    <SidebarMenuSubItem>
                      <SidebarMenuSubButton>Only mine</SidebarMenuSubButton>
                    </SidebarMenuSubItem>
                  </SidebarMenuSub>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter>
          <User of={{ $user: "caller" }} />
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <Page>
          <Row gap="sm">
            <SidebarTrigger />
            <h1 style={{ margin: 0 }}>{here.name}</h1>
          </Row>
          <p>The content, which scrolls by itself.</p>
        </Page>
      </SidebarInset>
    </SidebarProvider>
  );
}
