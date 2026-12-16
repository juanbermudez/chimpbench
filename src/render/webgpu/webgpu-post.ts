// The WebGPU frame after the scene is drawn: temporal upscale, exposure metering, bloom and the one pass that puts
// the picture on the canvas. Also the two material helpers every scene material uses to write the motion attachment.
//
// The scene is drawn once, at the internal size, into a single slot: linear colour, a motion attachment and depth.
// Everything below reads those three textures and runs on the device directly, outside three's node system, so no
// intermediate target is created that the memory table does not list:
//
//   meter      64-bin histogram of log luminance, reduced on the GPU to the frame's log-average and a gain that is 1
//              while that average is inside a comfort band and eases back to the band's edge outside it. The gain
//              stays on the GPU: nothing is read back.
//   resolve    internal -> output size. Reprojects last frame's picture by the motion attachment, rejects it where the
//              depth it predicted is not the depth that was there, clips it to the neighbourhood's colour box and
//              blends this frame's jittered sample in. History is 8 B per output pixel in all.
//   previous-Z this frame's view depth, kept as half floats for the next frame's rejection test.
//   bloom      five levels from a quarter of the internal size (the full-quality tier only).
//   present    sharpen, add bloom, expose, tone map, encode, grade, vignette and grain, straight into the swapchain.
//
// History comes in three kinds. 'rgb9e5' is the baseline: a compute pass writes shared-exponent words into one of two
// storage buffers, one invocation per internal pixel (the neighbourhood is worked out once for the two to four output
// pixels it covers), and reads last frame's words from the other. The words stay where they are written: no texture
// format holds them that a compute pass may write or a render pass may draw to, and copying 20 MB of them into one the
// hardware filters cost 0.4 to 0.5 ms a frame at 2880×1800 on an Apple M3 Pro, a quarter of the chain. So the resolve
// filters last frame's words itself, and bloom and present read this frame's. 'rg11b10' resolves in a raster pass
// into one of two float render targets of the same 4 B per pixel; it needs the rg11b10ufloat-renderable feature and
// has three fewer mantissa bits. 'fp16' is the reference the other two are judged against (runHistoryFixture) and is
// never used for a frame the user sees.
import * as T from 'three/webgpu';
import { Fn, abs, float, mrt, output, positionWorld, select, sign, uniform, vec2, vec3, vec4 } from 'three/tsl';
import type { FrameTimer } from './frame-timer';
import { chainPixels, type GpuLedger, type LedgerOwner } from './ledger';
import { CLIP_GAMMA, FLOW_REJECT_PX, JITTER, JITTER_PHASES, RGB9E5_MAX, SAMPLE_SIGMA, SKY_Z, Z_REJECT, previousZBytes, sampleGain } from './traa';

// ---------------------------------------------------------------------------------------------------------------
// Material side: what a scene material writes next to its colour.

/**
 * How much of a surface's history to distrust (the motion attachment's w). Opaque, well-tracked surfaces write 0.
 * A surface cut by the moving dither writes traa.ts PARTIAL_COVER instead.
 */
export const REACTIVE = {
  opaque: 0, cutoutInterior: 0.12, windTip: 0.35, water: 0.35, alphaEdge: 0.55, foam: 0.80, lodChange: 1, skyFlash: 1,
  furCardInterior: 0.12, furCardEdge: 0.55, eyeHighlight: 0.35, tearLine: 0.35,
} as const;

// View-projection of this frame and the last, without jitter, and negated row 2 of last frame's view matrix
// (world -> positive previous view Z in one dot product instead of a full mat4x4f multiply per fragment).
const currVP = uniform(new T.Matrix4()), prevVP = uniform(new T.Matrix4()), prevViewZ = uniform(new T.Vector4(0, 0, -1, 0));
const lastView = new T.Matrix4();
/** A counter that advances once a drawn frame (0 to 63): dithered fades move through their thresholds with it. */
export const frameSeed = uniform(0);

/** Once per frame before drawing: `camera` carries the unjittered projection. A reset makes last frame equal this one. */
export function setMotionCamera(camera: T.Camera, reset: boolean): void {
  prevVP.value.copy(currVP.value);
  const src = reset ? camera.matrixWorldInverse : lastView;
  const e = src.elements;
  prevViewZ.value.set(-e[2], -e[6], -e[10], -e[14]);
  currVP.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  lastView.copy(camera.matrixWorldInverse);
  if (reset) prevVP.value.copy(currVP.value);
  frameSeed.value = (frameSeed.value + 1) % 64;
}
/** The unjittered view-projection pair of the frame being drawn (the environment's EnvFrame carries the same two). */
export const motionMatrices = { current: currVP.value, previous: prevVP.value } as const;

/**
 * The motion attachment of the forward pass: (currUV - prevUV, the view depth this surface had last frame in metres,
 * reactivity). UV has its origin at the upper left. A surface that moves on its own passes where it was last frame;
 * a static one leaves everything out.
 */
export function sceneOutputs(o: { previousWorldPosition?: T.Node<'vec3'>; reactive?: T.Node<'float'> | number } = {}): T.Node<'vec4'> {
  const now = vec4(positionWorld, 1), old = vec4(o.previousWorldPosition ?? positionWorld, 1);
  const a = currVP.mul(now), b = prevVP.mul(old);
  const delta = a.xy.div(a.w).sub(b.xy.div(b.w.max(1e-4))).mul(vec2(0.5, -0.5));
  return vec4(delta, prevViewZ.dot(old), o.reactive ?? REACTIVE.opaque);
}

// Octahedral unit vectors in [0, 1]², pole +z: the packing of the prepass normal and of LightBridge.occlusion().xy.
export const octEncode01 = Fn(([n]: [T.Node<'vec3'>]) => {
  const p = n.xy.div(abs(n.x).add(abs(n.y)).add(abs(n.z)));
  const folded = float(1).sub(abs(p.yx)).mul(sign(p));
  return select(n.z.greaterThanEqual(0), p, folded).mul(0.5).add(0.5);
});
export const octDecode01 = Fn(([e]: [T.Node<'vec2'>]) => {
  const f = e.mul(2).sub(1);
  const z = float(1).sub(abs(f.x)).sub(abs(f.y));
  const t = z.negate().max(0);
  return vec3(f.x.sub(sign(f.x).mul(t)), f.y.sub(sign(f.y).mul(t)), z).normalize();
});

/** The same attachment during a depth prepass: octahedral world normal, roughness. */
export function prepassOutputs(o: { normalWorld: T.Node<'vec3'>; roughness: T.Node<'float'> | number }): T.Node<'vec4'> {
  return vec4(octEncode01(o.normalWorld), o.roughness, 0);
}

/**
 * The renderer-wide outputs of the forward pass. A material replaces `motionDepth` through its own mrtNode. The
 * attachment blends the way the material does (three would overwrite it otherwise): an opaque surface writes its
 * motion, and a transparent one that writes vec4(0) leaves the motion, depth and reactivity of what is behind it.
 */
export function createSceneMRT() {
  return mrt({ output, motionDepth: sceneOutputs() }).setBlendMode('motionDepth', new T.BlendMode(T.MaterialBlending));
}

// ---------------------------------------------------------------------------------------------------------------
// Device side.

export type HistoryKind = 'rgb9e5' | 'rg11b10' | 'fp16';
export const HISTORY_FORMAT = { rgb9e5: 'rgb9e5ufloat', rg11b10: 'rg11b10ufloat', fp16: 'rgba16float' } as const;
/** Bytes per output pixel of one history image. Each kind keeps two: the one read and the one written. */
export const HISTORY_BYTES = { rgb9e5: 4, rg11b10: 4, fp16: 8 } as const;
export const BLOOM_LEVELS = 5;
/**
 * Histogram range in EV (log2 of scene-linear luminance) and its bin count; the luminance added before the log, so
 * black has one; every how many pixels a sample is taken; seconds to ease toward a higher and a lower gain.
 */
export const METER = { bins: 64, minEV: -14, maxEV: 8, floor: 1e-4, stride: 4, brighter: 0.4, darker: 1.2, holdFrames: 4 } as const;
/**
 * The log-average scene-linear luminance of a frame, sky and all, that is shown as the environment exposed it: by day
 * and at night. These are the WebGL2 renderer's numbers (AdaptPass in ../env/post.ts), calibrated on its reference
 * views: close views by day 0.014 to 0.023, the strategy view by day 0.05 to 0.07, night 0.008 to 0.010, a canopy at
 * dusk 0.006. The floor drops at night so night stays night. Measured the same way on the same scene, both renderers
 * then apply the same gain, which in daylight is 1.
 */
export const EXPOSURE_BAND = { day: [0.012, 0.55], night: [0.005, 0.55] } as const;
/** Limits of the gain outside the band: a blown frame comes down one stop at most, a dark one up a stop and a half. */
export const EXPOSURE_RANGE = [0.5, 2.83] as const;
/** The gain the meter works toward for a frame's log-average luminance. The shader's rule, for tests and probes. */
export function bandGain(lum: number, lo: number, hi: number): number {
  const gain = lum < lo ? lo / lum : lum > hi ? hi / lum : 1;
  return Math.min(EXPOSURE_RANGE[1], Math.max(EXPOSURE_RANGE[0], gain));
}
/**
 * What the scene is multiplied by before the tone curve, the way the WebGL2 renderer does it: the exposure the sky is
 * authored at, opened up by a lightning flash (0..1), and under the Neutral curve trimmed at night in perspective
 * views (`neutralNight`: the night level there, 0 anywhere else).
 */
export function developedExposure(authored: number, flash: number, neutralNight: number): number {
  return authored * (1 + flash * 0.6) * (1 - 0.15 * neutralNight);
}
export const METER_BYTES = METER.bins * 4 + 16;
const UNIFORM_FLOATS = 56, UNIFORM_BYTES = UNIFORM_FLOATS * 4;
// GPUBufferUsage, GPUTextureUsage: the globals do not exist outside a browser, and this module is imported there too.
const BUF = { COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80, MAP_READ: 0x1 }, TEX = { COPY_SRC: 0x1, COPY_DST: 0x2, BINDING: 0x4, TARGET: 0x10 };

/** adapt: ease toward the metered target. fixed: gain exactly 1. snap: take the target at once. cut: hold for a few frames, then adapt. */
export const EXPOSURE_MODE = { adapt: 0, fixed: 1, snap: 2, cut: 3 } as const;
export type ExposureMode = (typeof EXPOSURE_MODE)[keyof typeof EXPOSURE_MODE];

