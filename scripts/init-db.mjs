// Creates or updates the PocketBase collections the Lockout app needs.
// Targets PocketBase v0.23+ (superusers, `fields` schema, batch API).
//
// Usage (from the repo root, any machine with Node 18+):
//   PB_URL=https://pb.example.com \
//   PB_SUPERUSER_EMAIL=you@example.com \
//   PB_SUPERUSER_PASSWORD='...' \
//   node scripts/init-db.mjs [--dry-run] [--sync-rules]
//
// Safe to re-run: existing collections are kept, and only missing fields are added.
// Existing fields and data are never changed or deleted. Access rules are set on
// new collections; pass --sync-rules to also apply them to existing ones.

import PocketBase from "pocketbase";

const PB_URL = process.env.PB_URL;
const EMAIL = process.env.PB_SUPERUSER_EMAIL || process.env.ADMIN_EMAIL;
const PASSWORD = process.env.PB_SUPERUSER_PASSWORD || process.env.ADMIN_PASSWORD;
const DRY_RUN = process.argv.includes("--dry-run");
const SYNC_RULES = process.argv.includes("--sync-rules");

if (!PB_URL || !EMAIL || !PASSWORD) {
  console.error("Set PB_URL, PB_SUPERUSER_EMAIL and PB_SUPERUSER_PASSWORD.");
  process.exit(1);
}

const pb = new PocketBase(PB_URL);
pb.autoCancellation(false);

// Rules: "" = anyone (incl. guests), null = superusers only, otherwise a filter.
// Superusers (the _superusers collection) bypass every rule, so rules never
// mention them. Anyone can read what players and the board need; only the
// owner can change their own content.
const LOGGED_IN = '@request.auth.id != ""';
// The record's owner field must be the caller, on create and on any update
// that sends it, so nobody can create content as someone else or hand it over.
const owns = (field) => `${LOGGED_IN} && ${field} = @request.auth.id`;
const keepsOwner = (field) =>
  `(@request.body.${field}:isset = false || @request.body.${field} = @request.auth.id)`;
const AUTHOR_RULES = {
  listRule: "isPublic = true || (@request.auth.id != \"\" && user = @request.auth.id)",
  viewRule: "isPublic = true || (@request.auth.id != \"\" && user = @request.auth.id)",
  createRule: owns("user"),
  updateRule: `${owns("user")} && ${keepsOwner("user")}`,
  deleteRule: owns("user"),
};

// Teams: you only list your own (the setup page relies on this rule instead of
// a client filter), but anyone can view one by id so the TV board and phone
// buzzers can show team names.
const TEAM_RULES = {
  ...AUTHOR_RULES,
  // The auth check matters: guests have an empty auth id, which would match
  // teams saved without an owner.
  listRule: owns("user"),
  viewRule: "",
};

// Co-host header check: codes live in `game_cohosts` (readable only by the
// host) so guests inspecting `games` cannot steal them. Uses the back-relation
// `game_cohosts_via_game` so each game only checks its own co-host record.
const COHOST_HEADER = '@request.headers.x_cohost_code != ""';
const COHOST_FOR_GAME_ID = `(host != "" && ${COHOST_HEADER} && game_cohosts_via_game.code ?= @request.headers.x_cohost_code)`;
const COHOST_FOR_GAME_REF = `(game.host != "" && ${COHOST_HEADER} && game.game_cohosts_via_game.code ?= @request.headers.x_cohost_code)`;

const GAME_INITIAL_RULES = {
  listRule: "",
  viewRule: "",
  createRule: owns("host"),
  updateRule: `${owns("host")} && ${keepsOwner("host")}`,
  deleteRule: owns("host"),
};

