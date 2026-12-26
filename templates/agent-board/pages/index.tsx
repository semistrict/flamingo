import { createFileRoute } from "flamingo/router";
import { Columns } from "@/components/columns";

export const Route = createFileRoute("/")({ component: Everything });

/** The tasks of every channel. */
function Everything() {
  return <Columns />;
}
