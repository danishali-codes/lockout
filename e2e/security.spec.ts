// Direct API abuse tests for the public-internet security model (SECURITY.md).
// Everything here talks to the throwaway PocketBase the way an untrusted
// client would: plain REST, realtime and /api/lockout/* routes, no UI.
import { test, expect } from "@playwright/test";
import type PocketBase from "pocketbase";
import {
  HOST_EMAIL,
  HOST_PASSWORD,
  PB_URL,
  TEAMS,
  adminPb,
  createGameViaApi,
  expectRejected,
  guestPb,
  joinTeam,
  lockoutApi,
  makeUser,
  roomPb,
  teamAction,
  teamPins,
  userPb,
} from "./helpers";

type Tile = { id: string; question: string; answer: string; value: number; sourceId?: string; questionType?: string; options?: string[] };

async function hostBoard(host: PocketBase, code: string): Promise<{ categories: string[]; questions: Tile[][] }> {
  const res = await lockoutApi(`/games/${code}/board`, { auth: host });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

/** Opens the realtime stream and subscribes to topics; collects every record message. */
async function listen(topics: { topic: string; headers?: Record<string, string> }[], authToken?: string) {
  const controller = new AbortController();
  const res = await fetch(`${PB_URL}/api/realtime`, { signal: controller.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const messages: { event: string; data: any }[] = [];
  let buffer = "";
  let clientId = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const event = /^event:(.*)$/m.exec(chunk)?.[1]?.trim() ?? "";
          const data = /^data:(.*)$/m.exec(chunk)?.[1] ?? "";
          let parsed: any = data;
          try { parsed = JSON.parse(data); } catch { /* keep text */ }
          if (event === "PB_CONNECT") clientId = parsed.clientId;
          else messages.push({ event, data: parsed });
        }
      }
    } catch { /* aborted */ }
  })();
  for (let i = 0; i < 50 && !clientId; i++) await new Promise((r) => setTimeout(r, 50));
  const subscriptions = topics.map(({ topic, headers }) =>
    headers ? `${topic}?options=${encodeURIComponent(JSON.stringify({ headers }))}` : topic
  );
  const sub = await fetch(`${PB_URL}/api/realtime`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authToken ? { authorization: authToken } : {}) },
    body: JSON.stringify({ clientId, subscriptions }),
  });
  expect(sub.status).toBe(204);
  return {
    messages,
    close: async () => { controller.abort(); await pump; },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 400));

let host: PocketBase;
let admin: PocketBase;

test.beforeAll(async () => {
  host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  admin = await adminPb();
});