// Games: anyone can read (the TV board and phones aren't logged in). Only the
// game's host (or a co-host presenting a valid secret code via header) can
// update it, and only the host can delete it or hold ownership. Guests can't
// write to a game at all; phones buzz by creating a `buzzes` record.
// `buzzerQueue` is kept (read-only, no longer written) for one release so old
// clients don't crash.
const GAME_RULES = {
  ...GAME_INITIAL_RULES,
  updateRule: `(${owns("host")} && ${keepsOwner("host")}) || (${COHOST_FOR_GAME_ID} && @request.body.host:isset = false && @request.body.cohostCode:isset = false)`,
};

const GAME_HOST_ONLY = `${LOGGED_IN} && game.host = @request.auth.id`;
const COHOST_RULES = {
  listRule: GAME_HOST_ONLY,
  viewRule: GAME_HOST_ONLY,
  createRule: GAME_HOST_ONLY,
  updateRule: `${GAME_HOST_ONLY} && @request.body.game:isset = false`,
  deleteRule: GAME_HOST_ONLY,
};

const HISTORY_RULES = {
  listRule: owns("host"),
  viewRule: owns("host"),
  createRule: owns("host"),
  updateRule: `${owns("host")} && ${keepsOwner("host")}`,
  deleteRule: owns("host"),
};

// Buzzes: one record per team per buzz round. Anyone can create one, but
// only while the game's buzzers are open, only for the game's current round,
// and only for a team that is in that game. The server sets `created`, which
// decides the order. Nobody but a superuser can change or delete a buzz.
const BUZZ_RULES = {
  listRule: "",
  viewRule: "",
  createRule:
    "game.paused = false && game.gameOver = false && game.buzzerUnlocked = true && round = game.buzzRound && game.teams.id ?= team",
  updateRule: null,
  deleteRule: null,
};

// All In wagers: phones (guests) place one wager per team while the game is
// in its wager phase. Only the host/co-host can see them until the reveal starts.
const WAGER_RULES = {
  listRule: `(${GAME_HOST_ONLY}) || game.allInPhase = "reveal" || game.allInPhase = "done" || ${COHOST_FOR_GAME_REF}`,
  viewRule: `(${GAME_HOST_ONLY}) || game.allInPhase = "reveal" || game.allInPhase = "done" || ${COHOST_FOR_GAME_REF}`,
  createRule: 'game.paused = false && game.gameOver = false && game.allInPhase = "wager" && game.teams.id ?= team && amount >= 0',
  updateRule: null,
  deleteRule: null,
};

// Submitted answers (MC / typed / estimation): hidden from other players until
// the host reveals the answer, and only accepted for the active question/round.
const ANSWER_RULES = {
  listRule: `(${GAME_HOST_ONLY}) || game.showAnswer = true || ${COHOST_FOR_GAME_REF}`,
  viewRule: `(${GAME_HOST_ONLY}) || game.showAnswer = true || ${COHOST_FOR_GAME_REF}`,
  createRule:
    "game.paused = false && game.gameOver = false && game.teams.id ?= team && question = game.currentActiveQuestion && round = game.buzzRound && game.showAnswer = false && value != ''",
  updateRule: null,
  deleteRule: null,
};

const TEAM_REG_RULES = {
  // Registration includes personal names; the phone only needs to submit.
  listRule: `(${GAME_HOST_ONLY}) || ${COHOST_FOR_GAME_REF}`,
  viewRule: `(${GAME_HOST_ONLY}) || ${COHOST_FOR_GAME_REF}`,
  createRule: "game.paused = false && game.gameOver = false && game.settings.allowSelfRegistration = true && name != '' && status = 'pending'",
  updateRule: `${GAME_HOST_ONLY} && @request.body.game:isset = false`,
  deleteRule: GAME_HOST_ONLY,
};

