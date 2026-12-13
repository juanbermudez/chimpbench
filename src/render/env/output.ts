// Output resolution, FSR 1 constants and frame pacing (docs/graphics-camera-plan.md Stage G4). Pure: no three.js.

/** Internal render scale per quality (device pixels per CSS pixel) before upscaling to the display. */
export const INTERNAL_RATIO = { high: 1.0, medium: 0.9, low: 0.8 } as const;
/** The auto-quality step inside 'high' before it drops to 'medium'. */
export const HIGH_STEP_RATIO = 0.90;
/** Smooth keeps one internal pixel per CSS pixel and presents every display frame. */
export const SMOOTH_RATIO = 1.00;
export const MAX_NATIVE_RATIO = 2;

// Count rendered intervals (not raw rAF callbacks). Each interval belongs to the window in which it ends.
function missWindow() {
  return { ends: new Float64Array(4096), missed: new Uint8Array(4096), head: 0, count: 0, misses: 0 };
}

export function createMissTracker() {
  return { recent: missWindow(), recovery: missWindow(), elapsed: 0, steppedAt: 0, missShare: 0, highStep: false };
}

function addInterval(w: ReturnType<typeof missWindow>, now: number, span: number, missed: number) {
  const capacity = w.ends.length;
  while (w.count && (w.count === capacity || w.ends[w.head] <= now - span + 1e-6)) {
    w.misses -= w.missed[w.head];
    w.head = (w.head + 1) % capacity;
    w.count--;
  }
  const index = (w.head + w.count) % capacity;
  w.ends[index] = now;
  w.missed[index] = missed;
  w.misses += missed;
  return w.misses / ++w.count;
}

/** True recommends HIGH_STEP_RATIO. Recovery needs a full six seconds at the reduced scale. */
export function recordFrameInterval(s: ReturnType<typeof createMissTracker>, dtMs: number, budgetMs = 17.5): boolean {
  if (!(dtMs > 0 && Number.isFinite(dtMs))) return s.highStep;
  const now = s.elapsed += dtMs;
  const missed = dtMs > budgetMs ? 1 : 0;
  s.missShare = addInterval(s.recent, now, 2000, missed);
  if (!s.highStep) {
    if (now >= 2000 - 1e-6 && s.missShare > 0.05) {
      s.highStep = true;
      s.steppedAt = now;
      s.recovery.count = s.recovery.misses = 0;
    }
  } else {
    const share = addInterval(s.recovery, now, 6000, missed);
    if (now - s.steppedAt >= 6000 - 1e-6 && share <= 0.02 && s.missShare <= 0.05) s.highStep = false;
  }
  return s.highStep;
}

export interface OutputSizes { native: number; internal: number; fsr: boolean; nativeW: number; nativeH: number; internalW: number; internalH: number }

/**
 * Canvas backing at the native ratio (≤ 2), scene and post at the internal ratio; FSR only when the internal image is
 * meaningfully smaller than the display (else the internal ratio drives the canvas directly, as before).
 */
export function outputSizes(cssW: number, cssH: number, dpr: number, internalRatio: number, fsrAllowed = true): OutputSizes {
  const native = Math.min(Math.max(dpr || 1, 0.5), MAX_NATIVE_RATIO);
  const internal = Math.min(native, internalRatio);
  const fsr = fsrAllowed && native > internal * 1.04;
  const canvas = fsr ? native : internal;
  return { native, internal, fsr, nativeW: Math.round(cssW * canvas), nativeH: Math.round(cssH * canvas), internalW: Math.round(cssW * internal), internalH: Math.round(cssH * internal) };
}

/** FsrEasuCon: output pixel index → input position (scale, then a half-pixel shift). */
export function easuConstants(inW: number, inH: number, outW: number, outH: number): [number, number, number, number] {
  return [inW / outW, inH / outH, 0.5 * inW / outW - 0.5, 0.5 * inH / outH - 0.5];
}

// Frame pacing (plan §4.3, [R6]): a GPU-bound 12–15 ms frame on a 120 Hz display lands on an uneven 8.3 / 16.7 ms
// cadence; rendering the 3D view every other display frame gives an even 60 Hz. The display interval is the 10th
// percentile of recent rAF intervals (dropped frames do not stretch it).
export interface PaceState { ring: Float64Array; sorted: Float64Array; n: number; displayMs: number; capped: boolean; lastRender: number; smoothUncapped?: boolean }
export const CAP_ON_MS = 1000 / 105, CAP_OFF_MS = 1000 / 90, TARGET_MS = 1000 / 60;

export function createPace(smoothUncapped = false): PaceState { return { smoothUncapped, ring: new Float64Array(64), sorted: new Float64Array(64), n: 0, displayMs: TARGET_MS, capped: false, lastRender: -1e9 }; }

/** Records one rAF interval (ms). Every 16 samples: the display interval and the cap state (with hysteresis). */
export function observeInterval(s: PaceState, ms: number): void {
  if (!(ms > 0 && ms < 250)) return;
  s.ring[s.n++ % s.ring.length] = ms;
  if (s.n % 16 !== 0) return;
  const count = Math.min(s.n, s.ring.length);
  // In place once the ring is full (no allocation); a short view during the first 64 frames.
  const sorted = count === s.ring.length ? s.sorted : s.sorted.subarray(0, count);
  sorted.set(count === s.ring.length ? s.ring : s.ring.subarray(0, count));
  sorted.sort();
  s.displayMs = sorted[Math.floor(count * 0.1)];
  if (!s.capped && s.displayMs < CAP_ON_MS) s.capped = true;
  else if (s.capped && s.displayMs > CAP_OFF_MS) s.capped = false;
}

/** Keep observing display cadence while Smooth bypasses the user cap, ready for a switch back. */
export function shouldRender(s: PaceState, now: number, capOn: boolean, smooth = s.smoothUncapped): boolean {
  if (smooth || !capOn || !s.capped || now - s.lastRender >= TARGET_MS - s.displayMs * 0.5) { s.lastRender = now; return true; }
  return false;
}

export const ORTHO_FAR_ENTER = 60, ORTHO_FAR_EXIT = 55;

/** Remember the zoom band separately from daylight and lightning overrides. */
export function farStrategyView(wasFar: boolean, perspective: boolean, height?: number) {
  return !perspective && height !== undefined && Number.isFinite(height)
    && height >= (wasFar ? ORTHO_FAR_EXIT : ORTHO_FAR_ENTER);
}

/** Bloom off in the far strategy view by day. Dusk, night and a lightning flash keep it, without touching the latch. */
export function farBloomSuppressed(far: boolean, daylight: number, flash: number): boolean {
  return far && daylight > 0.25 && flash < 0.01;
}

/** Opt in only with measured headroom. Never override Smooth or the High recovery step. */
export function closeViewRatio(base: number, closeHigh: boolean, headroom = false): number {
  return closeHigh && headroom && base === INTERNAL_RATIO.high ? 1.05 : base;
}

/** Completed fence intervals only. Zero samples is different from a zero-duration sample. */
export function gpuQueueStats(samples: readonly number[]) {
  const n = samples.length;
  const sorted = samples.slice().sort((a, b) => a - b);
  return { n, mean: n ? samples.reduce((sum, ms) => sum + ms, 0) / n : null,
    p95: n ? sorted[Math.round((n - 1) * 0.95)] : null };
}
