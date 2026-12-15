// C1 playback of the sim path (visual plan §A1). playback.ts keeps the last few sim samples per animal and a
// render time that trails the sim by a constant delay; this module evaluates that history as a monotone cubic
// (PCHIP, per axis) instead of straight segments. The curve passes through every sample, so positions stay
// authoritative, and its velocity is continuous across samples, so heading and gait speed no longer kink at
// every tick. Monotone tangents never overshoot: a forager that steps for four ticks and stops eases in and out
// of the stop instead of sliding past it and back. Pure; no three.js.
import { HIST, JUMP2, type Track } from './playback';

/** Fritsch–Butland tangent at a sample between slopes dA (over hA) and dB (over hB): 0 at extrema, never overshoots. */
export function pchipTangent(dA: number, dB: number, hA: number, hB: number): number {
  if (dA * dB <= 0) return 0;
  const w1 = 2 * hB + hA, w2 = hB + 2 * hA;
  return (w1 + w2) / (w1 / dA + w2 / dB);
}

const HIST_N = HIST;
const P = new Float64Array(16); // four samples (t, x, y, z), oldest first
const SAMPLE_ARGS = new Float64Array(2);

/**
 * Allocation-free sampleSmooth reading `t = args[0]` (hours) and `jump2 = args[1]` (m²) from a Float64Array so
 * no float crosses the call boundary (gate GP-1).
 */
export function sampleSmoothAt(tr: Track, args: Float64Array): void {
  const h = tr.hist, head = tr.head, n = tr.n, t = args[0], jump2 = args[1];
  tr.jumped = false; tr.vx = tr.vy = tr.vz = 0;
  const newest = head * 4;
  if (n <= 1 || t >= h[newest]) { tr.x = h[newest + 1]; tr.y = h[newest + 2]; tr.z = h[newest + 3]; return; }
  // Segment k+1 (older) .. k (newer) containing t.
  let k = 0;
  while (k < n - 1 && h[((head - k - 1 + HIST_N) % HIST_N) * 4] > t) k++;
  if (k >= n - 1) { const o = ((head - (n - 1) + HIST_N) % HIST_N) * 4; tr.x = h[o + 1]; tr.y = h[o + 2]; tr.z = h[o + 3]; return; }
  // Gather p0 (may be missing), p1, p2, p3 (may be missing) oldest first into P[0..15].
  const has0 = k + 2 < n, has3 = k >= 1;
  const o1 = ((head - k - 1 + HIST_N) % HIST_N) * 4, o2 = ((head - k + HIST_N) % HIST_N) * 4;
  for (let c = 0; c < 4; c++) { P[4 + c] = h[o1 + c]; P[8 + c] = h[o2 + c]; }
  if (has0) { const o0 = ((head - k - 2 + HIST_N) % HIST_N) * 4; for (let c = 0; c < 4; c++) P[c] = h[o0 + c]; }
  if (has3) { const o3 = ((head - k + 1 + HIST_N) % HIST_N) * 4; for (let c = 0; c < 4; c++) P[12 + c] = h[o3 + c]; }
  const j1x = P[9] - P[5], j1z = P[11] - P[7];
  if (j1x * j1x + j1z * j1z > jump2) { tr.x = P[9]; tr.y = P[10]; tr.z = P[11]; tr.jumped = true; return; }
  const j0x = P[5] - P[1], j0z = P[7] - P[3];
  const j2x = P[13] - P[9], j2z = P[15] - P[11];
  const use0 = has0 && !(j0x * j0x + j0z * j0z > jump2), use3 = has3 && !(j2x * j2x + j2z * j2z > jump2);
  const t1 = P[4], t2 = P[8], h1 = t2 - t1;
  if (!(h1 > 0)) { tr.x = P[9]; tr.y = P[10]; tr.z = P[11]; return; }
  const h0 = use0 ? t1 - P[0] : 0, h2 = use3 ? P[12] - t2 : 0;
  const rawS = (t - t1) / h1;
  const s = rawS < 0 ? 0 : rawS > 1 ? 1 : rawS;
  const s2 = s * s, s3 = s2 * s;
  const a00 = 2 * s3 - 3 * s2 + 1, a10 = s3 - 2 * s2 + s, a01 = -2 * s3 + 3 * s2, a11 = s3 - s2;
  const b00 = 6 * s2 - 6 * s, b10 = 3 * s2 - 4 * s + 1, b01 = -6 * s2 + 6 * s, b11 = 3 * s2 - 2 * s;
  for (let c = 1; c <= 3; c++) {
    const p1 = P[4 + c], p2 = P[8 + c];
    const d1 = (p2 - p1) / h1;
    // A missing neighbour (history edge or a relocation) makes that end linear, never extrapolated.
    let m1 = d1;
    if (use0 && h0 > 0) {
      const d0 = (p1 - P[c]) / h0;
      if (d0 * d1 <= 0) m1 = 0;
      else { const w1 = 2 * h1 + h0, w2 = h1 + 2 * h0; m1 = (w1 + w2) / (w1 / d0 + w2 / d1); }
    }
    let m2 = d1;
    if (use3 && h2 > 0) {
      const d2 = (P[12 + c] - p2) / h2;
      if (d1 * d2 <= 0) m2 = 0;
      else { const w1 = 2 * h2 + h1, w2 = h2 + 2 * h1; m2 = (w1 + w2) / (w1 / d1 + w2 / d2); }
    }
    const pos = a00 * p1 + a10 * h1 * m1 + a01 * p2 + a11 * h1 * m2;
    const vel = (b00 * p1 + b10 * h1 * m1 + b01 * p2 + b11 * h1 * m2) / h1;
    if (c === 1) { tr.x = pos; tr.vx = vel; } else if (c === 2) { tr.y = pos; tr.vy = vel; } else { tr.z = pos; tr.vz = vel; }
  }
}

/**
 * Sets tr.x/y/z and tr.vx/vy/vz (metres per ecological hour) to the smooth sim path at time t (hours).
 * Clamped to the history at both ends (velocity 0 there); a relocation (a step over jump2, squared metres: the
 * world's relocationJump2, default 6 m) cuts, as sampleAt.
 */
export function sampleSmooth(tr: Track, t: number, jump2 = JUMP2): void {
  SAMPLE_ARGS[0] = t; SAMPLE_ARGS[1] = jump2;
  sampleSmoothAt(tr, SAMPLE_ARGS);
}