const timestamps = [
  { name: "created", type: "autodate", onCreate: true, onUpdate: false },
  { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
];

const relation = (name, target, { single = false, required = false, cascade = false } = {}) => ({
  name,
  type: "relation",
  required,
  collectionId: `@${target}`, // resolved to a real id below
  cascadeDelete: cascade,
  minSelect: 0,
  maxSelect: single ? 1 : 999,
});

// Order matters: a collection must come after anything it relates to.
const COLLECTIONS = [
  {
    name: "users",
    rules: {
      // You can list yourself; logged-in users can view others by id (the
      // template picker shows the author's name).
      listRule: "id = @request.auth.id",
      viewRule: LOGGED_IN,
      // Anyone can register, but nobody can set the old isSuperuser flag.
      createRule: "@request.body.isSuperuser:isset = false",
      updateRule: "id = @request.auth.id && @request.body.isSuperuser:isset = false",
      deleteRule: "id = @request.auth.id",
    },
    fields: [
      { name: "username", type: "text" },
      // Deprecated: rules used to trust this user-settable flag. No rule reads
      // it any more; kept so existing data isn't dropped.
      { name: "isSuperuser", type: "bool" },
    ],
    isAuth: true,
  },
  {
    name: "teams",
    rules: TEAM_RULES,
    fields: [
      { name: "name", type: "text", required: true },
      relation("user", "users", { single: true, required: true }),
      { name: "isPublic", type: "bool" },
      { name: "color", type: "text" },
      { name: "emoji", type: "text" },
      { name: "members", type: "json", maxSize: 0 },
    ],
  },
  {
    name: "question_categories",
    rules: AUTHOR_RULES,
    fields: [
      { name: "name", type: "text", required: true },
      { name: "difficulty", type: "select", maxSelect: 1, values: ["Easy", "Medium", "Hard"] },
      { name: "isPublic", type: "bool" },
      relation("user", "users", { single: true, required: true }),
    ],
  },
  {
    name: "questions",
    rules: AUTHOR_RULES,
    fields: [
      { name: "question", type: "text", required: true },
      { name: "answer", type: "text", required: true },
      { name: "hint", type: "text" },
      { name: "value", type: "number" },
      relation("category", "question_categories", { single: true, required: true }),
      { name: "difficulty", type: "number" },
      { name: "tags", type: "json", maxSize: 0 },
      { name: "isPublic", type: "bool" },
      relation("user", "users", { single: true, required: true }),
      {
        name: "media",
        type: "file",
        maxSelect: 1,
        maxSize: 20971520,
        mimeTypes: ["image/*", "audio/*", "video/*"],
      },
      { name: "mediaUrl", type: "text" },
      { name: "mediaType", type: "select", maxSelect: 1, values: ["image", "audio", "video"] },
      {
        name: "questionType",
        type: "select",
        maxSelect: 1,
        values: ["buzzer", "multiple_choice", "typed", "estimation"],
      },
      { name: "options", type: "json", maxSize: 0 },
    ],
  },
  {
    name: "game_templates",
    rules: AUTHOR_RULES,
    fields: [
      { name: "title", type: "text", required: true },
      relation("categories", "question_categories"),
      relation("questions", "questions"),
      { name: "isPublic", type: "bool" },
      relation("user", "users", { single: true, required: true }),
    ],
  },
  {
    name: "games",
    rules: GAME_RULES,
    initialRules: GAME_INITIAL_RULES,
    deferredRules: true,
    fields: [
      { name: "title", type: "text" },
      { name: "uniqueID", type: "text", required: true },
      relation("template", "game_templates", { single: true }),
      // The user running the game. Set on create; backfilled below for
      // older games from the template's owner.
      relation("host", "users", { single: true }),
      relation("teams", "teams"),
      { name: "categories", type: "json", maxSize: 0 },
      { name: "values", type: "json", maxSize: 0 },
      { name: "teamScores", type: "json", maxSize: 0 },
      { name: "answeredQuestions", type: "json", maxSize: 0 },
      { name: "buzzerQueue", type: "json", maxSize: 0 },
      { name: "currentActiveQuestion", type: "text" },
      { name: "currentActiveTeam", type: "text" },
      { name: "showAnswer", type: "bool" },
      { name: "buzzerUnlocked", type: "bool" },
      { name: "hostForceShowQuestion", type: "bool" },
      // Goes up by one each time the host opens, resets or moves on from the
      // buzzers. Buzzes from an older round are ignored and can't be created.
      { name: "buzzRound", type: "number", onlyInt: true },
      // Score changes the host can undo (newest last), kept with the game so
      // a reload doesn't lose them.
      { name: "scoreHistory", type: "json", maxSize: 0 },
      // Wildcard tiles (question ids) and the one being played:
      // { question, team, wager, resolved }.
      { name: "wildcards", type: "json", maxSize: 0 },
      { name: "wildcard", type: "json", maxSize: 0 },
      // All In: "" (not started), "wager", "question", "reveal" or "done", plus
      // { category, question, answer, results: {teamId: bool}, order: [teamId], revealed }.
      { name: "allInPhase", type: "text" },
      { name: "allIn", type: "json", maxSize: 0 },
      { name: "gameOver", type: "bool" },
      { name: "paused", type: "bool" },
      { name: "lockedTeams", type: "json", maxSize: 0 },
      { name: "cohostCode", type: "text" },
      { name: "round", type: "number", onlyInt: true },
      { name: "eliminatedTeams", type: "json", maxSize: 0 },
      { name: "tiebreaker", type: "json", maxSize: 0 },
      { name: "settings", type: "json", maxSize: 0 },
      { name: "passedTeams", type: "json", maxSize: 0 },
      { name: "timerEndsAt", type: "text" },
      { name: "timerType", type: "text" },
      { name: "timerPausedRemaining", type: "number" },
    ],
    indexes: [
      "CREATE UNIQUE INDEX `idx_games_unique_id` ON `games` (`uniqueID`)",
    ],
  },
  {
    name: "game_cohosts",
    rules: COHOST_RULES,
    fields: [
      relation("game", "games", { single: true, required: true, cascade: true }),
      { name: "code", type: "text", required: true },
    ],
    indexes: [
      "CREATE UNIQUE INDEX `idx_game_cohosts_game` ON `game_cohosts` (`game`)",
    ],
  },
  {
    name: "buzzes",
    rules: BUZZ_RULES,
    fields: [
      relation("game", "games", { single: true, required: true, cascade: true }),
      relation("team", "teams", { single: true, required: true, cascade: true }),
      { name: "round", type: "number", onlyInt: true },
    ],
    indexes: [
      "CREATE UNIQUE INDEX `idx_buzzes_game_round_team` ON `buzzes` (`game`, `round`, `team`)",
    ],
  },
  {
    name: "wagers",
    rules: WAGER_RULES,
    fields: [
      relation("game", "games", { single: true, required: true, cascade: true }),
      relation("team", "teams", { single: true, required: true, cascade: true }),
      { name: "amount", type: "number", onlyInt: true, min: 0 },
    ],
    indexes: [
      "CREATE UNIQUE INDEX `idx_wagers_game_team` ON `wagers` (`game`, `team`)",
    ],
  },
  {
    name: "answers",
    rules: ANSWER_RULES,
    fields: [
      relation("game", "games", { single: true, required: true, cascade: true }),
      { name: "question", type: "text", required: true },
      { name: "round", type: "number", onlyInt: true },
      relation("team", "teams", { single: true, required: true, cascade: true }),
      { name: "value", type: "text", required: true },
    ],
    indexes: [
      "CREATE UNIQUE INDEX `idx_answers_game_q_round_team` ON `answers` (`game`, `question`, `round`, `team`)",
    ],
  },
  {
    name: "team_registrations",
    rules: TEAM_REG_RULES,
    fields: [
      relation("game", "games", { single: true, required: true, cascade: true }),
      { name: "name", type: "text", required: true },
      { name: "color", type: "text" },
      { name: "emoji", type: "text" },
      { name: "members", type: "json", maxSize: 0 },
      { name: "status", type: "select", maxSelect: 1, values: ["pending", "approved", "rejected"], required: true },
    ],
  },
  {
    name: "game_history",
    rules: HISTORY_RULES,
    fields: [
      relation("host", "users", { single: true, required: true, cascade: true }),
      { name: "gameCode", type: "text", required: true },
      { name: "title", type: "text", required: true },
      { name: "winnerName", type: "text" },
      { name: "winnerScore", type: "number", onlyInt: true },
      { name: "standings", type: "json", maxSize: 0 },
      { name: "finishedAt", type: "text" },
    ],
  },
];

// Index name from a CREATE INDEX statement, used to tell which ones exist.
const indexName = (sql) => sql.match(/INDEX\s+(?:IF NOT EXISTS\s+)?`?([\w]+)`?/i)?.[1];

const ids = {}; // collection name -> id

function resolve(field) {
  if (field.type !== "relation") return field;
  const target = field.collectionId.slice(1);
  if (target === "users") {
      ids[target] = "_pb_users_auth_";
      return { ...field, collectionId: "_pb_users_auth_" };
  }
  if (!ids[target]) throw new Error(`Relation "${field.name}" points at unknown collection "${target}"`);
  return { ...field, collectionId: ids[target] };
}

async function findCollection(name) {
  try {
    return await pb.collections.getOne(name === "users" ? "_pb_users_auth_" : name);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

const createdCollections = new Set();

async function upsert(def) {
  const isUsers = def.name === "users";

  if (isUsers) {
      ids["users"] = "_pb_users_auth_";
  }

  // Handle Auth collections specially, we don't create them, they exist
  // We just patch their fields if missing
  const desired = isUsers ? [...def.fields] : [...def.fields, ...timestamps].map(resolve);
  const existing = await findCollection(def.name);

  if (!existing && !isUsers) {
    console.log(`+ create ${def.name} (${desired.length} fields)`);
    createdCollections.add(def.name);
    if (DRY_RUN) {
      ids[def.name] = `<new:${def.name}>`;
      return;
    }
    const created = await pb.collections.create({
      name: def.name,
      type: "base",
      fields: desired,
      indexes: def.indexes || [],
      ...(def.initialRules ?? def.rules),
    });
    ids[def.name] = created.id;
    return;
  }

  if (!existing && isUsers) {
      // It should exist by default in pocketbase
      throw new Error("Users collection not found");
  }

  if (!isUsers) {
      ids[def.name] = existing.id;
  }

  const have = new Set(existing.fields.map((f) => f.name));
  const missing = desired.filter((f) => !have.has(f.name));

  // Warn about type mismatches instead of silently changing live fields.
  for (const f of desired) {
    const cur = existing.fields.find((e) => e.name === f.name);
    if (cur && cur.type !== f.type) {
      console.warn(`! ${def.name}.${f.name} is "${cur.type}" on the server, script expects "${f.type}" (left unchanged)`);
    }
  }

  const differentRules = Object.keys(def.rules).filter((k) => existing[k] !== def.rules[k]);
  const ruleChanges = SYNC_RULES && !def.deferredRules ? differentRules : [];
  if (!SYNC_RULES && differentRules.length && !def.deferredRules) {
    console.warn(`! ${def.name}: ${differentRules.join(", ")} differ from this script (re-run with --sync-rules to apply)`);
  }

  const haveIndexes = new Set((existing.indexes || []).map(indexName));
  const missingIndexes = (def.indexes || []).filter((sql) => !haveIndexes.has(indexName(sql)));

  if (!missing.length && !ruleChanges.length && !missingIndexes.length && (!def.deferredRules || !differentRules.length)) {
    console.log(`= ${def.name} already up to date`);
    return;
  }
  if (missing.length) console.log(`~ ${def.name}: add ${missing.map((f) => f.name).join(", ")}`);
  if (missingIndexes.length) console.log(`~ ${def.name}: add index ${missingIndexes.map(indexName).join(", ")}`);
  if (ruleChanges.length) console.log(`~ ${def.name}: update ${ruleChanges.join(", ")}`);
  if (!DRY_RUN && (missing.length || missingIndexes.length || ruleChanges.length)) {
    const patch = {};
    if (missing.length) patch.fields = [...existing.fields, ...missing];
    if (missingIndexes.length) patch.indexes = [...(existing.indexes || []), ...missingIndexes];
    for (const k of ruleChanges) patch[k] = def.rules[k];
    await pb.collections.update(existing.id, patch);
  }
}

async function applyDeferredRules(def) {
  if (!def.deferredRules) return;
  if (DRY_RUN && createdCollections.has(def.name)) return;
  const existing = await findCollection(def.name);
  if (!existing) return;
  const differentRules = Object.keys(def.rules).filter((k) => existing[k] !== def.rules[k]);
  if (!differentRules.length) return;
  const shouldApply = createdCollections.has(def.name) || SYNC_RULES;
  if (!shouldApply) {
    console.warn(`! ${def.name}: ${differentRules.join(", ")} differ from this script (re-run with --sync-rules to apply)`);
    return;
  }
  if (!createdCollections.has(def.name)) {
    console.log(`~ ${def.name}: update ${differentRules.join(", ")}`);
  }
  if (!DRY_RUN) {
    const patch = {};
    for (const k of differentRules) patch[k] = def.rules[k];
    await pb.collections.update(existing.id, patch);
  }
}

// Games created before `host` existed get their template's owner as host, so
// they stay editable. Games whose template is gone stay host-less (superuser
// only) and are listed.
async function backfillGameHosts() {
  const games = await findCollection("games");
  if (!games) return; // dry run on an empty database
  const hasHost = games.fields.some((f) => f.name === "host");
  const list = await pb.collection("games").getFullList({
    fields: hasHost ? "id,uniqueID,host,template" : "id,uniqueID,template",
    ...(hasHost ? { filter: 'host = ""' } : {}),
  });
  if (!list.length) return;
  const templates = new Map();
  let fixed = 0;
  const orphans = [];
  for (const g of list) {
    if (!g.template) { orphans.push(g.uniqueID); continue; }
    if (!templates.has(g.template)) {
      try {
        templates.set(g.template, (await pb.collection("game_templates").getOne(g.template, { fields: "user" })).user);
      } catch {
        templates.set(g.template, "");
      }
    }
    const owner = templates.get(g.template);
    if (!owner) { orphans.push(g.uniqueID); continue; }
    fixed++;
    if (!DRY_RUN) await pb.collection("games").update(g.id, { host: owner });
  }
  if (fixed) console.log(`~ games: set host on ${fixed} existing game(s) from the template owner`);
  if (orphans.length) {
    console.warn(`! games: ${orphans.length} game(s) have no template owner and stay superuser-only: ${orphans.join(", ")}`);
  }
}

async function main() {
  console.log(`Connecting to ${PB_URL}${DRY_RUN ? " (dry run, nothing will be changed)" : ""}`);
  await pb.collection("_superusers").authWithPassword(EMAIL, PASSWORD);
  console.log("Authenticated as superuser.");

  for (const def of COLLECTIONS) {
    await upsert(def);
  }
  for (const def of COLLECTIONS) {
    await applyDeferredRules(def);
  }

  await backfillGameHosts();

  // The bulk-question form uses the batch API, which is off by default.
  const settings = await pb.settings.getAll();
  if (!settings.batch?.enabled) {
    console.log("~ enable batch API (needed by the bulk question form)");
    if (!DRY_RUN) {
      await pb.settings.update({ batch: { ...settings.batch, enabled: true, maxRequests: settings.batch?.maxRequests || 50 } });
    }
  }

  console.log("Done.");
}

main().catch((err) => {
  console.error("Failed:", err?.response?.message || err.message);
  if (err?.response?.data) console.error(JSON.stringify(err.response.data, null, 2));
  process.exit(1);
});
