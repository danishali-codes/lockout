import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import pb from "@/pb";
import { useGameSubscription } from "@/hooks/useGameSubscription";
import { useBuzzes } from "@/hooks/useBuzzes";
import { buzzPosition } from "@/lib/buzzes";
import { createBuzzGuard } from "@/lib/buzzGuard";
import { useInstallPrompt } from "@/hooks/useInstallPrompt";
import PhoneAllIn from "@/components/phone/PhoneAllIn";
import { useLiveConnection } from "@/hooks/useLiveConnection";
import ReconnectingBadge from "@/components/ReconnectingBadge";
import TimerDisplay from "@/components/TimerDisplay";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { brandingStyleVars } from "@/lib/branding";
import type { GameRecord, TeamRecord } from "@/lib/pbTypes";
import { activeFromReveal } from "@/lib/loadGameState";
import { loadTeamSession, readPinFromHash, saveTeamSession, setRoom, type TeamSession } from "@/lib/room";
import {
  checkSession,
  errorCode,
  errorMessage,
  errorStatus,
  joinWithPin,
  leaveSession,
  registrationStatus,
  requestRegistration,
  sendAnswer,
  sendBuzz,
} from "@/lib/lockoutApi";


const answerKey = (gameId: string, qId: string, round: number, teamId: string) =>
  `lockout-answer-${gameId}-${qId}-${round}-${teamId}`;
const registrationKey = (code: string) => `lockout-registration-${code.toUpperCase()}`;

// Builds before team sessions stored the picked team under these keys; they
// no longer grant anything, so clear them.
function clearLegacyTeamKeys(code?: string) {
  try {
    localStorage.removeItem(`lockout-buzzer-team-${code}`);
    localStorage.removeItem(`jeopardy-buzzer-team-${code}`);
  } catch { /* storage unavailable */ }
}

function loadSavedAnswer(gameId?: string, qId?: string | null, round?: number, teamId?: string | null): string | null {
  if (!gameId || !qId || round === undefined || !teamId) return null;
  try {
    return localStorage.getItem(answerKey(gameId, qId, round, teamId));
  } catch {
    return null;
  }
}

