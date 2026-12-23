import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import PocketBase from "pocketbase";
// @ts-expect-error plain JS module without types
import { startTestPocketBase } from "../scripts/test-pb.mjs";

// Re-running init-db.mjs on a database made by the pre-v2 script must upgrade
// it in place without losing games, templates or questions.
test("init-db.mjs refuses to apply the locked-down rules before the server hooks are deployed", async () => {
  const empty = mkdtempSync(path.join(tmpdir(), "lockout-nohooks-"));
  process.env.PB_HOOKS_DIR = empty;
  const pbh = await startTestPocketBase({ seed: false, init: false }).finally(() => delete process.env.PB_HOOKS_DIR);
  try {
    const res = spawnSync(process.execPath, ["scripts/init-db.mjs", "--sync-rules"], { env: pbh.env, encoding: "utf8" });
    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toContain("server hooks were not detected");
    const dry = spawnSync(process.execPath, ["scripts/init-db.mjs", "--dry-run", "--sync-rules"], { env: pbh.env, encoding: "utf8" });
    expect(dry.status).toBe(0);
  } finally {
    await pbh.stop();
    rmSync(empty, { recursive: true, force: true });
  }
});

test("init-db.mjs upgrades a pre-v2 database without losing data", async () => {
  const pbh = await startTestPocketBase({ seed: false, init: false });
  try {
    const run = (script: string, ...args: string[]) =>
      spawnSync(process.execPath, [script, ...args], { env: pbh.env, encoding: "utf8" });

    expect(run("e2e/fixtures/init-db-v1.mjs").status).toBe(0);

    const admin = new PocketBase(pbh.url);
    await admin.collection("_superusers").authWithPassword(pbh.env.PB_SUPERUSER_EMAIL, pbh.env.PB_SUPERUSER_PASSWORD);
    const user = await admin.collection("users").create({ email: "old@lockout.test", password: "old-password-123", passwordConfirm: "old-password-123" });
    const cat = await admin.collection("question_categories").create({ name: "Old", user: user.id });
    const q = await admin.collection("questions").create({ question: "Q?", answer: "A", category: cat.id, user: user.id });
    const tpl = await admin.collection("game_templates").create({ title: "Old board", categories: [cat.id], questions: [q.id], user: user.id });
    const team = await admin.collection("teams").create({ name: "Old team", user: user.id });
    // An in-progress game: its state refers to library question ids.
    const game = await admin.collection("games").create({
      uniqueID: "OLD123", template: tpl.id, teams: [team.id], teamScores: [{ id: team.id, score: 300 }],
      buzzerQueue: [{ teamId: team.id, time: 1 }], currentActiveQuestion: q.id,
    });
    const orphan = await admin.collection("games").create({ uniqueID: "ORPHAN" });

    // Rollback point: a PocketBase backup taken before the upgrade.
    await admin.backups.create("pre-upgrade.zip");

    // Dry run changes nothing.
    const dry = run("scripts/init-db.mjs", "--dry-run", "--sync-rules");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("+ create buzzes");
    expect(dry.stdout).toContain("set host on 1 existing game");
    expect((await admin.collections.getList(1, 50, { filter: 'name = "buzzes"' })).totalItems).toBe(0);

    const real = run("scripts/init-db.mjs", "--sync-rules");
    expect(real.status, real.stderr + real.stdout).toBe(0);

    const after = await admin.collection("games").getOne(game.id);
    expect(after.host).toBe(user.id);
    expect(after.teamScores).toEqual([{ id: team.id, score: 300 }]);
    expect(after.buzzerQueue).toEqual([{ teamId: team.id, time: 1 }]); // still readable
    expect(after.buzzRound).toBe(0);
    expect((await admin.collection("games").getOne(orphan.id)).host).toBe("");
    expect((await admin.collection("game_templates").getOne(tpl.id)).questions).toEqual([q.id]);
    expect((await admin.collection("questions").getOne(q.id)).answer).toBe("A");

    const games = await admin.collections.getOne("games");
    expect(games.updateRule).not.toContain("buzzerUnlocked");
    expect(games.updateRule).toContain("host");

    // The in-progress game got a snapshot keyed by its question ids, so it
    // keeps working, and players see only what they should.
    const room = new PocketBase(pbh.url);
    room.beforeSend = (url, options) => ({ url, options: { ...options, headers: { ...options.headers, "x-lockout-game": "OLD123" } } });
    const seen = await room.collection("games").getOne(game.id);
    expect(seen.publicBoard.tiles[0][0].id).toBe(q.id);
    expect(seen.reveal).toMatchObject({ id: q.id, question: "Q?" });
    expect(seen.reveal.answer).toBeUndefined();
    // A co-host code left in the old world-readable field (v2 builds wrote
    // games.cohostCode) is hidden, then moved to the host-only collection.
    await admin.collection("games").update(game.id, { cohostCode: "LEGACYCODE" });
    expect((await room.collection("games").getOne(game.id)).cohostCode).toBeUndefined();
    const migrate = run("scripts/init-db.mjs", "--sync-rules");
    expect(migrate.stdout).toContain("move 1 legacy co-host code");
    expect((await admin.collection("game_cohosts").getFirstListItem(`game = "${game.id}"`)).code).toBe("LEGACYCODE");
    expect((await admin.collection("games").getOne(game.id)).cohostCode).toBe("");
    // Rate limits are on.
    expect((await admin.settings.getAll()).rateLimits.enabled).toBe(true);

    // A second run is a no-op.
    const again = run("scripts/init-db.mjs", "--sync-rules");
    expect(again.status).toBe(0);
    expect(again.stdout).not.toMatch(/^[~+] /m);

    // Rollback rehearsal: restoring the backup brings back the old schema and data.
    await admin.backups.restore("pre-upgrade.zip").catch(() => {});
    await expect
      .poll(async () => {
        try {
          const a = new PocketBase(pbh.url);
          await a.collection("_superusers").authWithPassword(pbh.env.PB_SUPERUSER_EMAIL, pbh.env.PB_SUPERUSER_PASSWORD);
          return (await a.collections.getList(1, 50, { filter: 'name = "game_boards"' })).totalItems;
        } catch {
          return -1;
        }
      }, { timeout: 30_000 })
      .toBe(0);
    const restored = new PocketBase(pbh.url);
    await restored.collection("_superusers").authWithPassword(pbh.env.PB_SUPERUSER_EMAIL, pbh.env.PB_SUPERUSER_PASSWORD);
    const old = await restored.collection("games").getOne(game.id);
    expect(old.teamScores).toEqual([{ id: team.id, score: 300 }]);
    expect(old.publicBoard).toBeUndefined();
    expect((await restored.collections.getList(1, 50, { filter: 'name = "buzzes"' })).totalItems).toBe(0);
  } finally {
    await pbh.stop();
  }
});
