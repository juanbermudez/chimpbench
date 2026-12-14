import type { Transition } from "motion/react";

export const MOTION_TOKENS = {
  durations: {
    instantMs: 0,
    feedbackMs: 140,
    enterMs: 220,
    exitMs: 140,
    chartMs: 700,
    chartQuickMs: 520,
  },
  easing: {
    out: [0.16, 1, 0.3, 1] as const,
  },
  springs: {
    tooltip: { stiffness: 380, damping: 34 },
    chart: { type: "spring", stiffness: 260, damping: 30 } satisfies Transition,
    ring: { type: "spring", stiffness: 220, damping: 28 } satisfies Transition,
  },
  stagger: {
    maxItems: 10,
    stepSeconds: 0.035,
  },
} as const;
