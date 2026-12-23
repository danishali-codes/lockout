import { beforeEach, describe, expect, it } from "vitest";
import {
  cohostLink,
  loadTeamSession,
  readCohostCode,
  readPinFromHash,
  roomHeaders,
  roomOptions,
  saveTeamSession,
  setRoom,
  teamJoinLink,
} from "./room";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => { data.delete(k); },
    setItem: (k, v) => { data.set(k, String(v)); },
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { value: memoryStorage(), configurable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: memoryStorage(), configurable: true });
  setRoom(null);
});

describe("room headers", () => {
  it("sends the upper-cased game code and the co-host code", () => {
    expect(roomHeaders()).toEqual({});
    setRoom("abc123", "SECRET");
    expect(roomHeaders()).toEqual({ "x-lockout-game": "ABC123", "x-cohost-code": "SECRET" });
    expect(roomOptions({ filter: "x" })).toEqual({ filter: "x", headers: { "x-lockout-game": "ABC123", "x-cohost-code": "SECRET" } });
  });
});

describe("team sessions", () => {
  it("are stored per game code and ignore junk", () => {
    expect(loadTeamSession("ABC")).toBeNull();
    saveTeamSession("abc", { token: "t", teamId: "team1", teamName: "One" });
    expect(loadTeamSession("ABC")).toEqual({ token: "t", teamId: "team1", teamName: "One" });
    expect(loadTeamSession("OTHER")).toBeNull();
    localStorage.setItem("lockout-team-session-BAD", "{not json");
    expect(loadTeamSession("BAD")).toBeNull();
    saveTeamSession("ABC", null);
    expect(loadTeamSession("ABC")).toBeNull();
  });
});

describe("links keep secrets out of URLs sent to servers", () => {
  it("co-host links use the fragment, and the code is remembered for the tab", () => {
    const link = cohostLink("https://lockout.test", "ABC123", "CODE");
    expect(link).toBe("https://lockout.test/game/ABC123/host#cohost=CODE");
    expect(readCohostCode("ABC123", { search: "", hash: "#cohost=CODE" })).toBe("CODE");
    expect(readCohostCode("ABC123", { search: "", hash: "" })).toBe("CODE");
    expect(readCohostCode("OTHER", { search: "", hash: "" })).toBeNull();
    // Old ?cohost= links still work.
    expect(readCohostCode("OLD1", { search: "?cohost=LEGACY", hash: "" })).toBe("LEGACY");
  });

  it("team links carry the PIN in the fragment", () => {
    expect(teamJoinLink("https://lockout.test", "ABC123", "K7P2QX")).toBe("https://lockout.test/game/ABC123#pin=K7P2QX");
    expect(readPinFromHash("#pin=k7p2qx")).toBe("K7P2QX");
    expect(readPinFromHash("")).toBeNull();
  });
});
