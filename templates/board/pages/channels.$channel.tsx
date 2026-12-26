import { createFileRoute } from "flamingo/router";
import { Stream } from "@/components/stream";

export const Route = createFileRoute("/channels/$channel")({ component: Channel });

/** One channel, or with a prefix such as "www/", all of those below it. */
function Channel() {
  const { channel } = Route.useParams();
  return <Stream key={channel} channel={channel} />;
}
