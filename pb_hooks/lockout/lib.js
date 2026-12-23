// Shared server logic for Lockout's PocketBase hooks (pb_hooks/lockout.pb.js).
//
// PocketBase runs every hook handler in its own JS VM, so handlers must
// `require()` this file instead of sharing top-level functions.
//
// Security model (see SECURITY.md):
// - A game code (`uniqueID`) only *locates* a room. Room data is read with the
//   `X-Lockout-Game: <code>` header and is redacted for anyone who isn't the
//   host or a co-host.
// - Players act through `/api/lockout/*` routes with a per-team session token
//   (`X-Lockout-Team`), obtained by exchanging a per-team join PIN.
// - The full board (answers, future prompts) lives in `game_boards`, which only
//   the server can read. Clients get the public layout (`games.publicBoard`)
//   and the active prompt (`games.reveal`).

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PIN_LENGTH = 6;
const TOKEN_LENGTH = 48;
const MAX_TEXT = 200;
const MAX_NAME = 40;
const MAX_MEMBERS = 12;
const TIMER_GRACE_MS = 750;

// ---------------------------------------------------------------- utilities

function json(record, field, fallback) {
  const s = record.getString(field);
  if (!s || s === "null") return fallback;
  try {
    const v = JSON.parse(s);
    return v === null || v === undefined ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

function list(record, field) {
  const v = json(record, field, []);
  return Array.isArray(v) ? v.map(String) : [];
}

function relIds(record, field) {
  const v = record.get(field);
  if (!v) return [];
  if (typeof v === "string") return v ? [v] : [];
  const out = [];
  for (let i = 0; i < v.length; i++) out.push(String(v[i]));
  return out;
}

function headerOf(info, name) {
  if (!info || !info.headers) return "";
  const v = info.headers[name];
  return v === undefined || v === null ? "" : String(v);
}

function str(v, max) {
  if (v === undefined || v === null) return "";
  const s = String(v).trim();
  return max && s.length > max ? s.slice(0, max) : s;
}

/**
 * Throws an API error. `code` (optional) is a stable machine-readable reason;
 * PocketBase only passes validation errors through in `data`, so it arrives as
 * `data.code.code` (see src/lib/lockoutApi.ts).
 */
function fail(status, message, code) {
  const data = code ? { code: new ValidationError(String(code), message) } : {};
  if (status === 400) throw new BadRequestError(message, data);
  if (status === 401) throw new UnauthorizedError(message, data);
  if (status === 403) throw new ForbiddenError(message, data);
  if (status === 404) throw new NotFoundError(message, data);
  if (status === 429) throw new TooManyRequestsError(message, data);
  throw new ApiError(status, message, data);
}

function randomCode(length) {
  return $security.randomStringWithAlphabet(length, CODE_ALPHABET);
}

function hashToken(token) {
  return $security.sha256("lockout:" + token);
}

function nowMs() {
  return Date.now();
}

function parseTime(s) {
  if (!s) return NaN;
  return Date.parse(String(s).replace(" ", "T"));
}

// ---------------------------------------------------------------- settings
// Server copies of src/lib/scoring.ts rules that decide what players may do.

function normalizeSettings(settings) {
  const s = settings || {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const multiplier = num(s.pointMultiplier, 1);
  return {
    gameMode: ["classic", "rounds", "elimination", "speed", "solo"].indexOf(s.gameMode) >= 0 ? s.gameMode : "classic",
    pointMultiplier: multiplier > 0 ? multiplier : 1,
    customValues: Array.isArray(s.customValues)
      ? s.customValues.map(Number).filter((v) => Number.isFinite(v) && v > 0)
      : [],
    allInCapMode: s.allInCapMode === "score_or_top" ? "score_or_top" : "score",
    allowSelfRegistration: Boolean(s.allowSelfRegistration),
  };
}

function scoreOf(scores, teamId) {
  for (let i = 0; i < scores.length; i++) if (scores[i] && scores[i].id === teamId) return Number(scores[i].score) || 0;
  return 0;
}

function roundMultiplier(settings, round) {
  if (settings.gameMode !== "rounds") return 1;
  return (round || 1) >= 2 ? 2 : 1;
}

// ---------------------------------------------------------------- lookups

function findGameByCode(app, code) {
  const c = str(code, 32).toUpperCase();
  if (!/^[A-Z0-9]{4,16}$/.test(c)) fail(404, "Game not found.");
  try {
    return app.findFirstRecordByFilter("games", "uniqueID = {:code}", { code: c });
  } catch (_) {
    fail(404, "Game not found.");
  }
}

/** True for the game's host, a valid co-host code, or a superuser. */
function isGameAdmin(app, game, info) {
  if (!info) return false;
  if (info.auth && typeof info.hasSuperuserAuth === "function" && info.hasSuperuserAuth()) return true;
  const host = game.getString("host");
  if (!host) return false;
  if (info.auth && info.auth.id === host) return true;
  const code = headerOf(info, "x_cohost_code");
  if (!code || code.length > 64) return false;
  try {
    app.findFirstRecordByFilter("game_cohosts", "game = {:game} && code = {:code}", { game: game.id, code: code });
    return true;
  } catch (_) {
    return false;
  }
}

function requireGameAdmin(app, e, game) {
  if (!isGameAdmin(app, game, e.requestInfo())) fail(403, "Only the host or a co-host can do that.");
}

// ---------------------------------------------------------------- board snapshot

function mediaOf(q) {
  const file = q.getString("media");
  const kind = q.getString("mediaType");
  if (file) {
    return { mediaRef: q.collection().id + "/" + q.id + "/" + file, mediaType: kind || inferMediaKind(file) };
  }
  const url = q.getString("mediaUrl").trim();
  if (url) return { mediaUrl: url, mediaType: kind || inferMediaKind(url) };
  return null;
}

function inferMediaKind(name) {
  if (/\.(mp3|wav|ogg|m4a|aac|flac)(?:$|[?#])/i.test(name) || name.indexOf("data:audio/") === 0) return "audio";
  if (/\.(mp4|webm|mov|m4v|ogv)(?:$|[?#])/i.test(name) || name.indexOf("data:video/") === 0) return "video";
  return "image";
}

/**
 * Builds the full board for a template, as the host sees it. Tile ids are
 * opaque (`useSourceIds` keeps question ids, for games created before
 * snapshots existed, whose saved state already refers to question ids).
 */
function buildBoard(app, templateId, settingsRaw, useSourceIds) {
  const settings = normalizeSettings(settingsRaw);
  const template = app.findRecordById("game_templates", templateId);
  const categoryIds = relIds(template, "categories");
  const questionIds = relIds(template, "questions");
  const questions = questionIds.length ? app.findRecordsByIds("questions", questionIds) : [];
  const categories = [];
  const columns = [];
  for (let c = 0; c < categoryIds.length; c++) {
    let cat;
    try {
      cat = app.findRecordById("question_categories", categoryIds[c]);
    } catch (_) {
      continue;
    }
    const inCat = questions
      .filter((q) => q.getString("category") === cat.id)
      .sort((a, b) => (a.getFloat("difficulty") || 0) - (b.getFloat("difficulty") || 0));
    const col = [];
    for (let i = 0; i < inCat.length; i++) {
      const q = inCat[i];
      const custom = settings.customValues[i];
      const own = q.getFloat("value");
      const base = custom !== undefined ? custom : own > 0 ? own : (i + 1) * 100;
      const opts = json(q, "options", []);
      const tile = {
        id: useSourceIds ? q.id : "t" + $security.randomString(14),
        sourceId: q.id,
        question: q.getString("question"),
        answer: q.getString("answer"),
        value: Math.round(base * settings.pointMultiplier),
      };
      const media = mediaOf(q);
      if (media) Object.assign(tile, media);
      const qt = q.getString("questionType");
      if (qt) tile.questionType = qt;
      if (Array.isArray(opts)) {
        const clean = opts.map((o) => String(o).trim()).filter(Boolean);
        if (clean.length) tile.options = clean;
      }
      col.push(tile);
    }
    categories.push(cat.getString("name"));
    columns.push(col);
  }
  return { categories: categories, questions: columns };
}

function publicBoardOf(board) {
  return {
    categories: board.categories,
    tiles: board.questions.map((col) => col.map((t) => ({ id: t.id, value: t.value }))),
  };
}

/** True once init-db.mjs has created the server-only collections. */
function snapshotsReady(app) {
  try {
    app.findCollectionByNameOrId("game_boards");
    app.findCollectionByNameOrId("game_secrets");
    app.findCollectionByNameOrId("team_sessions");
    return true;
  } catch (_) {
    return false;
  }
}

function findBoardRecord(app, gameId) {
  try {
    return app.findFirstRecordByFilter("game_boards", "game = {:game}", { game: gameId });
  } catch (_) {
    return null;
  }
}

/**
 * Returns the game's board snapshot, creating it for games that predate
 * snapshots (their state refers to question ids, so those are kept).
 */
function ensureBoard(app, game, storePublic) {
  const existing = findBoardRecord(app, game.id);
  if (existing) return { record: existing, board: { categories: json(existing, "categories", []), questions: json(existing, "questions", []) } };
  const templateId = game.getString("template");
  let board = { categories: [], questions: [] };
  if (templateId) {
    try {
      board = buildBoard(app, templateId, json(game, "settings", {}), true);
    } catch (err) {
      console.log("[lockout] could not build board for game " + game.id + ": " + err);
    }
  }
  const col = app.findCollectionByNameOrId("game_boards");
  const rec = new Record(col);
  rec.set("game", game.id);
  rec.set("categories", board.categories);
  rec.set("questions", board.questions);
  try {
    app.save(rec);
  } catch (err) {
    // Another request created it first (unique index): use that one.
    const again = findBoardRecord(app, game.id);
    if (again) return { record: again, board: { categories: json(again, "categories", []), questions: json(again, "questions", []) } };
    throw err;
  }
  if (storePublic !== false && (!game.getString("publicBoard") || game.getString("publicBoard") === "null")) {
    try {
      const fresh = app.findRecordById("games", game.id);
      fresh.set("publicBoard", publicBoardOf(board));
      app.save(fresh);
    } catch (err) {
      console.log("[lockout] could not store public board for game " + game.id + ": " + err);
    }
  }
  return { record: rec, board: board };
}

function findTile(board, tileId) {
  if (!tileId) return null;
  for (let c = 0; c < board.questions.length; c++) {
    const col = board.questions[c];
    for (let r = 0; r < col.length; r++) {
      if (col[r].id === tileId) return { tile: col[r], col: c, row: r, category: board.categories[c] };
    }
  }
  return null;
}

/**
 * The active question as players may see it: the prompt once it's on screen
 * (a Wildcard prompt only after the wager is locked) and the answer only
 * after the host reveals it.
 */
function computeReveal(app, game) {
  const active = game.getString("currentActiveQuestion");
  if (!active) return null;
  const found = findTile(ensureBoardForReveal(app, game), active);
  if (!found) return { id: active };
  const t = found.tile;
  const showAnswer = game.getBool("showAnswer");
  const wildcard = json(game, "wildcard", null);
  const isWildcard = Boolean(wildcard && wildcard.question === active);
  const wagerLocked = isWildcard && wildcard.wager !== null && wildcard.wager !== undefined;
  const promptVisible = !isWildcard || wagerLocked || showAnswer;
  const out = {
    id: t.id,
    category: found.category,
    col: found.col,
    row: found.row,
    value: t.value,
    questionType: t.questionType || "buzzer",
    promptVisible: promptVisible,
  };
  if (promptVisible) {
    out.question = t.question;
    if (t.mediaRef) out.mediaRef = t.mediaRef;
    if (t.mediaUrl) out.mediaUrl = t.mediaUrl;
    if (t.mediaType) out.mediaType = t.mediaType;
    if (t.options) out.options = t.options;
  }
  if (showAnswer) out.answer = t.answer;
  return out;
}

function ensureBoardForReveal(app, game) {
  const rec = findBoardRecord(app, game.id);
  if (rec) return { categories: json(rec, "categories", []), questions: json(rec, "questions", []) };
  // Called while the game itself is being saved, so don't save it again here.
  return ensureBoard(app, game, false).board;
}

// ---------------------------------------------------------------- redaction

/** Removes host-only data from a game record before a non-admin sees it. */
function redactGame(app, record, info) {
  if (isGameAdmin(app, record, info)) return;
  record.hide("wildcards", "scoreHistory", "cohostCode", "buzzerQueue", "template", "host");

  const phase = record.getString("allInPhase");
  const allIn = json(record, "allIn", null);
  if (allIn) {
    const order = Array.isArray(allIn.order) ? allIn.order : [];
    const revealed = Number(allIn.revealed) || 0;
    const shown = {};
    for (let i = 0; i < Math.min(revealed, order.length); i++) shown[order[i]] = true;
    const pick = (obj) => {
      const out = {};
      if (!obj) return out;
      for (const k in obj) if (phase === "done" || shown[k]) out[k] = obj[k];
      return out;
    };
    const safe = { category: allIn.category || "", order: order, revealed: revealed, results: pick(allIn.results), applied: pick(allIn.applied) };
    if (phase === "question" || phase === "reveal" || phase === "done") safe.question = allIn.question || "";
    if (phase === "done" || (phase === "reveal" && revealed > 0)) safe.answer = allIn.answer || "";
    record.set("allIn", safe);
  }

  const tb = json(record, "tiebreaker", null);
  if (tb && !tb.showAnswer) record.set("tiebreaker", { question: tb.question || "", showAnswer: false });
}

/** Hides each All In wager from non-admins until that team is revealed. */
function redactWager(app, record, info) {
  let game;
  try {
    game = app.findRecordById("games", record.getString("game"));
  } catch (_) {
    record.hide("amount");
    return;
  }
  if (isGameAdmin(app, game, info)) return;
  const phase = game.getString("allInPhase");
  if (phase === "done") return;
  const allIn = json(game, "allIn", {});
  const order = Array.isArray(allIn.order) ? allIn.order : [];
  const idx = order.indexOf(record.getString("team"));
  if (phase === "reveal" && idx >= 0 && idx < (Number(allIn.revealed) || 0)) return;
  record.hide("amount");
}

// ---------------------------------------------------------------- rate limiting
// Small fixed-window counters in the app store (per PocketBase process), used
// on top of PocketBase's own per-IP rate limiter for keys it can't express,
// such as "failed PINs for this game from this IP".

function hit(app, key, limit, windowMs) {
  const store = app.store();
  const bucket = Math.floor(nowMs() / windowMs);
  const k = "lockout:rl:" + key + ":" + bucket;
  const n = (Number(store.get(k)) || 0) + 1;
  store.set(k, n);
  return n <= limit;
}

function count(app, key, windowMs) {
  const bucket = Math.floor(nowMs() / windowMs);
  return Number(app.store().get("lockout:rl:" + key + ":" + bucket)) || 0;
}

function sweepRateLimits(app) {
  const store = app.store();
  const all = store.getAll();
  const now = nowMs();
  for (const k in all) {
    if (k.indexOf("lockout:rl:") !== 0) continue;
    const parts = k.split(":");
    const bucket = Number(parts[parts.length - 1]);
    // Buckets are at most 10 minutes wide; anything older than an hour is stale.
    if (!Number.isFinite(bucket) || bucket * 60000 < now - 3600000) store.remove(k);
  }
}

// ---------------------------------------------------------------- secrets, PINs and sessions

function secretsOf(app, game) {
  let rec;
  try {
    rec = app.findFirstRecordByFilter("game_secrets", "game = {:game}", { game: game.id });
  } catch (_) {
    rec = new Record(app.findCollectionByNameOrId("game_secrets"));
    rec.set("game", game.id);
    rec.set("teamPins", {});
  }
  return rec;
}

/** Makes sure every team in the game has a join PIN. Returns { teamId: pin }. */
function ensurePins(app, game) {
  const rec = secretsOf(app, game);
  const pins = json(rec, "teamPins", {}) || {};
  const teams = relIds(game, "teams");
  let changed = rec.isNew();
  const used = {};
  for (const t in pins) used[pins[t]] = true;
  for (let i = 0; i < teams.length; i++) {
    if (pins[teams[i]]) continue;
    let pin;
    do {
      pin = randomCode(PIN_LENGTH);
    } while (used[pin]);
    used[pin] = true;
    pins[teams[i]] = pin;
    changed = true;
  }
  if (changed) {
    rec.set("teamPins", pins);
    app.save(rec);
  }
  const out = {};
  for (let i = 0; i < teams.length; i++) out[teams[i]] = pins[teams[i]];
  return out;
}

function rotatePin(app, game, teamId) {
  const rec = secretsOf(app, game);
  const pins = json(rec, "teamPins", {}) || {};
  const used = {};
  for (const t in pins) used[pins[t]] = true;
  let pin;
  do {
    pin = randomCode(PIN_LENGTH);
  } while (used[pin]);
  pins[teamId] = pin;
  rec.set("teamPins", pins);
  app.save(rec);
  revokeSessions(app, game.id, [teamId]);
  return pin;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function createSession(app, game, teamId) {
  const token = $security.randomString(TOKEN_LENGTH);
  const rec = new Record(app.findCollectionByNameOrId("team_sessions"));
  rec.set("game", game.id);
  rec.set("team", teamId);
  rec.set("tokenHash", hashToken(token));
  rec.set("revoked", false);
  rec.set("lastSeen", new Date().toISOString());
  app.save(rec);
  return token;
}

function revokeSessions(app, gameId, teamIds) {
  let filter = "game = {:game} && revoked = false";
  const sessions = app.findRecordsByFilter("team_sessions", filter, "", 0, 0, { game: gameId });
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (teamIds && teamIds.indexOf(s.getString("team")) < 0) continue;
    s.set("revoked", true);
    app.save(s);
  }
}

/**
 * Resolves the caller's team session from `X-Lockout-Team`. Returns
 * { session, game, teamId }; fails with 401 for a missing, unknown or revoked
 * token, or a team that is no longer in the game.
 */
function requireSession(app, e) {
  const token = headerOf(e.requestInfo(), "x_lockout_team");
  if (!token || token.length > 128) fail(401, "Join the game with your team PIN first.");
  let session;
  try {
    session = app.findFirstRecordByFilter("team_sessions", "tokenHash = {:h}", { h: hashToken(token) });
  } catch (_) {
    fail(401, "Your team session has expired. Join again with your team PIN.");
  }
  if (session.getBool("revoked")) fail(401, "Your team session was ended by the host. Join again with your team PIN.");
  let game;
  try {
    game = app.findRecordById("games", session.getString("game"));
  } catch (_) {
    fail(401, "This game no longer exists.");
  }
  const teamId = session.getString("team");
  if (relIds(game, "teams").indexOf(teamId) < 0) fail(401, "Your team is no longer in this game.");
  const seen = parseTime(session.getString("lastSeen"));
  if (!Number.isFinite(seen) || nowMs() - seen > 60000) {
    session.set("lastSeen", new Date().toISOString());
    try {
      app.save(session);
    } catch (_) {
      /* best effort */
    }
  }
  return { session: session, game: game, teamId: teamId };
}

// ---------------------------------------------------------------- play rules

function assertTeamCanPlay(game, teamId) {
  if (game.getBool("gameOver")) fail(409, "The game is over.", "game_over");
  if (game.getBool("paused")) fail(409, "The game is paused.", "paused");
  if (list(game, "eliminatedTeams").indexOf(teamId) >= 0) fail(403, "Your team has been eliminated.", "eliminated");
  if (list(game, "lockedTeams").indexOf(teamId) >= 0) fail(403, "Your team is locked by the host.", "locked");
}

function timerExpired(game, type) {
  if (game.getString("timerType") !== type) return false;
  const paused = game.get("timerPausedRemaining");
  if (paused !== null && paused !== undefined && Number(paused) > 0) return false;
  const ends = parseTime(game.getString("timerEndsAt"));
  if (!Number.isFinite(ends)) return false;
  return nowMs() > ends + TIMER_GRACE_MS;
}

function allInMaxWager(game, teamId) {
  const settings = normalizeSettings(json(game, "settings", {}));
  const score = scoreOf(json(game, "teamScores", []), teamId);
  if (settings.allInCapMode === "score_or_top") {
    const pub = json(game, "publicBoard", null);
    let top = 0;
    if (pub && Array.isArray(pub.tiles)) {
      for (let c = 0; c < pub.tiles.length; c++)
        for (let r = 0; r < pub.tiles[c].length; r++) top = Math.max(top, Number(pub.tiles[c][r].value) || 0);
    }
    top = top * roundMultiplier(settings, game.getInt("round"));
    return Math.max(score, top, 0);
  }
  return Math.max(score, 0);
}

function normalizeColor(v) {
  const s = str(v, 16);
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : "";
}

function cleanMembers(v) {
  if (!Array.isArray(v)) return [];
  return v.map((m) => str(m, MAX_NAME)).filter(Boolean).slice(0, MAX_MEMBERS);
}

function teamView(team) {
  return {
    id: team.id,
    name: team.getString("name"),
    color: team.getString("color"),
    emoji: team.getString("emoji"),
  };
}

// ---------------------------------------------------------------- host decisions

function registrationDecision(e, approve) {
  const L = module.exports;
  const game = L.findGameByCode(e.app, e.request.pathValue("code"));
  L.requireGameAdmin(e.app, e, game);
  const regId = e.request.pathValue("id");
  let result = null;
  let error = null;
  e.app.runInTransaction((txApp) => {
    let reg;
    try {
      reg = txApp.findRecordById("team_registrations", regId);
    } catch (_) {
      error = [404, "Request not found."];
      return;
    }
    if (reg.getString("game") !== game.id) {
      error = [404, "Request not found."];
      return;
    }
    if (reg.getString("status") !== "pending") {
      result = { status: reg.getString("status"), team: reg.getString("team") };
      return;
    }
    if (!approve) {
      reg.set("status", "rejected");
      txApp.save(reg);
      result = { status: "rejected" };
      return;
    }
    const fresh = txApp.findRecordById("games", game.id);
    const host = fresh.getString("host");
    if (fresh.getBool("gameOver") || !host) {
      error = [409, fresh.getBool("gameOver") ? "This game is over." : "This game has no host to own new teams."];
      return;
    }
    const team = new Record(txApp.findCollectionByNameOrId("teams"));
    team.set("name", reg.getString("name"));
    team.set("color", reg.getString("color"));
    team.set("emoji", reg.getString("emoji"));
    team.set("members", L.json(reg, "members", []));
    team.set("user", host);
    team.set("isPublic", false);
    txApp.save(team);
    const teams = L.relIds(fresh, "teams");
    teams.push(team.id);
    const scores = L.json(fresh, "teamScores", []);
    scores.push({ id: team.id, score: 0 });
    fresh.set("teams", teams);
    fresh.set("teamScores", scores);
    txApp.save(fresh);
    L.ensurePins(txApp, fresh);
    reg.set("status", "approved");
    reg.set("team", team.id);
    txApp.save(reg);
    result = { status: "approved", team: team.id };
  });
  if (error) fail(error[0], error[1]);
  return e.json(200, result);
}


module.exports = {
  registrationDecision,
  CODE_ALPHABET,
  MAX_TEXT,
  MAX_NAME,
  json,
  list,
  relIds,
  headerOf,
  str,
  fail,
  randomCode,
  hashToken,
  normalizeSettings,
  scoreOf,
  findGameByCode,
  isGameAdmin,
  requireGameAdmin,
  buildBoard,
  publicBoardOf,
  snapshotsReady,
  findBoardRecord,
  ensureBoard,
  findTile,
  computeReveal,
  redactGame,
  redactWager,
  hit,
  count,
  sweepRateLimits,
  ensurePins,
  rotatePin,
  constantTimeEqual,
  createSession,
  revokeSessions,
  requireSession,
  assertTeamCanPlay,
  timerExpired,
  allInMaxWager,
  normalizeColor,
  cleanMembers,
  teamView,
};
