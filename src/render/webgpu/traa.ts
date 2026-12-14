// Temporal resolve, the parts that need no GPU: the jitter sequence, the history reset rule, scalar references of
// what the resolve shader computes (variance clip, RGB9E5 words, blend weights) and the byte counts of its targets.
// The shader and everything that touches the device live in webgpu-post.ts and are checked against these.

export function halton(index: number, base: number): number {
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(base) || base < 2) throw new RangeError('Invalid Halton arguments');
  let value = 0, scale = 1;
  while (index) {
    scale /= base;
    value += (index % base) * scale;
    index = Math.floor(index / base);
  }
  return value;
}

/** Jitter phases before the sequence repeats. */
export const JITTER_PHASES = 16;
/** Sub-pixel offsets in internal pixels, x then y per phase, each inside (-0.5, 0.5): Halton(2, 3). */
export const JITTER = (() => {
  const t = new Float32Array(JITTER_PHASES * 2);
  for (let i = 0; i < JITTER_PHASES; i++) { t[i * 2] = halton(i + 1, 2) - 0.5; t[i * 2 + 1] = halton(i + 1, 3) - 0.5; }
  return t;
})();

export function jitter(frame: number): [number, number] {
  const i = frame % JITTER_PHASES + 1;
  return [halton(i, 2) - 0.5, halton(i, 3) - 0.5];
}

/**
 * Moves the image of a projection by one phase of the sequence: JITTER[phase] internal pixels, x to the right and y
 * down the screen. `elements` is a column-major 4×4 projection (three's Matrix4.elements) for a target of
 * `width` × `height` internal pixels.
 */
export function jitterProjection(elements: number[] | Float32Array, perspective: boolean, phase: number, width: number, height: number): void {
  const x = 2 * JITTER[phase * 2] / width, y = 2 * JITTER[phase * 2 + 1] / height;
  // A perspective projection divides by -z, so the offset rides on the z column; an orthographic one adds it.
  if (perspective) { elements[8] -= x; elements[9] += y; } else { elements[12] += x; elements[13] -= y; }
}

export interface HistoryKey {
  mode: string;
  window: object;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  /** Anything else whose change makes old pixels meaningless: the history format, an asset generation. */
  generation?: number;
}

export function resetHistory(old: HistoryKey | undefined, next: HistoryKey, cut: boolean) {
  return cut || !old || old.mode !== next.mode || old.window !== next.window ||
    old.width !== next.width || old.height !== next.height ||
    old.nativeWidth !== next.nativeWidth || old.nativeHeight !== next.nativeHeight ||
    (old.generation ?? 0) !== (next.generation ?? 0);
}

/** Width of the YCoCg box in standard deviations. */
export const CLIP_GAMMA = 1.25;
// Scalar reference for a channel of the shader's YCoCg box.
export function varianceClip(value: number, samples: number[]) {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
  const span = CLIP_GAMMA * Math.sqrt(variance);
  return Math.max(mean - span, Math.min(mean + span, value));
}

/** Bytes of last frame's view depth: half floats, two pixels of a row to a word, rows padded to an even width. */
export const previousZBytes = (w: number, h: number) => Math.ceil(w / 2) * h * 4;
/**
 * Words per row of the buffer the RGB9E5 resolve writes. A buffer is copied into a texture in rows of a multiple of
 * 256 bytes, so rows are padded to 64 pixels. 2880 is already one.
 */
export const historyStride = (outW: number) => Math.ceil(outW / 64) * 64;
/** Bytes of RGB9E5 history: the texture that is read and the row-padded buffer that is written. */
export const historyBytes = (outW: number, outH: number) => (outW + historyStride(outW)) * outH * 4;

/**
 * Bytes of the temporal core: one scene slot (two rgba16float attachments and depth32float, 20 B per internal pixel),
 * two history images of 4 B per output pixel, and last frame's view depth.
 * 1920×1200 into 2880×1800 is 92,160,000 B; 1440×900 into the same output is 69,984,000 B.
 */
export function targetBytes(w: number, h: number, nativeW: number, nativeH: number) {
  const scene = w * h * 20, history = historyBytes(nativeW, nativeH), previousZ = previousZBytes(w, h);
  return { scene, history, previousZ, total: scene + history + previousZ };
}

