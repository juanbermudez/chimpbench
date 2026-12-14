// Wave E4 environment physics. Everything here is render-side state: it reads
// the simulation only through the frame inputs and never writes World.
//
// Physical time is dt = clamp(realDt, 0, 0.05). Simulation rate only selects
// a gate; it never scales dt, so 1000x playback cannot explode a spring.

export const MAX_PHYSICS_DT = 0.05;
/** Frames longer than this are treated as a discontinuity (tab resume, hitch). */
export const RESET_DT = 0.1;
/** A focus move beyond this many metres in one frame is a cut, not a pan. */
export const FOCUS_JUMP_M = 16;
export const SIMRATE_FULL = 60, SIMRATE_SUPPRESS = 180;
export const SPEED_CAP_MS = 4.5;
export const REDUCED_MOTION_SCALE = 0.25;

/** Per-frame inputs to the gate. Plain numbers so the caller can reuse one object. */
export interface GateInput {
  realDt: number;
  elapsed: number;
  simRate: number;
  focusX: number;
  focusZ: number;
  farRTS: boolean;
  reducedMotion: boolean;
  cut: boolean;
  /** Capture clock frozen: dynamics stop entirely. */
  frozen: boolean;
  /** Simulation paused: ambient wind may continue, no fresh actor impulses. */
  paused: boolean;
  /** Playback that suppresses interaction (scrubbing, background resume). */
  suppressedPlayback: boolean;
  backgroundResume: boolean;
}

/** Resolved gate shared by every physics module for one frame. */
export interface EnvGate {
  /** Physical step in seconds, already clamped. Never scaled by simRate. */
  dt: number;
  /** Multiplier on actor impulses: 1 up to 60x, falling to 0 at 180x. */
  impulseScale: number;
  /** Speed limit on actor-driven motion, Infinity at full rate. */
  speedCap: number;
  /** Above 180x, far RTS or suppressed playback: interactive physics off. */
  suppressed: boolean;
  /** Clear transient fields this frame and set previous = current. */
  reset: boolean;
  reducedMotion: boolean;
  /** Display displacement multiplier (0.25 under reduced motion). */
  displayScale: number;
  /** New fruit drops allowed (stopped from 60x). */
  allowFruit: boolean;
}

export function createGate(): EnvGate {
  return { dt: 0, impulseScale: 1, speedCap: Infinity, suppressed: false, reset: true,
    reducedMotion: false, displayScale: 1, allowFruit: true };
}

export function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * Tracks focus and clock across frames so cuts are detected the same way by
 * every module. Reuses its output object; no allocation per frame.
 */
export class GateTracker {
  readonly gate = createGate();
  private lastX = NaN;
  private lastZ = NaN;
  private lastElapsed = NaN;

  update(i: GateInput, forceCut = false, forceSuppression = false): EnvGate {
    const g = this.gate;
    const jump = Number.isFinite(this.lastX)
      ? Math.sqrt((i.focusX - this.lastX) ** 2 + (i.focusZ - this.lastZ) ** 2) > FOCUS_JUMP_M : true;
    const rewind = Number.isFinite(this.lastElapsed) && i.elapsed < this.lastElapsed;
    const dt = i.realDt;
    const bad = !(dt >= 0 && dt < Infinity);
    g.reset = forceCut || i.cut || jump || rewind || i.backgroundResume || bad || dt > RESET_DT;
    g.dt = i.frozen || bad ? 0 : Math.min(MAX_PHYSICS_DT, dt || 0);
    const rate = Number.isFinite(i.simRate) ? i.simRate : SIMRATE_SUPPRESS + 1;
    g.suppressed = forceSuppression || rate > SIMRATE_SUPPRESS || i.farRTS || i.suppressedPlayback;
    const s = Math.min(1, Math.max(0, (rate - SIMRATE_FULL) / (SIMRATE_SUPPRESS - SIMRATE_FULL)));
    g.impulseScale = g.suppressed || i.paused || i.frozen ? 0 : 1 - s * s * (3 - 2 * s);
    g.speedCap = rate > SIMRATE_FULL ? SPEED_CAP_MS : Infinity;
    g.allowFruit = rate <= SIMRATE_FULL && !g.suppressed;
    g.reducedMotion = i.reducedMotion;
    g.displayScale = i.reducedMotion ? REDUCED_MOTION_SCALE : 1;
    this.lastX = i.focusX; this.lastZ = i.focusZ; this.lastElapsed = i.elapsed;
    return g;
  }
}

export * from './cantilever';
export * from './wind-wake';
export * from './wave-pde';
export * from './cascade';
