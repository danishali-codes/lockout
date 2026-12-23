// Room context for PocketBase requests.
//
// The server only returns a game's data (game record, teams, buzzes, revealed
// answers, wagers) to callers that send the exact game code in the
// `X-Lockout-Game` header, so games can't be listed or guessed. Co-hosts also
// send their secret code in `X-Cohost-Code`. REST calls get the headers from
// `pb.beforeSend`; realtime subscriptions need them in their options, so use
// `roomOptions()` there.

let roomCode: string | null = null;
let cohostCode: string | null = null;

export function setRoom(code: string | null | undefined, cohost?: string | null) {
  roomCode = code ? code.toUpperCase() : null;
  cohostCode = cohost || null;
}

export function currentRoom() {
  return { code: roomCode, cohost: cohostCode };
}

export function roomHeaders(): Record<string, string> {
  const h: Record<string, string> = {};
  if (roomCode) h["x-lockout-game"] = roomCode;
  if (cohostCode) h["x-cohost-code"] = cohostCode;
  return h;
}

/** Options for `collection(...).subscribe()` so realtime uses the room's access. */
export function roomOptions<T extends Record<string, unknown>>(extra?: T): T & { headers: Record<string, string> } {
  return { ...(extra as T), headers: { ...roomHeaders(), ...((extra?.headers as Record<string, string>) ?? {}) } };
}

// ------------------------------------------------------------ team sessions
// A phone's team session token, per game code. Stored in localStorage so a
// reload or a sleeping phone keeps its team; never put in a URL.

const sessionKey = (code: string) => `lockout-team-session-${code.toUpperCase()}`;

export type TeamSession = { token: string; teamId: string; teamName: string };

export function loadTeamSession(code: string | undefined): TeamSession | null {
  if (!code) return null;
  try {
    const raw = localStorage.getItem(sessionKey(code));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.token === "string" && typeof parsed.teamId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function saveTeamSession(code: string, session: TeamSession | null) {
  try {
    if (session) localStorage.setItem(sessionKey(code), JSON.stringify(session));
    else localStorage.removeItem(sessionKey(code));
  } catch {
    /* storage unavailable: the session lasts until reload */
  }
}

// ------------------------------------------------------------ co-host code
// Co-host links carry the code in the URL fragment (#cohost=...), which
// browsers never send to servers or logs. Older links used ?cohost=...; both
// are read once, kept in sessionStorage, and removed from the address bar.

const cohostKey = (code: string) => `lockout-cohost-${code.toUpperCase()}`;

export function readCohostCode(gameCode: string | undefined, location: { search: string; hash: string }): string | null {
  if (!gameCode) return null;
  const fromHash = new URLSearchParams(location.hash.replace(/^#/, "")).get("cohost");
  const fromQuery = new URLSearchParams(location.search).get("cohost");
  const fromUrl = (fromHash || fromQuery || "").trim();
  if (fromUrl) {
    try { sessionStorage.setItem(cohostKey(gameCode), fromUrl); } catch { /* storage unavailable */ }
    return fromUrl;
  }
  try {
    return sessionStorage.getItem(cohostKey(gameCode));
  } catch {
    return null;
  }
}

export function cohostLink(origin: string, gameCode: string, code: string) {
  return `${origin}/game/${gameCode}/host#cohost=${encodeURIComponent(code)}`;
}

/** A phone link that joins a specific team: the PIN stays in the fragment. */
export function teamJoinLink(origin: string, gameCode: string, pin: string) {
  return `${origin}/game/${gameCode}#pin=${encodeURIComponent(pin)}`;
}

export function readPinFromHash(hash: string): string | null {
  const pin = new URLSearchParams(hash.replace(/^#/, "")).get("pin");
  return pin ? pin.trim().toUpperCase() : null;
}