/** History weight of an accepted, non-reactive pixel, averaged over the jitter sequence. */
export const HISTORY_WEIGHT = 0.92;
/** Width (in output pixels) of the Gaussian that weighs the frame's sample by its distance from the output pixel. */
export const SAMPLE_SIGMA = 0.5;
/** A predicted depth this far from the stored one is another surface: max(0.035 m, 1.2% of the depth). */
export const Z_REJECT = [0.035, 0.012] as const;
/** Motion of the nearest neighbour and of the pixel itself may differ by this many internal pixels. */
export const FLOW_REJECT_PX = 4;
/** View depth stored for sky pixels: the largest finite fp16. */
export const SKY_Z = 65504;
/**
 * Written in place of a reactivity (the motion attachment's w) by a surface cut with a moving dither: a fade, a coat's
 * halo. The depth under such a pixel changes with the pattern from frame to frame, so the resolve keeps the history
 * of that pixel and of its neighbours without asking depth or flow, and the pattern averages into a blend.
 */
export const PARTIAL_COVER = -1;

const erf = (x: number) => {
  // Abramowitz and Stegun 7.1.26, absolute error under 1.5e-7.
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x < 0 ? -y : y;
};

/**
 * Weight of the frame's own sample at an output pixel, as a multiple of a Gaussian of the distance between the two
 * (in output pixels). `scale` is output pixels per internal pixel on an axis. The factor returned makes the weight
 * average 1 - HISTORY_WEIGHT over all sub-pixel positions, so upscaling keeps the same convergence rate as 1:1 while
 * pixels close to this frame's sample take more of it and stay sharp.
 */
export function sampleGain(scaleX: number, scaleY: number): number {
  const mean = (scale: number) => {
    const half = scale / 2, s = SAMPLE_SIGMA * Math.SQRT2;
    return Math.sqrt(Math.PI) * s * erf(half / s) / scale;   // mean of exp(-d² / 2σ²) for d uniform in ±half
  };
  return (1 - HISTORY_WEIGHT) / (mean(scaleX) * mean(scaleY));
}

/** Scalar reference of the shader's blend: history weight for a sample `d` output pixels away, with reactivity. */
export function historyWeight(dx: number, dy: number, gain: number, reactive: number): number {
  const current = Math.min(1, gain * Math.exp(-(dx * dx + dy * dy) / (2 * SAMPLE_SIGMA * SAMPLE_SIGMA)));
  return (1 - current) * (1 - reactive);
}

// RGB9E5: three 9-bit mantissas sharing one 5-bit exponent (the shared-exponent format of OpenGL and WebGPU), kept in
// a u32 so a compute pass can write it. Red in bits 0-8, green 9-17, blue 18-26, exponent 27-31.
// value = mantissa * 2^(exponent - 24).
export const RGB9E5_MAX = 65408;   // 511 / 512 * 2^16

/** Packs scene-linear RGB with the smallest exponent that holds the largest channel. Negatives and NaN become 0. */
export function packRGB9E5(r: number, g: number, b: number): number {
  const clampC = (x: number) => (x > 0 ? Math.min(x, RGB9E5_MAX) : 0);
  r = clampC(r); g = clampC(g); b = clampC(b);
  const max = Math.max(r, g, b);
  let e = max > 0 ? Math.floor(Math.log2(max)) : -16;
  // log2 can land on the wrong side of a power of two; settle it exactly.
  while (max > 0 && 2 ** e > max) e--;
  while (max > 0 && 2 ** (e + 1) <= max) e++;
  let exponent = Math.max(-16, e) + 16;                 // biased by 15, plus one
  let scale = 2 ** (exponent - 24);
  if (Math.floor(max / scale + 0.5) === 512) { exponent++; scale *= 2; }
  const q = (x: number) => Math.floor(x / scale + 0.5);
  return (q(r) | (q(g) << 9) | (q(b) << 18) | (exponent << 27)) >>> 0;
}

export function unpackRGB9E5(word: number, out: Float32Array | number[] = [0, 0, 0]): Float32Array | number[] {
  const scale = 2 ** ((word >>> 27) - 24);
  out[0] = (word & 511) * scale; out[1] = ((word >>> 9) & 511) * scale; out[2] = ((word >>> 18) & 511) * scale;
  return out;
}

/**
 * One step of that storage for a pixel whose brightest channel is `peak`: all three channels of the pixel are kept
 * in multiples of it. A 256th to a 512th of the peak, and 2^-24 where the exponent runs out. (A peak within half a
 * step of the top of its octave is stored with the next octave's step, twice this.)
 */
export function rgb9e5Step(peak: number): number {
  if (!(peak > 0)) return 2 ** -24;
  let e = Math.floor(Math.log2(peak));
  while (2 ** e > peak) e--;
  while (2 ** (e + 1) <= peak) e++;
  return 2 ** (Math.max(-16, e) - 8);
}
