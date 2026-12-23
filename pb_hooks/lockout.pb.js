/// <reference path="../pb_data/types.d.ts" />
// Lockout server boundary: redaction, validation and player actions.
// Deploy this file and pb_hooks/lockout/ next to the PocketBase binary
// (see NOTES.md, "Production upgrade"). Logic lives in pb_hooks/lockout/lib.js;
// every handler requires it because PocketBase runs handlers in separate VMs.

const LIMIT_SMALL = 16 * 1024;

// ------------------------------------------------------------------ reads

// Strip host-only fields (Wildcard tiles, undo history, unrevealed All In /
// tiebreaker answers, template id) from every game a non-admin receives:
// list, view, expand and realtime all go through this hook.
onRecordEnrich((e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  L.redactGame(e.app, e.record, e.requestInfo);
  e.next();
}, "games");

onRecordEnrich((e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  L.redactWager(e.app, e.record, e.requestInfo);
  e.next();
}, "wagers");

// Server-only bookkeeping never leaves the server, whatever the caller asks for.
onRecordEnrich((e) => {
  e.record.hide("secretHash");
  e.next();
}, "team_registrations");

// ------------------------------------------------------------------ games

onRecordCreateRequest((e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const info = e.requestInfo();
  const superuser = info.hasSuperuserAuth();
  const authId = info.auth ? info.auth.id : "";
  const rec = e.record;

  for (const f of ["publicBoard", "reveal", "rev"]) rec.set(f, null);
  rec.set("rev", 0);

  const templateId = rec.getString("template");
  if (templateId) {
    let template;
    try {
      template = e.app.findRecordById("game_templates", templateId);
    } catch (_) {
      L.fail(400, "That board doesn't exist.");
    }
    if (!superuser && !template.getBool("isPublic") && template.getString("user") !== authId) {
      L.fail(403, "You can only start games from your own or public boards.");
    }
  }
  if (!superuser) {
    const teams = L.relIds(rec, "teams");
    if (teams.length) {
      const owned = e.app.findRecordsByIds("teams", teams);
      if (owned.length !== teams.length || owned.some((t) => t.getString("user") !== authId)) {
        L.fail(403, "You can only add your own teams to a game.");
      }
    }
  }

  // Before init-db.mjs has created the snapshot collections (hooks are
  // deployed first during an upgrade), skip the snapshot: init-db backfills it.
  const boards = L.snapshotsReady(e.app) ? e.app.findCollectionByNameOrId("game_boards") : null;
  const board = boards && templateId
    ? L.buildBoard(e.app, templateId, L.json(rec, "settings", {}), false)
    : { categories: [], questions: [] };
  if (boards) rec.set("publicBoard", L.publicBoardOf(board));

  e.next();

  if (!boards) return;
  const b = new Record(boards);
  b.set("game", rec.id);
  b.set("categories", board.categories);
  b.set("questions", board.questions);
  e.app.save(b);
  L.ensurePins(e.app, rec);
}, "games");

onRecordUpdateRequest((e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const info = e.requestInfo();
  const body = info.body || {};
  const original = e.record.original();

  if (!info.hasSuperuserAuth()) {
    for (const f of ["publicBoard", "reveal", "rev", "uniqueID", "template", "cohostCode"]) {
      if (body[f] !== undefined) L.fail(400, `"${f}" is managed by the server.`);
    }
    // Teams added to a game must belong to its host (approved registrations
    // are added by the server).
    const before = L.relIds(original, "teams");
    const added = L.relIds(e.record, "teams").filter((t) => before.indexOf(t) < 0);
    if (added.length) {
      const host = original.getString("host");
      const found = e.app.findRecordsByIds("teams", added);
      if (found.length !== added.length || found.some((t) => t.getString("user") !== host)) {
        L.fail(403, "Only the host's own teams can be added to this game.");
      }
    }
  }

  // Optimistic concurrency: clients send the `rev` they last saw. If another
  // host/co-host saved in between, reject instead of overwriting their change.
  const expected = L.headerOf(info, "x_lockout_rev");
  if (expected !== "" && Number(expected) !== original.getInt("rev")) {
    L.fail(409, "This game was changed on another screen. Your view has been refreshed; try again.", "stale_revision");
  }
  e.next();
}, "games");

