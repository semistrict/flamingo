import { createFileRoute } from "flamingo/router";
import { Columns } from "@/components/columns";

export const Route = createFileRoute("/channels/$channel")({ component: Channel });

/** The tasks of one channel, such as /channels/dev. */
function Channel() {
  const { channel } = Route.useParams();
  return <Columns channel={channel} />;
}
