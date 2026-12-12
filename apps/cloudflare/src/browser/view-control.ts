import type { ViewAction, ViewResult, ViewState } from "@flamingo/protocol";
import { evaluatePageExpression } from "./page-expression.ts";

type Control = Extract<ViewAction, { action: "click" | "eval" }>;

export async function controlPage(
  request: Control,
  resolve: (ref: string) => Element | null,
  state: () => ViewState,
): Promise<ViewResult> {
  let element: Element | undefined;
  if ("selector" in request) {
    try {
      const matches = document.querySelectorAll(request.selector);
      if (matches.length !== 1) return { error: "Choose a selector matching exactly one element." };
      element = matches[0]!;
    } catch {
      return { error: "Invalid CSS selector." };
    }
  } else if (request.ref) {
    element = resolve(request.ref) ?? undefined;
    if (!element) return { error: "Unknown or stale element. Take a fresh view snapshot." };
  }

  let timer: number | undefined;
  const timeout = new Error("Page evaluation timed out. The operation may still complete.");
  try {
    if (request.action === "click") {
      if (!(element instanceof HTMLElement) || !element.getClientRects().length ||
          getComputedStyle(element).visibility !== "visible" || element.closest("[inert], [hidden]")) {
        return { error: "Choose a visible HTML element." };
      }
      if (element.matches(":disabled") || element.closest('[aria-disabled="true"]')) {
        return { error: "That element is disabled." };
      }
      element.scrollIntoView({
        block: "nearest", inline: "nearest",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
      element.click();
      return { state: { ...state(), clicked: true } };
    }

    // Bound the wait below the socket's reply deadline. An action already
    // dispatched into a page cannot be rolled back when its caller times out.
    const value = await Promise.race([
      evaluatePageExpression(request.expression, element),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(timeout), request.timeoutMs);
      }),
    ]);
    const valueJson = JSON.stringify(value ?? null);
    if (valueJson === undefined) return { error: "Return a JSON value from the page." };
    if (valueJson.length > 32768) return { error: "Result exceeds 32,768 characters. Return a smaller value." };
    return { state: { ...state(), valueJson } };
  } catch (error) {
    if (error === timeout) return { error: timeout.message, timedOut: true };
    const message = error instanceof Error ? error.message : String(error);
    return { error: ("Page " + request.action + " failed. " + message).slice(0, 256) };
  } finally {
    clearTimeout(timer);
  }
}