// Runs on every game save (REST, routes and admin UI): bump the revision and
// recompute what players may see of the active question.
onRecordUpdate((e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const original = e.record.original();
  e.record.set("rev", original.getInt("rev") + 1);
  // Until init-db.mjs has created the snapshot collections, leave these alone.
  if (L.snapshotsReady(e.app)) {
    try {
      e.record.set("reveal", L.computeReveal(e.app, e.record));
    } catch (err) {
      console.log("[lockout] reveal failed for game " + e.record.id + ": " + err);
      e.record.set("reveal", null);
    }
    const pub = e.record.getString("publicBoard");
    if (!pub || pub === "null") {
      try {
        e.record.set("publicBoard", L.publicBoardOf(L.ensureBoard(e.app, e.record, false).board));
      } catch (err) {
        console.log("[lockout] board snapshot failed for game " + e.record.id + ": " + err);
      }
    }
  }
  e.next();
}, "games");

// Revoke team sessions when a team is removed or the game ends.
onRecordAfterUpdateSuccess((e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const original = e.record.original();
  const now = L.relIds(e.record, "teams");
  const removed = L.relIds(original, "teams").filter((t) => now.indexOf(t) < 0);
  try {
    if (e.record.getBool("gameOver") && !original.getBool("gameOver")) {
      L.revokeSessions(e.app, e.record.id, null);
    } else if (removed.length) {
      L.revokeSessions(e.app, e.record.id, removed);
    }
  } catch (err) {
    console.log("[lockout] session revoke failed for game " + e.record.id + ": " + err);
  }
  e.next();
}, "games");

// ------------------------------------------------------------------ player routes

// Exchange a team PIN for a team session token.
routerAdd(
  "POST",
  "/api/lockout/join",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const body = e.requestInfo().body || {};
    const ip = e.realIP();
    const code = L.str(body.code, 16).toUpperCase();
    const pin = L.str(body.pin, 16).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!code || !pin) L.fail(400, "Enter the game code and your team PIN.");

    // At most 10 wrong PINs per game per IP per 5 minutes, and 60 per game
    // overall, so a PIN can't be guessed by brute force.
    const failKey = "joinfail:" + code + ":" + ip;
    const gameFailKey = "joinfail:" + code;
    if (L.count(e.app, failKey, 300000) >= 10 || L.count(e.app, gameFailKey, 300000) >= 60) {
      L.fail(429, "Too many wrong PINs. Wait a few minutes and try again.");
    }

    let game;
    try {
      game = L.findGameByCode(e.app, code);
    } catch (err) {
      L.hit(e.app, failKey, 1e9, 300000);
      throw err;
    }
    if (game.getBool("gameOver")) L.fail(409, "This game is over.", "game_over");

    const pins = L.ensurePins(e.app, game);
    let teamId = "";
    for (const t in pins) {
      if (pins[t] && L.constantTimeEqual(pins[t], pin)) teamId = t;
    }
    if (!teamId) {
      L.hit(e.app, failKey, 1e9, 300000);
      L.hit(e.app, gameFailKey, 1e9, 300000);
      L.fail(403, "That PIN doesn't match a team in this game.", "bad_pin");
    }
    const team = e.app.findRecordById("teams", teamId);
    const token = L.createSession(e.app, game, teamId);
    return e.json(200, { token: token, game: game.getString("uniqueID"), team: L.teamView(team) });
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

routerAdd("GET", "/api/lockout/session", (e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const s = L.requireSession(e.app, e);
  const team = e.app.findRecordById("teams", s.teamId);
  return e.json(200, { game: s.game.getString("uniqueID"), team: L.teamView(team) });
});

routerAdd("POST", "/api/lockout/leave", (e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const s = L.requireSession(e.app, e);
  s.session.set("revoked", true);
  e.app.save(s.session);
  return e.json(200, { ok: true });
});

