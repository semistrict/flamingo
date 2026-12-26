import { createFileRoute } from "flamingo/router";
import { Stream } from "@/components/stream";

/** Everyone's latest, across every channel. */
export const Route = createFileRoute("/")({ component: () => <Stream /> });