/** What the scene sets each frame. One object per post chain, reused. */
export interface PostParams {
  /** Clip -> view of the jittered projection the scene was drawn with. */
  readonly invProjection: T.Matrix4;
  /** Jitter phase of this frame (the scene offsets its projection by JITTER[phase]). */
  phase: number;
  /** No usable history: the first frame, a cut, a new size, another window. */
  reset: boolean;
  dt: number; time: number;
  /**
   * What the picture is multiplied by before the tone curve, once, in the pass that presents it: the environment's
   * exposure (developedExposure of its sky's). The metered gain multiplies it and is exactly 1 in the fixed mode.
   */
  exposureBase: number;
  /** The log-average luminance the metered gain leaves alone: EXPOSURE_BAND for the hour. */
  bandLo: number; bandHi: number;
  exposureMode: ExposureMode;
  /** Bloom added to the picture, vignette depth, grain amplitude (display units). */
  bloom: number; vignette: number; grain: number;
  tonemap: 'agx' | 'neutral';
  /** Sharpening strength, 0..1. */
  sharpen: number;
  /** Steps of the history's storage a pixel must stand out from its ring by before sharpening adds to it. 0: none. */
  sharpenFloor: number;
  /** Display-space grade: c * gain + lift * (1 - c), then pow(1 / gamma), saturation, shadow and highlight tints. */
  readonly lift: T.Vector3; readonly gamma: T.Vector3; readonly gain: T.Vector3; saturation: number;
  readonly shadowTint: T.Vector3; readonly highTint: T.Vector3;
  /** What a lightning flash adds after the grade, in units of (0.04, 0.045, 0.06) display: the WebGL2 grade's uFlash. */
  flash: number;
}
/** The scene's three attachments, as the device knows them. */
export interface PostInputs { color: GPUTexture; motion: GPUTexture; depth: GPUTexture }
export interface Post {
  readonly kind: HistoryKind;
  readonly params: PostParams;
  /**
   * Call before drawing a frame at these sizes. 'ok': targets exist at this size. 'wait': the old ones are still
   * counted (a frame that used them has not finished), skip this frame. 'refused': they do not fit under the cap.
   */
  resize(inW: number, inH: number, outW: number, outH: number, bloom: boolean): 'ok' | 'wait' | 'refused';
  /** Gives the sized targets back, for a tier change that does not fit beside them. resize() makes them again. */
  vacate(): void;
  /** Encodes and submits every pass of the chain. `target` is the swapchain view (or the fixture's). */
  render(inputs: PostInputs, target: GPUTextureView, serial: number): void;
  /** Switches the history storage. False when the device cannot do it; the next frame resets history. */
  setKind(kind: HistoryKind): Promise<boolean>;
  /** History image the last frame wrote (every kind swaps two), and how many passes it encoded. */
  readonly bank: number; readonly passes: number;
  readonly size: Readonly<{ inW: number; inH: number; outW: number; outH: number; bloom: boolean }>;
  /**
   * Debug: the exposure record (gain, target, frames of hold left, metered EV: log2 of the frame's log-average
   * luminance, kept up to date in every mode). Reads back; not for a frame loop.
   */
  readMeter(): Promise<Float32Array>;
  dispose(): void;
}

const f = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x));

const FRAME_WGSL = /* wgsl */`
struct Frame {
  invProj: mat4x4f, inSize: vec2f, outSize: vec2f, jitter: vec4f, flags: vec4f, expo: vec4f, look: vec4f,
  lift: vec4f, gamma: vec4f, gain: vec4f, shadowTint: vec4f, highTint: vec4f,
}
@group(0) @binding(0) var<uniform> frame: Frame;
fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
`;
// Three numbers in [0, 1) per pixel, different every frame (shadowTint.w carries the frame's seed). Interleaved
// gradient noise: neighbours along a row or a column get thresholds far apart, so a dithered gradient cannot round
// the same way for several pixels in a row, and one pixel sees a new threshold every frame. Channels are a third
// of a cycle apart. A pixel's threshold moves on by about 0.6 a frame, so its rounding errors alternate and the
// history weight averages them away: thresholds drawn afresh each frame (hashed, or a void-and-cluster mask at a
// random offset) left three to ten times as many near-plateaus on the history fixture.
const NOISE_WGSL = /* wgsl */`
fn noise3(q: vec2u) -> vec3f {
  let at = vec2f(q) + 5.588238 * (frame.shadowTint.w % 64.0);
  let n = fract(52.9829189 * fract(dot(at, vec2f(0.06711056, 0.00583715))));
  return fract(vec3f(n, n + 0.3333333, n + 0.6666667));
}
`;
// Positive view depth in metres from the reversed depth buffer. The sky (nothing drawn) is the largest half float.
// Both jittered perspective and orthographic inverse projections have invProj[0].zw == 0 and invProj[1].zw == 0,
// so viewZ depends only on device depth d via two FMAs and one division.
const VIEWZ_WGSL = /* wgsl */`
fn viewZ(d: f32) -> f32 {
  if (d <= 0.0) { return ${f(SKY_Z)}; }
  return clamp(-(frame.invProj[2].z * d + frame.invProj[3].z) / (frame.invProj[2].w * d + frame.invProj[3].w), 0.0, 65000.0);
}
`;
// A stored word back as a colour: three nine-bit mantissas times 2^(e - 24), whose float is built from its bits (the
// exponent field of 2^(e - 24) is e + 103).
const UNPACK_WGSL = /* wgsl */`
fn unpackRGB9E5(w: u32) -> vec3f {
  return vec3f(vec3u(w, w >> 9u, w >> 18u) & vec3u(511u)) * bitcast<f32>(((w >> 27u) + 103u) << 23u);
}
`;
const RGB9E5_WGSL = /* wgsl */`
// Bit-exact IEEE-754 RGB9E5 packer (zero frexp/ldexp/division across 5.18M pixels).
fn packRGB9E5(c: vec3f, offset: vec3f) -> u32 {
  let v = clamp(c, vec3f(0.0), vec3f(${f(RGB9E5_MAX)}));
  let m = max(v.r, max(v.g, v.b));
  let expBits = i32((bitcast<u32>(m) >> 23u) & 0xffu) - 127;
  var e = clamp(select(expBits, -16, m <= 0.0), -16, 15) + 16;
  var invS = bitcast<f32>((151u - u32(e)) << 23u);
  if (floor(m * invS + 0.5) >= 512.0) { e += 1; invS *= 0.5; }
  let q = min(vec3u(floor(v * invS + offset)), vec3u(511u));
  return q.r | (q.g << 9u) | (q.b << 18u) | (u32(e) << 27u);
}
`;
/** Internal pixels a workgroup of the compute resolve takes, and the scene tile it shares: those and one texel more each way. */
const GROUP = [16, 8] as const, TILE = [GROUP[0] + 2, GROUP[1] + 2] as const;
const TRIANGLE_WGSL = /* wgsl */`
@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i32(i & 1u) * 4 - 1), f32(i32(i >> 1u) * 4 - 1), 0.0, 1.0);
}
`;

// This frame's picture for a pass after the resolve, the image's edge repeated beyond it: the words the compute
// resolve wrote, or the target a raster kind drew. `at` is the binding it uses.
function historyRead(at: number, name: string, words: boolean): string {
  return words ? /* wgsl */`
@group(0) @binding(${at}) var<storage, read> ${name}: array<u32>;
${UNPACK_WGSL}
fn ${name}Load(q: vec2i) -> vec3f {
  let c = vec2u(clamp(q, vec2i(0), vec2i(frame.outSize) - 1));
  return unpackRGB9E5(${name}[c.y * u32(frame.outSize.x) + c.x]);
}` : /* wgsl */`
@group(0) @binding(${at}) var ${name}: texture_2d<f32>;
fn ${name}Load(q: vec2i) -> vec3f { return textureLoad(${name}, clamp(q, vec2i(0), vec2i(frame.outSize) - 1), 0).rgb; }`;
}

// The compute resolve reads last frame's picture as words. Every output pixel of an internal pixel was in the same
// place last frame, shifted by that pixel's motion, so they share the Catmull-Rom weights and, two by two, 21 of the
// 48 words their twelve-tap crosses cover: stream one row of the 5×5 patch at a time into the four output sums so
// peak live registers stay tiny while keeping the exact 21 word reads and identical Catmull-Rom math.
const PATCH_WGSL = /* wgsl */`
  var s00: vec3f;
  var s10: vec3f;
  var s01: vec3f;
  var s11: vec3f;
  {
    let p1 = word(o + vec2i(0, -1)); let p2 = word(o + vec2i(1, -1)); let p3 = word(o + vec2i(2, -1));
    s00 = k.y.x * (k.x.y * p1 + k.x.z * p2);
    s10 = k.y.x * (k.x.y * p2 + k.x.z * p3);
  }
  {
    let p0 = word(o + vec2i(-1, 0)); let p1 = word(o + vec2i(0, 0)); let p2 = word(o + vec2i(1, 0));
    let p3 = word(o + vec2i(2, 0)); let p4 = word(o + vec2i(3, 0));
    let m0 = k.x.y * p1 + k.x.z * p2;
    let m1 = k.x.y * p2 + k.x.z * p3;
    s00 += k.y.y * (m0 + k.x.x * p0 + k.x.w * p3);
    s10 += k.y.y * (m1 + k.x.x * p1 + k.x.w * p4);
    s01 = k.y.x * m0;
    s11 = k.y.x * m1;
  }
  {
    let p0 = word(o + vec2i(-1, 1)); let p1 = word(o + vec2i(0, 1)); let p2 = word(o + vec2i(1, 1));
    let p3 = word(o + vec2i(2, 1)); let p4 = word(o + vec2i(3, 1));
    let f0 = k.x.x * p0 + k.x.y * p1 + k.x.z * p2 + k.x.w * p3;
    let f1 = k.x.x * p1 + k.x.y * p2 + k.x.z * p3 + k.x.w * p4;
    s00 += k.y.z * f0;
    s10 += k.y.z * f1;
    s01 += k.y.y * f0;
    s11 += k.y.y * f1;
  }
  {
    let p0 = word(o + vec2i(-1, 2)); let p1 = word(o + vec2i(0, 2)); let p2 = word(o + vec2i(1, 2));
    let p3 = word(o + vec2i(2, 2)); let p4 = word(o + vec2i(3, 2));
    let m0 = k.x.y * p1 + k.x.z * p2;
    let m1 = k.x.y * p2 + k.x.z * p3;
    s00 += k.y.w * m0;
    s10 += k.y.w * m1;
    s01 += k.y.z * (m0 + k.x.x * p0 + k.x.w * p3);
    s11 += k.y.z * (m1 + k.x.x * p1 + k.x.w * p4);
  }
  put(lo, ip, hood, max(s00 * k.norm, vec3f(0.0)), invOut, invIn, outOverIn);
  if (lo.x + 1 < hi.x) { put(lo + vec2i(1, 0), ip, hood, max(s10 * k.norm, vec3f(0.0)), invOut, invIn, outOverIn); }
  if (lo.y + 1 < hi.y) {
    let p1 = word(o + vec2i(0, 3)); let p2 = word(o + vec2i(1, 3)); let p3 = word(o + vec2i(2, 3));
    s01 += k.y.w * (k.x.y * p1 + k.x.z * p2);
    s11 += k.y.w * (k.x.y * p2 + k.x.z * p3);
    put(lo + vec2i(0, 1), ip, hood, max(s01 * k.norm, vec3f(0.0)), invOut, invIn, outOverIn);
    if (lo.x + 1 < hi.x) { put(lo + vec2i(1, 1), ip, hood, max(s11 * k.norm, vec3f(0.0)), invOut, invIn, outOverIn); }
  }`;