test.describe("room data can't be enumerated or read across games", () => {
  test("games, teams, buzzes and answers need the exact game code", async () => {
    const a = await createGameViaApi(host, TEAMS.slice(0, 2));
    const b = await createGameViaApi(host, TEAMS.slice(2, 4));
    try {
      const guest = guestPb();
      expect(await guest.collection("games").getFullList()).toHaveLength(0);
      await expectRejected(guest.collection("games").getOne(a.id));
      expect(await roomPb("WRONG1").collection("games").getFullList()).toHaveLength(0);
      // A code only opens its own room, even with a filter that asks for more.
      const inA = await roomPb(a.uniqueID).collection("games").getFullList({ filter: 'uniqueID != ""' });
      expect(inA.map((g) => g.id)).toEqual([a.id]);
      await expectRejected(roomPb(a.uniqueID).collection("games").getOne(b.id));

      // Teams: only the room's teams, not other games' or other hosts'.
      expect(await guest.collection("teams").getFullList()).toHaveLength(0);
      const teamsA = await roomPb(a.uniqueID).collection("teams").getFullList();
      expect(teamsA.map((t) => t.id).sort()).toEqual([...a.teams].sort());
      await expectRejected(roomPb(a.uniqueID).collection("teams").getOne(b.teams[0]));

      // Buzzes from game B are invisible to room A and to guests without a code.
      await host.collection("games").update(b.id, { buzzerUnlocked: true, "buzzRound+": 1 });
      const token = await joinTeam(host, b.uniqueID, b.teams[0]);
      expect((await teamAction(token, "buzz", {})).status).toBe(200);
      expect(await guest.collection("buzzes").getFullList()).toHaveLength(0);
      expect(await roomPb(a.uniqueID).collection("buzzes").getFullList()).toHaveLength(0);
      expect(await roomPb(b.uniqueID).collection("buzzes").getFullList()).toHaveLength(1);
    } finally {
      await host.collection("games").delete(a.id);
      await host.collection("games").delete(b.id);
    }
  });

  test("server-only collections are closed to everyone but the server", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const token = await joinTeam(host, game.uniqueID, game.teams[0]);
      for (const client of [guestPb(), roomPb(game.uniqueID), host]) {
        for (const col of ["game_boards", "game_secrets", "team_sessions"]) {
          await expectRejected(client.collection(col).getFullList());
          await expectRejected(client.collection(col).create({ game: game.id }));
        }
      }
      // The server did create them.
      expect(await admin.collection("game_boards").getFullList({ filter: `game = "${game.id}"` })).toHaveLength(1);
      const sessions = await admin.collection("team_sessions").getFullList({ filter: `game = "${game.id}"` });
      expect(sessions).toHaveLength(1);
      // Only a hash of the token is stored.
      expect(sessions[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(sessions)).not.toContain(token);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("the question library needs a login, and room clients can't find the board's questions", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const guest = roomPb(game.uniqueID);
      expect(await guest.collection("questions").getFullList()).toHaveLength(0);
      expect(await guest.collection("game_templates").getFullList()).toHaveLength(0);
      const g = await guest.collection("games").getOne(game.id, { expand: "template,teams,host" });
      expect(g.template).toBeUndefined();
      expect(g.host).toBeUndefined();
      expect(g.expand?.template).toBeUndefined();
      expect(g.expand?.teams).toHaveLength(2);
      // Tiles have opaque ids, not library question ids.
      const board = await hostBoard(host, game.uniqueID);
      const tpl = await host.collection("game_templates").getOne(game.template);
      for (const col of g.publicBoard.tiles) for (const t of col) expect(tpl.questions).not.toContain(t.id);
      expect(board.questions.flat().every((t) => tpl.questions.includes(t.sourceId!))).toBe(true);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });
});

test.describe("answers, future questions and host-only data never leak", () => {
  test("the public board and reveal never carry unrevealed text", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const board = await hostBoard(host, game.uniqueID);
      // Short/numeric answers ("10") would match ids or values by chance.
      const answers = board.questions.flat().map((t) => t.answer).filter((a) => a.length > 3 && !/^\d+$/.test(a));
      const prompts = board.questions.flat().map((t) => t.question);
      const room = roomPb(game.uniqueID);
      const raw = JSON.stringify(await room.collection("games").getOne(game.id));
      for (const text of [...answers, ...prompts]) expect(raw).not.toContain(text);

      const tile = board.questions[0][0];
      await host.collection("games").update(game.id, { currentActiveQuestion: tile.id, "buzzRound+": 1 });
      let g = await room.collection("games").getOne(game.id);
      expect(g.reveal.question).toBe(tile.question);
      expect(g.reveal.answer).toBeUndefined();
      expect(JSON.stringify(g)).not.toContain(tile.answer);
      // Other tiles stay hidden.
      for (const t of board.questions.flat().filter((t) => t.id !== tile.id)) expect(JSON.stringify(g)).not.toContain(t.question);

      await host.collection("games").update(game.id, { showAnswer: true });
      g = await room.collection("games").getOne(game.id);
      expect(g.reveal.answer).toBe(tile.answer);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("Wildcard tiles and prompts stay hidden until the wager is locked", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const tile = (await hostBoard(host, game.uniqueID)).questions[1][0];
      await host.collection("games").update(game.id, { wildcards: [tile.id] });
      const room = roomPb(game.uniqueID);
      let g = await room.collection("games").getOne(game.id);
      expect(g.wildcards).toBeUndefined();
      await host.collection("games").update(game.id, {
        currentActiveQuestion: tile.id,
        wildcard: { question: tile.id, team: game.teams[0], wager: null, resolved: false },
      });
      g = await room.collection("games").getOne(game.id);
      expect(g.reveal.promptVisible).toBe(false);
      expect(JSON.stringify(g)).not.toContain(tile.question);
      await host.collection("games").update(game.id, { wildcard: { question: tile.id, team: game.teams[0], wager: 100, resolved: false } });
      g = await room.collection("games").getOne(game.id);
      expect(g.reveal.question).toBe(tile.question);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("All In question, answer, results and wagers are revealed in order, also over realtime", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    const room = roomPb(game.uniqueID);
    const [t1, t2] = game.teams;
    const allIn = { category: "Finale", question: "SECRET-ALLIN-Q", answer: "SECRET-ALLIN-A", results: {}, order: [], revealed: 0, applied: {} };
    const guestStream = await listen([{ topic: `games/${game.id}`, headers: { "x-lockout-game": game.uniqueID } }]);
    const noCodeStream = await listen([{ topic: `games/${game.id}` }, { topic: "games/*" }]);
    const hostStream = await listen([{ topic: `games/${game.id}` }], host.authStore.token);
    try {
      await host.collection("games").update(game.id, { teamScores: [{ id: t1, score: 500 }, { id: t2, score: 300 }], allInPhase: "wager", allIn });
      let g = await room.collection("games").getOne(game.id);
      expect(g.allIn.category).toBe("Finale");
      expect(JSON.stringify(g)).not.toContain("SECRET-ALLIN");

      const tok1 = await joinTeam(host, game.uniqueID, t1);
      const tok2 = await joinTeam(host, game.uniqueID, t2);
      expect((await teamAction(tok1, "wager", { amount: 400 })).status).toBe(200);
      expect((await teamAction(tok2, "wager", { amount: 300 })).status).toBe(200);

      await host.collection("games").update(game.id, { allInPhase: "question", allIn: { ...allIn, results: { [t1]: true, [t2]: false } } });
      g = await room.collection("games").getOne(game.id);
      expect(g.allIn.question).toBe("SECRET-ALLIN-Q");
      expect(g.allIn.answer).toBeUndefined();
      expect(g.allIn.results).toEqual({});
      expect(await room.collection("wagers").getFullList()).toHaveLength(0);

      const order = [t2, t1];
      await host.collection("games").update(game.id, { allInPhase: "reveal", allIn: { ...allIn, results: { [t1]: true, [t2]: false }, order, revealed: 0 } });
      g = await room.collection("games").getOne(game.id);
      expect(g.allIn.answer).toBeUndefined();
      let wagers = await room.collection("wagers").getFullList();
      expect(wagers.every((w) => w.amount === undefined)).toBe(true);

      await host.collection("games").update(game.id, { allIn: { ...allIn, results: { [t1]: true, [t2]: false }, order, revealed: 1 } });
      g = await room.collection("games").getOne(game.id);
      expect(g.allIn.answer).toBe("SECRET-ALLIN-A");
      expect(g.allIn.results).toEqual({ [t2]: false });
      wagers = await room.collection("wagers").getFullList();
      expect(wagers.find((w) => w.team === t2)!.amount).toBe(300);
      expect(wagers.find((w) => w.team === t1)!.amount).toBeUndefined();

      await settle();
      const guestRecs = guestStream.messages.map((m) => m.data.record);
      expect(guestRecs.length).toBeGreaterThan(0);
      // Every guest message before the first reveal is redacted...
      const beforeReveal = guestRecs.filter((r) => !(r.allInPhase === "reveal" && r.allIn?.revealed > 0));
      for (const r of beforeReveal) expect(JSON.stringify(r)).not.toContain("SECRET-ALLIN-A");
      // ...while the host's own stream has the full data (redaction is per subscriber).
      expect(hostStream.messages.some((m) => m.data.record.allIn?.answer === "SECRET-ALLIN-A" && m.data.record.allInPhase === "wager")).toBe(true);
      // Without the room code, realtime delivers nothing.
      expect(noCodeStream.messages).toHaveLength(0);
    } finally {
      await guestStream.close();
      await noCodeStream.close();
      await hostStream.close();
      await host.collection("games").delete(game.id);
    }
  });

  test("tiebreaker answers, undo history and legacy co-host codes are host-only", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      await admin.collection("games").update(game.id, { cohostCode: "LEGACYSECRET" });
      await host.collection("games").update(game.id, {
        tiebreaker: { question: "Tie Q", answer: "TIE-SECRET", showAnswer: false },
        scoreHistory: [{ teamScores: [], wildcard: null, allIn: { answer: "HISTORY-SECRET" } }],
      });
      const room = roomPb(game.uniqueID);
      let g = await room.collection("games").getOne(game.id);
      const raw = JSON.stringify(g);
      for (const s of ["TIE-SECRET", "HISTORY-SECRET", "LEGACYSECRET"]) expect(raw).not.toContain(s);
      expect(g.tiebreaker.question).toBe("Tie Q");
      await host.collection("games").update(game.id, { tiebreaker: { question: "Tie Q", answer: "TIE-SECRET", showAnswer: true } });
      g = await room.collection("games").getOne(game.id);
      expect(g.tiebreaker.answer).toBe("TIE-SECRET");
      // The host still sees everything.
      expect((await host.collection("games").getOne(game.id)).scoreHistory).toHaveLength(1);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("a private board works for guests without exposing the library", async () => {
    const me = host.authStore.record!.id;
    const cat = await host.collection("question_categories").create({ name: "Private Cat", user: me, isPublic: false });
    const q = await host.collection("questions").create({
      question: "PRIVATE-PROMPT", answer: "PRIVATE-ANSWER", category: cat.id, user: me, isPublic: false,
      questionType: "multiple_choice", options: ["PRIVATE-ANSWER", "Other"], difficulty: 1, value: 100,
    });
    const tpl = await host.collection("game_templates").create({ title: "Private Board", categories: [cat.id], questions: [q.id], user: me, isPublic: false });
    const teams = await host.collection("teams").getFullList();
    const game = await host.collection("games").create({
      uniqueID: `P${Date.now().toString(36).toUpperCase().slice(-6)}`, template: tpl.id, host: me, teams: [teams[0].id],
      teamScores: [{ id: teams[0].id, score: 0 }], buzzRound: 0,
    });
    try {
      const room = roomPb(game.uniqueID);
      await expectRejected(room.collection("questions").getOne(q.id));
      const tile = (await hostBoard(host, game.uniqueID)).questions[0][0];
      await host.collection("games").update(game.id, { currentActiveQuestion: tile.id, "buzzRound+": 1 });
      const g = await room.collection("games").getOne(game.id);
      expect(g.publicBoard.categories).toEqual(["Private Cat"]);
      expect(g.reveal).toMatchObject({ question: "PRIVATE-PROMPT", questionType: "multiple_choice", options: ["PRIVATE-ANSWER", "Other"] });
      expect(g.reveal.answer).toBeUndefined();
      // A team can answer it from a phone.
      const token = await joinTeam(host, game.uniqueID, teams[0].id);
      expect((await teamAction(token, "answer", { question: tile.id, round: g.buzzRound, value: "private-answer" })).body.value).toBe("PRIVATE-ANSWER");
      // Another user can't start a game from it.
      const other = await makeUser("private-board-other@lockout.test");
      await expectRejected(other.collection("games").create({ uniqueID: "STEAL1", template: tpl.id, host: other.authStore.record!.id }));
    } finally {
      await host.collection("games").delete(game.id);
      await host.collection("game_templates").delete(tpl.id);
      await host.collection("questions").delete(q.id);
      await host.collection("question_categories").delete(cat.id);
    }
  });
});

test.describe("team sessions stop impersonation", () => {
  test("phones can't act without a valid session for their own team and game", async () => {
    const a = await createGameViaApi(host, TEAMS.slice(0, 2));
    const b = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      await host.collection("games").update(a.id, { buzzerUnlocked: true, "buzzRound+": 1 });
      await host.collection("games").update(b.id, { buzzerUnlocked: true, "buzzRound+": 1 });
      const guest = guestPb();
      // Old direct-create path is closed.
      await expectRejected(guest.collection("buzzes").create({ game: a.id, team: a.teams[0], round: 1 }));
      await expectRejected(roomPb(a.uniqueID).collection("buzzes").create({ game: a.id, team: a.teams[0], round: 1 }));
      await expectRejected(guest.collection("answers").create({ game: a.id, team: a.teams[0], round: 1, question: "x", value: "y" }));
      await expectRejected(guest.collection("wagers").create({ game: a.id, team: a.teams[0], amount: 1 }));
      await expectRejected(guest.collection("team_registrations").create({ game: a.id, name: "X", status: "pending" }));

      expect((await lockoutApi("/buzz", { method: "POST", body: {} })).status).toBe(401);
      expect((await teamAction("not-a-real-token", "buzz", {})).status).toBe(401);
      // A game code doesn't authorize anything.
      expect((await lockoutApi("/buzz", { method: "POST", body: { game: a.id, team: a.teams[0] }, headers: { "x-lockout-game": a.uniqueID } })).status).toBe(401);

      // A session for game A team 1 only ever buzzes as that team in game A,
      // whatever ids the body claims.
      const token = await joinTeam(host, a.uniqueID, a.teams[0]);
      const res = await teamAction(token, "buzz", { game: b.id, team: a.teams[1] });
      expect(res.status).toBe(200);
      const buzzes = await admin.collection("buzzes").getFullList({ filter: `game = "${a.id}" || game = "${b.id}"` });
      expect(buzzes.map((x) => [x.game, x.team])).toEqual([[a.id, a.teams[0]]]);
    } finally {
      await host.collection("games").delete(a.id);
      await host.collection("games").delete(b.id);
    }
  });

  test("wrong PINs are refused and rate limited; PINs are only visible to hosts", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const other = await makeUser("pin-other@lockout.test");
      expect((await lockoutApi(`/games/${game.uniqueID}/pins`)).status).toBe(403);
      expect((await lockoutApi(`/games/${game.uniqueID}/pins`, { auth: other })).status).toBe(403);
      expect((await lockoutApi(`/games/${game.uniqueID}/pins`, { headers: { "x-cohost-code": "WRONG" } })).status).toBe(403);
      const pins = await teamPins(host, game.uniqueID);
      expect(Object.keys(pins).sort()).toEqual([...game.teams].sort());
      for (const pin of Object.values(pins)) expect(pin).toMatch(/^[A-Z2-9]{6}$/);
      expect(JSON.stringify(await roomPb(game.uniqueID).collection("games").getOne(game.id))).not.toContain(Object.values(pins)[0]);

      expect((await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: "WRONG2" } })).status).toBe(403);
      expect((await lockoutApi("/join", { method: "POST", body: { code: "NOPE99", pin: Object.values(pins)[0] } })).status).toBe(404);
      // Lowercase/spaced PIN entry still works.
      const ok = await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID.toLowerCase(), pin: ` ${pins[game.teams[0]].toLowerCase()} ` } });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      let last = 0;
      for (let i = 0; i < 12; i++) last = (await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: `BAD${i}XX` } })).status;
      expect(last).toBe(429);
      // Even the right PIN is refused while the game's join is throttled for this caller.
      expect((await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: pins[game.teams[0]] } })).status).toBe(429);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("kicking a team, rotating its PIN or ending the game revokes sessions", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 3));
    try {
      await host.collection("games").update(game.id, { buzzerUnlocked: true, "buzzRound+": 1 });
      const [t1, t2, t3] = game.teams;
      const tok1 = await joinTeam(host, game.uniqueID, t1);
      const tok2 = await joinTeam(host, game.uniqueID, t2);
      const tok3 = await joinTeam(host, game.uniqueID, t3);
      const oldPin = (await teamPins(host, game.uniqueID))[t2];

      // Kick team 1.
      await host.collection("games").update(game.id, { teams: [t2, t3] });
      expect((await teamAction(tok1, "buzz", {})).status).toBe(401);

      // Rotate team 2's PIN: old session and old PIN stop working.
      const rot = await lockoutApi(`/games/${game.uniqueID}/teams/${t2}/rotate-pin`, { method: "POST", auth: host });
      expect(rot.status).toBe(200);
      expect(rot.body.pin).not.toBe(oldPin);
      expect((await teamAction(tok2, "buzz", {})).status).toBe(401);
      expect((await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: oldPin } })).status).toBe(403);
      expect((await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: rot.body.pin } })).status).toBe(200);

      // Leaving ends just that session.
      expect((await lockoutApi("/session", { headers: { "x-lockout-team": tok3 } })).status).toBe(200);
      expect((await lockoutApi("/leave", { method: "POST", headers: { "x-lockout-team": tok3 } })).status).toBe(200);
      expect((await lockoutApi("/session", { headers: { "x-lockout-team": tok3 } })).status).toBe(401);

      // Game over revokes everyone and refuses new joins.
      const tok3b = await joinTeam(host, game.uniqueID, t3);
      await host.collection("games").update(game.id, { gameOver: true });
      expect((await teamAction(tok3b, "buzz", {})).status).toBe(401);
      expect((await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: rot.body.pin } })).status).toBe(409);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });
});

