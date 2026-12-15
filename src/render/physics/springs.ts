// Secondary soft-tissue springs (plan §2.4, gate GD-2): damped small-angle second-order springs per animal.
//
// Each channel is a critically damped oscillator x'' = −ω²x − 2ωx' + f, stepped with its exact solution for a drive
// f held over the step, so the result does not depend on dt and nothing can blow up at a long frame. The half-life
// is the time a released displacement takes to fall to half: (1 + ωt)·e^(−ωt) = ½ at ωt = HALF_LIFE_U.
//
// The drive is inertial: tissue lags the body, so a body-space acceleration a (m/s²) gives f = −gain·(w · a), with
// gain = 1 / lever arm (1/m) turning metres per second squared into radians per second squared. Every channel is
// clamped after the step and its outward velocity is removed at the clamp.
//
// Outputs: ears, cheek and ruff are small angles read with `springValue` and applied to their bones or cards. The
// belly springs and the infant cling go into the row's P8 texel (`writeP8`): P8.xyz the belly-lagged body-space
// acceleration in m/s², P8.w the infant rock in rad. All zero at rest, so the shader terms stay exactly neutral.

export const SPRING = { earL: 0, earR: 1, bellyX: 2, bellyY: 3, bellyZ: 4, cheek: 5, ruff: 6, infantCling: 7 } as const;
export const SPRING_CHANNELS = 8;
/** Root of (1 + u)·e^(−u) = ½. */
export const HALF_LIFE_U = 1.6783469900166608;

/** Per channel, in SPRING order: half-life (s), clamp (rad), gain (1/m) and the body-space drive axis. */
export const SPRING_PARAMS = {
  halfLife: [0.045, 0.045, 0.11, 0.11, 0.11, 0.07, 0.09, 0.08],
  clamp: [0.16, 0.16, 0.12, 0.12, 0.12, 0.10, 0.20, 0.14],
  gain: [1 / 0.03, 1 / 0.03, 1 / 0.15, 1 / 0.15, 1 / 0.15, 1 / 0.05, 1 / 0.08, 1 / 0.25],
  wx: [0.3, -0.3, 1, 0, 0, 0, 0.3, 1],
  wy: [1, 1, 0, 1, 0, 1, 0.6, 0],
  wz: [0.4, 0.4, 0, 0, 1, 0, 0.7, 0.6],
} as const;

/** Longest step (s) the springs accept: a hitch is not physical time. */
export const SPRING_MAX_DT = 0.1;

export interface SpringBank {
  readonly capacity: number;
  /** Angle per animal and channel (rad): `x[animal * SPRING_CHANNELS + channel]`. */
  readonly x: Float32Array;
  /** Angular velocity per animal and channel (rad/s). */
  readonly v: Float32Array;
  /** Natural frequency per channel (rad/s). */
  readonly omega: Float64Array;
  /** Clamp per channel (rad). */
  readonly clamp: Float64Array;
  /** Per channel: −gain · axis, so drive = gx·ax + gy·ay + gz·az (rad/s² from m/s²). */
  readonly gx: Float64Array;
  readonly gy: Float64Array;
  readonly gz: Float64Array;
  /**
   * Step (s) for the next `stepSprings` calls. Write it once per frame. Numbers reach the hot path through typed
   * arrays only: V8 boxes a double passed to a call it does not inline, 160 animals × 60 Hz of garbage.
   */
  readonly step: Float64Array;
  /** Drive and step handed to `advance`. */
  readonly scratch: Float64Array;
}

export function springOmega(halfLife: number): number { return HALF_LIFE_U / halfLife; }

export function createSpringBank(capacity = 160): SpringBank {
  const P = SPRING_PARAMS, n = SPRING_CHANNELS;
  const omega = new Float64Array(n), clamp = new Float64Array(n), gx = new Float64Array(n), gy = new Float64Array(n), gz = new Float64Array(n);
  for (let c = 0; c < n; c++) {
    omega[c] = springOmega(P.halfLife[c]); clamp[c] = P.clamp[c];
    gx[c] = -P.gain[c] * P.wx[c]; gy[c] = -P.gain[c] * P.wy[c]; gz[c] = -P.gain[c] * P.wz[c];
  }
  return {
    capacity, x: new Float32Array(capacity * n), v: new Float32Array(capacity * n), omega, clamp, gx, gy, gz,
    step: new Float64Array(1), scratch: new Float64Array(2),
  };
}

