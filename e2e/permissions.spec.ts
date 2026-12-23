import { test, expect } from "@playwright/test";
import PocketBase from "pocketbase";
import { HOST_EMAIL, HOST_PASSWORD, PB_URL, TEAMS, adminPb, createGameViaApi, expectRejected, guestPb, makeUser, userPb } from "./helpers";

// A second, ordinary account trying to touch the seeded host's things.
test.describe("a second user can't change the first user's content", () => {
  let host: PocketBase;
  let other: PocketBase;

  test.beforeAll(async () => {
    host = await userPb(HOST_EMAIL, HOST_PASSWORD);
    other = await makeUser("other@lockout.test");
  });

  test("games", async () => {
    const game = await createGameViaApi(host, TEAMS.slice(0, 2));
    await expectRejected(other.collection("games").update(game.id, { teamScores: [] }));
    await expectRejected(other.collection("games").update(game.id, { host: other.authStore.record!.id }));
    await expectRejected(other.collection("games").delete(game.id));
    // The host can, but can't hand the game to someone else.
    await expectRejected(host.collection("games").update(game.id, { host: other.authStore.record!.id }));
    await host.collection("games").update(game.id, { buzzerUnlocked: true });
    await host.collection("games").delete(game.id);
  });

  test("can't create a game hosted by someone else", async () => {
    const template = await host.collection("game_templates").getFirstListItem('title = "Test Board"');
    await expectRejected(
      other.collection("games").create({ uniqueID: "SPOOF1", template: template.id, host: host.authStore.record!.id })
    );
    await expectRejected(other.collection("games").create({ uniqueID: "SPOOF2", template: template.id }));
  });

  test("templates, categories, questions and teams", async () => {
    const template = await host.collection("game_templates").getFirstListItem('title = "Test Board"');
    const question = await host.collection("questions").getOne(template.questions[0]);
    const category = await host.collection("question_categories").getOne(template.categories[0]);
    const team = (await host.collection("teams").getFullList())[0];

    // Public content is readable, but not writable.
    expect((await other.collection("game_templates").getOne(template.id)).id).toBe(template.id);
    for (const [col, id, patch] of [
      ["game_templates", template.id, { title: "Hacked" }],
      ["questions", question.id, { answer: "Hacked" }],
      ["question_categories", category.id, { name: "Hacked" }],
      ["teams", team.id, { name: "Hacked" }],
    ] as const) {
      await expectRejected(other.collection(col).update(id, patch));
      await expectRejected(other.collection(col).update(id, { user: other.authStore.record!.id }));
      await expectRejected(other.collection(col).delete(id));
    }
    expect((await host.collection("questions").getOne(question.id)).answer).toBe(question.answer);
    // Other users can't see someone else's teams in a list.
    expect(await other.collection("teams").getFullList()).toHaveLength(0);
  });

  test("can't create content owned by someone else", async () => {
    const hostId = host.authStore.record!.id;
    await expectRejected(other.collection("teams").create({ name: "Spoof", user: hostId }));
    await expectRejected(other.collection("question_categories").create({ name: "Spoof", user: hostId }));
    await expectRejected(other.collection("game_templates").create({ title: "Spoof", user: hostId }));
    // Their own is fine.
    const own = await other.collection("teams").create({ name: "Mine", user: other.authStore.record!.id });
    await other.collection("teams").delete(own.id);
  });
});

test("nobody can make themselves a superuser through the old isSuperuser flag", async () => {
  const guest = guestPb();
  await expectRejected(
    guest.collection("users").create({ email: "sneaky@lockout.test", password: "sneaky-password", passwordConfirm: "sneaky-password", isSuperuser: true })
  );
  const other = await makeUser("other2@lockout.test");
  await expectRejected(other.collection("users").update(other.authStore.record!.id, { isSuperuser: true }));
  // And the flag no longer grants anything: users can't list other accounts.
  const users = await other.collection("users").getFullList();
  expect(users.map((u) => u.id)).toEqual([other.authStore.record!.id]);
});

test("guests can still read what the board and phones need", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const game = await createGameViaApi(host, TEAMS.slice(0, 2));
  const guest = new PocketBase(PB_URL);
  const g = await guest.collection("games").getFirstListItem(`uniqueID = "${game.uniqueID}"`);
  expect(g.id).toBe(game.id);
  expect((await guest.collection("teams").getOne(game.teams[0])).name).toMatch(/^Team /);
});

