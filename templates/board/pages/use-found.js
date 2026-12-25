import { useEffect, useState } from "react";
import { useBoard } from "./board.jsx";
import { messageOf } from "./refusals.js";
import { parseFind } from "./words.js";

/**
 * The messages that match `text` (`{ records, error }`), or null until they are known. The binding
 * looks through all there are, and again when `latest`, the newest message, is another one.
 */
export function useFound(text, channel, latest) {
  const { board, db } = useBoard();
  const [found, setFound] = useState(null);
  useEffect(() => {
    if (!text) return setFound(null);
    let current = true;
    const look = async () => {
      const matches = await board.find({ ...parseFind(text), ...(channel ? { channel } : {}), limit: 100 });
      return Promise.all(matches.map(({ id }) => db.collection("messages").get(id)));
    };
    const show = (records, error) => current && setFound({ records: records.filter(Boolean), error });
    const timer = setTimeout(() => look().then((records) => show(records, null), (error) => show([], messageOf(error))), 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text, channel, latest, board, db]);
  return found;
}
