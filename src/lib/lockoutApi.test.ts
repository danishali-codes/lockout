import { describe, expect, it, vi } from "vitest";
import type PocketBase from "pocketbase";
import { errorCode, errorMessage, sendBuzz } from "./lockoutApi";

describe("Lockout API errors", () => {
  const err = (status: number, message: string, code?: string) => ({
    status,
    response: { message, data: code ? { code: { code, message } } : {} },
  });

  it("reads the server's reason code", () => {
    expect(errorCode(err(409, "Buzzers are locked.", "buzzers_locked"))).toBe("buzzers_locked");
    expect(errorCode(new Error("network"))).toBeNull();
  });

  it("shows server messages for client errors only", () => {
    expect(errorMessage(err(403, "That PIN doesn't match a team in this game."), "fallback")).toBe("That PIN doesn't match a team in this game.");
    expect(errorMessage(err(500, "Something internal"), "fallback")).toBe("fallback");
    expect(errorMessage(new Error("offline"), "fallback")).toBe("fallback");
  });
});

describe("player actions", () => {
  it("send the team token in a header, never the team id", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true, round: 3 });
    await sendBuzz({ send } as unknown as PocketBase, "tok", 3);
    expect(send).toHaveBeenCalledWith("/api/lockout/buzz", {
      method: "POST",
      headers: { "x-lockout-team": "tok", "content-type": "application/json" },
      body: JSON.stringify({ round: 3 }),
    });
  });
});
