import { useEffect, useMemo, useRef, useState } from "react";
import pb from "@/pb";
import { roomOptions } from "@/lib/room";
import { currentQueue, type Buzz } from "@/lib/buzzes";

/**
 * Live buzz queue for one game and round, in server order.
 *
 * Subscribes once per game (and again when `reloadKey` changes, e.g. after a
 * reconnect) and prunes buzzes from earlier rounds so the list stays bounded.
 */
export function useBuzzes(gameId: string | undefined, round: number, reloadKey = 0) {
  const [all, setAll] = useState<Buzz[]>([]);
  const roundRef = useRef(round);
  roundRef.current = round;

  const add = (incoming: Buzz[]) =>
    setAll((prev) => {
      const minRound = roundRef.current;
      const byId = new Map(prev.filter((x) => x.round >= minRound).map((x) => [x.id, x]));
      for (const x of incoming) {
        if (x.round >= minRound) byId.set(x.id, x);
      }
      return [...byId.values()];
    });

  useEffect(() => {
    setAll((prev) => prev.filter((x) => x.round >= round));
  }, [round]);

  useEffect(() => {
    setAll([]);
    if (!gameId) return;
    let cancelled = false;
    let unsubscribe: (() => Promise<void>) | null = null;

    (async () => {
      unsubscribe = await pb.collection("buzzes").subscribe<Buzz>(
        "*",
        (e) => {
          if (cancelled || e.record.game !== gameId) return;
          if (e.action === "delete") setAll((prev) => prev.filter((x) => x.id !== e.record.id));
          else add([e.record]);
        },
        roomOptions({ filter: pb.filter("game = {:game}", { game: gameId }) })
      );
      if (cancelled) unsubscribe().catch(() => {});
    })().catch((err) => console.error("Failed to subscribe to buzzes:", err));

    return () => {
      cancelled = true;
      unsubscribe?.().catch(() => {});
    };
  }, [gameId, reloadKey]);

  // Load what's already there for this round (after a reload, or a late join).
  useEffect(() => {
    if (!gameId) return;
    let cancelled = false;
    pb.collection("buzzes")
      .getFullList<Buzz>({ filter: pb.filter("game = {:game} && round = {:round}", { game: gameId, round }), sort: "created,id" })
      .then((list) => { if (!cancelled) add(list); })
      .catch((err) => console.error("Failed to load buzzes:", err));
    return () => { cancelled = true; };
  }, [gameId, round, reloadKey]);

  return useMemo(() => currentQueue(all, round), [all, round]);
}