test("co-host codes stay secret from guests/other users and grant scoped game updates only", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const other = await makeUser("cohost-other@lockout.test");
  const guest = guestPb();
  const game1 = await createGameViaApi(host, TEAMS.slice(0, 2));
  const game2 = await createGameViaApi(host, TEAMS.slice(0, 2));
  const cohost1 = await host.collection("game_cohosts").create({ game: game1.id, code: "SECRETCOHOST1" });
  await host.collection("game_cohosts").create({ game: game2.id, code: "SECRETCOHOST2" });

  // Neither guests nor other users can discover co-host codes.
  expect(await guest.collection("game_cohosts").getFullList()).toHaveLength(0);
  expect(await other.collection("game_cohosts").getFullList()).toHaveLength(0);
  await expectRejected(guest.collection("game_cohosts").getOne(cohost1.id));

  // Bogus code and another game's code are rejected.
  await expectRejected(
    guest.collection("games").update(game1.id, { buzzerUnlocked: true }, { headers: { "x-cohost-code": "WRONG" } })
  );
  await expectRejected(
    guest.collection("games").update(game1.id, { buzzerUnlocked: true }, { headers: { "x-cohost-code": "SECRETCOHOST2" } })
  );

  // Each game's own code lets a co-host update game state, but never change host or delete the game.
  await guest.collection("games").update(game1.id, { buzzerUnlocked: true }, { headers: { "x-cohost-code": "SECRETCOHOST1" } });
  await guest.collection("games").update(game2.id, { buzzerUnlocked: true }, { headers: { "x-cohost-code": "SECRETCOHOST2" } });
  await expectRejected(
    guest.collection("games").update(game1.id, { host: other.authStore.record!.id }, { headers: { "x-cohost-code": "SECRETCOHOST1" } })
  );
  await expectRejected(
    guest.collection("games").delete(game1.id, { headers: { "x-cohost-code": "SECRETCOHOST1" } })
  );

  await host.collection("games").delete(game1.id);
  await host.collection("games").delete(game2.id);
});

test("answers stay hidden from guests until reveal and require an active question", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const guest = guestPb();
  const game = await createGameViaApi(host, TEAMS.slice(0, 2));
  const tpl = await host.collection("game_templates").getOne(game.template);
  const qId = tpl.questions[0];

  // Cannot submit an answer before a question is open.
  await expectRejected(
    guest.collection("answers").create({ game: game.id, question: qId, round: 0, team: game.teams[0], value: "Too early" })
  );

  // Once the question is active, a team can submit, and other guests cannot read it until showAnswer = true.
  await host.collection("games").update(game.id, { currentActiveQuestion: qId, buzzRound: 1, showAnswer: false });
  await guest.collection("answers").create({ game: game.id, question: qId, round: 1, team: game.teams[0], value: "42" });

  expect(await guest.collection("answers").getFullList({ filter: `game = "${game.id}"` })).toHaveLength(0);
  expect(await host.collection("answers").getFullList({ filter: `game = "${game.id}"` })).toHaveLength(1);

  await host.collection("games").update(game.id, { showAnswer: true });
  expect(await guest.collection("answers").getFullList({ filter: `game = "${game.id}"` })).toHaveLength(1);

  await host.collection("games").delete(game.id);
});

test("guest actions are refused during pause or after game over", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const guest = guestPb();
  const game = await createGameViaApi(host, TEAMS.slice(0, 2));
  try {
    const tpl = await host.collection("game_templates").getOne(game.template);
    const question = tpl.questions[0];
    const team = game.teams[0];
    await host.collection("games").update(game.id, {
      currentActiveQuestion: question, buzzRound: 1, buzzerUnlocked: true, showAnswer: false,
      allInPhase: "wager", settings: { allowSelfRegistration: true },
    });
    const actions = [
      () => guest.collection("buzzes").create({ game: game.id, team, round: 1 }),
      () => guest.collection("answers").create({ game: game.id, team, round: 1, question, value: "42" }),
      () => guest.collection("wagers").create({ game: game.id, team, amount: 1 }),
      () => guest.collection("team_registrations").create({ game: game.id, name: "New Team", status: "pending" }),
    ];
    await host.collection("games").update(game.id, { paused: true });
    for (const action of actions) await expectRejected(action());
    await host.collection("games").update(game.id, { paused: false, gameOver: true });
    for (const action of actions) await expectRejected(action());
    await host.collection("games").update(game.id, { gameOver: false });
    for (const action of actions) expect((await action()).id).toBeTruthy();
  } finally {
    await host.collection("games").delete(game.id);
  }
});

