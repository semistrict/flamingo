import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useEnv, useLoad, useLocation, useWatch, type LoadResult } from "../src/index.ts";
import { FakeEnv, fakeSite } from "./support/fake-site.ts";
import { renderApp } from "./support/render-app.tsx";

const text = () => screen.getByTestId("out").textContent;

describe("useLoad", () => {
  /** An app that loads what the test answers, for the key that the address says. */
  async function renderLoad() {
    const asked: { path: string; signal: AbortSignal; answer(value: string): void; fail(cause: unknown): void }[] = [];
    let result!: LoadResult<string>;
    const { fake, unmount } = await renderApp(() => {
      const { path } = useLocation();
      result = useLoad(path !== "/nothing" && { path }, (signal) => new Promise<string>((answer, fail) => asked.push({ path, signal, answer, fail })));
      return <p data-testid="out">{[result.loading ? "loading" : "", result.data, result.error?.message].filter(Boolean).join(" ")}</p>;
    });
    const go = (path: string) => act(() => fake.client.site.navigate(path));
    return { asked, go, unmount, reload: () => act(() => result.reload()) };
  }

  it("asks once, and again when told to, showing what it has meanwhile", async () => {
    const { asked, reload } = await renderLoad();
    expect(text()).toBe("loading");
    await act(async () => asked[0]!.answer("one"));
    expect(text()).toBe("one");
    await reload();
    expect(text()).toBe("loading one");
    await act(async () => asked[1]!.answer("two"));
    expect(text()).toBe("two");
    expect(asked).toHaveLength(2);
  });

  it("asks for what the key says now, and leaves out a late answer", async () => {
    const { asked, go } = await renderLoad();
    go("/b");
    expect(text()).toBe("loading");
    expect(asked.map(({ path, signal }) => [path, signal.aborted])).toEqual([["/", true], ["/b", false]]);
    await act(async () => asked[1]!.answer("b"));
    await act(async () => asked[0]!.answer("late"));
    expect(text()).toBe("b");
    go("/c");
    expect(text()).toBe("loading");
    go("/nothing");
    expect(text()).toBe("");
    expect(asked).toHaveLength(3);
  });

  it("says why it failed, until it is tried again", async () => {
    const { asked, reload } = await renderLoad();
    await act(async () => asked[0]!.answer("one"));
    await reload();
    await act(async () => asked[1]!.fail(new Error("GitHub 500")));
    expect(text()).toBe("one GitHub 500");
    await reload();
    expect(text()).toBe("loading one");
  });

  it("logs a bug, but not what stopping it throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { asked, go, unmount } = await renderLoad();
    go("/b");
    await act(async () => asked[0]!.fail(asked[0]!.signal.reason));
    expect(log).not.toHaveBeenCalled();
    const bug = new TypeError("undefined is not a function");
    await act(async () => asked[1]!.fail(bug));
    expect(log).toHaveBeenCalledExactlyOnceWith(bug);
    unmount();
    expect(asked[1]!.signal.aborted).toBe(true);
  });
});

describe("useWatch", () => {
  class Polls extends FakeEnv {
    readonly watches: { topic: string; push(value: string): void; closed: boolean }[] = [];
    refusal: Error | null = null;

    watch = async (topic: string, push: (value: string) => void) => {
      this.call();
      if (this.refusal) throw this.refusal;
      const watch = { topic, push, closed: false };
      this.watches.push(watch);
      return { close: () => void (watch.closed = true) };
    };
  }

  async function renderWatch({ strict = false, refusal = null as Error | null } = {}) {
    const fake = fakeSite();
    const envs = [new Polls("first"), new Polls("second")];
    envs[0]!.refusal = refusal;
    let opened = 0;
    fake.setEnv(async () => envs[opened++]!);
    const view = await renderApp(() => {
      const env = useEnv() as unknown as Polls;
      const { path } = useLocation();
      const { data, error, loading } = useWatch<string>(path !== "/nothing" && path, (push) => env.watch(path, push));
      return <p data-testid="out">{[loading ? "loading" : "", data, error?.message].filter(Boolean).join(" ")}</p>;
    }, { fake, strict });
    return { ...view, envs, go: (path: string) => act(async () => fake.client.site.navigate(path)) };
  }
  const comeOnline = () => act(async () => void window.dispatchEvent(new Event("online")));

  it("shows what is pushed, and closes with the component", async () => {
    const { envs: [env], unmount } = await renderWatch();
    expect(text()).toBe("loading");
    act(() => env!.watches[0]!.push("one"));
    act(() => env!.watches[0]!.push("two"));
    expect(text()).toBe("two");
    await act(async () => unmount());
    expect(env!.watches.map(({ closed }) => closed)).toEqual([true]);
  });

  it("leaves none open when React runs effects twice", async () => {
    const { envs: [env] } = await renderWatch({ strict: true });
    expect(env!.watches.filter(({ closed }) => !closed)).toHaveLength(1);
  });

  it("follows what the key says now", async () => {
    const { envs: [env], go } = await renderWatch();
    act(() => env!.watches[0]!.push("one"));
    await go("/b");
    expect(text()).toBe("loading");
    act(() => env!.watches[0]!.push("late"));
    expect(text()).toBe("loading");
    act(() => env!.watches[1]!.push("b"));
    expect(text()).toBe("b");
    await go("/nothing");
    expect(text()).toBe("");
    expect(env!.watches.map(({ topic, closed }) => [topic, closed])).toEqual([["/", true], ["/b", true]]);
  });

  it("follows again after a lost connection, and shows what it had until then", async () => {
    const { envs: [first, second] } = await renderWatch();
    act(() => first!.watches[0]!.push("one"));
    first!.broken = true;
    await comeOnline();
    expect(text()).toBe("one");
    act(() => second!.watches[0]!.push("two"));
    expect(text()).toBe("two");
  });

  it("says why it was refused, until there is another connection", async () => {
    const { envs: [first, second] } = await renderWatch({ refusal: new Error("Sign in to follow polls") });
    expect(text()).toBe("Sign in to follow polls");
    first!.broken = true;
    await comeOnline();
    expect(text()).toBe("loading");
    act(() => second!.watches[0]!.push("one"));
    expect(text()).toBe("one");
  });
});
