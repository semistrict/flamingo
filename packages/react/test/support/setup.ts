import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// Without globals, the library does not clean up by itself.
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
