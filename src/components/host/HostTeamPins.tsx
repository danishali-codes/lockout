import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { qrMatrix, qrPath } from "@/lib/qr";
import { teamJoinLink } from "@/lib/room";
import type { GameTeam } from "@/lib/pbTypes";

type Props = {
  uniqueID: string;
  teams: GameTeam[];
  pins: Record<string, string>;
  onRotate: (teamId: string) => void;
};

/**
 * Each team joins on their phones with its own PIN (or its QR code, which
 * carries the PIN). Show it only to that team: anyone with a team's PIN can
 * buzz as them. "New PIN" signs out every phone using the old one.
 */
export default function HostTeamPins({ uniqueID, teams, pins, onRotate }: Props) {
  const [shown, setShown] = useState<string | null>(null);
  const [qrFor, setQrFor] = useState<string | null>(null);
  const qrTeam = teams.find((t) => t.id === qrFor);
  const qrPin = qrFor ? pins[qrFor] : "";
  const link = qrTeam && qrPin ? teamJoinLink(window.location.origin, uniqueID, qrPin) : "";
  const qr = useMemo(() => (link ? qrPath(qrMatrix(link)) : null), [link]);

  return (
    <section className="bg-card/60 backdrop-blur-md p-4 rounded-2xl border border-border/50 shadow-lg" aria-labelledby="team-pins-heading" data-testid="team-pins">
      <h3 id="team-pins-heading" className="text-lg font-bold mb-1">Team join PINs</h3>
      <p className="text-xs text-muted-foreground mb-3">
        Phones join at <span className="font-mono">/game/{uniqueID}</span> with their team's PIN. Show each PIN only to its team.
      </p>
      <ul className="space-y-2">
        {teams.map((t) => {
          const pin = pins[t.id];
          const visible = shown === t.id;
          return (
            <li key={t.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold min-w-24 truncate">{t.emoji ? `${t.emoji} ` : ""}{t.name}</span>
              <span className="font-mono tracking-widest bg-background/60 px-2 py-1 rounded" data-testid={`team-pin-${t.name}`} aria-live="polite">
                {pin ? (visible ? pin : "••••••") : "…"}
              </span>
              <Button size="sm" variant="ghost" onClick={() => setShown(visible ? null : t.id)} disabled={!pin} aria-label={`${visible ? "Hide" : "Show"} PIN for ${t.name}`}>
                {visible ? "Hide" : "Show"}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setQrFor(t.id)} disabled={!pin} aria-label={`QR code for ${t.name}`}>
                QR
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onRotate(t.id)} disabled={!pin} aria-label={`New PIN for ${t.name}`}>
                New PIN
              </Button>
            </li>
          );
        })}
      </ul>
      {qr && qrTeam && (
        <div
          className="fixed inset-0 z-50 bg-background/85 backdrop-blur-md flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`Join QR code for ${qrTeam.name}`}
          onClick={() => setQrFor(null)}
          onKeyDown={(e) => e.key === "Escape" && setQrFor(null)}
        >
          <div className="bg-card border border-border rounded-2xl p-6 text-center space-y-3 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <p className="font-bold text-lg">{qrTeam.emoji ? `${qrTeam.emoji} ` : ""}{qrTeam.name}</p>
            <svg viewBox={`0 0 ${qr.size} ${qr.size}`} className="w-72 h-72 bg-white rounded-lg" shapeRendering="crispEdges" role="img" aria-label={`QR code to join as ${qrTeam.name}`}>
              <path d={qr.d} fill="#000" />
            </svg>
            <p className="font-mono text-2xl tracking-[0.3em]">{qrPin}</p>
            <Button variant="brand" onClick={() => setQrFor(null)} autoFocus>
              Close
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