function resolveWGSL(kind: HistoryKind): string {
  // The compute kind reads the scene through a tile its workgroup shares (below); the raster kinds texel by texel.
  const tiled = kind === 'rgb9e5';
  const entry = tiled ? /* wgsl */`
@group(0) @binding(7) var<storage, read_write> historyOut: array<u32>;
// Last frame's picture at an output pixel, the image's edge repeated beyond it.
fn word(q: vec2i) -> vec3f {
  let c = vec2u(clamp(q, vec2i(0), vec2i(frame.outSize) - 1));
  return unpackRGB9E5(historyIn[c.y * u32(frame.outSize.x) + c.x]);
}
// Catmull-Rom over last frame's picture without its four corners, as the raster kinds take it in five bilinear taps
// (historyAt): the weights of the texels base - 1 to base + 2 on each axis, base being this many texels from the
// output pixel, and one over what the twelve that are kept add up to.
struct Kernel { x: vec4f, y: vec4f, base: vec2i, norm: f32 }
fn kernel(motion: vec2f) -> Kernel {
  let d = -motion * frame.outSize;
  let s = floor(d);
  let t = d - s;
  let a = -0.5 * t * (1.0 - t) * (1.0 - t);
  let e = -0.5 * t * t * (1.0 - t);
  let b = 1.0 - a - e;
  let next = 0.5 * t + 2.0 * t * t - 1.5 * t * t * t;
  var k: Kernel;
  k.x = vec4f(a.x, b.x - next.x, next.x, e.x);
  k.y = vec4f(a.y, b.y - next.y, next.y, e.y);
  k.base = vec2i(s);
  k.norm = 1.0 / (b.x + b.y - b.x * b.y);
  return k;
}
// The same for one output pixel on its own, c being its base texel: twelve words.
fn cross(c: vec2i, k: Kernel) -> vec3f {
  let middle = k.y.y * (k.x.x * word(c + vec2i(-1, 0)) + k.x.y * word(c) + k.x.z * word(c + vec2i(1, 0)) + k.x.w * word(c + vec2i(2, 0)))
    + k.y.z * (k.x.x * word(c + vec2i(-1, 1)) + k.x.y * word(c + vec2i(0, 1)) + k.x.z * word(c + vec2i(1, 1)) + k.x.w * word(c + vec2i(2, 1)));
  let outer = k.y.x * (k.x.y * word(c + vec2i(0, -1)) + k.x.z * word(c + vec2i(1, -1)))
    + k.y.w * (k.x.y * word(c + vec2i(0, 2)) + k.x.z * word(c + vec2i(1, 2)));
  return max((middle + outer) * k.norm, vec3f(0.0));
}
fn put(q: vec2i, ip: vec2i, h: Hood, past: vec3f, invOut: vec2f, invIn: vec2f, outOverIn: vec2f) {
  let at = vec2u(q);
  historyOut[at.y * u32(frame.outSize.x) + at.x] = packRGB9E5(blend(vec2f(at) + 0.5, ip, h, past, invOut, invIn, outOverIn), noise3(at));
}
fn putFresh(q: vec2i, invOut: vec2f, invIn: vec2f) {
  let at = vec2u(q);
  let p = (vec2f(at) + 0.5) * invOut * frame.inSize + frame.jitter.xy;
  let smoothed = textureSampleLevel(colorTex, linearSampler, p * invIn, 0.0).rgb;
  historyOut[at.y * u32(frame.outSize.x) + at.x] = packRGB9E5(smoothed, noise3(at));
}
// First output pixel (per axis) whose sample point lies in internal pixel k or beyond it.
fn firstOut(k: vec2i) -> vec2i { return vec2i(ceil((vec2f(k) - frame.jitter.xy) * (frame.outSize / frame.inSize) - 0.5)); }
// One invocation per internal pixel: its neighbourhood once, then every output pixel that samples it.
@compute @workgroup_size(${GROUP[0]}, ${GROUP[1]})
fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  let inSize = vec2i(frame.inSize);
  let outSize = vec2i(frame.outSize);
  let invOut = 1.0 / frame.outSize;
  let invIn = 1.0 / frame.inSize;
  let outOverIn = frame.outSize * invIn;
  // Which pixel of the group an invocation takes. Row by row when every internal pixel has the same number of
  // output pixels. Otherwise (the full-quality tier's 1.5×: one or two each way, by the pixel's parity) the four
  // parities one after the other, ${GROUP[0] * GROUP[1] / 4} invocations each: a GPU runs neighbouring invocations in step, and those in step
  // with a pixel that has four output pixels wait through all four. In the row order that was every one of them.
  let whole = all(fract(outOverIn) == vec2f(0.0));
  let parity = index / ${GROUP[0] * GROUP[1] / 4}u;
  let slot = index % ${GROUP[0] * GROUP[1] / 4}u;
  let local = select(
    vec2i(i32((slot % ${GROUP[0] / 2}u) * 2u + (parity & 1u)), i32((slot / ${GROUP[0] / 2}u) * 2u + (parity >> 1u))),
    vec2i(i32(index % ${GROUP[0]}u), i32(index / ${GROUP[0]}u)), whole);
  let ip = vec2i(group.xy) * vec2i(${GROUP[0]}, ${GROUP[1]}) + local;
  // The 3×3 neighbourhoods of a group's ${GROUP[0] * GROUP[1]} pixels cover ${TILE[0]}×${TILE[1]} texels. Each is read and converted once, by
  // the group together (${GROUP[0] * GROUP[1]} invocations fill ${TILE[0] * TILE[1]} places), instead of nine times by nine neighbours. Every
  // invocation takes part, also the ones off the image: a barrier must be reached by all of them.
  let corner = ip - local - 1;
  tile[index] = hoodTexel(clamp(corner + vec2i(i32(index % ${TILE[0]}u), i32(index / ${TILE[0]}u)), vec2i(0), inSize - 1));
  if (index < ${TILE[0] * TILE[1] - GROUP[0] * GROUP[1]}u) {
    let k = index + ${GROUP[0] * GROUP[1]}u;
    tile[k] = hoodTexel(clamp(corner + vec2i(i32(k % ${TILE[0]}u), i32(k / ${TILE[0]}u)), vec2i(0), inSize - 1));
  }
  workgroupBarrier();
  if (any(ip >= inSize)) { return; }
  // Border pixels also take the output pixels whose sample point the jitter pushed off the image.
  let lo = max(select(firstOut(ip), vec2i(0), ip == vec2i(0)), vec2i(0));
  let hi = min(select(firstOut(ip + 1), outSize, ip == inSize - 1), outSize);
  if (any(hi <= lo)) { return; }
  let hood = neighbourhood(ip, local + 1);
  if (frame.flags.x > 0.5 || !hood.keep) {
    for (var y = lo.y; y < hi.y; y++) {
      for (var x = lo.x; x < hi.x; x++) {
        putFresh(vec2i(x, y), invOut, invIn);
      }
    }
    return;
  }
  // Exact Catmull-Rom identity at integer pixel offsets (CatmullRom(0) = 1, CatmullRom(±1, ±2) = 0):
  // skips 17-20 redundant historyIn reads + unpacks on stationary/integer-shifted regions.
  let dm = -hood.motion * frame.outSize;
  let nr = round(dm);
  if (all(abs(dm - nr) < vec2f(1e-4))) {
    let b0 = lo + vec2i(nr);
    for (var y = 0; y < hi.y - lo.y; y++) {
      for (var x = 0; x < hi.x - lo.x; x++) {
        put(lo + vec2i(x, y), ip, hood, word(b0 + vec2i(x, y)), invOut, invIn, outOverIn);
      }
    }
    return;
  }
  let k = kernel(hood.motion);
  // Up to two output pixels each way share the patch: all there are when the output is at most twice the size.
  let o = lo + k.base;
${PATCH_WGSL}
  // A border pixel that took more, or a larger output: those read their own twelve words.
  if (any(hi - lo > vec2i(2))) {
    for (var y = lo.y; y < hi.y; y++) {
      for (var x = lo.x; x < hi.x; x++) {
        if (x - lo.x > 1 || y - lo.y > 1) { put(vec2i(x, y), ip, hood, cross(vec2i(x, y) + k.base, k), invOut, invIn, outOverIn); }
      }
    }
  }
}` : /* wgsl */`
${TRIANGLE_WGSL}
${kind === 'rg11b10' ? /* wgsl */`
// The target keeps six mantissa bits for red and green and five for blue; below 2^-14 the step stops shrinking.
// Cutting to those steps here, with noise, keeps the running average honest: left to the hardware's rounding a slow
// gradient would stick to one step for many frames and show as bands.
fn stored(c: vec3f, q: vec2u) -> vec3f {
  let e = max(floor(log2(max(c, vec3f(1e-30)))), vec3f(-14.0));
  let step = exp2(e - vec3f(6.0, 6.0, 5.0));
  return floor(c / step + noise3(q)) * step;
}` : /* wgsl */`
// A half-float target is not rounded to. The GPU cuts a value down to the step below it (measured on an Apple M3:
// everything up to 15/16 of a step above 1.0 is stored as 1.0), and half a step lost every frame adds up through
// the history weight to a picture 0.3 to 0.6 % too dark, more at the bottom of each octave than at its top. Rounding
// to the nearest step here leaves nothing to cut. Steps are 2^-10 of the octave, and 2^-24 below 2^-14.
fn stored(c: vec3f, q: vec2u) -> vec3f {
  let step = ldexp(vec3f(1.0), max(frexp(max(c, vec3f(0.0))).exp - 1, vec3i(-14)) - 10);
  return floor(c / step + 0.5) * step;
}`}
// Catmull-Rom over last frame's picture in five bilinear taps (the four corners are dropped).
fn historyAt(uv: vec2f) -> vec3f {
  let size = frame.outSize;
  let p = uv * size;
  let c = floor(p - 0.5) + 0.5;
  let t = p - c;
  let a = -0.5 * t * (1.0 - t) * (1.0 - t);
  let d = -0.5 * t * t * (1.0 - t);
  let b = 1.0 - a - d;
  let mid = (c + (0.5 * t + 2.0 * t * t - 1.5 * t * t * t) / b) / size;
  let lo = (c - 1.0) / size;
  let hi = (c + 2.0) / size;
  let sum = textureSampleLevel(historyIn, linearSampler, mid, 0.0).rgb * b.x * b.y
    + textureSampleLevel(historyIn, linearSampler, vec2f(lo.x, mid.y), 0.0).rgb * a.x * b.y
    + textureSampleLevel(historyIn, linearSampler, vec2f(hi.x, mid.y), 0.0).rgb * d.x * b.y
    + textureSampleLevel(historyIn, linearSampler, vec2f(mid.x, lo.y), 0.0).rgb * b.x * a.y
    + textureSampleLevel(historyIn, linearSampler, vec2f(mid.x, hi.y), 0.0).rgb * b.x * d.y;
  return max(sum / (b.x + b.y - b.x * b.y), vec3f(0.0));
}
@fragment fn main(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let invOut = 1.0 / frame.outSize;
  let invIn = 1.0 / frame.inSize;
  let outOverIn = frame.outSize * invIn;
  let p = at.xy * invOut * frame.inSize + frame.jitter.xy;
  let ip = clamp(vec2i(floor(p)), vec2i(0), vec2i(frame.inSize) - 1);
  let hood = neighbourhood(ip, ip);
  return vec4f(stored(blend(at.xy, ip, hood, historyAt(at.xy * invOut - hood.motion), invOut, invIn, outOverIn), vec2u(at.xy)), 1.0);
}`;
  return /* wgsl */`
${FRAME_WGSL}
${kind === 'fp16' ? '' : NOISE_WGSL}
@group(0) @binding(1) var colorTex: texture_2d<f32>;
@group(0) @binding(2) var motionTex: texture_2d<f32>;
@group(0) @binding(3) var depthTex: texture_depth_2d;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<storage, read> prevZ: array<u32>;
${tiled ? `@group(0) @binding(6) var<storage, read> historyIn: array<u32>;\n${UNPACK_WGSL}${RGB9E5_WGSL}` : '@group(0) @binding(6) var historyIn: texture_2d<f32>;'}
// Reversible tone curve: blending in this space is the luminance-weighted average that keeps one bright sample
// from owning a pixel.
fn tone(c: vec3f) -> vec3f { return c * (1.0 / (1.0 + luma(c))); }
fn untone(c: vec3f) -> vec3f { return c * (1.0 / max(1.0 - luma(c), 1e-4)); }
fn toYCoCg(c: vec3f) -> vec3f { return vec3f(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b); }
fn fromYCoCg(c: vec3f) -> vec3f { return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
fn prevZAt(q: vec2i) -> f32 {
  let size = vec2u(frame.inSize);
  let c = vec2u(clamp(q, vec2i(0), vec2i(size) - 1));
  let pair = unpack2x16float(prevZ[c.y * ((size.x + 1u) >> 1u) + (c.x >> 1u)]);
  return select(pair.x, pair.y, (c.x & 1u) == 1u);
}
// What the resolve needs of a scene texel: its colour in the space history is clipped and blended in, and its depth.
fn hoodTexel(q: vec2i) -> vec4f { return vec4f(toYCoCg(tone(textureLoad(colorTex, q, 0).rgb)), textureLoad(depthTex, q, 0)); }
${tiled ? `var<workgroup> tile: array<vec4f, ${TILE[0] * TILE[1]}>;` : ''}
// What an internal pixel's 3×3 neighbourhood says: the colour box history is clipped to, the motion to follow, how
// far to trust history, and whether there is any to trust. t is where the pixel lies in its group's tile; the
// raster kinds have no tile and read the scene.
struct Hood { lo: vec3f, hi: vec3f, nearest: vec3f, motion: vec2f, reactive: f32, keep: bool }
fn neighbourhood(ip: vec2i, t: vec2i) -> Hood {
  let size = frame.inSize;
  let limit = vec2i(size) - 1;
  // The texel nearest the camera (reversed depth: the largest) lends its motion, so a moving edge carries its outline.
  let centerTexel = ${tiled ? `tile[u32(t.y * ${TILE[0]} + t.x)]` : 'hoodTexel(ip)'};
  var best = centerTexel.w;
  var bestOff = vec2i(0, 0);
  var sum = vec3f(0.0);
  var squares = vec3f(0.0);
  var h: Hood;
  h.nearest = centerTexel.xyz;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let texel = ${tiled ? `tile[u32((t.y + y) * ${TILE[0]} + t.x + x)]` : 'hoodTexel(clamp(ip + vec2i(x, y), vec2i(0), limit))'};
      let s = texel.xyz;
      if (texel.w > best) { best = texel.w; bestOff = vec2i(x, y); }
      sum += s;
      squares += s * s;
    }
  }
  let bestAt = clamp(ip + bestOff, vec2i(0), limit);
  let m = textureLoad(motionTex, bestAt, 0);
  var own = m;
  if (any(bestAt != ip)) { own = textureLoad(motionTex, ip, 0); }
  h.motion = m.xy;
  h.reactive = clamp(max(m.w, own.w), 0.0, 1.0);
  let mean = sum * ${f(1 / 9)};
  let span = ${f(CLIP_GAMMA)} * sqrt(max(squares * ${f(1 / 9)} - mean * mean, vec3f(0.0)));
  h.lo = mean - span;
  h.hi = mean + span;
  let predicted = select(m.z, ${f(SKY_Z)}, best <= 0.0);
  // A layer of partial cover (w below zero, traa.ts PARTIAL_COVER) changes the depth under a pixel with its pattern:
  // depth and flow say nothing there, and the colour box alone bounds what history may hold.
  let dithered = min(m.w, own.w) < 0.0;
  var keep = false;
  if (predicted > 0.0) {
    if (dithered) {
      keep = true;
    } else if (length((m.xy - own.xy) * size) <= ${f(FLOW_REJECT_PX)}) {
      // The depth that was at the reprojected point last frame: the closest match of the four texels around it.
      let old = (vec2f(ip) + 0.5 - frame.jitter.xy) / size - m.xy;
      let pb = vec2i(floor(old * size + frame.jitter.zw - 0.5));
      let dz = min(min(abs(prevZAt(pb) - predicted), abs(prevZAt(pb + vec2i(1, 0)) - predicted)),
                   min(abs(prevZAt(pb + vec2i(0, 1)) - predicted), abs(prevZAt(pb + vec2i(1, 1)) - predicted)));
      keep = dz <= max(${f(Z_REJECT[0])}, ${f(Z_REJECT[1])} * predicted);
    }
  }
  h.keep = keep;
  return h;
}
// at: centre of an output pixel, in output pixels. ip: the internal pixel its sample point lies in. history: last
// frame's picture where this pixel was then (at / outSize - h.motion); not looked at where there is none to trust.
fn blend(at: vec2f, ip: vec2i, h: Hood, history: vec3f, invOut: vec2f, invIn: vec2f, outOverIn: vec2f) -> vec3f {
  let uv = at * invOut;
  // Where this output pixel falls in the jittered internal image.
  let p = uv * frame.inSize + frame.jitter.xy;
  let old = uv - h.motion;
  if (frame.flags.x > 0.5 || !h.keep || any(old < vec2f(0.0)) || any(old >= vec2f(1.0))) {
    return textureSampleLevel(colorTex, linearSampler, p * invIn, 0.0).rgb;
  }
  let past = clamp(toYCoCg(tone(history)), h.lo, h.hi);
  // This frame's sample counts for more the closer it lies to the output pixel's centre.
  let offset = (p - (vec2f(ip) + 0.5)) * outOverIn;
  let fresh = min(1.0, frame.flags.w * exp2(${f(-1.4426950408889634 / (2 * SAMPLE_SIGMA * SAMPLE_SIGMA))} * dot(offset, offset)));
  var blended = fromYCoCg(past * (1.0 - fresh) + h.nearest * fresh);
  // When h.reactive == 0 (all opaque/non-reactive pixels), 1 - wPast - wNear == 0 so skip the colorTex bilinear fetch.
  if (h.reactive > 0.0) {
    let smoothed = textureSampleLevel(colorTex, linearSampler, p * invIn, 0.0).rgb;
    blended = mix(blended, tone(smoothed), h.reactive);
  }
  return max(untone(blended), vec3f(0.0));
}
${entry}`;
}

