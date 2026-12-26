import { createFileRoute } from "flamingo/router";

// No issue is open: there is only what __root.tsx has around every page.
export const Route = createFileRoute("/")({ component: () => null });
