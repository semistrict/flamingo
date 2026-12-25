import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FlamingoError } from "@flamingo/client";
import { describe, expect, it, vi } from "vitest";
import {
  Alert,
  AlertTitle,
  ConnectApi,
  LiveStatus,
  Sidebar,
  SidebarContent,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useApi,
  type Followed,
} from "../src/index.ts";
import { fakeSite } from "./support/fake-site.ts";
import { renderApp } from "./support/render-app.tsx";

describe("LiveStatus", () => {
  const live: Followed = { loading: false, error: null, status: "live" };
  const said = (of: Followed | Followed[]) => {
    const { container, unmount } = render(<LiveStatus of={of} />);
    const text = container.textContent;
    unmount();
    return text;
  };

  it("says how what the page follows is", () => {
    expect(said(live)).toBe("Live");
    expect(said({ loading: true, error: null })).toBe("Connecting…");
    expect(said({ ...live, fromCache: true })).toBe("Syncing…");
    expect(said({ ...live, status: "reconnecting" })).toBe("Reconnecting…");
    expect(said({ loading: false, error: null })).toBe("Live");
  });

  it("shows the worst of several, and why", () => {
    const failed = { ...live, error: new FlamingoError("RULE_DENIED", "Members only."), status: "error" };
    expect(said([live, { loading: true, error: null }])).toBe("Connecting…");
    render(<LiveStatus of={[live, failed]} />);
    expect(screen.getByRole("status").textContent).toBe("Not in sync");
    expect(screen.getByTitle("Members only.")).toBeTruthy();
  });
});

it("says an alert at once, and a notice when there is time", () => {
  render(<><Alert variant="destructive"><AlertTitle>On fire</AlertTitle></Alert><Alert role="status">Fine</Alert></>);
  expect(screen.getByRole("alert").textContent).toBe("On fire");
  expect(screen.getByRole("status").textContent).toBe("Fine");
});

describe("useApi and ConnectApi", () => {
  function Week() {
    const calendar = useApi("calendar", { reason: "Show your week" });
    return (
      <>
        <ConnectApi api={calendar}>These events are made up.</ConnectApi>
        {calendar.ready && <button onClick={() => calendar.disconnect.run()}>Sign out of {calendar.name}</button>}
      </>
    );
  }

  it("asks for the access that is missing, and is gone once there is", async () => {
    const user = userEvent.setup();
    const fake = fakeSite();
    fake.setApi({ id: "calendar", name: "Google Calendar", grantState: "needs_connect" });
    await renderApp(Week, { fake });
    expect(screen.getByText("These events are made up.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Connect Google Calendar" }));
    expect(fake.asked).toEqual([{ reason: "Show your week" }]);
    await user.click(await screen.findByRole("button", { name: "Sign out of Google Calendar" }));
    expect(await screen.findByRole("button", { name: "Connect Google Calendar" })).toBeTruthy();
  });

  it("says that someone else has to allow it, and sees when they have", async () => {
    const user = userEvent.setup();
    const fake = fakeSite();
    fake.setApi({ id: "calendar", name: null, grantState: "needs_grant" });
    await renderApp(Week, { fake });
    expect(screen.getByRole("status").textContent).toContain("has to allow it first");
    expect(screen.getByRole("button", { name: "Set up calendar" })).toBeTruthy();
    fake.setApi({ id: "calendar", name: null, grantState: "ready" });
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("button", { name: "Sign out of calendar" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  });
});

describe("Sidebar", () => {
  /** A window that is narrow, or not, as long as the test says. */
  function width(narrow: boolean) {
    const listeners = new Set<() => void>();
    const state = { narrow };
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return state.narrow && query.includes("max-width");
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }));
    return (next: boolean) => {
      state.narrow = next;
      listeners.forEach((listener) => listener());
    };
  }

  const Desk = ({ onGo = () => {} }: { onGo?: () => void }) => (
    <SidebarProvider>
      <Sidebar aria-label="Workspace">
        <SidebarContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton isActive onClick={onGo}>Inbox</SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton render={<a href="/archive" />}>Archive</SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarContent>
      </Sidebar>
      <SidebarInset>
        <SidebarTrigger />
      </SidebarInset>
    </SidebarProvider>
  );

  it("is beside the content, until its button hides it", async () => {
    width(false);
    const user = userEvent.setup();
    render(<Desk />);
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    expect(within(sidebar).getByRole("button", { name: "Inbox" }).getAttribute("aria-current")).toBe("page");
    expect(within(sidebar).getByRole("link", { name: "Archive" }).getAttribute("href")).toBe("/archive");
    const trigger = screen.getByRole("button", { name: "Sidebar" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await user.click(trigger);
    expect(screen.queryByRole("complementary")).toBeNull();
    await user.click(trigger);
    expect(screen.getByRole("complementary")).toBeTruthy();
  });

  it("is a panel where there is no room, which closes behind what one chooses", async () => {
    const resize = width(true);
    const user = userEvent.setup();
    const go = vi.fn();
    render(<Desk onGo={go} />);
    expect(screen.queryByText("Inbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Sidebar" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Workspace" })).getByRole("button", { name: "Inbox" }));
    expect(go).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => resize(false));
    expect(screen.getByRole("complementary")).toBeTruthy();
  });

  it("says where its parts belong", () => {
    expect(() => render(<SidebarTrigger />)).toThrow("belong in a <SidebarProvider>");
  });
});
