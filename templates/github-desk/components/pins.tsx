import { Button, op, useAction, useLive, useSite } from "flamingo/react";
import Pin from "flamingo/icons/pin";
import PinOff from "flamingo/icons/pin-off";
import { recordId } from "@/lib/github";

/** The pinned repositories, live from the `pins` collection. */
export const usePins = () => useLive<{ repo: string }>("pins", { limit: 100 });

export function PinButton({ repo }: { repo: string }) {
  const { db } = useSite();
  const pins = db.collection("pins");
  const id = recordId(repo);
  const pinned = usePins().byId.has(id);
  const pin = useAction(() => pins.create({ repo, pinnedAt: op.serverTimestamp() }, { id }), { success: `Pinned ${repo}` });
  const unpin = useAction(() => pins.delete(id), { success: `Unpinned ${repo}` });

  return (
    <Button variant="outline" onClick={() => (pinned ? unpin : pin).run()}>
      {pinned ? <PinOff /> : <Pin />}
      {pinned ? "Unpin" : "Pin"}
    </Button>
  );
}
