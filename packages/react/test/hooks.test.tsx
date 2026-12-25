import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAction, useEnv, useLocation, usePresence, useSite, useViewer, type Action } from "../src/index.ts";
import { fakeSite } from "./support/fake-site.ts";
import { renderApp } from "./support/render-app.tsx";

const text = () => screen.getByTestId("out").textContent;

describe("useSite, useViewer and useLocation", () => {
  it("know the site before the app renders", async () => {
    const App = () => {
      const { site } = useSite();
      return <p data-testid="out">{useViewer().name} {site.viewer.uid}</p>;
    };
    await renderApp(App);
    expect(text()).toBe("Ada usr_1");
  });

  it("follow navigation", async () => {
    const App = () => <p data-testid="out">{useLocation().path}</p>;
    const { fake } = await renderApp(App);
    expect(text()).toBe("/");
    act(() => fake.client.site.navigate("/tasks/42"));
    expect(text()).toBe("/tasks/42");
  });
});

describe("useEnv", () => {
  it("waits for the connection, which all components share", async () => {
    const fake = fakeSite();
    const env = vi.fn(async () => ({ TRACKER: { name: "tracker" } }));
    fake.setEnv(env);
    const Part = () => <>{(useEnv<{ TRACKER: { name: string } }>().TRACKER as unknown as { name: string }).name}</>;
    await renderApp(() => <p data-testid="out"><Part /> <Part /></p>, { fake, strict: true });
    expect(text()).toBe("tracker tracker");
    expect(env).toHaveBeenCalledTimes(1);
  });

  it("can be tried again after it failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = fakeSite();
    fake.setEnv(async () => {
      throw new Error("No connection.");
    });
    const App = () => <p data-testid="out">{useEnv().CALLER ? "there" : ""}</p>;
    await renderApp(App, { fake });
    expect(screen.getByRole("alert").textContent).toContain("No connection.");
    fake.setEnv(async () => ({ CALLER: {} }));
    await act(async () => screen.getByRole("button", { name: "Try again" }).click());
    expect(text()).toBe("there");
  });
});

describe("useAction", () => {
  async function renderAction(run: (value: number) => unknown, success?: string) {
    let action!: Action<[number]>;
    await renderApp(() => {
      action = useAction(run, { success });
      return <p data-testid="out">{String(action.pending)} {action.error?.message}</p>;
    });
    return { run: (value: number) => action.run(value), current: () => action };
  }

  it("is pending while any run is under way", async () => {
    const finish: (() => void)[] = [];
    const action = await renderAction(() => new Promise<void>((resolve) => finish.push(resolve)));
    const runs: Promise<boolean>[] = [];
    act(() => void runs.push(action.run(1), action.run(2)));
    expect(text()).toBe("true ");
    await act(async () => finish[0]!());
    expect(text()).toBe("true ");
    await act(async () => finish[1]!());
    expect(text()).toBe("false ");
    expect(await Promise.all(runs)).toEqual([true, true]);
  });

  it("shows why it failed, and clears that on the next run", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let fail = true;
    const action = await renderAction(async () => {
      if (fail) throw new Error("Out of paint.");
    }, "Painted");
    const { run } = action.current();
    let worked: boolean | undefined;
    await act(async () => void (worked = await action.run(1)));
    expect(worked).toBe(false);
    expect(text()).toBe("false Out of paint.");
    expect(screen.getByRole("alert").textContent).toBe("Out of paint.");
    fail = false;
    await act(async () => void (worked = await action.run(1)));
    expect(worked).toBe(true);
    expect(text()).toBe("false ");
    expect(screen.getByText("Painted", { selector: ".fl-toast-title" })).toBeTruthy();
    expect(action.current().run).toBe(run);
  });

  it("runs in the event itself, and turns what it throws there into a failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: number[] = [];
    const action = await renderAction((value) => {
      calls.push(value);
      throw new Error("At once.");
    });
    let result!: Promise<boolean>;
    act(() => {
      result = action.run(7);
      expect(calls).toEqual([7]);
    });
    await act(async () => void (await result));
    expect(text()).toBe("false At once.");
  });
});

describe("usePresence", () => {
  it("joins while shown, and shares what it is told", async () => {
    let update!: (patch: { typing?: boolean }) => void;
    const App = () => {
      const room = usePresence<{ typing: boolean }>("board", { initialState: { typing: false } });
      update = room.update;
      return <p data-testid="out">{room.status} {room.others.map((peer) => String(peer.state.typing)).join()}</p>;
    };
    const { fake, unmount } = await renderApp(App);
    const [room] = fake.rooms;
    expect(room!.options).toEqual({ initialState: { typing: false } });
    act(() => room!.set({ status: "connected", others: [{ state: { typing: true } } as never] }));
    expect(text()).toBe("connected true");
    update({ typing: true });
    expect(room!.sent).toEqual([{ typing: true }]);
    unmount();
    expect(room!.closed).toBe(true);
  });
});

it("a hook outside mount() says so", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { render } = await import("@testing-library/react");
  const App = () => <>{useViewer().uid}</>;
  expect(() => render(<App />)).toThrow("useViewer() works only in components of the app that mount() renders");
});