test.describe("the server decides what counts", () => {
  test("buzz rules: locks, rounds, pause, lock/elimination, passes, timers and duplicates", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 4));
    try {
      const [t1, t2, t3, t4] = game.teams;
      const tokens = await Promise.all(game.teams.map((t: string) => joinTeam(host, game.uniqueID, t)));
      const buzz = (i: number, body: unknown = {}) => teamAction(tokens[i], "buzz", body);

      expect((await buzz(0)).body.data?.code?.code).toBe("buzzers_locked");
      let g = await host.collection("games").update(game.id, { buzzerUnlocked: true, "buzzRound+": 1 });
      expect((await buzz(0, { round: g.buzzRound - 1 })).status).toBe(409); // stale round

      await host.collection("games").update(game.id, { paused: true });
      expect((await buzz(0)).status).toBe(409);
      await host.collection("games").update(game.id, { paused: false, lockedTeams: [t2], eliminatedTeams: [t3], passedTeams: [t4] });
      expect((await buzz(1)).status).toBe(403);
      expect((await buzz(2)).status).toBe(403);
      expect((await buzz(3)).status).toBe(409);
      await host.collection("games").update(game.id, { lockedTeams: [], eliminatedTeams: [], passedTeams: [] });

      // Concurrent taps: one buzz per team per round, in server order.
      const results = await Promise.all([...Array(3)].flatMap(() => [buzz(0), buzz(1), buzz(2), buzz(3)]));
      expect(results.every((r) => r.status === 200)).toBe(true);
      g = await host.collection("games").getOne(game.id);
      const recs = await admin.collection("buzzes").getFullList({ filter: `game = "${game.id}" && round = ${g.buzzRound}` });
      expect(recs.map((r) => r.team).sort()).toEqual([t1, t2, t3, t4].sort());

      // Expired buzz timer.
      await host.collection("games").update(game.id, {
        "buzzRound+": 1, timerType: "buzz", timerEndsAt: new Date(Date.now() - 5000).toISOString(), timerPausedRemaining: null,
      });
      expect((await buzz(0)).body.data?.code?.code).toBe("timer_expired");
      // A paused timer doesn't expire.
      await host.collection("games").update(game.id, { timerPausedRemaining: 5 });
      expect((await buzz(0)).status).toBe(200);

      // Too many taps from one session are throttled.
      const flood = await Promise.all([...Array(25)].map(() => buzz(1)));
      expect(flood.some((r) => r.status === 429)).toBe(true);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("answer rules: open question only, right type, valid option, one per team, before reveal", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const board = await hostBoard(host, game.uniqueID);
      const buzzerTile = board.questions[0][0];
      const token = await joinTeam(host, game.uniqueID, game.teams[0]);
      const answer = (body: Record<string, unknown>) => teamAction(token, "answer", body);

      expect((await answer({ question: buzzerTile.id, round: 0, value: "x" })).status).toBe(409); // not open
      let g = await host.collection("games").update(game.id, { currentActiveQuestion: buzzerTile.id, "buzzRound+": 1 });
      expect((await answer({ question: buzzerTile.id, round: g.buzzRound, value: "x" })).body.data?.code?.code).toBe("wrong_type");

      // Make the tile multiple choice in the snapshot (as the board would).
      const snap = (await admin.collection("game_boards").getFirstListItem(`game = "${game.id}"`));
      snap.questions[0][0] = { ...buzzerTile, questionType: "multiple_choice", options: ["Mars", "Venus"] };
      await admin.collection("game_boards").update(snap.id, { questions: snap.questions });
      g = await host.collection("games").update(game.id, { "buzzRound+": 1 });
      const round = g.buzzRound;
      expect((await answer({ question: buzzerTile.id, round: round - 1, value: "Mars" })).status).toBe(409);
      expect((await answer({ question: "other", round, value: "Mars" })).status).toBe(409);
      expect((await answer({ question: buzzerTile.id, round, value: "Pluto" })).status).toBe(400);
      expect((await answer({ question: buzzerTile.id, round, value: "x".repeat(500) })).status).toBe(400);
      expect((await answer({ question: buzzerTile.id, round, value: "  " })).status).toBe(400);
      const [first, second] = await Promise.all([
        answer({ question: buzzerTile.id, round, value: "mars" }),
        answer({ question: buzzerTile.id, round, value: "mars" }),
      ]);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect((await answer({ question: buzzerTile.id, round, value: "Venus" })).body.data?.code?.code).toBe("already_answered");
      const saved = await admin.collection("answers").getFullList({ filter: `game = "${game.id}"` });
      expect(saved.map((a) => a.value)).toEqual(["Mars"]);

      // After reveal, nobody can answer.
      const token2 = await joinTeam(host, game.uniqueID, game.teams[1]);
      await host.collection("games").update(game.id, { showAnswer: true });
      expect((await teamAction(token2, "answer", { question: buzzerTile.id, round, value: "Venus" })).body.data?.code?.code).toBe("revealed");
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("wager rules: phase, cap, whole numbers, one per team, eliminated teams", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 3));
    try {
      const [t1, t2, t3] = game.teams;
      const [k1, k2, k3] = await Promise.all([t1, t2, t3].map((t) => joinTeam(host, game.uniqueID, t)));
      const wager = (k: string, amount: unknown) => teamAction(k, "wager", { amount });
      await host.collection("games").update(game.id, { teamScores: [{ id: t1, score: 500 }, { id: t2, score: -100 }, { id: t3, score: 0 }] });
      expect((await wager(k1, 100)).body.data?.code?.code).toBe("wagers_closed");
      await host.collection("games").update(game.id, { allInPhase: "wager", eliminatedTeams: [t3] });
      expect((await wager(k1, 501)).body.data?.code?.code).toBe("over_cap");
      expect((await wager(k1, -1)).status).toBe(400);
      expect((await wager(k1, 1.5)).status).toBe(400);
      expect((await wager(k1, "100; drop")).status).toBe(400);
      expect((await wager(k2, 1)).body.data?.code?.code).toBe("over_cap"); // negative score: cap 0
      expect((await wager(k2, 0)).status).toBe(200);
      expect((await wager(k3, 0)).status).toBe(403);
      expect((await wager(k1, 500)).status).toBe(200);
      expect((await wager(k1, 400)).body.data?.code?.code).toBe("already_wagered");
      await host.collection("games").update(game.id, { allInPhase: "question" });
      expect((await wager(k1, 500)).body.data?.code?.code).toBe("wagers_closed");
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("self-registration: off by default, private, approved by host or co-host, one session per approval", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const register = (name: string) => lockoutApi("/registrations", { method: "POST", body: { code: game.uniqueID, name, members: ["Ann", "Bo"], color: "javascript:alert(1)" } });
      expect((await register("Newcomers")).body.data?.code?.code).toBe("registration_closed");
      await host.collection("games").update(game.id, { settings: { allowSelfRegistration: true } });
      expect((await register("x".repeat(80))).status).toBe(400);
      const reg = await register("Newcomers");
      expect(reg.status).toBe(200);
      const regRec = await host.collection("team_registrations").getOne(reg.body.id);
      expect(regRec.secretHash).toBeUndefined();
      expect(regRec.color).toBe("");
      // Guests and other games can't see it; wrong secret learns nothing.
      expect(await roomPb(game.uniqueID).collection("team_registrations").getFullList()).toHaveLength(0);
      expect((await lockoutApi(`/registrations/${reg.body.id}`, { headers: { "x-lockout-registration": "nope" } })).status).toBe(404);
      const poll = () => lockoutApi(`/registrations/${reg.body.id}`, { headers: { "x-lockout-registration": reg.body.secret } });
      expect((await poll()).body).toEqual({ status: "pending" });

      // Non-admins can't approve; a co-host can.
      expect((await lockoutApi(`/games/${game.uniqueID}/registrations/${reg.body.id}/approve`, { method: "POST" })).status).toBe(403);
      await host.collection("game_cohosts").create({ game: game.id, code: "REGCOHOST1" });
      const approved = await lockoutApi(`/games/${game.uniqueID}/registrations/${reg.body.id}/approve`, { method: "POST", headers: { "x-cohost-code": "REGCOHOST1" } });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const g = await host.collection("games").getOne(game.id);
      expect(g.teams).toContain(approved.body.team);

      const first = await poll();
      expect(first.body.status).toBe("approved");
      expect(first.body.team.name).toBe("Newcomers");
      const again = await poll();
      expect(again.body).toEqual({ status: "approved", claimed: true });
      await host.collection("games").update(game.id, { buzzerUnlocked: true, "buzzRound+": 1 });
      expect((await teamAction(first.body.token, "buzz", {})).status).toBe(200);

      const rejected = await register("Rejects");
      expect((await lockoutApi(`/games/${game.uniqueID}/registrations/${rejected.body.id}/reject`, { method: "POST", auth: host })).body.status).toBe("rejected");
      expect((await lockoutApi(`/registrations/${rejected.body.id}`, { headers: { "x-lockout-registration": rejected.body.secret } })).body.status).toBe("rejected");
    } finally {
      await host.collection("games").delete(game.id);
    }
  });
});

