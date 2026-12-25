import { onTestFinished, vi } from "vitest";

/** Has the page used with a finger, as on a phone, until the test is over. */
export function withFinger(): void {
  const media = (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} });
  const spy = vi.spyOn(window, "matchMedia").mockImplementation((query) => media(query) as unknown as MediaQueryList);
  onTestFinished(() => spy.mockRestore());
}