routerAdd(
  "POST",
  "/api/lockout/buzz",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const s = L.requireSession(e.app, e);
    if (!L.hit(e.app, "buzz:" + s.session.id, 10, 5000)) L.fail(429, "Slow down: too many taps.");
    const body = e.requestInfo().body || {};
    const game = s.game;
    L.assertTeamCanPlay(game, s.teamId);
    const round = game.getInt("buzzRound");
    if (body.round !== undefined && Number(body.round) !== round) {
      L.fail(409, "That question has moved on.", "stale_round");
    }
    if (!game.getBool("buzzerUnlocked")) L.fail(409, "Buzzers are locked.", "buzzers_locked");
    if (L.list(game, "passedTeams").indexOf(s.teamId) >= 0) L.fail(409, "Your team already had its turn.", "passed");
    if (L.timerExpired(game, "buzz")) L.fail(409, "Time's up.", "timer_expired");

    const rec = new Record(e.app.findCollectionByNameOrId("buzzes"));
    rec.set("game", game.id);
    rec.set("team", s.teamId);
    rec.set("round", round);
    try {
      e.app.save(rec);
    } catch (err) {
      // Unique (game, round, team): a repeat tap is fine, the first one counts.
      try {
        const existing = e.app.findFirstRecordByFilter("buzzes", "game = {:g} && round = {:r} && team = {:t}", {
          g: game.id,
          r: round,
          t: s.teamId,
        });
        return e.json(200, { ok: true, duplicate: true, id: existing.id, round: round });
      } catch (_) {
        throw err;
      }
    }
    return e.json(200, { ok: true, id: rec.id, round: round });
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

routerAdd(
  "POST",
  "/api/lockout/answer",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const s = L.requireSession(e.app, e);
    if (!L.hit(e.app, "answer:" + s.session.id, 10, 10000)) L.fail(429, "Too many attempts. Wait a moment.");
    const body = e.requestInfo().body || {};
    const game = s.game;
    L.assertTeamCanPlay(game, s.teamId);
    const active = game.getString("currentActiveQuestion");
    const round = game.getInt("buzzRound");
    if (!active || L.str(body.question, 64) !== active || Number(body.round) !== round) {
      L.fail(409, "That question is no longer open.", "stale_question");
    }
    if (game.getBool("showAnswer")) L.fail(409, "The answer has been revealed.", "revealed");
    if (L.timerExpired(game, "answer") || L.timerExpired(game, "buzz")) L.fail(409, "Time's up.", "timer_expired");

    const board = L.ensureBoard(e.app, game).board;
    const found = L.findTile(board, active);
    const type = (found && found.tile.questionType) || "buzzer";
    if (type === "buzzer") L.fail(409, "This question is answered by buzzing in.", "wrong_type");
    const raw = body.value === undefined || body.value === null ? "" : String(body.value);
    if (raw.length > L.MAX_TEXT) L.fail(400, "That answer is too long.");
    let value = raw.trim();
    if (!value) L.fail(400, "Enter an answer.");
    if (type === "multiple_choice") {
      const opts = (found.tile.options || []).map(String);
      const match = opts.filter((o) => o.trim().toLowerCase() === value.toLowerCase())[0];
      if (!match) L.fail(400, "Pick one of the options.");
      value = match;
    }
    if (type === "estimation" && !Number.isFinite(Number(value.replace(/,/g, "")))) {
      L.fail(400, "Enter a number.");
    }

    const rec = new Record(e.app.findCollectionByNameOrId("answers"));
    rec.set("game", game.id);
    rec.set("question", active);
    rec.set("round", round);
    rec.set("team", s.teamId);
    rec.set("value", value);
    try {
      e.app.save(rec);
    } catch (err) {
      let existing;
      try {
        existing = e.app.findFirstRecordByFilter(
          "answers",
          "game = {:g} && question = {:q} && round = {:r} && team = {:t}",
          { g: game.id, q: active, r: round, t: s.teamId }
        );
      } catch (_) {
        throw err;
      }
      if (existing.getString("value") === value) return e.json(200, { ok: true, duplicate: true, value: value });
      L.fail(409, "Your team already answered.", "already_answered");
    }
    return e.json(200, { ok: true, value: value });
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

routerAdd(
  "POST",
  "/api/lockout/wager",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const s = L.requireSession(e.app, e);
    if (!L.hit(e.app, "wager:" + s.session.id, 10, 10000)) L.fail(429, "Too many attempts. Wait a moment.");
    const body = e.requestInfo().body || {};
    const game = s.game;
    L.assertTeamCanPlay(game, s.teamId);
    if (game.getString("allInPhase") !== "wager") L.fail(409, "Wagers are closed.", "wagers_closed");
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 0) L.fail(400, "Wager a whole number of points, 0 or more.");
    const max = L.allInMaxWager(game, s.teamId);
    if (amount > max) L.fail(400, "You can wager at most " + max + ".", "over_cap");

    const rec = new Record(e.app.findCollectionByNameOrId("wagers"));
    rec.set("game", game.id);
    rec.set("team", s.teamId);
    rec.set("amount", amount);
    try {
      e.app.save(rec);
    } catch (err) {
      let existing;
      try {
        existing = e.app.findFirstRecordByFilter("wagers", "game = {:g} && team = {:t}", { g: game.id, t: s.teamId });
      } catch (_) {
        throw err;
      }
      if (existing.getInt("amount") === amount) return e.json(200, { ok: true, duplicate: true, amount: amount });
      L.fail(409, "Your team already placed its wager.", "already_wagered");
    }
    return e.json(200, { ok: true, amount: amount, max: max });
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

// Phone self-registration: create a pending request and get a secret to
// check on it. Approval (by the host) turns it into a team session.
routerAdd(
  "POST",
  "/api/lockout/registrations",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const body = e.requestInfo().body || {};
    const ip = e.realIP();
    const game = L.findGameByCode(e.app, body.code);
    if (!L.hit(e.app, "reg:" + game.id + ":" + ip, 5, 600000)) L.fail(429, "Too many team requests. Wait a few minutes.");
    if (game.getBool("gameOver")) L.fail(409, "This game is over.", "game_over");
    if (game.getBool("paused")) L.fail(409, "The game is paused.", "paused");
    if (!L.normalizeSettings(L.json(game, "settings", {})).allowSelfRegistration) {
      L.fail(403, "This game doesn't accept new teams from phones.", "registration_closed");
    }
    const name = L.str(body.name, 1000);
    if (!name) L.fail(400, "Enter a team name.");
    if (name.length > L.MAX_NAME) L.fail(400, "Team names can be at most " + L.MAX_NAME + " characters.");
    const pending = e.app.findRecordsByFilter("team_registrations", "game = {:g} && status = 'pending'", "", 0, 0, { g: game.id });
    if (pending.length >= 30) L.fail(429, "This game has too many pending team requests.");

    const secret = $security.randomString(40);
    const rec = new Record(e.app.findCollectionByNameOrId("team_registrations"));
    rec.set("game", game.id);
    rec.set("name", name);
    rec.set("emoji", L.str(body.emoji, 16));
    rec.set("color", L.normalizeColor(body.color));
    rec.set("members", L.cleanMembers(body.members));
    rec.set("status", "pending");
    rec.set("secretHash", L.hashToken(secret));
    e.app.save(rec);
    return e.json(200, { id: rec.id, secret: secret, status: "pending" });
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

routerAdd("GET", "/api/lockout/registrations/{id}", (e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const secret = L.headerOf(e.requestInfo(), "x_lockout_registration");
  let rec;
  try {
    rec = e.app.findRecordById("team_registrations", e.request.pathValue("id"));
  } catch (_) {
    L.fail(404, "Request not found.");
  }
  if (!secret || !L.constantTimeEqual(rec.getString("secretHash"), L.hashToken(secret))) L.fail(404, "Request not found.");
  const status = rec.getString("status");
  if (status !== "approved") return e.json(200, { status: status });
  if (rec.getBool("claimed")) return e.json(200, { status: status, claimed: true });

  // Hand out exactly one session for an approved request.
  let token = "";
  let team = null;
  e.app.runInTransaction((txApp) => {
    const fresh = txApp.findRecordById("team_registrations", rec.id);
    if (fresh.getBool("claimed")) return;
    const game = txApp.findRecordById("games", fresh.getString("game"));
    const teamId = fresh.getString("team");
    if (!teamId || L.relIds(game, "teams").indexOf(teamId) < 0) return;
    token = L.createSession(txApp, game, teamId);
    team = L.teamView(txApp.findRecordById("teams", teamId));
    fresh.set("claimed", true);
    txApp.save(fresh);
  });
  if (!token) return e.json(200, { status: status, claimed: true });
  return e.json(200, { status: status, token: token, team: team });
});

// ------------------------------------------------------------------ host routes

// Full board (with answers) for the host and co-hosts.
routerAdd("GET", "/api/lockout/games/{code}/board", (e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const game = L.findGameByCode(e.app, e.request.pathValue("code"));
  L.requireGameAdmin(e.app, e, game);
  return e.json(200, L.ensureBoard(e.app, game).board);
});

// Edit a question's prompt/answer mid-game (the snapshot, and the library
// question too when the caller owns it).
routerAdd(
  "PATCH",
  "/api/lockout/games/{code}/board/{tile}",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const game = L.findGameByCode(e.app, e.request.pathValue("code"));
    L.requireGameAdmin(e.app, e, game);
    const body = e.requestInfo().body || {};
    const question = L.str(body.question, 2000);
    const answer = L.str(body.answer, 2000);
    if (!question || !answer) L.fail(400, "Question and answer can't be empty.");
    const tileId = e.request.pathValue("tile");
    let sourceId = "";
    let missing = false;
    e.app.runInTransaction((txApp) => {
      const b = L.ensureBoard(txApp, txApp.findRecordById("games", game.id));
      const found = L.findTile(b.board, tileId);
      if (!found) {
        missing = true;
        return;
      }
      found.tile.question = question;
      found.tile.answer = answer;
      sourceId = found.tile.sourceId || "";
      b.record.set("questions", b.board.questions);
      txApp.save(b.record);
      // Re-save the game so `reveal` (and every screen) picks up the edit.
      txApp.save(txApp.findRecordById("games", game.id));
    });
    if (missing) L.fail(404, "Question not found on this board.");
    const auth = e.auth;
    if (sourceId && auth) {
      try {
        const q = e.app.findRecordById("questions", sourceId);
        if (q.getString("user") === auth.id) {
          q.set("question", question);
          q.set("answer", answer);
          e.app.save(q);
        }
      } catch (_) {
        /* library question gone: the game copy is what matters */
      }
    }
    return e.json(200, { ok: true });
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

routerAdd("GET", "/api/lockout/games/{code}/pins", (e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const game = L.findGameByCode(e.app, e.request.pathValue("code"));
  L.requireGameAdmin(e.app, e, game);
  return e.json(200, { pins: L.ensurePins(e.app, game) });
});

routerAdd("POST", "/api/lockout/games/{code}/teams/{team}/rotate-pin", (e) => {
  const L = require(`${__hooks}/lockout/lib.js`);
  const game = L.findGameByCode(e.app, e.request.pathValue("code"));
  L.requireGameAdmin(e.app, e, game);
  const teamId = e.request.pathValue("team");
  if (L.relIds(game, "teams").indexOf(teamId) < 0) L.fail(404, "That team isn't in this game.");
  return e.json(200, { team: teamId, pin: L.rotatePin(e.app, game, teamId) });
});

routerAdd("POST", "/api/lockout/games/{code}/registrations/{id}/approve", (e) => require(`${__hooks}/lockout/lib.js`).registrationDecision(e, true));
routerAdd("POST", "/api/lockout/games/{code}/registrations/{id}/reject", (e) => require(`${__hooks}/lockout/lib.js`).registrationDecision(e, false));

// Atomic score change: applies deltas to the latest scores in one transaction
// (so a host and co-host scoring at the same moment never overwrite each
// other) and records an undo step. `undo: true` pops the last step instead.
routerAdd(
  "POST",
  "/api/lockout/games/{code}/scores",
  (e) => {
    const L = require(`${__hooks}/lockout/lib.js`);
    const game = L.findGameByCode(e.app, e.request.pathValue("code"));
    L.requireGameAdmin(e.app, e, game);
    const body = e.requestInfo().body || {};
    const PATCHABLE = ["showAnswer", "passedTeams", "wildcard", "allIn"];
    const deltas = body.deltas || {};
    const patch = body.patch || {};
    const teamIds = L.relIds(game, "teams");
    for (const teamId in deltas) {
      const d = Number(deltas[teamId]);
      if (!Number.isFinite(d) || Math.abs(d) > 1e7) L.fail(400, "Invalid score change.");
      if (teamIds.indexOf(teamId) < 0) L.fail(400, "That team isn't in this game.");
    }
    for (const k in patch) {
      if (PATCHABLE.indexOf(k) < 0) L.fail(400, `"${k}" can't be changed with a score update.`);
    }
    const expectRev = body.expectRev === undefined || body.expectRev === null ? null : Number(body.expectRev);
    if (expectRev !== null && !Number.isInteger(expectRev)) L.fail(400, "Invalid revision.");
    let saved = null;
    let nothingToUndo = false;
    let stale = false;
    e.app.runInTransaction((txApp) => {
      const fresh = txApp.findRecordById("games", game.id);
      // State-advancing score changes (All In reveal, Wildcard result) carry the
      // revision they were computed from, so a second host's duplicate click
      // can't apply the same step twice.
      if (expectRev !== null && fresh.getInt("rev") !== expectRev) {
        stale = true;
        return;
      }
      let history = L.json(fresh, "scoreHistory", []);
      if (!Array.isArray(history)) history = [];
      if (body.undo) {
        if (!history.length) {
          nothingToUndo = true;
          return;
        }
        const snap = history.pop();
        if (Array.isArray(snap)) fresh.set("teamScores", snap);
        else {
          fresh.set("teamScores", snap.teamScores || []);
          fresh.set("wildcard", snap.wildcard === undefined ? null : snap.wildcard);
          fresh.set("allIn", snap.allIn === undefined ? null : snap.allIn);
        }
        fresh.set("scoreHistory", history);
      } else {
        const scores = L.json(fresh, "teamScores", []);
        history.push({ teamScores: scores, wildcard: L.json(fresh, "wildcard", null), allIn: L.json(fresh, "allIn", null) });
        const next = scores.map((s) => ({ id: s.id, score: Number(s.score) || 0 }));
        for (const teamId in deltas) {
          const d = Number(deltas[teamId]);
          const row = next.filter((s) => s.id === teamId)[0];
          if (row) row.score += Math.round(d);
          else next.push({ id: teamId, score: Math.round(d) });
        }
        fresh.set("teamScores", next);
        fresh.set("scoreHistory", history.slice(-20));
        for (const k in patch) fresh.set(k, patch[k]);
      }
      txApp.save(fresh);
      saved = fresh;
    });
    if (stale) L.fail(409, "The game changed since this was computed. Reload and try again.", "stale_revision");
    if (nothingToUndo) L.fail(409, "Nothing to undo.");
    $apis.enrichRecord(e, saved);
    return e.json(200, saved);
  },
  $apis.bodyLimit(LIMIT_SMALL)
);

// ------------------------------------------------------------------ housekeeping

cronAdd("lockoutRateLimitSweep", "*/10 * * * *", () => {
  const L = require(`${__hooks}/lockout/lib.js`);
  L.sweepRateLimits($app);
});

// Retention: drop revoked or idle team sessions after 7 days.
cronAdd("lockoutSessionCleanup", "17 3 * * *", () => {
  const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().replace("T", " ");
  const old = $app.findRecordsByFilter("team_sessions", "lastSeen < {:cutoff}", "", 500, 0, { cutoff: cutoff });
  for (let i = 0; i < old.length; i++) $app.delete(old[i]);
});