// Last frame's view depth: two neighbouring pixels of a row per word, as half floats, low half first. Rows are padded
// to an even width. The dispatch works in 8×8 blocks of pairs: reading the depth target in long single rows instead
// took about twice as long (0.4 to 0.5 ms against 0.2 ms at 1920×1200 on an Apple M3 Pro).
const PREVZ_WGSL = /* wgsl */`
${FRAME_WGSL}
${VIEWZ_WGSL}
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> prevZ: array<u32>;
fn zAt(q: vec2u, size: vec2u) -> f32 {
  if (q.x >= size.x) { return 0.0; }
  return viewZ(textureLoad(depthTex, q, 0));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2u(frame.inSize);
  let pairs = (size.x + 1u) >> 1u;
  if (id.x >= pairs || id.y >= size.y) { return; }
  let q = vec2u(id.x * 2u, id.y);
  prevZ[id.y * pairs + id.x] = pack2x16float(vec2f(zAt(q, size), zAt(q + vec2u(1u, 0u), size)));
}`;

const EV_SPAN = METER.maxEV - METER.minEV;
const METER_WGSL = /* wgsl */`
${FRAME_WGSL}
struct Meter { bins: array<atomic<u32>, ${METER.bins}>, gain: f32, goal: f32, hold: f32, ev: f32 }
@group(0) @binding(1) var colorTex: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> meter: Meter;
var<workgroup> localBins: array<atomic<u32>, ${METER.bins}>;
// Every fourth pixel on each axis, the sky with the rest: workgroup-reduced before flushing to global bins.
@compute @workgroup_size(8, 8)
fn accumulate(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32) {
  atomicStore(&localBins[li], 0u);
  workgroupBarrier();
  let q = id.xy * ${METER.stride}u + ${METER.stride >> 1}u;
  if (all(q < vec2u(frame.inSize))) {
    let ev = log2(max(luma(textureLoad(colorTex, q, 0).rgb), 0.0) + ${f(METER.floor)});
    let bin = u32(clamp((ev - ${f(METER.minEV)}) * ${f(METER.bins / EV_SPAN)}, 0.0, ${f(METER.bins - 1)}));
    atomicAdd(&localBins[bin], 1u);
  }
  workgroupBarrier();
  let c = atomicLoad(&localBins[li]);
  if (c > 0u) { atomicAdd(&meter.bins[li], c); }
}
// One invocation: the frame's log-average luminance, the gain that brings it back to the band it is left alone in
// (frame.expo.yz), and one step of adaptation. The average is kept in every mode, so a fixed exposure can be read
// against the band too.
@compute @workgroup_size(1)
fn reduce() {
  var sum = 0.0;
  var total = 0.0;
  for (var i = 0; i < ${METER.bins}; i++) {
    let count = f32(atomicExchange(&meter.bins[i], 0u));
    sum += count * ((f32(i) + 0.5) * ${f(EV_SPAN / METER.bins)} + ${f(METER.minEV)});
    total += count;
  }
  if (total > 0.0) { meter.ev = sum / total; }
  let mode = frame.expo.w;
  if (mode == 1.0) { meter.gain = 1.0; meter.goal = 1.0; meter.hold = 0.0; return; }
  if (total > 0.0) {
    let lum = exp2(meter.ev);
    var goal = 1.0;
    if (lum < frame.expo.y) { goal = frame.expo.y / lum; } else if (lum > frame.expo.z) { goal = frame.expo.z / lum; }
    meter.goal = clamp(goal, ${f(EXPOSURE_RANGE[0])}, ${f(EXPOSURE_RANGE[1])});
  }
  if (mode == 2.0) { meter.gain = meter.goal; meter.hold = 0.0; return; }
  if (mode == 3.0) { meter.hold = ${f(METER.holdFrames)}; }
  if (meter.hold > 0.0) { meter.hold -= 1.0; return; }
  let tau = select(${f(METER.darker)}, ${f(METER.brighter)}, meter.goal > meter.gain);
  meter.gain += (meter.goal - meter.gain) * (1.0 - exp(-frame.flags.y / tau));
}`;

/** Scene-linear luminance above which a pixel blooms, and the width over which it comes in. */
export const BLOOM_KNEE = [2.2, 0.2] as const;
const prefilterWGSL = (words: boolean) => /* wgsl */`
${FRAME_WGSL}
${historyRead(1, 'history', words)}
${TRIANGLE_WGSL}
// Sixteen points spread over the output pixels one bloom texel covers, weighted so one hot pixel cannot flicker.
@fragment fn main(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let scale = frame.outSize / max(floor(frame.inSize * 0.25), vec2f(1.0));
  let corner = (at.xy - 0.5) * scale;
  var sum = vec3f(0.0);
  var weight = 0.0;
  for (var j = 0; j < 4; j++) {
    for (var i = 0; i < 4; i++) {
      let c = historyLoad(vec2i(corner + (vec2f(f32(i), f32(j)) + 0.5) * scale * 0.25));
      let y = luma(c);
      let w = 1.0 / (1.0 + y);
      sum += c * smoothstep(${f(BLOOM_KNEE[0])}, ${f(BLOOM_KNEE[0] + BLOOM_KNEE[1])}, y) * w;
      weight += w;
    }
  }
  return vec4f(sum / max(weight, 1e-4), 1.0);
}`;
const BLOOM_SCALE_WGSL = /* wgsl */`
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
${TRIANGLE_WGSL}
// Halve: four bilinear taps, a 4×4 box of the larger level.
@fragment fn down(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let texel = 1.0 / vec2f(textureDimensions(source));
  let uv = at.xy * 2.0 * texel;
  let sum = textureSampleLevel(source, linearSampler, uv + vec2f(-1.0, -1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(1.0, -1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(-1.0, 1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(1.0, 1.0) * texel, 0.0).rgb;
  return vec4f(sum * 0.25, 1.0);
}
// Double: a 3×3 tent of the smaller level, added to what the larger one already holds.
@fragment fn up(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let texel = 1.0 / vec2f(textureDimensions(source));
  let uv = at.xy * 0.5 * texel;
  var sum = textureSampleLevel(source, linearSampler, uv, 0.0).rgb * 4.0;
  sum += (textureSampleLevel(source, linearSampler, uv + vec2f(-1.0, 0.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(1.0, 0.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(0.0, -1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(0.0, 1.0) * texel, 0.0).rgb) * 2.0;
  sum += textureSampleLevel(source, linearSampler, uv + vec2f(-1.0, -1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(1.0, -1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(-1.0, 1.0) * texel, 0.0).rgb
    + textureSampleLevel(source, linearSampler, uv + vec2f(1.0, 1.0) * texel, 0.0).rgb;
  return vec4f(sum / 16.0, 1.0);
}`;

