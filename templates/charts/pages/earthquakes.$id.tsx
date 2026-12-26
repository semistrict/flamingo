import { Alert, Button, Card, CardAction, CardDescription, CardHeader, CardTitle, RelativeTime } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import ExternalLink from "flamingo/icons/external-link";
import { useQuake } from "@/lib/earthquakes";

// Its name begins with that of earthquakes.tsx, so it shows inside that page, where that has its <Outlet />.
export const Route = createFileRoute("/earthquakes/$id")({ component: Earthquake });

function Earthquake() {
  const { id } = Route.useParams();
  const quake = useQuake(id);
  if (!quake) return <Alert variant="warning">This earthquake is not among those of the last seven days.</Alert>;
  return (
    <Card role="region" aria-label="Chosen earthquake">
      <CardHeader>
        <CardTitle>
          Magnitude {quake.magnitude.toFixed(1)} · {quake.place}
        </CardTitle>
        <CardDescription>
          <RelativeTime at={quake.time} />, {Math.round(quake.depth)} km deep, at {quake.latitude.toFixed(2)}°, {quake.longitude.toFixed(2)}°
        </CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" render={<a href={quake.url} target="_blank" rel="noreferrer" />}>
            <ExternalLink />
            At the USGS
          </Button>
        </CardAction>
      </CardHeader>
    </Card>
  );
}