function loadRegistration(code?: string): { id: string; secret: string; name: string } | null {
  if (!code) return null;
  try {
    const raw = localStorage.getItem(registrationKey(code));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveRegistration(code: string, reg: { id: string; secret: string; name: string } | null) {
  try {
    if (reg) localStorage.setItem(registrationKey(code), JSON.stringify(reg));
    else localStorage.removeItem(registrationKey(code));
  } catch { /* storage unavailable */ }
}

export default function BuzzerPage() {
  const { canInstall, install } = useInstallPrompt();
  const buzzGuardRef = useRef(createBuzzGuard());
  const [buzzThrottled, setBuzzThrottled] = useState(false);
  const params = useParams();
  const uniqueID = params.uniqueID?.toUpperCase();
  setRoom(uniqueID);

  const [game, setGame] = useState<GameRecord | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [session, setSession] = useState<TeamSession | null>(() => loadTeamSession(uniqueID));
  const selectedTeamId = session?.teamId ?? null;
  const [pin, setPin] = useState("");
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  // The round this phone tapped in, until the server confirms or rejects it.
  const [pendingRound, setPendingRound] = useState<number | null>(null);
  const [rejectedRound, setRejectedRound] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState<string | null>(null);
  const [answerDraft, setAnswerDraft] = useState("");
  const [submittedAnswer, setSubmittedAnswer] = useState<string | null>(null);
  const [answerSubmitting, setAnswerSubmitting] = useState(false);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [regName, setRegName] = useState("");
  const [regEmoji, setRegEmoji] = useState("🚀");
  const [regColor, setRegColor] = useState("#FF5A1F");
  const [regMembers, setRegMembers] = useState("");
  const [registration, setRegistration] = useState(() => loadRegistration(uniqueID));
  const regPendingName = registration?.name ?? null;
  const [regError, setRegError] = useState<string | null>(null);
  const [regSubmitting, setRegSubmitting] = useState(false);

  const { connected, reloadKey } = useLiveConnection();
  const round = game?.buzzRound ?? 0;
  const rawBuzzQueue = useBuzzes(game?.id, round, reloadKey);
  const passedTeams = game?.passedTeams || [];
  const buzzQueue = rawBuzzQueue.filter((b) => !passedTeams.includes(b.team));
  const activeQuestion = activeFromReveal(pb, game, []);

  const storeSession = (next: TeamSession | null) => {
    if (uniqueID) saveTeamSession(uniqueID, next);
    setSession(next);
  };

  // The server ended this phone's session (kicked, PIN changed, game over).
  const handleSessionError = (err: unknown) => {
    if (errorStatus(err) === 401) {
      storeSession(null);
      setJoinError(errorMessage(err, "Your team session ended. Join again with your team PIN."));
      return true;
    }
    return false;
  };

  const joinWith = async (rawPin: string) => {
    const cleaned = rawPin.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!uniqueID || !cleaned || joining) return;
    setJoining(true);
    setJoinError(null);
    try {
      const res = await joinWithPin(pb, uniqueID, cleaned);
      storeSession({ token: res.token, teamId: res.team.id, teamName: res.team.name });
      setPin("");
      if (navigator.vibrate) navigator.vibrate(50);
    } catch (err) {
      setJoinError(errorMessage(err, "Could not join. Check your connection and try again."));
    } finally {
      setJoining(false);
    }
  };

  // A team QR code carries its PIN in the URL fragment: join with it once,
  // then drop it from the address bar so it isn't shared by accident.
  useEffect(() => {
    clearLegacyTeamKeys(uniqueID);
    const fromHash = readPinFromHash(window.location.hash);
    if (fromHash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      void joinWith(fromHash);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uniqueID]);

  // Check a saved session is still valid (after a reload or reconnect).
  useEffect(() => {
    if (!session?.token) return;
    let cancelled = false;
    checkSession(pb, session.token)
      .then((res) => {
        if (!cancelled && res.team.name !== session.teamName) storeSession({ ...session, teamName: res.team.name });
      })
      .catch((err) => {
        if (!cancelled) handleSessionError(err);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, reloadKey]);

  useEffect(() => {
    const fetchGame = async () => {
      if (!uniqueID) {
        setNotFound(true);
        return;
      }
      try {
        setNotFound(false);
        setLoadError(null);
        const gameList = await pb.collection("games").getFullList<GameRecord>({
          filter: pb.filter("uniqueID = {:uniqueID}", { uniqueID }),
          expand: "teams",
        });
        if (gameList.length === 0) {
          setNotFound(true);
          return;
        }
        const g = gameList[0];
        setGame(g);
        const fetchedTeams = g.expand?.teams ?? [];
        const byId = new Map(fetchedTeams.map((t) => [t.id, t]));
        setTeams((g.teams ?? []).map((id) => byId.get(id)).filter((t): t is TeamRecord => Boolean(t)));
      } catch (err) {
        console.error("Buzzer fetch error:", err);
        setLoadError("Could not connect to the game. Check your connection and try again.");
      }
    };

    fetchGame();
  }, [uniqueID, retryKey]);

  // Live updates, plus a refetch after any reconnect.
  useGameSubscription(game?.id, reloadKey, setGame);

  // Waiting for the host to approve a team request: poll until decided.
  useEffect(() => {
    if (!registration || !uniqueID || session) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const res = await registrationStatus(pb, registration.id, registration.secret);
        if (cancelled) return;
        if (res.status === "approved" && res.token && res.team) {
          saveRegistration(uniqueID, null);
          setRegistration(null);
          storeSession({ token: res.token, teamId: res.team.id, teamName: res.team.name });
          return;
        }
        if (res.status === "rejected" || res.claimed) {
          saveRegistration(uniqueID, null);
          setRegistration(null);
          setRegError(res.status === "rejected" ? "The host declined your team request." : "Your team was approved on another phone. Ask the host for your team PIN.");
          return;
        }
      } catch (err) {
        if (errorStatus(err) === 404) {
          saveRegistration(uniqueID, null);
          setRegistration(null);
          return;
        }
      }
      if (!cancelled) timer = setTimeout(poll, 3000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registration?.id, uniqueID, session?.token, reloadKey]);

  useEffect(() => {
    const qId = game?.currentActiveQuestion;
    setAnswerDraft("");
    setAnswerError(null);
    setSubmittedAnswer(loadSavedAnswer(game?.id, qId, round, selectedTeamId));
  }, [game?.id, game?.currentActiveQuestion, round, selectedTeamId]);

  const myPosition = selectedTeamId ? buzzPosition(buzzQueue, selectedTeamId) : 0;
  const pending = pendingRound === round && !myPosition;
  const rejected = rejectedRound === round;
  const myAnswer = submittedAnswer ? { value: submittedAnswer } : undefined;
  const qType = activeQuestion?.questionType || "buzzer";
  const isAnswerMode = Boolean(game?.currentActiveQuestion && qType !== "buzzer");

  const handleSubmitAnswer = async (value: string) => {
    const trimmed = value.trim();
    if (!game || !game.currentActiveQuestion || !session || !trimmed || answerSubmitting || myAnswer) return;
    setAnswerSubmitting(true);
    setAnswerError(null);
    try {
      const res = await sendAnswer(pb, session.token, game.currentActiveQuestion, round, trimmed);
      setSubmittedAnswer(res.value);
      try {
        localStorage.setItem(answerKey(game.id, game.currentActiveQuestion, round, session.teamId), res.value);
      } catch { /* storage unavailable */ }
      setAnswerDraft("");
    } catch (err) {
      if (handleSessionError(err)) return;
      if (errorCode(err) === "already_answered") {
        setSubmittedAnswer("(sent from another phone)");
        return;
      }
      setAnswerError(errorMessage(err, "Could not submit answer."));
    } finally {
      setAnswerSubmitting(false);
    }
  };

  const handleBuzz = async () => {
    if (!game || !session || !game.buzzerUnlocked || pending || myPosition) return;
    if (!buzzGuardRef.current.attempt()) {
      setBuzzThrottled(true);
      setTimeout(() => setBuzzThrottled(false), buzzGuardRef.current.retryInMs() + 50);
      return;
    }

    // Instant feedback; the server decides whether it counts and the order.
    setPendingRound(round);
    setRejectedRound(null);
    setRejectReason(null);
    if (navigator.vibrate) navigator.vibrate(100);

    try {
      // No client time is sent: PocketBase stamps `created` when it saves.
      await sendBuzz(pb, session.token, round);
    } catch (err: unknown) {
      if (handleSessionError(err)) return;
      console.warn("Buzz not accepted:", errorStatus(err), errorCode(err));
      setPendingRound(null);
      setRejectedRound(round);
      setRejectReason(errorMessage(err, ""));
    }
  };

  useEffect(() => {
    if (!game) return;
    const teamIds = game.teams ?? [];
    const known = new Set(teams.map((t) => t.id));
    if (teamIds.every((id) => known.has(id)) && teams.length === teamIds.length) return;
    pb.collection("games")
      .getOne<GameRecord>(game.id, { expand: "teams" })
      .then((freshGame) => {
        const fetched = freshGame.expand?.teams ?? [];
        const byId = new Map(fetched.map((t) => [t.id, t]));
        setTeams(teamIds.map((id) => byId.get(id)).filter((t): t is TeamRecord => Boolean(t)));
      })
      .catch(() => {});
  }, [game, teams]);

  // A team removed from the game loses its session on the server; mirror that.
  useEffect(() => {
    if (game && session && !(game.teams ?? []).includes(session.teamId)) {
      storeSession(null);
      setJoinError("Your team was removed from this game.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [game?.teams, session?.teamId]);

  if (loadError) {
    return (
      <div className="min-h-screen bg-background bg-animated-gradient flex items-center justify-center p-8 text-foreground">
        <div className="bg-card/60 backdrop-blur-md p-8 rounded-2xl border border-border/50 shadow-xl max-w-md text-center space-y-4">
          <h1 className="text-2xl font-bold text-destructive">Connection Error</h1>
          <p className="text-muted-foreground">{loadError}</p>
          <div className="flex justify-center gap-3">
            <button
              onClick={() => setRetryKey((k) => k + 1)}
              className="bg-primary text-primary-foreground px-6 py-3 rounded-xl font-bold hover:opacity-90 transition-opacity"
            >
              Retry
            </button>
            <Link to="/game" className="bg-secondary text-secondary-foreground px-6 py-3 rounded-xl font-bold hover:opacity-90 transition-opacity">
              Join a different game
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="min-h-screen bg-background bg-animated-gradient flex items-center justify-center p-8 text-foreground">
        <div className="bg-card/60 backdrop-blur-md p-8 rounded-2xl border border-border/50 shadow-xl max-w-md text-center space-y-4">
          <h1 className="text-2xl font-bold text-accent">Game not found</h1>
          <p className="text-muted-foreground">No game matches code <span className="font-mono font-bold">{uniqueID}</span>.</p>
          <Link to="/game" className="inline-block bg-primary text-primary-foreground px-6 py-3 rounded-xl font-bold hover:opacity-90 transition-opacity">
            Join a different game
          </Link>
        </div>
      </div>
    );
  }

  if (!game) return <div className="min-h-screen bg-background flex items-center justify-center text-foreground text-xl" role="status">Loading...</div>;

  const handleRegisterTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = regName.trim();
    if (!trimmed || !game || !uniqueID || regSubmitting) return;
    setRegSubmitting(true);
    setRegError(null);
    const members = regMembers
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    try {
      const res = await requestRegistration(pb, uniqueID, { name: trimmed, emoji: regEmoji.trim(), color: regColor, members });
      const reg = { id: res.id, secret: res.secret, name: trimmed };
      saveRegistration(uniqueID, reg);
      setRegistration(reg);
      setRegName("");
      setRegMembers("");
    } catch (err) {
      setRegError(errorMessage(err, "Could not submit team request. Please try again."));
    } finally {
      setRegSubmitting(false);
    }
  };

  if (!session) {
    return (
      <div style={brandingStyleVars(game.settings?.branding)} className="min-h-screen bg-background bg-animated-gradient flex flex-col items-center p-8 text-foreground">
        <h1 className="text-3xl font-bold mb-2 text-accent drop-shadow-md">Join your team</h1>
        <p className="text-muted-foreground mb-6 text-center max-w-md">
          Scan your team's QR code, or enter the team PIN the host gives you.
        </p>
        <form
          className="w-full max-w-md flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void joinWith(pin);
          }}
        >
          <label htmlFor="team-pin" className="text-sm font-semibold text-muted-foreground">Team PIN</label>
          <Input
            id="team-pin"
            value={pin}
            onChange={(e) => setPin(e.target.value.toUpperCase())}
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            inputMode="text"
            maxLength={8}
            placeholder="e.g. K7P2QX"
            className="bg-background text-center text-2xl font-mono tracking-[0.3em] h-14"
            aria-describedby={joinError ? "join-error" : undefined}
          />
          <Button type="submit" variant="brand" size="lg" disabled={pin.trim().length < 4 || joining}>
            {joining ? "Joining..." : "Join"}
          </Button>
          {joinError && (
            <p id="join-error" role="alert" className="text-sm text-destructive font-semibold text-center">{joinError}</p>
          )}
        </form>
        {teams.length > 0 && (
          <div className="w-full max-w-md mt-8">
            <p className="text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-2">Teams in this game</p>
            <ul className="flex flex-wrap gap-2">
              {teams.map((t) => (
                <li
                  key={t.id}
                  style={t.color ? { borderColor: t.color } : undefined}
                  className="px-3 py-1 rounded-full border-2 border-border/60 bg-card/60 text-sm font-semibold"
                >
                  {t.emoji ? `${t.emoji} ` : ""}{t.name}
                </li>
              ))}
            </ul>
          </div>
        )}
        {game.settings?.allowSelfRegistration && (
          <div className="w-full max-w-md mt-8 bg-card/70 backdrop-blur-md p-6 rounded-2xl border border-border/50 shadow-xl space-y-4">
            <h2 className="text-lg font-bold text-accent">Register New Team</h2>
            {regPendingName ? (
              <p className="text-sm text-muted-foreground font-semibold" data-testid="phone-reg-pending">
                Waiting for host approval for {regPendingName}...
              </p>
            ) : (
              <form onSubmit={handleRegisterTeam} className="space-y-3">
                <div className="flex gap-2">
                  <Input
                    value={regEmoji}
                    onChange={(e) => setRegEmoji(e.target.value)}
                    aria-label="New Team Emoji"
                    className="w-16 text-center bg-background"
                  />
                  <input
                    type="color"
                    value={regColor}
                    onChange={(e) => setRegColor(e.target.value)}
                    aria-label="New Team Color"
                    className="h-10 w-12 rounded border border-border bg-background cursor-pointer"
                  />
                  <Input
                    value={regName}
                    onChange={(e) => setRegName(e.target.value)}
                    placeholder="Team name"
                    aria-label="New Team Name"
                    className="bg-background"
                  />
                </div>
                <Input
                  value={regMembers}
                  onChange={(e) => setRegMembers(e.target.value)}
                  placeholder="Members (comma-separated)"
                  aria-label="New Team Members"
                  className="bg-background"
                />
                {regError && <p className="text-sm text-destructive font-semibold">{regError}</p>}
                <Button type="submit" variant="brand" className="w-full" disabled={!regName.trim() || regSubmitting}>
                  {regSubmitting ? "Submitting..." : "Request to Join"}
                </Button>
              </form>
            )}
          </div>
        )}
      </div>
    );
  }

  const selectedTeamName = teams.find((t) => t.id === selectedTeamId)?.name ?? session.teamName;
  const isTeamLocked = Boolean(selectedTeamId && game.lockedTeams?.includes(selectedTeamId));
  const isPaused = Boolean(game.paused);

  // Determine buzzer state
  let buzzerState: "locked" | "unlocked" | "buzzed" | "too-late" = "locked";

  if (myPosition || pending) {
      buzzerState = "buzzed";
  } else if (isPaused || isTeamLocked) {
      buzzerState = "locked";
  } else if (game.buzzerUnlocked) {
      buzzerState = "unlocked";
  } else if (buzzQueue.length > 0) {
      buzzerState = "too-late";
  }

  return (
    <div style={brandingStyleVars(game.settings?.branding)} className="min-h-screen bg-background bg-animated-gradient flex flex-col p-4 md:p-8 text-foreground">
      <ReconnectingBadge show={!connected} />
      {canInstall && (
        <button
          type="button"
          onClick={() => void install()}
          className="mb-4 self-end text-xs px-3 py-1 rounded-full bg-secondary text-secondary-foreground border border-border/50"
          data-testid="pwa-install-button"
        >
          Install app
        </button>
      )}
      {buzzThrottled && (
        <div className="mb-4 rounded-xl bg-accent/20 border border-accent px-4 py-3 text-center font-bold text-accent" role="status" data-testid="phone-buzz-cooldown">
          Slow down, too many taps.
        </div>
      )}
      {isPaused && (
        <div className="mb-4 rounded-xl bg-accent/20 border border-accent px-4 py-3 text-center font-bold text-accent" data-testid="game-paused-overlay">
          Game Paused by Host
        </div>
      )}
      {isTeamLocked && (
        <div className="mb-4 rounded-xl bg-destructive/20 border border-destructive px-4 py-3 text-center font-bold text-destructive" data-testid="phone-team-locked">
          Your team is locked by the host.
        </div>
      )}
      <div className="flex justify-between items-center mb-8 bg-card/40 backdrop-blur-md p-4 rounded-2xl border border-border/50 shadow-md">
        <div className="text-lg md:text-xl font-bold">Team: <span className="text-accent drop-shadow-sm">{selectedTeamName}</span></div>
        <button
          onClick={() => {
            const token = session.token;
            storeSession(null);
            leaveSession(pb, token).catch(() => {});
          }}
          className="text-sm bg-secondary/80 px-4 py-2 rounded-lg hover:bg-secondary font-semibold transition-colors"
        >
          Switch team
        </button>
      </div>

      {(game.allInPhase || game.gameOver) ? (
        <PhoneAllIn
          key={`${game.id}-${session.teamId}`}
          game={game}
          teamId={session.teamId}
          token={session.token}
          teams={teams}
          onSessionError={handleSessionError}
        />
      ) : (
      <div className="flex-1 flex flex-col items-center justify-center">
        <div className="mb-6">
          <TimerDisplay
            timerEndsAt={game.timerEndsAt}
            timerType={game.timerType}
            timerPausedRemaining={game.timerPausedRemaining}
          />
        </div>
        {isAnswerMode && activeQuestion ? (
          <div className="w-full max-w-md bg-card/70 backdrop-blur-md p-6 rounded-2xl border border-border/50 shadow-xl space-y-4" data-testid="phone-answer-panel">
            <p className="text-sm uppercase tracking-wider text-muted-foreground font-semibold">
              {qType === "multiple_choice"
                ? "Choose an option"
                : qType === "estimation"
                ? "Enter your closest estimate"
                : "Type your answer"}
            </p>
            <p className="text-lg font-bold text-foreground">{activeQuestion.question}</p>
            {myAnswer ? (
              <div className="p-4 rounded-xl bg-green-500/20 border border-green-500/40 text-green-300 font-bold text-center" data-testid="phone-answer-submitted">
                Answer submitted: {myAnswer.value}
              </div>
            ) : qType === "multiple_choice" && Array.isArray(activeQuestion.options) && activeQuestion.options.length > 0 ? (
              <div className="grid grid-cols-1 gap-3">
                {activeQuestion.options.map((opt, idx) => (
                  <Button
                    key={`${idx}-${opt}`}
                    variant="secondary"
                    size="lg"
                    disabled={answerSubmitting}
                    onClick={() => handleSubmitAnswer(opt)}
                    className="justify-start text-left h-auto py-3 px-4 font-bold"
                    data-testid="phone-mc-option"
                  >
                    <span className="bg-accent text-accent-foreground rounded px-2 py-0.5 mr-3 text-xs font-black">
                      {String.fromCharCode(65 + idx)}
                    </span>
                    {opt}
                  </Button>
                ))}
              </div>
            ) : (
              <form
                className="flex flex-col gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSubmitAnswer(answerDraft);
                }}
              >
                <Input
                  type={qType === "estimation" ? "number" : "text"}
                  step={qType === "estimation" ? "any" : undefined}
                  aria-label={qType === "estimation" ? "Your estimate" : "Your answer"}
                  value={answerDraft}
                  onChange={(e) => setAnswerDraft(e.target.value)}
                  placeholder={qType === "estimation" ? "Enter a number..." : "Type your answer..."}
                  className="bg-background text-foreground h-12 text-lg"
                />
                <Button type="submit" variant="brand" size="lg" disabled={!answerDraft.trim() || answerSubmitting}>
                  {qType === "estimation" ? "Submit Estimate" : "Submit Answer"}
                </Button>
              </form>
            )}
            {answerError && <p className="text-sm text-destructive font-semibold">{answerError}</p>}
          </div>
        ) : (
        <>
        {/* Buzzer Button */}
        <motion.button
          onClick={handleBuzz}
          disabled={buzzerState !== "unlocked"}
          animate={
              buzzerState === "unlocked"
                ? { scale: [1, 1.05, 1], boxShadow: ["0px 0px 20px rgba(255, 90, 31, 0.4)", "0px 0px 60px rgba(255, 90, 31, 0.8)", "0px 0px 20px rgba(255, 90, 31, 0.4)"] }
                : buzzerState === "buzzed"
                ? { scale: 1.1, rotate: [0, -5, 5, -5, 0], transition: { duration: 0.5 } }
                : { scale: 1 }
          }
          transition={buzzerState === "unlocked" ? { repeat: Infinity, duration: 2 } : {}}
          whileTap={buzzerState === "unlocked" ? { scale: 0.9, y: 10 } : {}}
          className={`
            w-64 h-64 md:w-80 md:h-80 rounded-full text-4xl md:text-5xl font-bold uppercase tracking-wider transition-all duration-200 shadow-2xl relative
            ${buzzerState === "unlocked"
                ? "bg-accent text-accent-foreground hover:brightness-110 cursor-pointer border-8 border-background/20"
                : buzzerState === "buzzed"
                ? "bg-green-500 text-white shadow-green-500/50 border-8 border-green-700 cursor-default"
                : "bg-muted text-muted-foreground border-8 border-background/10 cursor-not-allowed opacity-80"}
          `}
        >
          <div className="absolute inset-0 rounded-full bg-gradient-to-b from-white/20 to-transparent pointer-events-none" />

          {buzzerState === "unlocked" && "BUZZ"}
          {buzzerState === "buzzed" && (myPosition ? `Buzzed #${myPosition}` : "Buzzed!")}
          {buzzerState === "locked" && "LOCKED"}
          {buzzerState === "too-late" && "LOCKED"}
        </motion.button>

        <div className="mt-16 text-center h-20 flex items-center justify-center" aria-live="polite">
           <AnimatePresence mode="wait">
               {buzzerState === "unlocked" && (
                   <motion.p key="unlocked" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="text-2xl font-bold text-accent drop-shadow-lg">
                       Open! Tap to buzz.
                   </motion.p>
               )}
               {buzzerState === "locked" && (
                   <motion.p key="locked" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-xl text-muted-foreground">
                       {rejected ? rejectReason || "Locked. That buzz didn't count." : "Locked. Waiting for the host."}
                   </motion.p>
               )}
               {buzzerState === "buzzed" && (
                   <motion.p key="buzzed" initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} className="text-2xl text-green-400 font-bold drop-shadow-md">
                       {myPosition === 1 ? "You're first!" : myPosition ? `You're #${myPosition} in the queue.` : "Sending your buzz..."}
                   </motion.p>
               )}
               {buzzerState === "too-late" && (
                   <motion.p key="too-late" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-xl text-muted-foreground">
                       Locked. Someone else got in first.
                   </motion.p>
               )}
           </AnimatePresence>
        </div>
        </>
        )}
      </div>
      )}
    </div>
  );
}