/**
 * Steps of the history's storage (traa.ts rgb9e5Step) a pixel must stand out from its ring by before sharpening adds
 * to it. What is stored is off by about one step a channel (dithered rounding, summed up by the history weight) and
 * the kernel multiplied that by two to three: on the history fixture at 2× it left runs of one display code up to six
 * pixels longer than the half-float reference's. With three steps taken off, no run is four pixels longer anywhere
 * on the smooth ramp (88 were), and the error against the reference and its change from frame to frame fall by four
 * tenths. One and two steps still left a plateau in some runs.
 *
 * The price: contrast under about one percent of a pixel's brightest channel is shown as resolved, not boosted, and
 * stronger contrast is boosted that much less. On a still close shot the picture changes by 0.6 display codes a
 * pixel on average and 4 at most, less than it changes from one jitter phase to the next.
 */
export const SHARPEN_FLOOR = 3;

const presentWGSL = (words: boolean) => /* wgsl */`
${FRAME_WGSL}
${historyRead(1, 'history', words)}
struct Meter { bins: array<u32, ${METER.bins}>, gain: f32, goal: f32, hold: f32, ev: f32 }
@group(0) @binding(2) var bloomTex: texture_2d<f32>;
@group(0) @binding(3) var linearSampler: sampler;
@group(0) @binding(4) var<storage, read> meter: Meter;
${TRIANGLE_WGSL}
fn peak(c: vec3f) -> f32 { return max(c.r, max(c.g, c.b)); }
fn sharpLuma(c: vec3f) -> f32 { return c.b * 0.5 + (c.r * 0.5 + c.g); }
// Contrast-adaptive sharpening (the RCAS half of FidelityFX FSR 1): the strongest lobe that neither clips nor goes
// negative around the ring, softened where the centre stands out from a flat ring, and blind to what is only the
// rounding of the history's storage.
fn sharpened(ip: vec2i) -> vec3f {
  ${words ? /* wgsl */`let maxXY = vec2i(frame.outSize) - 1;
  let outW = u32(frame.outSize.x);
  var b0: vec3f; var d0: vec3f; var e0: vec3f; var g0: vec3f; var h0: vec3f;
  if (ip.x > 0 && ip.y > 0 && ip.x < maxXY.x && ip.y < maxXY.y) {
    let idx = u32(ip.y) * outW + u32(ip.x);
    b0 = unpackRGB9E5(history[idx - outW]);
    d0 = unpackRGB9E5(history[idx - 1u]);
    e0 = unpackRGB9E5(history[idx]);
    g0 = unpackRGB9E5(history[idx + 1u]);
    h0 = unpackRGB9E5(history[idx + outW]);
  } else {
    b0 = historyLoad(ip + vec2i(0, -1));
    d0 = historyLoad(ip + vec2i(-1, 0));
    e0 = historyLoad(ip);
    g0 = historyLoad(ip + vec2i(1, 0));
    h0 = historyLoad(ip + vec2i(0, 1));
  }` : /* wgsl */`let b0 = historyLoad(ip + vec2i(0, -1));
  let d0 = historyLoad(ip + vec2i(-1, 0));
  let e0 = historyLoad(ip);
  let g0 = historyLoad(ip + vec2i(1, 0));
  let h0 = historyLoad(ip + vec2i(0, 1));`}
  let pb0 = peak(b0); let pd0 = peak(d0); let pe0 = peak(e0); let pg0 = peak(g0); let ph0 = peak(h0);
  let invE = 1.0 / (1.0 + pe0);
  let b = b0 * (1.0 / (1.0 + pb0)); let d = d0 * (1.0 / (1.0 + pd0)); let e = e0 * invE; let g = g0 * (1.0 / (1.0 + pg0)); let h = h0 * (1.0 / (1.0 + ph0));
  let bL = sharpLuma(b); let dL = sharpLuma(d); let eL = sharpLuma(e); let gL = sharpLuma(g); let hL = sharpLuma(h);
  var nz = 0.25 * (bL + dL + gL + hL) - eL;
  let range = max(max(max(bL, dL), max(eL, gL)), hL) - min(min(min(bL, dL), min(eL, gL)), hL);
  nz = 1.0 - 0.5 * clamp(abs(nz) / max(range, 1e-5), 0.0, 1.0);
  let mn4 = min(min(b, d), min(g, h));
  let mx4 = max(max(b, d), max(g, h));
  let hitMin = min(mn4, e) / max(4.0 * mx4, vec3f(1e-5));
  let hitMax = (1.0 - max(mx4, e)) / min(4.0 * mn4 - 4.0, vec3f(-1e-5));
  let lobeRGB = max(-hitMin, hitMax);
  let lobe = max(-0.1875, min(peak(lobeRGB), 0.0)) * frame.gain.w * nz;
  // The kernel adds back, times -4 lobe / (4 lobe + 1), how far the centre stands from its ring. Of that, what the
  // history's storage can account for by its rounding is taken off first: up to frame.highTint.w steps (SHARPEN_FLOOR)
  // of the brightest of the five, a channel. What was never resolved is not made sharper. The steps are even in the
  // stored values, not in the squashed ones, so the part taken off is measured there and carried over by the slope
  // of squash at the centre: c / (1 + peak) moves by (dc - squash(c) * dpeak) / (1 + peak).
  let top = max(max(max(pb0, pd0), max(pg0, ph0)), pe0);
  let topExp = max(i32((bitcast<u32>(max(top, 1e-30)) >> 23u) & 0xffu) - 126, -15);
  let rounding = frame.highTint.w * bitcast<f32>(u32(topExp + 118) << 23u);
  let unresolved = clamp(e0 - 0.25 * (b0 + d0 + h0 + g0), vec3f(-rounding), vec3f(rounding));
  let brightest = step(vec3f(pe0), e0);
  let ofPeak = dot(unresolved, brightest) / max(dot(brightest, vec3f(1.0)), 1.0);
  let stands = e - 0.25 * (b + d + h + g) - (unresolved - e * ofPeak) * invE;
  let l4 = 4.0 * lobe;
  let c = clamp(e - (l4 / (l4 + 1.0)) * stands, vec3f(0.0), vec3f(0.9999));
  return c * (1.0 / (1.0 - peak(c)));
}
fn agxContrast(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
// AgX and the Khronos PBR Neutral curve, both as three.js defines them.
// Pre-multiplied inset * toRec2020 (column-major) saves a full mat3x3f multiply on all 5.18M output pixels.
fn agx(color: vec3f) -> vec3f {
  let toAgx = mat3x3f(
    vec3f(0.5448120800524265, 0.14041934536489306, 0.08881713750335757),
    vec3f(0.37379744360262573, 0.7541077833540266, 0.1788597553654406),
    vec3f(0.08138096422089394, 0.10539674708202018, 0.7323154271893407),
  );
  let fromRec2020 = mat3x3f(vec3f(1.6605, -0.1246, -0.0182), vec3f(-0.5876, 1.1329, -0.1006), vec3f(-0.0728, -0.0083, 1.1187));
  let outset = mat3x3f(vec3f(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3f(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3f(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  var c = toAgx * color;
  c = clamp((log2(max(c, vec3f(1e-10))) + 12.47393) * ${f(1 / 16.5)}, vec3f(0.0), vec3f(1.0));
  c = outset * agxContrast(c);
  c = pow(max(vec3f(0.0), c), vec3f(2.2));
  return clamp(fromRec2020 * c, vec3f(0.0), vec3f(1.0));
}
fn neutral(color: vec3f) -> vec3f {
  var c = color;
  let x = min(c.r, min(c.g, c.b));
  c -= vec3f(select(0.04, x - 6.25 * x * x, x < 0.08));
  let p = peak(c);
  if (p < 0.76) { return c; }
  let d = 0.24;
  let next = 1.0 - d * d / (p + d - 0.76);
  c *= next / p;
  return mix(c, vec3f(next), 1.0 - 1.0 / (0.15 * (p - next) + 1.0));
}
fn encode(c: vec3f) -> vec3f {
  return select(1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}
fn hash(q: vec2f) -> f32 {
  var p3 = fract(vec3f(q.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
@fragment fn main(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let uv = at.xy / frame.outSize;
  var c = sharpened(vec2i(at.xy));
  if (frame.look.x > 0.0) { c += textureSampleLevel(bloomTex, linearSampler, uv, 0.0).rgb * frame.look.x; }
  c *= frame.expo.x * meter.gain;
  // frame.look.w: 1 for the Neutral curve, and 2 more when the grade below would leave every colour as it is.
  let look = u32(frame.look.w);
  if ((look & 1u) != 0u) { c = neutral(c); } else { c = agx(c); }
  c = encode(c);
  if ((look & 2u) == 0u) {
    c = c * frame.gain.rgb + frame.lift.rgb * (1.0 - c);
    c = pow(max(c, vec3f(0.0)), frame.gamma.rgb);
    let l = luma(c);
    c = mix(vec3f(l), c, frame.lift.w);
    c += frame.shadowTint.rgb * (1.0 - smoothstep(0.0, 0.45, l)) + frame.highTint.rgb * smoothstep(0.45, 1.0, l);
  }
  c += vec3f(0.04, 0.045, 0.06) * frame.gamma.w;
  let q = uv - 0.5;
  c *= 1.0 - frame.look.y * smoothstep(0.15, 0.85, dot(q, q) * 2.2);
  c += (hash(uv * 1731.0 + fract(frame.flags.z * 7.3) * 97.0) - 0.5) * frame.look.z;
  return vec4f(clamp(c, vec3f(0.0), vec3f(1.0)), 1.0);
}`;

/** Sizes of the bloom pyramid from the internal size: a quarter of it, then halving and rounding up. */
export function bloomSizes(inW: number, inH: number): [number, number][] {
  const sizes: [number, number][] = [];
  let w = Math.max(1, inW >> 2), h = Math.max(1, inH >> 2);
  for (let i = 0; i < BLOOM_LEVELS; i++) { sizes.push([w, h]); w = Math.max(1, (w + 1) >> 1); h = Math.max(1, (h + 1) >> 1); }
  return sizes;
}

/** Ledger rows of the chain at a size: history (the image read and the one written), previous depth, bloom. */
export function postRows(kind: HistoryKind, inW: number, inH: number, outW: number, outH: number, bloom: boolean) {
  return {
    history: outW * outH * HISTORY_BYTES[kind] * 2,
    'previous-z': previousZBytes(inW, inH),
    bloom: bloom ? chainPixels(Math.max(1, inW >> 2), Math.max(1, inH >> 2), BLOOM_LEVELS) * 8 : 0,
  };
}
/** Rows that do not depend on the size: the histogram with its exposure record, the frame's uniform block, one black texel. */
export const POST_FIXED_ROWS = { metering: METER_BYTES, 'post-uniforms': UNIFORM_BYTES, 'post-black': 8 } as const;

function defaultParams(): PostParams {
  return {
    invProjection: new T.Matrix4(), phase: 0, reset: true, dt: 1 / 60, time: 0,
    exposureBase: 1, bandLo: EXPOSURE_BAND.day[0], bandHi: EXPOSURE_BAND.day[1], exposureMode: EXPOSURE_MODE.snap,
    bloom: 0, vignette: 0, grain: 0, tonemap: 'agx', sharpen: 0.84, sharpenFloor: SHARPEN_FLOOR,
    lift: new T.Vector3(), gamma: new T.Vector3(1, 1, 1), gain: new T.Vector3(1, 1, 1), saturation: 1,
    shadowTint: new T.Vector3(), highTint: new T.Vector3(), flash: 0,
  };
}

