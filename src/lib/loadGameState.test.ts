import { describe, expect, it, vi } from "vitest";
import type PocketBase from "pocketbase";
import {
  activeFromReveal,
  boardFromPublic,
  buildBoardFromRecords,
  defaultRowValues,
  findQuestionPosition,
  loadGameState,
  mediaRefUrl,
} from "./loadGameState";
import type { QuestionCategoryRecord, QuestionRecord } from "./pbTypes";

const cat = (id: string, name: string): QuestionCategoryRecord =>
  ({ id, name } as QuestionCategoryRecord);

const q = (id: string, category: string, difficulty: number, value?: number): QuestionRecord =>
  ({
    id,
    category,
    difficulty,
    value,
    question: `Q ${id}`,
    answer: `A ${id}`,
  } as QuestionRecord);

describe("defaultRowValues", () => {
  it("generates 100-based row values", () => {
    expect(defaultRowValues(0)).toEqual([]);
    expect(defaultRowValues(3)).toEqual([100, 200, 300]);
  });
});

describe("buildBoardFromRecords", () => {
  it("groups questions by category, sorts by difficulty, and computes fallback values", () => {
    const categories = [cat("c1", "History"), cat("c2", "Science")];
    const questions = [
      q("q2", "c1", 2, 0),
      q("q1", "c1", 1, 150),
      q("q3", "c2", 1),
    ];

    const board = buildBoardFromRecords(categories, questions);
    expect(board.categories).toEqual(["History", "Science"]);
    expect(board.questions).toEqual([
      [
        { id: "q1", question: "Q q1", answer: "A q1", value: 150 },
        { id: "q2", question: "Q q2", answer: "A q2", value: 200 },
      ],
      [{ id: "q3", question: "Q q3", answer: "A q3", value: 100 }],
    ]);
  });
});

describe("findQuestionPosition", () => {
  it("finds row, col, and value for a question id", () => {
    const { questions } = buildBoardFromRecords(
      [cat("c1", "A"), cat("c2", "B")],
      [q("q1", "c1", 1, 100), q("q2", "c2", 1, 100), q("q3", "c2", 2, 200)]
    );

    expect(findQuestionPosition(questions, "q3")).toEqual({
      col: 1,
      row: 1,
      value: 200,
      questionData: { id: "q3", question: "Q q3", answer: "A q3", value: 200 },
    });
    expect(findQuestionPosition(questions, "missing")).toBeNull();
  });
});

describe("loadGameState", () => {
  it("returns notFound when uniqueID is missing or no game matches", async () => {
    const getFullList = vi.fn().mockResolvedValue([]);
    const pb = {
      filter: vi.fn((expr: string, params: Record<string, string>) => `${expr}:${JSON.stringify(params)}`),
      collection: vi.fn(() => ({ getFullList })),
    } as unknown as PocketBase;

    expect(await loadGameState(pb, undefined)).toEqual({ notFound: true });
    expect(await loadGameState(pb, "NOPE")).toEqual({ notFound: true });
    expect(getFullList).toHaveBeenCalledTimes(1);
  });

  it("reads the room with the code header, builds the public board and never touches the library", async () => {
    const gamesGetFullList = vi.fn().mockResolvedValue([
      {
        id: "g1",
        uniqueID: "ABC12",
        teams: ["t2", "t1"],
        teamScores: [{ id: "t1", score: 300 }],
        publicBoard: { categories: ["General"], tiles: [[{ id: "x1", value: 100 }]] },
        expand: {
          teams: [
            { id: "t1", name: "Alpha" },
            { id: "t2", name: "Beta" },
          ],
        },
      },
    ]);
    const pb = {
      filter: vi.fn((expr: string, params: Record<string, string>) => `${expr}:${JSON.stringify(params)}`),
      collection: vi.fn((name: string) => {
        if (name === "games") return { getFullList: gamesGetFullList };
        throw new Error(`Unexpected collection: ${name}`);
      }),
      send: vi.fn(),
    } as unknown as PocketBase;

    const result = await loadGameState(pb, "abc12");
    expect(gamesGetFullList.mock.calls[0][0].headers).toEqual({ "x-lockout-game": "ABC12" });
    expect(result.notFound).toBe(false);
    if (!result.notFound) {
      expect(result.categories).toEqual(["General"]);
      expect(result.questions).toEqual([[{ id: "x1", value: 100, question: "", answer: "" }]]);
      expect(result.teams).toEqual([
        { id: "t2", name: "Beta", score: 0 },
        { id: "t1", name: "Alpha", score: 300 },
      ]);
    }
    expect((pb as unknown as { send: ReturnType<typeof vi.fn> }).send).not.toHaveBeenCalled();
  });

  it("loads the full board from the host route for hosts and co-hosts", async () => {
    const pb = {
      baseURL: "http://pb.test",
      filter: vi.fn(() => "f"),
      collection: vi.fn(() => ({
        getFullList: vi.fn().mockResolvedValue([{ id: "g1", uniqueID: "ABC12", teams: [], expand: { teams: [] } }]),
      })),
      send: vi.fn().mockResolvedValue({
        categories: ["Sci"],
        questions: [[{ id: "x1", value: 100, question: "Q", answer: "A", mediaRef: "col/rec/pic.png", mediaType: "image" }]],
      }),
    } as unknown as PocketBase;
    const result = await loadGameState(pb, "ABC12", { admin: true });
    expect((pb as unknown as { send: ReturnType<typeof vi.fn> }).send.mock.calls[0][0]).toBe("/api/lockout/games/ABC12/board");
    if (result.notFound) throw new Error("expected a game");
    expect(result.questions[0][0]).toEqual({
      id: "x1", value: 100, question: "Q", answer: "A", mediaUrl: "http://pb.test/api/files/col/rec/pic.png", mediaType: "image",
    });
  });
});

describe("activeFromReveal / boardFromPublic", () => {
  const board = boardFromPublic({ categories: ["A"], tiles: [[{ id: "x1", value: 100 }, { id: "x2", value: 200 }]] }).questions;

  it("shows nothing without an active question", () => {
    expect(activeFromReveal(null, { currentActiveQuestion: "", reveal: null }, board)).toBeNull();
  });

  it("uses the server's reveal for the prompt and answer, and the board's (scaled) value", () => {
    const scaled = board.map((col) => col.map((q) => ({ ...q, value: q.value * 2 })));
    expect(
      activeFromReveal(null, { currentActiveQuestion: "x2", reveal: { id: "x2", question: "Prompt", questionType: "typed" } }, scaled)
    ).toEqual({ id: "x2", question: "Prompt", answer: "", value: 400, questionType: "typed" });
  });

  it("ignores a stale reveal for another tile", () => {
    expect(activeFromReveal(null, { currentActiveQuestion: "x1", reveal: { id: "x2", question: "Old", answer: "Old" } }, board)).toEqual({
      id: "x1", value: 100, question: "", answer: "",
    });
  });

  it("builds file URLs from media references safely", () => {
    expect(mediaRefUrl({ baseURL: "http://pb.test/" } as PocketBase, "c/r/a b.png")).toBe("http://pb.test/api/files/c/r/a%20b.png");
  });
});
