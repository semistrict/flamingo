import { useEffect, useState } from "react";
import { act, render, screen } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MountedApp } from "../src/app/mount.tsx";
import { useAction, useEnv, useLive, useLocation, usePresence, useSite, useViewer, type Action, type ActionOptions } from "../src/index.ts";
import { FakeEnv, fakeSite } from "./support/fake-site.ts";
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

  it("is read the way React wants, when it takes a moment", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = fakeSite();
    fake.setEnv(() => new Promise((resolve) => setTimeout(resolve, 5, { CALLER: {} })));
    const App = () => <p data-testid="out">{useEnv().CALLER ? "there" : ""}</p>;
    // As in a browser: act() renders differently, and React's complaint would not come.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const container = document.createElement("div");
    const root = createRoot(container);
    root.render(<MountedApp app={App} connect={async () => fake.client} />);
    await vi.waitFor(() => expect(container.textContent).toBe("there"));
    root.unmount();
    vi.unstubAllGlobals();
    expect(log).not.toHaveBeenCalled();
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

  describe("after its connection broke", () => {
    /** An app that uses `env`: its second connection says "second". */
    async function renderEnv() {
      const fake = fakeSite();
      const first = new FakeEnv("first");
      const open = vi.fn(async () => first).mockResolvedValueOnce(first).mockResolvedValue(new FakeEnv("second"));
      fake.setEnv(open);
      let save!: Action<[]>;
      await renderApp(() => {
        const env = useEnv();
        save = useAction(() => (env as unknown as FakeEnv).call());
        return <p data-testid="out">{env.CALLER.uid}</p>;
      }, { fake });
      expect(text()).toBe("first");
      return { first, open, save: () => act(() => save.run()) };
    }
    const comeOnline = () => act(async () => void window.dispatchEvent(new Event("online")));

    it("is replaced, and the components render with the new one", async () => {
      const { first, open } = await renderEnv();
      await comeOnline();
      expect(open).toHaveBeenCalledTimes(1);
      first.broken = true;
      const shown = screen.getByTestId("out");
      await comeOnline();
      expect(shown.textContent).toBe("second");
      expect(shown.isConnected).toBe(true);
      expect(first.closed).toBe(true);
    });

    it("stays until there is a new one", async () => {
      const { first, open } = await renderEnv();
      first.broken = true;
      open.mockRejectedValueOnce(new Error("Offline."));
      await comeOnline();
      expect(text()).toBe("first");
      await comeOnline();
      expect(text()).toBe("second");
    });

    it("is replaced when the app failed for it, so that trying again works", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const fake = fakeSite();
      const first = new FakeEnv("first");
      fake.setEnv(vi.fn(async () => new FakeEnv("second")).mockResolvedValueOnce(first));
      const App = () => {
        const env = useEnv() as unknown as FakeEnv;
        useLocation();
        env.call();
        return <p data-testid="out">{env.CALLER.uid}</p>;
      };
      await renderApp(App, { fake });
      first.broken = true;
      await act(async () => fake.client.site.navigate("/next"));
      expect(screen.getByRole("alert").textContent).toContain("Peer closed WebSocket");
      await act(async () => screen.getByRole("button", { name: "Try again" }).click());
      expect(text()).toBe("second");
    });

    it("fails the action that noticed, and the next one works", async () => {
      const { first, save } = await renderEnv();
      first.broken = true;
      expect(await save()).toBe(false);
      expect(screen.getByRole("alert").textContent).toBe("The connection to Flamingo was lost. Try again.");
      expect(await save()).toBe(true);
    });
  });
});

describe("useAction", () => {
  async function renderAction<Result>(run: (value: number) => Result, success?: ActionOptions<Awaited<Result>>["success"], options: ActionOptions = {}) {
    let action!: Action<[number]>;
    await renderApp(() => {
      action = useAction(run, { ...options, success });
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

  it("logs a bug for its author, and not a refusal", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const bug = new TypeError("undefined is not a function");
    const action = await renderAction((value) => {
      throw value ? bug : new Error("Only a lead may close it.");
    });
    await act(async () => void (await action.run(0)));
    expect(log).not.toHaveBeenCalled();
    await act(async () => void (await action.run(1)));
    expect(log).toHaveBeenCalledExactlyOnceWith(bug);
  });

  it("shows why it failed, and clears that on the next run", async () => {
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

  it("says what it made", async () => {
    const action = await renderAction(async (number) => ({ number }), ({ number }) => (number > 1 ? { title: `Created #${number}`, variant: "warning" } : null));
    await act(async () => void (await action.run(1)));
    expect(document.querySelector(".fl-toast")).toBeNull();
    await act(async () => void (await action.run(2)));
    expect(document.querySelector(".fl-toast-warning")!.textContent).toBe("Created #2");
  });

  it("leaves an error to the page that shows it in place", async () => {
    const action = await renderAction(() => Promise.reject(new Error("Two choices, please.")), "Opened", { errorToast: false });
    await act(async () => void (await action.run(1)));
    expect(text()).toBe("false Two choices, please.");
    expect(document.querySelector(".fl-toast")).toBeNull();
  });

  it("runs in the event itself, and turns what it throws there into a failure", async () => {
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

  it("stays joined, and goes on listening, while the app waits for something", async () => {
    const heard = vi.fn();
    let show!: (part: boolean) => void;
    const fake = fakeSite();
    let connect!: (env: FakeEnv) => void;
    fake.setEnv(() => new Promise((resolve) => (connect = resolve)));
    const Late = () => <>{useEnv().CALLER.uid}</>;
    const App = () => {
      const [late, setLate] = useState(false);
      show = setLate;
      const { onEvent } = usePresence("board");
      const tasks = useLive("tasks");
      useEffect(() => onEvent("wave", heard), [onEvent]);
      return <p data-testid="out">{tasks.status} {late && <Late />}</p>;
    };
    const { unmount } = await renderApp(App, { fake });
    await act(async () => show(true));
    expect(screen.getByRole("status").textContent).toContain("Connecting to Flamingo");
    fake.rooms[0]!.emit("wave");
    expect(heard).toHaveBeenCalledTimes(1);
    await act(async () => connect(new FakeEnv("late")));
    expect(text()).toBe("connecting late");
    fake.rooms[0]!.emit("wave");
    expect(heard).toHaveBeenCalledTimes(2);
    expect(fake.rooms).toHaveLength(1);
    expect(fake.queries.opened).toHaveLength(1);

    await act(async () => unmount());
    expect(fake.rooms[0]!.closed).toBe(true);
    expect(fake.queries.open).toEqual([]);
  });

  it("closes when the app goes while it waits", async () => {
    const fake = fakeSite();
    fake.setEnv(() => new Promise(() => {}));
    let show!: (part: boolean) => void;
    const Late = () => <>{useEnv().CALLER.uid}</>;
    const App = () => {
      const [late, setLate] = useState(false);
      show = setLate;
      usePresence("board");
      return late ? <Late /> : null;
    };
    const { unmount } = await renderApp(App, { fake });
    await act(async () => show(true));
    await act(async () => unmount());
    expect(fake.rooms.map(({ closed }) => closed)).toEqual([true]);
  });
});

it("a hook outside mount() says so", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const App = () => <>{useViewer().uid}</>;
  expect(() => render(<App />)).toThrow("useViewer() works only in components of the app that mount() renders");
});
