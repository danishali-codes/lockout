import { afterEach, describe, expect, it } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import { applyReducedMotion } from "./reducedMotion";

function fakeWindow(initial: boolean) {
  let listener: (() => void) | null = null;
  const mq = {
    matches: initial,
    addEventListener: (_: string, fn: () => void) => {
      listener = fn;
    },
  };
  return {
    win: { matchMedia: () => mq } as unknown as Pick<Window, "matchMedia">,
    set(v: boolean) {
      mq.matches = v;
      listener?.();
    },
  };
}

describe("applyReducedMotion", () => {
  afterEach(() => {
    MotionGlobalConfig.instantAnimations = false;
  });

  it("makes animations instant when the user asks for reduced motion", () => {
    applyReducedMotion(fakeWindow(true).win);
    expect(MotionGlobalConfig.instantAnimations).toBe(true);
  });

  it("keeps animations otherwise and follows later changes", () => {
    const f = fakeWindow(false);
    applyReducedMotion(f.win);
    expect(MotionGlobalConfig.instantAnimations).toBe(false);
    f.set(true);
    expect(MotionGlobalConfig.instantAnimations).toBe(true);
  });

  it("does nothing without matchMedia", () => {
    expect(() => applyReducedMotion(undefined)).not.toThrow();
  });
});
