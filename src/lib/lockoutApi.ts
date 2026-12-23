// Client for the Lockout server routes (pb_hooks/lockout.pb.js).
import type PocketBase from "pocketbase";
import type { BoardQuestion, GameRecord } from "./pbTypes";
import { roomHeaders } from "./room";

export type TeamView = { id: string; name: string; color?: string; emoji?: string };

/** Stable reason code from a Lockout API error (e.g. "buzzers_locked"), if any. */
export function errorCode(err: unknown): string | null {
  const data = (err as { response?: { data?: { code?: { code?: string } } } })?.response?.data;
  return data?.code?.code ?? null;
}

export function errorStatus(err: unknown): number {
  return (err as { status?: number })?.status ?? 0;
}

export function errorMessage(err: unknown, fallback: string): string {
  const msg = (err as { response?: { message?: string } })?.response?.message;
  return msg && errorStatus(err) >= 400 && errorStatus(err) < 500 ? msg : fallback;
}

const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { "content-type": "application/json" } });

export function joinWithPin(pb: PocketBase, code: string, pin: string) {
  return pb.send<{ token: string; game: string; team: TeamView }>("/api/lockout/join", {
    method: "POST",
    ...json({ code, pin }),
  });
}

const teamHeaders = (token: string) => ({ "x-lockout-team": token, "content-type": "application/json" });

export function checkSession(pb: PocketBase, token: string) {
  return pb.send<{ game: string; team: TeamView }>("/api/lockout/session", { headers: { "x-lockout-team": token } });
}

export function leaveSession(pb: PocketBase, token: string) {
  return pb.send("/api/lockout/leave", { method: "POST", headers: teamHeaders(token), body: "{}" });
}

export function sendBuzz(pb: PocketBase, token: string, round: number) {
  return pb.send<{ ok: boolean; round: number }>("/api/lockout/buzz", {
    method: "POST",
    headers: teamHeaders(token),
    body: JSON.stringify({ round }),
  });
}

export function sendAnswer(pb: PocketBase, token: string, question: string, round: number, value: string) {
  return pb.send<{ ok: boolean; value: string }>("/api/lockout/answer", {
    method: "POST",
    headers: teamHeaders(token),
    body: JSON.stringify({ question, round, value }),
  });
}

export function sendWager(pb: PocketBase, token: string, amount: number) {
  return pb.send<{ ok: boolean; amount: number }>("/api/lockout/wager", {
    method: "POST",
    headers: teamHeaders(token),
    body: JSON.stringify({ amount }),
  });
}

export function requestRegistration(
  pb: PocketBase,
  code: string,
  reg: { name: string; emoji?: string; color?: string; members?: string[] }
) {
  return pb.send<{ id: string; secret: string; status: string }>("/api/lockout/registrations", {
    method: "POST",
    ...json({ code, ...reg }),
  });
}

export function registrationStatus(pb: PocketBase, id: string, secret: string) {
  return pb.send<{ status: "pending" | "approved" | "rejected"; token?: string; team?: TeamView; claimed?: boolean }>(
    `/api/lockout/registrations/${encodeURIComponent(id)}`,
    { headers: { "x-lockout-registration": secret } }
  );
}

// ------------------------------------------------------------ host / co-host

const admin = (code: string, path: string) => `/api/lockout/games/${encodeURIComponent(code)}${path}`;

export type HostBoard = { categories: string[]; questions: (BoardQuestion & { sourceId?: string; mediaRef?: string })[][] };

export function fetchHostBoard(pb: PocketBase, code: string) {
  return pb.send<HostBoard>(admin(code, "/board"), { headers: roomHeaders() });
}

export function editBoardQuestion(pb: PocketBase, code: string, tileId: string, question: string, answer: string) {
  return pb.send(admin(code, `/board/${encodeURIComponent(tileId)}`), {
    method: "PATCH",
    headers: { ...roomHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ question, answer }),
  });
}

export function fetchTeamPins(pb: PocketBase, code: string) {
  return pb.send<{ pins: Record<string, string> }>(admin(code, "/pins"), { headers: roomHeaders() });
}

export function rotateTeamPin(pb: PocketBase, code: string, teamId: string) {
  return pb.send<{ team: string; pin: string }>(admin(code, `/teams/${encodeURIComponent(teamId)}/rotate-pin`), {
    method: "POST",
    headers: { ...roomHeaders(), "content-type": "application/json" },
    body: "{}",
  });
}

export function decideRegistration(pb: PocketBase, code: string, id: string, approve: boolean) {
  return pb.send<{ status: string; team?: string }>(admin(code, `/registrations/${encodeURIComponent(id)}/${approve ? "approve" : "reject"}`), {
    method: "POST",
    headers: { ...roomHeaders(), "content-type": "application/json" },
    body: "{}",
  });
}

export function changeScoresOnServer(
  pb: PocketBase,
  code: string,
  change: { deltas?: Record<string, number>; patch?: Record<string, unknown>; undo?: boolean; expectRev?: number }
) {
  return pb.send<GameRecord>(admin(code, "/scores"), {
    method: "POST",
    headers: { ...roomHeaders(), "content-type": "application/json" },
    body: JSON.stringify(change),
  });
}
