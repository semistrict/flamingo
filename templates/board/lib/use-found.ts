import { useEffect, useState } from "react";
import type { MessageDoc } from "@/bindings/board";
import { useBoard } from "@/components/board";
import type { Message } from "@/lib/records";
import { messageOf } from "@/lib/refusals";
import { parseFind } from "@/lib/words";

interface Found {
  records: Message[];
  error: string | null;
}

/**
 * The messages that match `text`, or null until they are known. The binding looks through all there
 * are, and again when `latest`, the newest message, is another one.
 */
export function useFound(text: string | undefined, channel: string | undefined, latest: string | undefined): Found | null {
  const { board, db } = useBoard();
  const [found, setFound] = useState<Found | null>(null);
  useEffect(() => {
    if (!text) return setFound(null);
    let current = true;
    const look = async () => {
      const matches: { id: string }[] = await board.find({ ...parseFind(text), ...(channel ? { channel } : {}), limit: 100 });
      const records = await Promise.all(matches.map(({ id }) => db.collection<MessageDoc>("messages").get(id)));
      return records.filter((record) => record !== null);
    };
    const show = (found: Found) => current && setFound(found);
    const timer = setTimeout(
      () => look().then((records) => show({ records, error: null }), (error) => show({ records: [], error: messageOf(error) })),
      250,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text, channel, latest, board, db]);
  return found;
}