test("PocketBase rate limits are configured and enforced for player routes", async () => {
  const settings = await admin.settings.getAll();
  const labels = (settings.rateLimits.rules as { label: string }[]).map((r) => r.label);
  for (const l of ["POST /api/lockout/join", "POST /api/lockout/registrations", "/api/lockout/", "*:auth", "users:create", "users:requestPasswordReset", "/api/"]) expect(labels).toContain(l);
  // The test harness turns the limiter off so specs can run quickly; switch it on here.
  await admin.settings.update({ rateLimits: { ...settings.rateLimits, enabled: true } });
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) statuses.push((await lockoutApi("/join", { method: "POST", body: { code: "NOPE99", pin: "AAAAAA" } })).status);
    expect(statuses).toContain(429);

    // Bulk sign-ups and password-reset mail bombing from one address are slowed down too.
    const signups: number[] = [];
    for (let i = 0; i < 7; i++) {
      const email = `ratelimit-${Date.now()}-${i}@lockout.test`;
      const res = await fetch(`${PB_URL}/api/collections/users/records`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password: "rate-limit-pass-1", passwordConfirm: "rate-limit-pass-1" }),
      });
      signups.push(res.status);
    }
    expect(signups.slice(0, 5)).not.toContain(429);
    expect(signups).toContain(429);
    const resets: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${PB_URL}/api/collections/users/request-password-reset`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "host@lockout.test" }),
      });
      resets.push(res.status);
    }
    expect(resets).toContain(429);
  } finally {
    await admin.settings.update({ rateLimits: { ...settings.rateLimits, enabled: false } });
  }
});

test.describe("hosts and co-hosts", () => {
  test("concurrent score changes from host and co-host all count, and undo works", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      await host.collection("game_cohosts").create({ game: game.id, code: "SCORECOHOST" });
      const t1 = game.teams[0];
      const calls = [...Array(10)].map((_, i) =>
        lockoutApi(`/games/${game.uniqueID}/scores`, {
          method: "POST",
          body: { deltas: { [t1]: 100 } },
          ...(i % 2 ? { auth: host } : { headers: { "x-cohost-code": "SCORECOHOST" } }),
        })
      );
      const results = await Promise.all(calls);
      expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
      let g = await host.collection("games").getOne(game.id);
      expect(g.teamScores.find((s: { id: string }) => s.id === t1).score).toBe(1000);
      const undo = await lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: { undo: true }, auth: host });
      expect(undo.status).toBe(200);
      g = await host.collection("games").getOne(game.id);
      expect(g.teamScores.find((s: { id: string }) => s.id === t1).score).toBe(900);

      // Abuse: guests, unknown teams, non-score fields.
      expect((await lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: { deltas: { [t1]: 1e6 } } })).status).toBe(403);
      expect((await lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: { deltas: { nope: 1 } }, auth: host })).status).toBe(400);
      expect((await lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: { deltas: {}, patch: { host: "x" } }, auth: host })).status).toBe(400);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("a duplicate All In reveal from host and co-host is applied only once", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      await host.collection("game_cohosts").create({ game: game.id, code: "REVEALCOHOST" });
      const t1 = game.teams[0];
      const g = await host.collection("games").getOne(game.id);
      const step = { deltas: { [t1]: 100 }, patch: { allIn: { order: [t1], revealed: 1, applied: { [t1]: 100 } } }, expectRev: g.rev };
      const [a, b] = await Promise.all([
        lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: step, auth: host }),
        lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: step, headers: { "x-cohost-code": "REVEALCOHOST" } }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const conflict = a.status === 409 ? a : b;
      expect(conflict.body.data?.code?.code).toBe("stale_revision");
      const after = await host.collection("games").getOne(game.id);
      expect(after.teamScores.find((s: { id: string }) => s.id === t1).score).toBe(100);
      // Plain manual adjustments (no expected revision) stay additive.
      expect((await lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: { deltas: { [t1]: 50 } }, auth: host })).status).toBe(200);
      expect((await lockoutApi(`/games/${game.uniqueID}/scores`, { method: "POST", body: { deltas: {}, expectRev: "x" }, auth: host })).status).toBe(400);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("stale game edits are rejected instead of overwriting another host's change", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    try {
      const g = await host.collection("games").getOne(game.id);
      await host.collection("games").update(game.id, { paused: true }, { headers: { "x-lockout-rev": String(g.rev) } });
      await expectRejected(host.collection("games").update(game.id, { paused: false }, { headers: { "x-lockout-rev": String(g.rev) } }));
      expect((await host.collection("games").getOne(game.id)).paused).toBe(true);
    } finally {
      await host.collection("games").delete(game.id);
    }
  });

  test("server-managed fields and other people's teams can't be written", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    const other = await makeUser("team-thief@lockout.test");
    const theirTeam = await other.collection("teams").create({ name: "Theirs", user: other.authStore.record!.id });
    try {
      for (const patch of [{ publicBoard: { tiles: [] } }, { reveal: { answer: "x" } }, { rev: 0 }, { uniqueID: "NEWCODE" }, { cohostCode: "X" }]) {
        await expectRejected(host.collection("games").update(game.id, patch));
      }
      await expectRejected(host.collection("games").update(game.id, { teams: [...game.teams, theirTeam.id] }));
      const tpl = await host.collection("game_templates").getOne(game.template);
      await expectRejected(host.collection("games").create({ uniqueID: "THEFT1", template: tpl.id, host: host.authStore.record!.id, teams: [theirTeam.id] }));
      // Edits go to the game's copy (and reach the TV via reveal), not just the library.
      const tile = (await hostBoard(host, game.uniqueID)).questions[0][0];
      await host.collection("games").update(game.id, { currentActiveQuestion: tile.id });
      expect((await lockoutApi(`/games/${game.uniqueID}/board/${tile.id}`, { method: "PATCH", body: { question: "Edited?", answer: "Yes" } })).status).toBe(403);
      expect((await lockoutApi(`/games/${game.uniqueID}/board/${tile.id}`, { method: "PATCH", body: { question: "Edited?", answer: "Yes" }, auth: host })).status).toBe(200);
      expect((await roomPb(game.uniqueID).collection("games").getOne(game.id)).reveal.question).toBe("Edited?");
      // The host owns the seeded library question, so put it back for other specs.
      await lockoutApi(`/games/${game.uniqueID}/board/${tile.id}`, { method: "PATCH", body: { question: tile.question, answer: tile.answer }, auth: host });
      // Oversized bodies are refused.
      expect((await lockoutApi("/join", { method: "POST", body: { code: game.uniqueID, pin: "x".repeat(100_000) } })).status).toBe(413);
    } finally {
      await host.collection("games").delete(game.id);
      await other.collection("teams").delete(theirTeam.id);
    }
  });
});
