import { useEffect, useState } from "react";
import pb from "@/pb";
import { roomOptions } from "@/lib/room";

/**
 * All In wagers for a game as { teamId: amount }. The rules only return them
 * to the host, or to everyone once the reveal starts, so pass the phase as
 * `reloadKey` to refetch when that changes.
 */
export function useWagers(
  gameId: string | undefined,
  enabled: boolean,
  reloadKey: unknown = 0,
  cohostCode?: string | null
) {
  const [wagers, setWagers] = useState<Record<string, number>>({});

  // Start empty only for a different game. A refresh of the same game (phase
  // change, reconnect) keeps what's loaded, so the host's reveal never sees a
  // wager briefly missing and scores it as 0.
  useEffect(() => {
    setWagers({});
  }, [gameId]);

  useEffect(() => {
    if (!gameId || !enabled) return;
    let cancelled = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    // The server hides each amount from players until that team is revealed.
    const set = (team: string, amount: unknown) => {
      if (typeof amount === "number") setWagers((prev) => ({ ...prev, [team]: amount }));
    };

    (async () => {
      try {
        unsubscribe = await pb.collection("wagers").subscribe(
          "*",
          (e) => { if (e.record.game === gameId && e.action !== "delete") set(e.record.team, e.record.amount); },
          roomOptions({ filter: pb.filter("game = {:game}", { game: gameId }) })
        );
        if (cancelled) { unsubscribe?.(); return; }
        const list = await pb.collection("wagers").getFullList({
          filter: pb.filter("game = {:game}", { game: gameId }),
          });
        if (!cancelled) for (const w of list) set(w.team, w.amount);
      } catch (err) {
        console.error("Failed to load wagers:", err);
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.().catch(() => {});
    };
  }, [gameId, enabled, reloadKey, cohostCode]);

  return wagers;
}
