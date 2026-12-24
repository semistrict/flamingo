import { useEffect } from "react";
import { keepSessionFresh } from "./session-refresh.ts";

/** Keep the signed-in viewer's browser session renewed while a Console page is open. */
export function useSessionRefresh(signedIn: boolean): void {
  useEffect(() => (signedIn ? keepSessionFresh() : undefined), [signedIn]);
}
