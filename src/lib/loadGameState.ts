import type PocketBase from "pocketbase";
import type {
  BoardQuestion,
  GameRecord,
  GameTeam,
  QuestionCategoryRecord,
  QuestionRecord,
  TeamRecord,
} from "./pbTypes";
import { normalizeSettings, scoreOf } from "./scoring";
import { resolveQuestionMedia } from "./media";
import { fetchHostBoard } from "./lockoutApi";

export type LoadedGameState =
  | { notFound: true }
  | {
      notFound: false;
      game: GameRecord;
      categories: string[];
      questions: BoardQuestion[][];
      teams: GameTeam[];
    };

export function defaultRowValues(rowCount: number): number[] {
  return Array.from({ length: rowCount }, (_, i) => (i + 1) * 100);
}

export function buildBoardFromRecords(
  categoryRecords: QuestionCategoryRecord[],
  allQuestions: QuestionRecord[],
  settings?: GameRecord["settings"],
  pb?: PocketBase | null
): { categories: string[]; questions: BoardQuestion[][] } {
  const s = normalizeSettings(settings);
  const categories = categoryRecords.map((c) => c.name);
  const questions = categoryRecords.map((cat) =>
    allQuestions
      .filter((q) => q.category === cat.id)
      .sort((a, b) => (a.difficulty ?? 0) - (b.difficulty ?? 0))
      .map((q, i) => {
        const base = s.customValues[i] ?? (Number(q.value) > 0 ? Number(q.value) : (i + 1) * 100);
        const media = resolveQuestionMedia(pb, q);
        const options = Array.isArray(q.options)
          ? q.options.map((o) => String(o).trim()).filter(Boolean)
          : undefined;
        return {
          id: q.id,
          question: q.question,
          answer: q.answer,
          value: Math.round(base * s.pointMultiplier),
          ...(media ? { mediaUrl: media.mediaUrl, mediaType: media.mediaType } : {}),
          ...(q.questionType ? { questionType: q.questionType } : {}),
          ...(options && options.length > 0 ? { options } : {}),
        };
      })
  );
  return { categories, questions };
}

export function findQuestionPosition(
  grouped: BoardQuestion[][],
  questionId: string
): { row: number; col: number; value: number; questionData: BoardQuestion } | null {
  for (let col = 0; col < grouped.length; col++) {
    const row = grouped[col].findIndex((q) => q.id === questionId);
    if (row !== -1) {
      const questionData = grouped[col][row];
      return { row, col, value: questionData.value, questionData };
    }
  }
  return null;
}

function orderByIds<T extends { id: string }>(ids: string[], records: T[]): T[] {
  const byId = new Map(records.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is T => Boolean(r));
}

/** A board tile as stored by the server (host view includes question/answer). */
type ServerTile = {
  id: string;
  value: number;
  question?: string;
  answer?: string;
  mediaRef?: string;
  mediaUrl?: string;
  mediaType?: BoardQuestion["mediaType"];
  questionType?: BoardQuestion["questionType"];
  options?: string[];
};

/** Turns a server media reference ("collection/record/file") into a URL. */
export function mediaRefUrl(pb: PocketBase | null | undefined, ref: string): string {
  const base = (pb?.baseURL ?? "").replace(/\/$/, "");
  return `${base}/api/files/${ref.split("/").map(encodeURIComponent).join("/")}`;
}

export function tileToQuestion(pb: PocketBase | null | undefined, t: ServerTile): BoardQuestion {
  const mediaUrl = t.mediaRef ? mediaRefUrl(pb, t.mediaRef) : t.mediaUrl;
  return {
    id: t.id,
    question: t.question ?? "",
    answer: t.answer ?? "",
    value: Number(t.value) || 0,
    ...(mediaUrl ? { mediaUrl, mediaType: t.mediaType ?? "image" } : {}),
    ...(t.questionType ? { questionType: t.questionType } : {}),
    ...(t.options?.length ? { options: t.options } : {}),
  };
}

/** The board layout everyone may see: categories, values and tile ids, no text. */
export function boardFromPublic(publicBoard: GameRecord["publicBoard"]): { categories: string[]; questions: BoardQuestion[][] } {
  if (!publicBoard) return { categories: [], questions: [] };
  return {
    categories: publicBoard.categories ?? [],
    questions: (publicBoard.tiles ?? []).map((col) => col.map((t) => ({ id: t.id, value: t.value, question: "", answer: "" }))),
  };
}

/**
 * The active question as this screen may show it: from the server's `reveal`
 * projection (prompt once shown, answer only after the host reveals it), with
 * the round-scaled value from the board.
 */
export function activeFromReveal(
  pb: PocketBase | null | undefined,
  game: Pick<GameRecord, "currentActiveQuestion" | "reveal"> | null | undefined,
  board: BoardQuestion[][]
): BoardQuestion | null {
  const id = game?.currentActiveQuestion;
  if (!id) return null;
  const tile = board.flat().find((q) => q.id === id);
  const r = game?.reveal && game.reveal.id === id ? game.reveal : null;
  if (!r) return tile ?? null;
  return tileToQuestion(pb, { ...r, id, value: tile?.value ?? r.value ?? 0 });
}

export async function loadGameState(
  pb: PocketBase,
  uniqueID: string | undefined,
  opts: { admin?: boolean } = {}
): Promise<LoadedGameState> {
  if (!uniqueID) return { notFound: true };
  const code = uniqueID.toUpperCase();

  // The room header is what lets the server return this game (and its teams).
  const headers = { "x-lockout-game": code };
  const gameList = await pb.collection("games").getFullList<GameRecord>({
    filter: pb.filter("uniqueID = {:code}", { code }),
    expand: "teams",
    headers,
  });
  if (gameList.length === 0) return { notFound: true };
  const game = gameList[0];

  let board: { categories: string[]; questions: BoardQuestion[][] };
  if (opts.admin) {
    const full = await fetchHostBoard(pb, code);
    board = { categories: full.categories, questions: full.questions.map((col) => col.map((t) => tileToQuestion(pb, t))) };
  } else {
    board = boardFromPublic(game.publicBoard);
  }

  const teamIds = game.teams ?? [];
  const fetchedTeams = game.expand?.teams
    ? game.expand.teams
    : teamIds.length > 0
    ? await pb.collection("teams").getFullList<TeamRecord>({
        filter: teamIds.map((id) => pb.filter("id = {:id}", { id })).join(" || "),
        headers,
      })
    : [];
  const teamRecords = orderByIds(teamIds, fetchedTeams);
  const teams: GameTeam[] = teamRecords.map((t) => ({
    id: t.id,
    name: t.name,
    score: scoreOf(game.teamScores, t.id),
    ...(t.color ? { color: t.color } : {}),
    ...(t.emoji ? { emoji: t.emoji } : {}),
    ...(Array.isArray(t.members) && t.members.length > 0 ? { members: t.members } : {}),
  }));

  return { notFound: false, game, categories: board.categories, questions: board.questions, teams };
}
