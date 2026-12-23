import { useEffect, useRef, useState } from "react";
import pb from "@/pb";
import { useGameSubscription } from "@/hooks/useGameSubscription";
import { useBuzzes } from "@/hooks/useBuzzes";
import { useWagers } from "@/hooks/useWagers";
import { useAnswers } from "@/hooks/useAnswers";
import { useTeamRegistrations } from "@/hooks/useTeamRegistrations";
import { useLiveConnection } from "@/hooks/useLiveConnection";
import { findQuestionPosition, loadGameState } from "@/lib/loadGameState";
import { computeRemainingSeconds, makeTimerEndsAt } from "@/lib/timer";
import { closestEstimationWinners, isTypedMatch, normalizeAnswer } from "@/lib/answerMatch";
import { buildStandings } from "@/lib/historyStats";
import { lowestScoringTeam, roundMultiplier, scaleQuestions } from "@/lib/gameModes";
import type { AllInState, BoardQuestion, GameRecord, GameTeam, TeamRecord, TeamRegistrationRecord } from "@/lib/pbTypes";
import {
  changeScoresOnServer,
  decideRegistration,
  editBoardQuestion,
  errorMessage,
  errorStatus,
  fetchTeamPins,
  rotateTeamPin,
} from "@/lib/lockoutApi";
import { setRoom } from "@/lib/room";
import {
  allInRevealDelta,
  applyDelta,
  normalizeSettings,
  revealOrder,
  scoreOf,
  wrongDelta,
  type TeamScore,
} from "@/lib/scoring";

type GamePatch = Record<string, unknown>;
/** A patch, or a function that builds it from the latest game (for list edits that must not lose a concurrent change). */
type PatchInput = GamePatch | ((g: GameRecord) => GamePatch | null);

export type SelectedTile = {
  row: number;
  col: number;
  value: number;
  questionData: BoardQuestion;
};