// One channel's exact step under the drive scratch[0] (rad/s²) for scratch[1] seconds, then the clamp.
function advance(bank: SpringBank, i: number, ch: number): void {
  const w = bank.omega[ch], lim = bank.clamp[ch], f = bank.scratch[0], t = bank.scratch[1];
  const g = f / (w * w), x = bank.x[i], v = bank.v[i];
  const j0 = x - g, j1 = v + w * j0, e = Math.exp(-w * t);
  let nx = g + e * (j0 + j1 * t), nv = e * (v - w * j1 * t);
  if (nx > lim) { nx = lim; if (nv > 0) nv = 0; } else if (nx < -lim) { nx = -lim; if (nv < 0) nv = 0; }
  bank.x[i] = nx; bank.v[i] = nv;
}

// A step in seconds, clamped to [0, SPRING_MAX_DT]; NaN gives 0. Math.min, not a ternary: a select between a double
// and an exported constant makes V8 box the double.
function clampStep(dt: number): number { return dt > 0 ? Math.min(dt, SPRING_MAX_DT) : 0; }

/** Steps one channel by dt (s) under a drive f (rad/s², already through the gain). Convenience; not the hot path. */
export function stepSpring(bank: SpringBank, animal: number, ch: number, f: number, dt: number): void {
  bank.scratch[0] = f === f && Math.abs(f) !== Infinity ? f : 0;
  bank.scratch[1] = clampStep(dt);
  advance(bank, animal * SPRING_CHANNELS + ch, ch);
}

/**
 * Steps every channel of an animal by `bank.step[0]` seconds from its body-space acceleration (m/s²) at
 * `acc[o..o+2]`. Non-finite components count as 0.
 */
export function stepSprings(bank: SpringBank, animal: number, acc: Float32Array | Float64Array, o: number): void {
  const a0 = acc[o], a1 = acc[o + 1], a2 = acc[o + 2];
  const ax = a0 === a0 && Math.abs(a0) !== Infinity ? a0 : 0, ay = a1 === a1 && Math.abs(a1) !== Infinity ? a1 : 0, az = a2 === a2 && Math.abs(a2) !== Infinity ? a2 : 0;
  const sc = bank.scratch, base = animal * SPRING_CHANNELS;
  sc[1] = clampStep(bank.step[0]);
  for (let c = 0; c < SPRING_CHANNELS; c++) {
    sc[0] = bank.gx[c] * ax + bank.gy[c] * ay + bank.gz[c] * az;
    advance(bank, base + c, c);
  }
}

export function springValue(bank: SpringBank, animal: number, ch: number): number { return bank.x[animal * SPRING_CHANNELS + ch]; }

/** Cut or slot reuse: the animal's tissue at rest. */
export function resetSprings(bank: SpringBank, animal: number): void {
  const o = animal * SPRING_CHANNELS;
  for (let c = 0; c < SPRING_CHANNELS; c++) { bank.x[o + c] = 0; bank.v[o + c] = 0; }
}
export function resetAllSprings(bank: SpringBank): void { bank.x.fill(0); bank.v.fill(0); }

/**
 * Writes the P8 texel (4 floats at `offset`, e.g. `(slot * ROW_TEXELS + ROW.P8) * 4`): xyz the belly-lagged
 * body-space acceleration (m/s², −ω²x / gain, equal to the input at steady state), w the infant rock (rad).
 */
export function writeP8(bank: SpringBank, animal: number, out: Float32Array, offset: number): void {
  const o = animal * SPRING_CHANNELS;
  for (let k = 0; k < 3; k++) {
    // gx/gy/gz of the belly channel on its own axis is −gain, so −ω²x / gain = ω²x / (−gain).
    const c = SPRING.bellyX + k, w = bank.omega[c], g = k === 0 ? bank.gx[c] : k === 1 ? bank.gy[c] : bank.gz[c];
    out[offset + k] = w * w * bank.x[o + c] / g + 0; // + 0 turns −0 into 0: exactly neutral at rest
  }
  out[offset + 3] = bank.x[o + SPRING.infantCling];
}