test("phone team registration requires the host to enable it", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const guest = guestPb();
  const game = await createGameViaApi(host, TEAMS.slice(0, 2));
  try {
    const request = { game: game.id, name: "New Team", status: "pending" };
    await expectRejected(guest.collection("team_registrations").create(request));
    await host.collection("games").update(game.id, { settings: { allowSelfRegistration: false } });
    await expectRejected(guest.collection("team_registrations").create(request));
    await host.collection("games").update(game.id, { settings: { allowSelfRegistration: true } });
    expect((await guest.collection("team_registrations").create(request)).id).toBeTruthy();
  } finally {
    await host.collection("games").delete(game.id);
  }
});

test("legacy host-less games do not grant anonymous co-host privileges", async () => {
  const admin = await adminPb();
  const guest = guestPb();
  const orphan = await admin.collection("games").create({ uniqueID: "ORPHAN-AUTH-" + Date.now() });
  try {
    await expectRejected(guest.collection("game_cohosts").create({ game: orphan.id, code: "UNAUTHORIZED" }));
    const cohost = await admin.collection("game_cohosts").create({ game: orphan.id, code: "ORPHANSECRET" });
    await expectRejected(guest.collection("game_cohosts").getOne(cohost.id));
    await expectRejected(guest.collection("games").update(orphan.id, { buzzerUnlocked: true }, {
      headers: { "x-cohost-code": "ORPHANSECRET" },
    }));
  } finally {
    await admin.collection("games").delete(orphan.id);
  }
});

test("a host cannot move a co-host record to someone else's game", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const other = await makeUser("cohost-destination@lockout.test");
  const mine = await createGameViaApi(host, TEAMS.slice(0, 2));
  const theirs = await other.collection("games").create({ uniqueID: "DEST-" + Date.now(), host: other.authStore.record!.id });
  try {
    const cohost = await host.collection("game_cohosts").create({ game: mine.id, code: "MYSECRET" });
    await expectRejected(host.collection("game_cohosts").update(cohost.id, { game: theirs.id }));
    await host.collection("game_cohosts").update(cohost.id, { code: "ROTATEDSECRET" });
    expect((await host.collection("game_cohosts").getOne(cohost.id)).game).toBe(mine.id);
    await expectRejected(guestPb().collection("games").update(theirs.id, { buzzerUnlocked: true }, {
      headers: { "x-cohost-code": "ROTATEDSECRET" },
    }));
  } finally {
    await host.collection("games").delete(mine.id);
    await other.collection("games").delete(theirs.id);
  }
});

test("registration requests are private to the correct host and co-host", async () => {
  const host = await userPb(HOST_EMAIL, HOST_PASSWORD);
  const guest = guestPb();
  const other = await makeUser("reg-privacy-other@lockout.test");
  const game = await createGameViaApi(host, TEAMS.slice(0, 2));
  try {
    await host.collection("games").update(game.id, { settings: { allowSelfRegistration: true } });
    await host.collection("game_cohosts").create({ game: game.id, code: "REGSECRET" });
    await guest.collection("team_registrations").create({ game: game.id, name: "Private Team", members: ["Private Member"], status: "pending" });
    const filter = host.filter("game = {:game}", { game: game.id });
    const own = await host.collection("team_registrations").getFullList({ filter });
    expect(own).toHaveLength(1);
    expect(own[0].members).toEqual(["Private Member"]);
    for (const client of [guest, other]) {
      expect(await client.collection("team_registrations").getFullList({ filter })).toHaveLength(0);
      await expectRejected(client.collection("team_registrations").getOne(own[0].id));
    }
    expect(await guest.collection("team_registrations").getFullList({ filter, headers: { "x-cohost-code": "WRONG" } })).toHaveLength(0);
    expect(await guest.collection("team_registrations").getFullList({ filter, headers: { "x-cohost-code": "REGSECRET" } })).toHaveLength(1);
  } finally {
    await host.collection("games").delete(game.id);
  }
});