export function useHostGame(uniqueID: string | undefined, cohostCode?: string | null) {
  // Host and co-host requests carry the room code and the co-host code.
  setRoom(uniqueID, cohostCode);
  const [game, setGameState] = useState<GameRecord | null>(null);
  // Latest game as known here (state may lag a render behind).
  const gameRef = useRef<GameRecord | null>(null);
  const setGame = (g: GameRecord) => {
    // Ignore an older copy arriving after a newer one (realtime vs response).
    if (gameRef.current && gameRef.current.id === g.id && (g.rev ?? 0) < (gameRef.current.rev ?? 0)) return;
    gameRef.current = g;
    setGameState(g);
  };
  const [teamPins, setTeamPins] = useState<Record<string, string>>({});
  const [notFound, setNotFound] = useState(false);
  const [categories, setCategories] = useState<string[]>([]);
  const [questions, setQuestions] = useState<BoardQuestion[][]>([]);
  const [teams, setTeams] = useState<GameTeam[]>([]);
  const [usedQuestions, setUsedQuestions] = useState<string[]>([]);
  const [selectedTile, setSelectedTile] = useState<SelectedTile | null>(null);

  const [autoUnlock, setAutoUnlock] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [markingWildcards, setMarkingWildcards] = useState(false);
  const [allInOpen, setAllInOpen] = useState(false);
  const [adjust, setAdjust] = useState<Record<string, string>>({});
  const [scorePending, setScorePending] = useState(false);
  const scoreInFlightRef = useRef(false);

  const { connected, reloadKey } = useLiveConnection();
  const rawBuzzQueue = useBuzzes(game?.id, game?.buzzRound ?? 0, reloadKey);
  const settings = normalizeSettings(game?.settings);
  const passedTeams: string[] = game?.passedTeams || [];
  const buzzQueue = rawBuzzQueue.filter((b) => !passedTeams.includes(b.team));
  const allInPhase: string = game?.allInPhase || "";
  const allIn: AllInState = game?.allIn || {};
  const wagers = useWagers(game?.id, !!allInPhase, `${allInPhase}-${reloadKey}`, cohostCode);
  const answers = useAnswers(game?.id, selectedTile?.questionData.id, game?.buzzRound ?? 0, reloadKey, cohostCode);
  const registrations = useTeamRegistrations(game?.id, reloadKey, cohostCode);
  const pendingRegistrations = registrations.filter((r) => r.status === "pending");
  const scores: TeamScore[] = game?.teamScores || [];
  const wildcards: string[] = game?.wildcards || [];

  useEffect(() => {
    const fetchGame = async () => {
      try {
        setNotFound(false);
        const result = await loadGameState(pb, uniqueID, { admin: true });
        if (result.notFound) {
          setNotFound(true);
          return;
        }
        const { game: g, categories: cats, questions: grouped, teams: mappedTeams } = result;
        setGame(g);
        setCategories(cats);
        setQuestions(grouped);
        setTeams(mappedTeams);
        setUsedQuestions(g.answeredQuestions || []);

        if (g.currentActiveQuestion) {
          const pos = findQuestionPosition(scaleQuestions(grouped, roundMultiplier(g.settings, g.round)), g.currentActiveQuestion);
          if (pos) setSelectedTile(pos);
        }
      } catch (err) {
        console.error("Host fetch error:", err);
        setActionError("Failed to load the game. Please refresh and try again.");
      }
    };

    fetchGame();
  }, [uniqueID]);

  useGameSubscription(game?.id, reloadKey, (updatedGame) => {
    setGame(updatedGame);
    setUsedQuestions(updatedGame.answeredQuestions || []);
    const ids = updatedGame.teams ?? [];
    setTeams((prevTeams) => {
      const known = new Set(prevTeams.map((t) => t.id));
      const missing = ids.filter((id) => !known.has(id));
      if (missing.length) {
        // A team approved on another screen (e.g. by a co-host): load it.
        pb.collection("teams")
          .getFullList<TeamRecord>({ filter: missing.map((id) => pb.filter("id = {:id}", { id })).join(" || ") })
          .then((recs) =>
            setTeams((cur) => {
              const have = new Set(cur.map((t) => t.id));
              const added = recs
                .filter((r) => !have.has(r.id))
                .map((r) => ({
                  id: r.id,
                  name: r.name,
                  score: scoreOf(gameRef.current?.teamScores, r.id),
                  ...(r.color ? { color: r.color } : {}),
                  ...(r.emoji ? { emoji: r.emoji } : {}),
                  ...(Array.isArray(r.members) && r.members.length ? { members: r.members } : {}),
                }));
              const order = gameRef.current?.teams ?? [];
              return [...cur, ...added].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
            })
          )
          .catch(() => {});
      }
      return prevTeams
        .filter((t) => ids.includes(t.id))
        .map((t) => ({ ...t, score: scoreOf(updatedGame.teamScores, t.id) }));
    });
  });

  // Keep selectedTile synchronized when another host/co-host opens or closes a question.
  useEffect(() => {
    if (!game) return;
    const activeId = game.currentActiveQuestion;
    if (!activeId) {
      setSelectedTile(null);
      return;
    }
    const scaled = scaleQuestions(questions, roundMultiplier(game.settings, game.round));
    const pos = findQuestionPosition(scaled, activeId);
    if (pos) {
      setSelectedTile((prev) =>
        prev?.questionData.id === pos.questionData.id &&
        prev.value === pos.value &&
        prev.questionData.question === pos.questionData.question &&
        prev.questionData.answer === pos.questionData.answer
          ? prev
          : pos
      );
    }
  }, [game, questions]);

  /**
   * Saves a change to the game. Each save sends the revision this screen last
   * saw; if a co-host saved in between, the server answers 409 and we retry
   * once against the fresh game (a function patch is rebuilt from it), so
   * neither host silently overwrites the other's list edits.
   */
  const updateGame = async (input: PatchInput) => {
    const current = gameRef.current;
    if (!current?.id) return undefined;
    setActionError(null);
    const save = (g: GameRecord) => {
      const patch = typeof input === "function" ? input(g) : input;
      if (!patch) return Promise.resolve(g);
      return pb.collection("games").update<GameRecord>(g.id, patch, {
        headers: { "x-lockout-rev": String(g.rev ?? 0) },
      });
    };
    try {
      const rec = await save(current);
      setGame(rec);
      return rec;
    } catch (err: unknown) {
      let failure = err;
      if (errorStatus(err) === 409) {
        try {
          const fresh = await pb.collection("games").getOne<GameRecord>(current.id);
          setGame(fresh);
          const rec = await save(fresh);
          setGame(rec);
          return rec;
        } catch (retryErr) {
          failure = retryErr;
        }
      }
      console.error("Game update error:", failure);
      setActionError(errorMessage(failure, "Failed to save game update. Please try again."));
      return undefined;
    }
  };

  /**
   * Score changes go through the server, which adds the deltas to the latest
   * scores in one transaction and records the undo step, so a host and a
   * co-host scoring at the same moment never overwrite each other.
   */
  const changeScores = async (next: TeamScore[], extra: Record<string, unknown> = {}) => {
    if (scoreInFlightRef.current || !uniqueID) return undefined;
    const deltas: Record<string, number> = {};
    for (const s of next) {
      const d = s.score - scoreOf(scores, s.id);
      if (d !== 0) deltas[s.id] = d;
    }
    scoreInFlightRef.current = true;
    setScorePending(true);
    try {
      setActionError(null);
      // Scoring that advances game state (All In reveals, Wildcard results,
      // auto-scoring an answer) must apply once: the server refuses it if
      // another host changed the game since we last saw it.
      const stateful = ["allIn", "wildcard", "showAnswer"].some((k) => k in extra);
      const expectRev = stateful ? gameRef.current?.rev ?? 0 : undefined;
      const rec = await changeScoresOnServer(pb, uniqueID, { deltas, patch: extra, expectRev });
      setGame(rec);
      return rec;
    } catch (err) {
      if (errorStatus(err) === 409) {
        setActionError("Another host changed the game first. Check the board and try again if needed.");
        const id = gameRef.current?.id;
        if (id) void pb.collection("games").getOne<GameRecord>(id).then(setGame, () => {});
        return undefined;
      }
      console.error("Score update error:", err);
      setActionError(errorMessage(err, "Failed to save the score. Please try again."));
      return undefined;
    } finally {
      scoreInFlightRef.current = false;
      setScorePending(false);
    }
  };

  const undoScore = async () => {
    if (scoreInFlightRef.current || !uniqueID) return;
    if (!(game?.scoreHistory || []).length) return;
    scoreInFlightRef.current = true;
    setScorePending(true);
    try {
      setActionError(null);
      setGame(await changeScoresOnServer(pb, uniqueID, { undo: true }));
    } catch (err) {
      setActionError(errorMessage(err, "Could not undo. Please try again."));
    } finally {
      scoreInFlightRef.current = false;
      setScorePending(false);
    }
  };

  const applyAdjust = async (teamId: string) => {
    const delta = Number(adjust[teamId]);
    if (!Number.isFinite(delta) || delta === 0) return;
    const updated = await changeScores(applyDelta(scores, teamId, Math.round(delta)));
    if (updated) {
      setAdjust((a) => ({ ...a, [teamId]: "" }));
    }
  };

  const toggleWildcard = (questionId: string) =>
    updateGame((g) => {
      const list = g.wildcards || [];
      return { wildcards: list.includes(questionId) ? list.filter((w) => w !== questionId) : [...list, questionId] };
    });

  const selectQuestion = async (
    row: number,
    col: number,
    value: number,
    questionData: BoardQuestion
  ) => {
    if (markingWildcards) {
      await toggleWildcard(questionData.id);
      return;
    }
    setSelectedTile({ row, col, value, questionData });
    const isWildcard = wildcards.includes(questionData.id);

    if (game?.id) {
      const autoTimer = !isWildcard && autoUnlock && settings.buzzTimerSeconds > 0;
      await updateGame({
        currentActiveQuestion: questionData.id,
        showAnswer: false,
        buzzerUnlocked: isWildcard ? false : autoUnlock,
        "buzzRound+": 1,
        passedTeams: [],
        hostForceShowQuestion: false,
        timerEndsAt: autoTimer ? makeTimerEndsAt(settings.buzzTimerSeconds) : "",
        timerType: autoTimer ? "buzz" : "",
        timerPausedRemaining: null,
        wildcard: isWildcard
          ? { question: questionData.id, team: "", wager: null, resolved: false }
          : null,
      });
    }
  };

  const lockInWildcard = (team: string, wager: number) =>
    updateGame({ wildcard: { ...game?.wildcard, team, wager } });

  const scoreWildcard = (correct: boolean) => {
    const w = game?.wildcard;
    if (!w?.team || w.wager === null || w.wager === undefined) return;
    return changeScores(applyDelta(scores, w.team, correct ? w.wager : -w.wager), {
      wildcard: { ...w, resolved: true },
    });
  };

  const startAllIn = (a: { category: string; question: string; answer: string }) =>
    updateGame({
      allInPhase: "wager",
      allIn: { ...a, results: {}, order: [], revealed: 0, applied: {} },
      currentActiveQuestion: null,
      buzzerUnlocked: false,
      "buzzRound+": 1,
      passedTeams: [],
      timerEndsAt: "",
      timerType: "",
      timerPausedRemaining: null,
      wildcard: null,
    });

  const markAllIn = (team: string, correct: boolean) =>
    updateGame((g) => {
      const a = g.allIn || {};
      return { allIn: { ...a, results: { ...(a.results || {}), [team]: correct } } };
    });

  const startReveal = () =>
    updateGame({
      allInPhase: "reveal",
      allIn: {
        ...allIn,
        order: revealOrder(
          scores,
          teams.map((t) => t.id)
        ),
        revealed: 0,
        applied: {},
      },
    });

  const revealNext = async () => {
    const order = allIn.order || [];
    const revealed = allIn.revealed || 0;
    const team = order[revealed];
    if (!team) return;
    const delta = allInRevealDelta(
      wagers[team] ?? 0,
      Boolean(allIn.results?.[team]),
      scoreOf(scores, team),
      settings,
      Math.max(0, ...questions.flat().map((q) => q.value || 0)),
      roundMultiplier(settings, game?.round)
    );
    await changeScores(applyDelta(scores, team, delta), {
      allIn: {
        ...allIn,
        revealed: revealed + 1,
        applied: { ...(allIn.applied || {}), [team]: delta },
      },
    });
  };

  const finishGame = async () => {
    await updateGame({
      allInPhase: allInPhase ? "done" : "",
      gameOver: true,
      currentActiveQuestion: null,
      buzzerUnlocked: false,
      timerEndsAt: "",
      timerType: "",
      timerPausedRemaining: null,
    });
    if (game?.host && !game.gameOver) {
      const standings = buildStandings(teams, scores);
      const top = standings[0];
      try {
        await pb.collection("game_history").create({
          host: game.host,
          gameCode: game.uniqueID,
          title: game.title || `Game ${game.uniqueID}`,
          winnerName: top?.name ?? "",
          winnerScore: top?.score ?? 0,
          standings,
          finishedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal: game is still marked finished even if history write fails.
      }
    }
  };

  const cancelQuestion = async () => {
    if (game?.id) {
      await updateGame({
        currentActiveQuestion: null,
        showAnswer: false,
        buzzerUnlocked: false,
        "buzzRound+": 1,
        passedTeams: [],
        hostForceShowQuestion: false,
        timerEndsAt: "",
        timerType: "",
        timerPausedRemaining: null,
        wildcard: null,
      });
    }
    setSelectedTile(null);
  };

  const clearQuestion = async () => {
    if (selectedTile && game?.id) {
      const doneId = selectedTile.questionData.id;
      await updateGame((g) => ({
        currentActiveQuestion: null,
        showAnswer: false,
        buzzerUnlocked: false,
        "buzzRound+": 1,
        passedTeams: [],
        answeredQuestions: [...new Set([...(g.answeredQuestions || []), doneId])],
        hostForceShowQuestion: false,
        timerEndsAt: "",
        timerType: "",
        timerPausedRemaining: null,
        wildcard: null,
      }));
    }
    setSelectedTile(null);
  };

  const toggleBuzzer = (unlock: boolean) => {
    const autoTimer = unlock && settings.buzzTimerSeconds > 0;
    return updateGame({
      buzzerUnlocked: unlock,
      ...(unlock
        ? {
            "buzzRound+": 1,
            passedTeams: [],
            ...(autoTimer
              ? {
                  timerEndsAt: makeTimerEndsAt(settings.buzzTimerSeconds),
                  timerType: "buzz",
                  timerPausedRemaining: null,
                }
              : {}),
          }
        : {
            timerEndsAt: "",
            timerType: "",
            timerPausedRemaining: null,
          }),
    });
  };

  const revealAnswer = () =>
    updateGame({
      showAnswer: true,
      buzzerUnlocked: false,
      timerEndsAt: "",
      timerType: "",
      timerPausedRemaining: null,
    });

  const updateTeamScore = (teamId: string, value: number, isWrong = false) => {
    const shouldPass = isWrong && settings.stealEnabled && buzzQueue[0]?.team === teamId;
    const extra = shouldPass ? { passedTeams: [...new Set([...(gameRef.current?.passedTeams || []), teamId])] } : {};
    return changeScores(applyDelta(scores, teamId, value), extra);
  };

  const clearBuzzers = () =>
    updateGame({
      "buzzRound+": 1,
      passedTeams: [],
      timerEndsAt: "",
      timerType: "",
      timerPausedRemaining: null,
    });

  const forceShowQuestion = () =>
    updateGame({ hostForceShowQuestion: !game?.hostForceShowQuestion });

  const startTimer = (type: "buzz" | "answer", seconds: number) =>
    updateGame({
      timerEndsAt: makeTimerEndsAt(seconds),
      timerType: type,
      timerPausedRemaining: null,
    });

  const pauseTimer = () => {
    const rem = computeRemainingSeconds(game?.timerEndsAt, game?.timerPausedRemaining);
    if (rem === null || rem <= 0) return;
    return updateGame({
      timerPausedRemaining: rem,
    });
  };

  const resumeTimer = () => {
    const rem = game?.timerPausedRemaining;
    if (typeof rem !== "number" || rem <= 0) return;
    return updateGame({
      timerEndsAt: makeTimerEndsAt(rem),
      timerPausedRemaining: null,
    });
  };

  const clearTimer = () =>
    updateGame({
      timerEndsAt: "",
      timerType: "",
      timerPausedRemaining: null,
    });

  const autoScoreAnswers = async () => {
    if (!selectedTile || answers.length === 0) return;
    const q = selectedTile.questionData;
    const qType = q.questionType || "buzzer";
    const expected = q.answer;
    const pts = selectedTile.value;

    let nextScores = [...scores];
    if (qType === "estimation") {
      const winners = closestEstimationWinners(
        answers.map((a) => ({ team: a.team, value: a.value })),
        expected
      );
      for (const teamId of winners) {
        nextScores = applyDelta(nextScores, teamId, pts);
      }
    } else {
      const penalty = wrongDelta(pts, settings.wrongPenalty);
      for (const a of answers) {
        const ok =
          qType === "typed"
            ? isTypedMatch(a.value, expected)
            : normalizeAnswer(a.value) === normalizeAnswer(expected);
        if (ok) {
          nextScores = applyDelta(nextScores, a.team, pts);
        } else if (penalty !== 0) {
          nextScores = applyDelta(nextScores, a.team, penalty);
        }
      }
    }

    await changeScores(nextScores, { showAnswer: true });
  };

  // The server creates the team (owned by the game's host, so co-hosts can
  // approve too), adds it to the game and hands the phone its session.
  const approveRegistration = async (reg: TeamRegistrationRecord) => {
    if (!uniqueID) return;
    try {
      setActionError(null);
      const res = await decideRegistration(pb, uniqueID, reg.id, true);
      if (res.team) {
        setTeams((prev) =>
          prev.some((t) => t.id === res.team)
            ? prev
            : [
                ...prev,
                {
                  id: res.team!,
                  name: reg.name,
                  score: 0,
                  ...(reg.color ? { color: reg.color } : {}),
                  ...(reg.emoji ? { emoji: reg.emoji } : {}),
                  ...(Array.isArray(reg.members) && reg.members.length > 0 ? { members: reg.members } : {}),
                },
              ]
        );
      }
    } catch (err) {
      setActionError(errorMessage(err, "Could not approve the team. Please try again."));
    }
  };

  const rejectRegistration = async (reg: TeamRegistrationRecord) => {
    if (!uniqueID) return;
    try {
      await decideRegistration(pb, uniqueID, reg.id, false);
    } catch (err) {
      setActionError(errorMessage(err, "Could not decline the team. Please try again."));
    }
  };

  const togglePause = async () => {
    if (!game) return;
    const nextPaused = !game.paused;
    if (nextPaused && game.timerEndsAt) {
      const rem = computeRemainingSeconds(game.timerEndsAt);
      await updateGame({ paused: true, timerEndsAt: "", timerPausedRemaining: rem });
    } else {
      await updateGame({ paused: nextPaused });
    }
  };

  const reopenQuestion = async (questionId: string) => {
    if (!game?.id) return;
    setUsedQuestions((prev) => prev.filter((id) => id !== questionId));
    await updateGame((g) => ({ answeredQuestions: (g.answeredQuestions || []).filter((id) => id !== questionId) }));
  };

  // Edits the game's copy of the question (what the TV and phones show), and
  // the library question too when you own it.
  const editActiveQuestion = async (questionId: string, nextQuestion: string, nextAnswer: string) => {
    if (!uniqueID) return;
    try {
      await editBoardQuestion(pb, uniqueID, questionId, nextQuestion, nextAnswer);
    } catch (err) {
      setActionError(errorMessage(err, "Could not save the edit."));
      return;
    }
    setQuestions((prev) =>
      prev.map((col) =>
        col.map((q) => (q.id === questionId ? { ...q, question: nextQuestion, answer: nextAnswer } : q))
      )
    );
    setSelectedTile((prev) =>
      prev && prev.questionData.id === questionId
        ? { ...prev, questionData: { ...prev.questionData, question: nextQuestion, answer: nextAnswer } }
        : prev
    );
  };

  const toggleLockTeam = async (teamId: string) => {
    await updateGame((g) => {
      const locked = g.lockedTeams ?? [];
      return { lockedTeams: locked.includes(teamId) ? locked.filter((id) => id !== teamId) : [...locked, teamId] };
    });
  };

  // Removing a team also ends its phones' sessions on the server.
  const kickTeam = async (teamId: string) => {
    if (!game) return;
    setTeams((prev) => prev.filter((t) => t.id !== teamId));
    await updateGame((g) => ({
      teams: (g.teams ?? []).filter((id) => id !== teamId),
      teamScores: (g.teamScores ?? []).filter((s) => s.id !== teamId),
      lockedTeams: (g.lockedTeams ?? []).filter((id) => id !== teamId),
    }));
  };

  // Per-team join PINs (host/co-host only). Refreshed when teams change.
  const teamKey = (game?.teams ?? []).join(",");
  useEffect(() => {
    if (!uniqueID || !teamKey) return;
    let cancelled = false;
    fetchTeamPins(pb, uniqueID)
      .then((res) => { if (!cancelled) setTeamPins(res.pins); })
      .catch((err) => console.warn("Could not load team PINs:", errorStatus(err)));
    return () => { cancelled = true; };
  }, [uniqueID, teamKey, reloadKey]);

  /** New PIN for a team; phones joined with the old one are signed out. */
  const rotatePin = async (teamId: string) => {
    if (!uniqueID) return;
    try {
      const res = await rotateTeamPin(pb, uniqueID, teamId);
      setTeamPins((prev) => ({ ...prev, [teamId]: res.pin }));
    } catch (err) {
      setActionError(errorMessage(err, "Could not change the team PIN."));
    }
  };

  const startNextRound = async () => {
    if (!game) return;
    setUsedQuestions([]);
    setSelectedTile(null);
    await updateGame({
      round: (game.round ?? 1) + 1,
      answeredQuestions: [],
      currentActiveQuestion: null,
      showAnswer: false,
      buzzerUnlocked: false,
      "buzzRound+": 1,
      passedTeams: [],
      wildcard: null,
    });
  };

  const eliminateLowestTeam = async () => {
    if (!game) return;
    await updateGame((g) => {
      const id = lowestScoringTeam(g.teams ?? [], g.teamScores ?? [], g.eliminatedTeams);
      if (!id) return null;
      return {
        eliminatedTeams: [...(g.eliminatedTeams ?? []), id],
        lockedTeams: [...new Set([...(g.lockedTeams ?? []), id])],
      };
    });
  };

  const startTiebreaker = (question: string, answer: string) =>
    updateGame({ tiebreaker: { question, answer, showAnswer: false } });

  const revealTiebreaker = () =>
    game?.tiebreaker ? updateGame({ tiebreaker: { ...game.tiebreaker, showAnswer: true } }) : Promise.resolve();

  const endTiebreaker = () => updateGame({ tiebreaker: null });

  const ensureCohostCode = async (): Promise<string | null> => {
    if (!game) return null;
    try {
      const existing = await pb
        .collection("game_cohosts")
        .getFirstListItem<{ code: string }>(pb.filter("game = {:game}", { game: game.id }));
      if (existing?.code) return existing.code;
    } catch {
      // No co-host record yet; create one below.
    }
    // 16 characters from a 32-letter alphabet: 80 bits, not guessable.
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
    try {
      await pb.collection("game_cohosts").create({ game: game.id, code });
      return code;
    } catch (err: unknown) {
      console.error("Failed to create co-host code:", err);
      setActionError("Could not generate a co-host link. Please try again.");
      return null;
    }
  };

  return {
    game,
    settings,
    notFound,
    categories,
    questions: scaleQuestions(questions, roundMultiplier(game?.settings, game?.round)),
    teams,
    usedQuestions,
    selectedTile,
    autoUnlock,
    setAutoUnlock,
    connected,
    buzzQueue,
    answers,
    pendingRegistrations,
    allInPhase,
    allIn,
    wagers,
    scores,
    wildcards,
    markingWildcards,
    setMarkingWildcards,
    allInOpen,
    setAllInOpen,
    adjust,
    setAdjust,
    scorePending,
    actionError,
    setActionError,
    updateGame,
    undoScore,
    applyAdjust,
    selectQuestion,
    lockInWildcard,
    scoreWildcard,
    startAllIn,
    markAllIn,
    startReveal,
    revealNext,
    finishGame,
    cancelQuestion,
    clearQuestion,
    toggleBuzzer,
    revealAnswer,
    updateTeamScore,
    clearBuzzers,
    forceShowQuestion,
    startTimer,
    pauseTimer,
    resumeTimer,
    clearTimer,
    autoScoreAnswers,
    approveRegistration,
    rejectRegistration,
    togglePause,
    reopenQuestion,
    editActiveQuestion,
    toggleLockTeam,
    kickTeam,
    teamPins,
    rotatePin,
    ensureCohostCode,
    startNextRound,
    eliminateLowestTeam,
    startTiebreaker,
    revealTiebreaker,
    endTiebreaker,
  };
}
