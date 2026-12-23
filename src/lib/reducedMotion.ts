import { MotionGlobalConfig } from "framer-motion";

const QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Honour the system "reduce motion" setting (WCAG 2.3.3): when it is on,
 * framer-motion jumps straight to each animation's end state, and CSS
 * transitions and animations are cut short in index.css. Follows changes
 * to the setting while the app is open.
 */
export function applyReducedMotion(win: Pick<Window, "matchMedia"> | undefined = globalThis.window): void {
  if (!win?.matchMedia) return;
  const mq = win.matchMedia(QUERY);
  const sync = () => {
    MotionGlobalConfig.instantAnimations = mq.matches;
  };
  sync();
  mq.addEventListener?.("change", sync);
}