export interface PostOptions {
  /** Format of the view `render` presents into. */
  format: GPUTextureFormat;
  kind: HistoryKind;
  /** Prefix of this chain's ledger rows (a second chain, such as the fixture's, must not reuse the scene's names). */
  prefix?: string;
  owner?: LedgerOwner;
}

/** History images, two of a kind, swapped every frame: buffers of words for RGB9E5, render targets for the raster kinds. */
type Banks = { words: GPUBuffer[]; textures: GPUTexture[]; views: GPUTextureView[] };

export async function createPost(device: GPUDevice, ledger: GpuLedger | null, timer: FrameTimer | null, options: PostOptions): Promise<Post> {
  const prefix = options.prefix ?? '', owner = options.owner ?? 'core';
  const name = (row: string) => prefix + row;
  const reserve = (row: string, bytes: number) => !ledger || ledger.reserve(name(row), bytes, owner);
  const release = (row: string) => ledger?.release(name(row));
  /** Creates what `row` was reserved for: the ledger counts it there as the device makes it. */
  const make = <R>(row: string, fn: () => R): R => (ledger ? ledger.within(name(row), owner, fn) : fn());
  // What setup has taken so far. Until it returns the chain there is nothing the caller could dispose: a refused
  // row, a failed creation or a rejected pipeline gives back every row and destroys every resource before it throws.
  const reserved: string[] = [], created: { destroy(): void }[] = [];
  const undo = () => {
    for (const resource of created) resource.destroy();
    for (const row of reserved) release(row);
  };
  const keep = <R extends { destroy(): void }>(resource: R): R => { created.push(resource); return resource; };
  function fixedResources() {
    try {
      for (const [row, bytes] of Object.entries(POST_FIXED_ROWS)) {
        if (!reserve(row, bytes)) throw new Error(`No GPU memory for ${row}`);
        reserved.push(row);
      }
      const ubo = keep(make('post-uniforms', () => device.createBuffer({ size: UNIFORM_BYTES, usage: BUF.UNIFORM | BUF.COPY_DST })));
      const meter = keep(make('metering', () => device.createBuffer({ size: METER_BYTES, usage: BUF.STORAGE | BUF.COPY_SRC | BUF.COPY_DST })));
      const start = new Float32Array(METER_BYTES / 4);
      start[METER.bins] = 1; start[METER.bins + 1] = 1;
      device.queue.writeBuffer(meter, 0, start);
      const black = keep(make('post-black', () => device.createTexture({ size: [1, 1], format: 'rgba16float', usage: TEX.BINDING })));
      return { ubo, meter, black, blackView: black.createView(), linear: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) };
    } catch (error) {
      undo();
      throw error;
    }
  }
  const { ubo, meter, black, blackView, linear } = fixedResources();
  const params = defaultParams();
  const data = new Float32Array(UNIFORM_FLOATS);

  // Pipelines. Layouts are derived from each shader, so every bind group below lists exactly what its pass reads.
  const module = (code: string) => device.createShaderModule({ code });
  const compute = (code: string, entryPoint: string) => device.createComputePipelineAsync({ layout: 'auto', compute: { module: module(code), entryPoint } });
  const raster = (code: string, entryPoint: string, format: GPUTextureFormat, additive = false) => {
    const m = module(code);
    return device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module: m, entryPoint: 'vertex' },
      fragment: { module: m, entryPoint, targets: [additive ? { format, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } } : { format }] },
      primitive: { topology: 'triangle-list' },
    });
  };
  // The resolve differs between history kinds, and the two passes that read its picture differ by where it is kept:
  // in words (RGB9E5) or in a render target.
  type Resolve = GPUComputePipeline | GPURenderPipeline;
  type Readers = { prefilter: GPURenderPipeline; present: GPURenderPipeline };
  const resolvePipes = new Map<HistoryKind, Resolve>(), readerPipes = new Map<boolean, Readers>();
  async function pipesFor(kind: HistoryKind): Promise<{ resolve: Resolve } & Readers> {
    const words = kind === 'rgb9e5';
    const [resolve, readers] = await Promise.all([
      resolvePipes.get(kind) ?? (words ? compute(resolveWGSL(kind), 'main') : raster(resolveWGSL(kind), 'main', HISTORY_FORMAT[kind])),
      readerPipes.get(words) ?? Promise.all([raster(prefilterWGSL(words), 'main', 'rgba16float'), raster(presentWGSL(words), 'main', options.format)])
        .then(([prefilter, present]) => ({ prefilter, present })),
    ]);
    resolvePipes.set(kind, resolve); readerPipes.set(words, readers);
    return { resolve, ...readers };
  }
  let kind = options.kind;
  if (kind !== 'rgb9e5' && kind !== 'fp16' && !device.features.has('rg11b10ufloat-renderable')) kind = 'rgb9e5';
  const built = await (async () => Promise.all([
    compute(PREVZ_WGSL, 'main'), compute(METER_WGSL, 'accumulate'), compute(METER_WGSL, 'reduce'),
    raster(BLOOM_SCALE_WGSL, 'down', 'rgba16float'), raster(BLOOM_SCALE_WGSL, 'up', 'rgba16float', true),
    pipesFor(kind),
  ]))().catch((error: unknown) => {
    undo();
    throw error;
  });
  const [previousZPipe, accumulatePipe, reducePipe, downPipe, upPipe, firstPipes] = built;
  let pipes = firstPipes;

  // Sized resources.
  const size = { inW: 0, inH: 0, outW: 0, outH: 0, bloom: false };
  let banks: Banks | null = null, previousZ: GPUBuffer | null = null;
  let bloomLevels: GPUTexture[] = [], bloomViews: GPUTextureView[] = [];
  let pending: { inW: number; inH: number; outW: number; outH: number; bloom: boolean } | null = null;
  let disposed = false, bank = 0, passes = 0, valid = false;
  // The jitter phase the history and the previous depth were drawn with. Not always the one before this frame's: the
  // scene can hold the jitter still, and a frame whose targets were not ready is not drawn.
  let drawn = -1;
  const sizedRows = ['history', 'previous-z', 'bloom'] as const;

  function destroySized() {
    if (banks) { for (const w of banks.words) w.destroy(); for (const t of banks.textures) t.destroy(); }
    previousZ?.destroy();
    for (const t of bloomLevels) t.destroy();
    banks = null; previousZ = null; bloomLevels = []; bloomViews = [];
    groups = null;
  }
  function createSized(inW: number, inH: number, outW: number, outH: number, bloom: boolean) {
    const words: GPUBuffer[] = [], textures: GPUTexture[] = [], views: GPUTextureView[] = [];
    banks = make('history', () => {
      for (let i = 0; i < 2; i++) {
        // One word per output pixel, rows end to end.
        if (kind === 'rgb9e5') { words.push(device.createBuffer({ size: outW * outH * 4, usage: BUF.STORAGE })); continue; }
        const t = device.createTexture({ size: [outW, outH], format: HISTORY_FORMAT[kind], usage: TEX.TARGET | TEX.BINDING });
        textures.push(t); views.push(t.createView());
      }
      return { words, textures, views };
    });
    previousZ = make('previous-z', () => device.createBuffer({ size: previousZBytes(inW, inH), usage: BUF.STORAGE }));
    bloomLevels = bloom ? make('bloom', () => bloomSizes(inW, inH).map(([w, h]) => device.createTexture({ size: [w, h], format: 'rgba16float', usage: TEX.TARGET | TEX.BINDING }))) : [];
    bloomViews = bloomLevels.map(t => t.createView());
    Object.assign(size, { inW, inH, outW, outH, bloom });
    groups = null; valid = false; bank = 0; drawn = -1;
  }
  function reserveSized(rows: ReturnType<typeof postRows>): boolean {
    for (const row of sizedRows) {
      if (rows[row] > 0 ? reserve(row, rows[row]) : (release(row), true)) continue;
      return false;
    }
    return true;
  }
  function vacate() {
    if (!banks) return;
    destroySized();
    for (const row of sizedRows) release(row);
  }
  function resize(inW: number, inH: number, outW: number, outH: number, bloom: boolean): 'ok' | 'wait' | 'refused' {
    if (disposed) return 'refused';
    if (banks && !pending && size.inW === inW && size.inH === inH && size.outW === outW && size.outH === outH && size.bloom === bloom) return 'ok';
    const rows = postRows(kind, inW, inH, outW, outH, bloom);
    const need = rows.history + rows['previous-z'] + rows.bloom;
    if (!pending && banks && ledger && ledger.used() + need > ledger.capBytes) {
      // Old and new together do not fit: give the old ones back first and draw again once they are free.
      destroySized();
      for (const row of sizedRows) release(row);
    }
    if (!banks && ledger && ledger.used() + need > ledger.capBytes) {
      pending = { inW, inH, outW, outH, bloom };
      if (ledger.pending() > 0) return 'wait';
      // Nothing left to wait for: record the shortfall through the ledger's own refusal.
      reserveSized(rows);
      for (const row of sizedRows) release(row);
      return 'refused';
    }
    pending = null;
    destroySized();
    if (!reserveSized(rows)) { for (const row of sizedRows) release(row); return 'refused'; }
    createSized(inW, inH, outW, outH, bloom);
    return 'ok';
  }

  // Bind groups, rebuilt when the scene's textures or the sized resources change.
  type Groups = {
    color: GPUTexture; motion: GPUTexture; depth: GPUTexture;
    resolve: GPUBindGroup[]; previousZ: GPUBindGroup; accumulate: GPUBindGroup; reduce: GPUBindGroup;
    prefilter: GPUBindGroup[]; down: GPUBindGroup[]; up: GPUBindGroup[]; present: GPUBindGroup[];
  };
  let groups: Groups | null = null;
  const uniformEntry = { binding: 0, resource: { buffer: ubo } };
  function bind(inputs: PostInputs): Groups {
    const b = banks!, color = inputs.color.createView(), motion = inputs.motion.createView(), depth = inputs.depth.createView();
    // Image `i` of the two the kind swaps: its words, or its target.
    const history = (i: number, binding: number): GPUBindGroupEntry => ({ binding, resource: b.words.length ? { buffer: b.words[i] } : b.views[i] });
    const group = (pipeline: GPUComputePipeline | GPURenderPipeline, entries: GPUBindGroupEntry[]) =>
      device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    const resolve = [0, 1].map(write => {
      const entries: GPUBindGroupEntry[] = [uniformEntry, { binding: 1, resource: color }, { binding: 2, resource: motion }, { binding: 3, resource: depth },
        { binding: 4, resource: linear }, { binding: 5, resource: { buffer: previousZ! } }, history(1 - write, 6)];
      if (b.words.length) entries.push(history(write, 7));
      return group(pipes.resolve, entries);
    });
    const bloomOn = bloomViews.length > 0;
    return {
      color: inputs.color, motion: inputs.motion, depth: inputs.depth, resolve,
      previousZ: group(previousZPipe, [uniformEntry, { binding: 1, resource: depth }, { binding: 2, resource: { buffer: previousZ! } }]),
      accumulate: group(accumulatePipe, [uniformEntry, { binding: 1, resource: color }, { binding: 3, resource: { buffer: meter } }]),
      reduce: group(reducePipe, [uniformEntry, { binding: 3, resource: { buffer: meter } }]),
      prefilter: bloomOn ? [0, 1].map(i => group(pipes.prefilter, [uniformEntry, history(i, 1)])) : [],
      down: bloomViews.slice(0, -1).map(view => group(downPipe, [{ binding: 0, resource: view }, { binding: 1, resource: linear }])),
      up: bloomViews.slice(1).map(view => group(upPipe, [{ binding: 0, resource: view }, { binding: 1, resource: linear }])),
      present: [0, 1].map(i => group(pipes.present, [uniformEntry, history(i, 1), { binding: 2, resource: bloomOn ? bloomViews[0] : blackView },
        { binding: 3, resource: linear }, { binding: 4, resource: { buffer: meter } }])),
    };
  }

  // Pass descriptors, reused. Only the view and the timing mark change between frames.
  const colorTarget = (clear: boolean): GPURenderPassColorAttachment => ({ view: blackView, loadOp: clear ? 'clear' : 'load', storeOp: 'store', clearValue: [0, 0, 0, 1] });
  const clearPass: GPURenderPassDescriptor & { colorAttachments: GPURenderPassColorAttachment[] } = { colorAttachments: [colorTarget(true)] };
  const loadPass: GPURenderPassDescriptor & { colorAttachments: GPURenderPassColorAttachment[] } = { colorAttachments: [colorTarget(false)] };
  const computePass: GPUComputePassDescriptor = {};
  function draw(encoder: GPUCommandEncoder, descriptor: typeof clearPass, view: GPUTextureView, pipeline: GPURenderPipeline, group: GPUBindGroup, stamp?: GPURenderPassTimestampWrites) {
    descriptor.colorAttachments[0].view = view;
    descriptor.timestampWrites = stamp;
    const pass = encoder.beginRenderPass(descriptor);
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
    passes++;
  }

  function fill(seed: number) {
    const p = params, j = p.phase % JITTER_PHASES, k = drawn < 0 ? j : drawn;
    data.set(p.invProjection.elements, 0);
    data[16] = size.inW; data[17] = size.inH; data[18] = size.outW; data[19] = size.outH;
    data[20] = JITTER[j * 2]; data[21] = JITTER[j * 2 + 1]; data[22] = JITTER[k * 2]; data[23] = JITTER[k * 2 + 1];
    data[24] = p.reset || !valid ? 1 : 0; data[25] = p.dt; data[26] = p.time; data[27] = sampleGain(size.outW / size.inW, size.outH / size.inH);
    data[28] = p.exposureBase; data[29] = p.bandLo; data[30] = p.bandHi; data[31] = valid || p.exposureMode === EXPOSURE_MODE.fixed ? p.exposureMode : EXPOSURE_MODE.snap;
    // A grade that would leave every colour as it is, is not run: 2 on top of the tone curve's number says so.
    const g = p.gamma, n = p.gain, l = p.lift, lo = p.shadowTint, hi = p.highTint;
    const plain = p.saturation === 1 && g.x === 1 && g.y === 1 && g.z === 1 && n.x === 1 && n.y === 1 && n.z === 1
      && l.x === 0 && l.y === 0 && l.z === 0 && lo.x === 0 && lo.y === 0 && lo.z === 0 && hi.x === 0 && hi.y === 0 && hi.z === 0;
    data[32] = size.bloom ? p.bloom : 0; data[33] = p.vignette; data[34] = p.grain; data[35] = (p.tonemap === 'neutral' ? 1 : 0) + (plain ? 2 : 0);
    data[36] = p.lift.x; data[37] = p.lift.y; data[38] = p.lift.z; data[39] = p.saturation;
    data[40] = 1 / p.gamma.x; data[41] = 1 / p.gamma.y; data[42] = 1 / p.gamma.z; data[43] = p.flash;
    data[44] = p.gain.x; data[45] = p.gain.y; data[46] = p.gain.z; data[47] = p.sharpen;
    data[48] = p.shadowTint.x; data[49] = p.shadowTint.y; data[50] = p.shadowTint.z; data[51] = seed;
    data[52] = p.highTint.x; data[53] = p.highTint.y; data[54] = p.highTint.z; data[55] = p.sharpenFloor;
    device.queue.writeBuffer(ubo, 0, data);
  }

  function render(inputs: PostInputs, target: GPUTextureView, serial: number) {
    if (disposed || !banks) return;
    if (!groups || groups.color !== inputs.color || groups.motion !== inputs.motion || groups.depth !== inputs.depth) groups = bind(inputs);
    // The dither pattern of the history changes every frame.
    fill((serial >>> 0) % 65536);
    const g = groups;
    passes = 0;
    const encoder = device.createCommandEncoder();
    // Every kind writes the history image it did not read. A raster kind draws it.
    const b = banks, write = 1 - bank, tiled = b.words.length > 0;
    if (!tiled) draw(encoder, clearPass, b.views[write], pipes.resolve as GPURenderPipeline, g.resolve[write], timer?.stamp('taau', serial));
    // One compute pass for everything that is not drawn: the meter, the compute resolve, and this frame's depth for
    // the next one. With RGB9E5 it is the chain's first pass, and its start the moment the scene pass finished, which
    // is the time every later pass is measured from. The meter has no pass of its own: one more cost about as much
    // as the metering itself.
    {
      computePass.timestampWrites = timer?.stamp('taau', serial, true);
      const pass = encoder.beginComputePass(computePass);
      pass.setPipeline(accumulatePipe); pass.setBindGroup(0, g.accumulate);
      pass.dispatchWorkgroups(Math.ceil(size.inW / (METER.stride * 8)), Math.ceil(size.inH / (METER.stride * 8)));
      if (tiled) {
        pass.setPipeline(pipes.resolve as GPUComputePipeline); pass.setBindGroup(0, g.resolve[write]);
        pass.dispatchWorkgroups(Math.ceil(size.inW / GROUP[0]), Math.ceil(size.inH / GROUP[1]));
      }
      pass.setPipeline(reducePipe); pass.setBindGroup(0, g.reduce);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(previousZPipe); pass.setBindGroup(0, g.previousZ);
      pass.dispatchWorkgroups(Math.ceil(Math.ceil(size.inW / 2) / 8), Math.ceil(size.inH / 8));
      pass.end(); passes++;
    }
    if (bloomViews.length) {
      // The scope ends with the last pass of the pyramid.
      const last = bloomViews.length - 1;
      draw(encoder, clearPass, bloomViews[0], pipes.prefilter, g.prefilter[write], last === 0 ? timer?.stamp('bloom', serial) : undefined);
      for (let i = 1; i <= last; i++) draw(encoder, clearPass, bloomViews[i], downPipe, g.down[i - 1]);
      for (let i = last - 1; i >= 0; i--) draw(encoder, loadPass, bloomViews[i], upPipe, g.up[i], i === 0 ? timer?.stamp('bloom', serial) : undefined);
    }
    draw(encoder, clearPass, target, pipes.present, g.present[write], timer?.stamp('present', serial));
    device.queue.submit([encoder.finish()]);
    bank = write; valid = true; drawn = params.phase % JITTER_PHASES;
  }

  return {
    get kind() { return kind; }, params, size, resize, vacate, render,
    get bank() { return bank; }, get passes() { return passes; },
    async setKind(next) {
      if (disposed) return false;
      if (next === kind) return true;
      if (next === 'rg11b10' && !device.features.has('rg11b10ufloat-renderable')) return false;
      const nextPipes = await pipesFor(next);
      if (disposed) return false;
      const had = banks ? { ...size } : null;
      destroySized();
      for (const row of sizedRows) release(row);
      kind = next; pipes = nextPipes;
      if (had) pending = had;
      return true;
    },
    async readMeter() {
      const bytes = 16;
      if (ledger && !ledger.reserve(name('meter-readback'), bytes, owner)) return new Float32Array(4);
      const staging = make('meter-readback', () => device.createBuffer({ size: bytes, usage: BUF.MAP_READ | BUF.COPY_DST }));
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(meter, METER.bins * 4, staging, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(BUF.MAP_READ);
      const out = new Float32Array(staging.getMappedRange().slice(0));
      staging.unmap(); staging.destroy();
      ledger?.release(name('meter-readback'));
      return out;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      destroySized();
      for (const row of sizedRows) release(row);
      ubo.destroy(); meter.destroy(); black.destroy();
      for (const row of Object.keys(POST_FIXED_ROWS)) release(row);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// History storage fixture (amendment A1): the same moving log ramp through each kind of history, compared in display
// codes against half-float history. It answers one question: does 4 B per pixel of history lose what the eye can see?

/**
 * The picture: 1024×256, luminance 2^(minEV + spanEV * x / 1023) left to right, in four 64-row bands of different hue.
 * It pans by `pan` output pixels a frame, or stands still; `warm` frames are discarded, `measured` frames compared.
 */
export const HISTORY_FIXTURE = {
  width: 1024, height: 256, minEV: -14, spanEV: 13, pan: 0.25, warm: 120, measured: 120,
  bands: [[1, 1, 1], [0.5, 1, 0.25], [0.72, 1.02, 1.28], [1, 0.60, 0.37]],
  /** Output pixels per internal pixel on an axis: the full-quality tier, and Smooth. The gate runs both. */
  scales: [1.5, 2],
  /** Limits a kind must meet: 99th percentile error in display codes, and pixels a plateau may add where the reference moves by two codes. */
  p99: 2, plateau: 4,
  /**
   * Rows this close to where two bands meet are also counted apart (FixtureRow.excessInside leaves them out). The
   * resolve draws a hue edge with a comb of about a third of a display code from column to column, in the reference
   * too, so its runs there are short and a run of the test's is longer by comparison. The limits hold for every row.
   */
  edge: 3,
} as const;

export interface FixtureRow {
  kind: HistoryKind; motion: 'pan' | 'still';
  /** Output pixels per internal pixel on an axis. */
  scale: number;
  /** Absolute error against the reference in 8-bit display codes, the largest of the three channels per pixel. */
  p99: number; max: number; mean: number;
  /**
   * Added plateaus: runs of one luminance code across which the reference changes by two codes or more, and that are
   * more than the limit longer than the reference's own longest run inside them. `longestPlateau` is the largest
   * such excess in pixels.
   */
  plateaus: number; longestPlateau: number;
  /** Every run longer than the limit across which the reference changes by two codes or more, added or not. */
  runs: number;
  /**
   * How close the kind came: runs across which the reference changes by two codes or more, counted by the pixels
   * they are longer than the reference's own longest run inside them (index 0: not longer; the last index: that
   * many or more). A plateau is a run counted past the limit.
   */
  excess: number[];
  /** The same count without the rows next to a band edge (HISTORY_FIXTURE.edge): the smooth ramp alone. */
  excessInside: number[];
  /** The most pixels any counted run is longer than the reference's own. The gate allows the limit. */
  longestExcess: number;
  /** Mean change of the error from one frame to the next, in display codes: the shimmer the storage adds. */
  flicker: number;
  /** Mean luminance error where the reference shows codes 1 to 32, in display codes: the dark tones. */
  dark: number;
  pass: boolean;
}
/** Length of FixtureRow.excess. */
export const EXCESS_BINS = 12;
/** FixtureRow.dark looks at pixels the reference shows at luminance codes 1 to this. */
const DARK_CODES = 32;

/**
 * Error and banding of one frame of `test` against `reference` (RGBA8, rows of `width`). Adds to `histogram`
 * (256 bins of the per-pixel error). A plateau is a run of one luminance code along a row. It counts as added when
 * the reference changes by two codes or more from its first pixel to its last and it is more than `limit` pixels
 * longer than the longest run of the reference inside it: the reference's own steps are not held against the test,
 * and neither is a step that lands one pixel early or late. `excess` counts runs by how much longer they are
 * (FixtureRow.excess); `inside` counts the same for the rows it has.
 */
export function compareDisplayCodes(
  test: Uint8Array, reference: Uint8Array, width: number, height: number, histogram: Float64Array, limit: number = HISTORY_FIXTURE.plateau,
  excess?: Float64Array, inside?: { excess: Float64Array; has(y: number): boolean },
): { plateaus: number; longest: number; runs: number } {
  let plateaus = 0, longest = 0, runs = 0;
  const code = (a: Uint8Array, i: number) => Math.round(0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2]);
  for (let y = 0; y < height; y++) {
    let start = 0, held = -1;
    for (let x = 0; x <= width; x++) {
      const i = (y * width + x) * 4;
      if (x < width) histogram[Math.max(Math.abs(test[i] - reference[i]), Math.abs(test[i + 1] - reference[i + 1]), Math.abs(test[i + 2] - reference[i + 2]))]++;
      const now = x < width ? code(test, i) : -2;
      if (now === held) continue;
      const length = x - start;
      // Short runs are looked at only for the count of how close the kind came.
      if (held >= 0 && (length > limit || ((excess || inside) && length > 1))) {
        const a = (y * width + start) * 4, b = (y * width + x - 1) * 4;
        if (Math.abs(code(reference, b) - code(reference, a)) >= 2) {
          if (length > limit) runs++;
          let own = 0, run = 0, last = -1;
          for (let k = a; k <= b; k += 4) { const c = code(reference, k); run = c === last ? run + 1 : 1; last = c; if (run > own) own = run; }
          if (excess) excess[Math.min(excess.length - 1, Math.max(0, length - own))]++;
          if (inside?.has(y)) inside.excess[Math.min(inside.excess.length - 1, Math.max(0, length - own))]++;
          if (length - own > limit) { plateaus++; longest = Math.max(longest, length - own); }
        }
      }
      start = x; held = now;
    }
  }
  return { plateaus, longest, runs };
}

/** Smallest code such that at least `p` of the histogram's mass lies at or below it. */
export function histogramPercentile(histogram: Float64Array, p: number): number {
  let total = 0;
  for (const n of histogram) total += n;
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) { seen += histogram[i]; if (seen >= p * total) return i; }
  return histogram.length - 1;
}

const FIXTURE_WGSL = /* wgsl */`
struct Shot { size: vec2f, jitter: vec2f, offset: f32, step: f32, depth: f32, pad: f32 }
@group(0) @binding(0) var<uniform> shot: Shot;
${TRIANGLE_WGSL}
struct Out { @location(0) color: vec4f, @location(1) motion: vec4f }
@fragment fn main(@builtin(position) at: vec4f) -> Out {
  // The scene point this jittered sample sees, then the picture ${HISTORY_FIXTURE.pan} px further along each frame.
  let uv = (at.xy - shot.jitter) / shot.size;
  let x = clamp(uv.x * ${f(HISTORY_FIXTURE.width)} - shot.offset, 0.0, ${f(HISTORY_FIXTURE.width - 1)});
  let y = exp2(${f(HISTORY_FIXTURE.minEV)} + ${f(HISTORY_FIXTURE.spanEV)} * x / ${f(HISTORY_FIXTURE.width - 1)});
  let band = i32(clamp(uv.y * 4.0, 0.0, 3.0));
  let hues = array<vec3f, 4>(${HISTORY_FIXTURE.bands.map(b => `vec3f(${b.map(f).join(', ')})`).join(', ')});
  var o: Out;
  o.color = vec4f(hues[band] * y, 1.0);
  o.motion = vec4f(shot.step / ${f(HISTORY_FIXTURE.width)}, 0.0, shot.depth, 0.0);
  return o;
}`;

/**
 * Runs the fixture on `device` and returns one row per scale, kind and motion. A scale is output pixels per internal
 * pixel on an axis; the gate is every scale of HISTORY_FIXTURE.scales. Reserves everything it creates in `ledger`
 * and releases it at the end of each scale.
 */
export async function runHistoryFixture(device: GPUDevice, ledger: GpuLedger | null, kinds: HistoryKind[] = ['rgb9e5', 'rg11b10'], scales: number | readonly number[] = HISTORY_FIXTURE.scales): Promise<FixtureRow[]> {
  const rows: FixtureRow[] = [];
  for (const scale of typeof scales === 'number' ? [scales] : scales) rows.push(...await runFixtureAt(device, ledger, kinds, scale));
  return rows;
}
async function runFixtureAt(device: GPUDevice, ledger: GpuLedger | null, kinds: HistoryKind[], scale: number): Promise<FixtureRow[]> {
  const F = HISTORY_FIXTURE, W = F.width, H = F.height, inW = Math.round(W / scale), inH = Math.round(H / scale);
  const usable = kinds.filter(k => k !== 'fp16' && (k !== 'rg11b10' || device.features.has('rg11b10ufloat-renderable')));
  const all: HistoryKind[] = ['fp16', ...usable];
  const bytes = inW * inH * 20 + 32 + all.length * W * H * 8;
  if (ledger && !ledger.reserve('fixture:targets', bytes, 'core')) throw new Error('No GPU memory for the history fixture');
  const make = <R>(fn: () => R): R => (ledger ? ledger.within('fixture:targets', 'core', fn) : fn());
  const targets = make(() => ['rgba16float', 'rgba16float', 'depth32float'].map(format => device.createTexture({ size: [inW, inH], format: format as GPUTextureFormat, usage: TEX.TARGET | TEX.BINDING })));
  const [color, motion, depth] = targets;
  const shot = make(() => device.createBuffer({ size: 32, usage: BUF.UNIFORM | BUF.COPY_DST })), shotData = new Float32Array(8);
  const module = device.createShaderModule({ code: FIXTURE_WGSL });
  const source = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'main', targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }] },
    depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always' },
  });
  const sourceGroup = device.createBindGroup({ layout: source.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: shot } }] });
  const sourcePass: GPURenderPassDescriptor = {
    colorAttachments: [color, motion].map(t => ({ view: t.createView(), loadOp: 'clear' as const, storeOp: 'store' as const })),
    depthStencilAttachment: { view: depth.createView(), depthClearValue: 0.5, depthLoadOp: 'clear', depthStoreOp: 'store' },
  };
  const Z = 10;
  const chains = [], outputs: GPUTexture[] = [], readbacks: GPUBuffer[] = [];
  try {
    for (const kind of all) {
      const post = await createPost(device, ledger, null, { format: 'rgba8unorm', kind, prefix: `fixture-${kind}:` });
      if (post.resize(inW, inH, W, H, false) !== 'ok') throw new Error(`No GPU memory for the ${kind} fixture chain`);
      // Depth 0.5 is ten metres with this matrix, and so is the motion attachment's prediction: history is never rejected.
      post.params.invProjection.set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -Z, 0, 0, 0, 1);
      Object.assign(post.params, { exposureMode: EXPOSURE_MODE.fixed, exposureBase: 1, bloom: 0, grain: 0, vignette: 0, tonemap: 'agx' });
      chains.push(post);
      outputs.push(make(() => device.createTexture({ size: [W, H], format: 'rgba8unorm', usage: TEX.TARGET | TEX.COPY_SRC })));
      readbacks.push(make(() => device.createBuffer({ size: W * H * 4, usage: BUF.MAP_READ | BUF.COPY_DST })));
    }
    const views = outputs.map(t => t.createView());
    const rows: FixtureRow[] = [];
    const lumaCode = (a: Uint8Array, i: number) => Math.round(0.2126 * a[i] + 0.7152 * a[i + 1] + 0.0722 * a[i + 2]);
    const bandRows = H / F.bands.length;
    const awayFromEdges = (y: number) => y % bandRows >= F.edge && y % bandRows < bandRows - F.edge;
    for (const kinetic of ['pan', 'still'] as const) {
      const histograms = usable.map(() => new Float64Array(256)), bands = usable.map(() => ({ plateaus: 0, longest: 0, runs: 0 }));
      const excess = usable.map(() => new Float64Array(EXCESS_BINS)), before = usable.map(() => new Int16Array(W * H));
      const inside = usable.map(() => ({ excess: new Float64Array(EXCESS_BINS), has: awayFromEdges }));
      const flicker = usable.map(() => ({ sum: 0, n: 0 })), dark = usable.map(() => ({ sum: 0, n: 0 }));
      for (let frame = 0; frame < F.warm + F.measured; frame++) {
        const phase = frame % JITTER_PHASES, step = kinetic === 'pan' ? F.pan : 0;
        shotData.set([inW, inH, JITTER[phase * 2], JITTER[phase * 2 + 1], step * frame, step, Z, 0]);
        device.queue.writeBuffer(shot, 0, shotData);
        const encoder = device.createCommandEncoder(), pass = encoder.beginRenderPass(sourcePass);
        pass.setPipeline(source); pass.setBindGroup(0, sourceGroup); pass.draw(3); pass.end();
        device.queue.submit([encoder.finish()]);
        chains.forEach((post, i) => {
          Object.assign(post.params, { phase, reset: frame === 0, dt: 1 / 60, time: 0 });
          post.render({ color, motion, depth }, views[i], frame);
        });
        if (frame < F.warm) continue;
        const copy = device.createCommandEncoder();
        outputs.forEach((t, i) => copy.copyTextureToBuffer({ texture: t }, { buffer: readbacks[i], bytesPerRow: W * 4 }, [W, H]));
        device.queue.submit([copy.finish()]);
        await Promise.all(readbacks.map(b => b.mapAsync(BUF.MAP_READ)));
        const pixels = readbacks.map(b => new Uint8Array(b.getMappedRange()));
        usable.forEach((_, i) => {
          const r = compareDisplayCodes(pixels[i + 1], pixels[0], W, H, histograms[i], F.plateau, excess[i], inside[i]);
          bands[i].plateaus += r.plateaus; bands[i].longest = Math.max(bands[i].longest, r.longest); bands[i].runs += r.runs;
          const test = pixels[i + 1], reference = pixels[0], last = before[i], first = frame === F.warm;
          for (let y = 0, k = 0; y < H; y++) {
            for (let x = 0; x < W; x++, k++) {
              const shown = lumaCode(reference, k * 4), error = lumaCode(test, k * 4) - shown;
              if (!first) { flicker[i].sum += Math.abs(error - last[k]); flicker[i].n++; }
              if (shown >= 1 && shown <= DARK_CODES) { dark[i].sum += Math.abs(error); dark[i].n++; }
              last[k] = error;
            }
          }
        });
        for (const b of readbacks) b.unmap();
      }
      usable.forEach((kind, i) => {
        const h = histograms[i];
        let total = 0, sum = 0, max = 0;
        h.forEach((n, code) => { total += n; sum += n * code; if (n > 0) max = code; });
        const p99 = histogramPercentile(h, 0.99);
        // Past the last bin a run is a plateau, and its length is in `longest`.
        let longestExcess = bands[i].longest;
        excess[i].forEach((n, pixels) => { if (n > 0 && pixels > longestExcess) longestExcess = pixels; });
        rows.push({ kind, motion: kinetic, scale, p99, max, mean: sum / total, plateaus: bands[i].plateaus, longestPlateau: bands[i].longest, runs: bands[i].runs,
          excess: [...excess[i]], excessInside: [...inside[i].excess], longestExcess,
          flicker: flicker[i].sum / Math.max(1, flicker[i].n), dark: dark[i].sum / Math.max(1, dark[i].n),
          pass: p99 <= F.p99 && bands[i].plateaus === 0 });
      });
    }
    return rows;
  } finally {
    for (const post of chains) post.dispose();
    for (const t of [...targets, ...outputs]) t.destroy();
    for (const b of readbacks) b.destroy();
    shot.destroy();
    ledger?.release('fixture:targets');
  }
}
