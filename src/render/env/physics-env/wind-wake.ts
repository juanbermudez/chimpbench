// Toroidal 128 x 128 wake field over 64 m around the focus, plus the shared
// ambient curl-noise wind.
//
// The grid stores only actor wakes: RG signed displacement, B trample, A gust
// memory. Ambient wind is added once at sampling, so it can never feed back
// into the stored wake. Cells are absolute integer coordinates; the physical
// slot is modPositive(cell, 128), so recentering moves no data and only
// clears lanes that newly enter the window.

import type { PackedRows } from '../env-contract';
import type { EnvGate } from './index';

export const WIND_N = 128;
export const WIND_CELL_M = 0.5;
export const WIND_SPAN_M = WIND_N * WIND_CELL_M;
export const WIND_WORKGROUP = 8;
export const WIND_DISPATCH = WIND_N / WIND_WORKGROUP;
export const WAKE_HOLD_S = 4.5;
/** Fraction left after WAKE_HOLD_S of release: exp(-ln(20)) = 1/20. */
export const WAKE_RESIDUAL = 0.05;
export const WAKE_ZERO = 0.01;
export const WAKE_MAX_M = 1.35;
export const WAKE_VELOCITY_GAIN = 0.35;
export const WIND_EDGE_BLEND_M = 2;
export const NOISE_LOW = 0.018, NOISE_HIGH = 0.065;
export const CURL_GAIN = 0.22;
export const SHELTER_OPEN = 1.35, SHELTER_DENSE = 0.45;
export const BEND_MAX = 1.32;
export const WEBGL_BEND_SOURCES = 24;
const WAKE_STRIDE = 8;
const SPEED_REF = 4.5;

export function modPositive(a: number, n: number): number { return ((a % n) + n) % n; }
function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
/** Multiplier for one step of dt seconds; the product over 4.5 s is exactly 0.05. */
export const WAKE_DECAY_RATE = Math.log(20) / WAKE_HOLD_S;
export function wakeDecay(dt: number): number { return Math.exp(-WAKE_DECAY_RATE * dt); }
export function windOrigin(focus: number): number { return Math.floor(focus / WIND_CELL_M) - WIND_N / 2; }

// Ambient stream function: two octaves of three fixed plane waves each, so the
// CPU and WGSL versions are the same closed form with analytic derivatives.
const DIRS = [0, 2.0943951, 4.1887902, 0.5235988, 2.6179939, 4.712389];
const PHASES = [0.37, 1.91, 4.05, 2.71, 5.33, 0.88];
const AMPS = [0.22, 0.22, 0.22, 0.113, 0.113, 0.113];

/** Mutable 4-vector output reused by callers. */
export interface Vec4Out { x: number; y: number; z: number; w: number }
export interface AmbientWind {
  /** Unit wind direction on XZ. */
  dirX: number;
  dirZ: number;
  /** Strength in [0,1] (EnvState.wind). */
  strength: number;
  /** Drift speed of the noise along the wind in m/s. */
  drift: number;
}

/**
 * Ambient lean at (x,z): wind direction times strength plus curl noise, scaled
 * by shelter (1.35 open to 0.45 under full cover). W carries gust strength.
 */
export function ambientWind(x: number, z: number, t: number, cover: number, w: AmbientWind, out: Vec4Out): Vec4Out {
  const px = x - w.dirX * w.drift * t, pz = z - w.dirZ * w.drift * t;
  let psi = 0, dpx = 0, dpz = 0;
  for (let i = 0; i < 6; i++) {
    const f = (i < 3 ? NOISE_LOW : NOISE_HIGH) * 2 * Math.PI;
    const cx = Math.cos(DIRS[i]), cz = Math.sin(DIRS[i]);
    const arg = f * (px * cx + pz * cz) + PHASES[i];
    psi += AMPS[i] * Math.sin(arg);
    const d = AMPS[i] * f * Math.cos(arg);
    dpx += d * cx; dpz += d * cz;
  }
  const c = Math.min(1, Math.max(0, cover)), shelter = SHELTER_OPEN + (SHELTER_DENSE - SHELTER_OPEN) * c;
  out.x = (w.dirX * w.strength + dpz * CURL_GAIN * w.strength) * shelter;
  out.z = (w.dirZ * w.strength - dpx * CURL_GAIN * w.strength) * shelter;
  out.y = 0;
  out.w = Math.max(0, w.strength * (0.5 + 0.5 * psi)) * shelter;
  return out;
}

export const AMBIENT_WIND_WGSL = /* wgsl */`
struct AmbientWind { dir: vec2f, strength: f32, drift: f32 }
var<private> AMB_DIRS: array<f32, 6> = array<f32, 6>(0.0, 2.0943951, 4.1887902, 0.5235988, 2.6179939, 4.712389);
var<private> AMB_PHASES: array<f32, 6> = array<f32, 6>(0.37, 1.91, 4.05, 2.71, 5.33, 0.88);
var<private> AMB_AMPS: array<f32, 6> = array<f32, 6>(0.22, 0.22, 0.22, 0.113, 0.113, 0.113);
fn ambientWind(xz: vec2f, t: f32, cover: f32, w: AmbientWind) -> vec4f {
  let p = xz - w.dir * w.drift * t;
  var psi = 0.0;
  var dp = vec2f(0.0);
  for (var i = 0u; i < 6u; i++) {
    let f = select(${NOISE_HIGH}, ${NOISE_LOW}, i < 3u) * 6.283185307;
    let c = vec2f(cos(AMB_DIRS[i]), sin(AMB_DIRS[i]));
    let arg = f * dot(p, c) + AMB_PHASES[i];
    psi += AMB_AMPS[i] * sin(arg);
    dp += AMB_AMPS[i] * f * cos(arg) * c;
  }
  let shelter = mix(${SHELTER_OPEN}, ${SHELTER_DENSE}, clamp(cover, 0.0, 1.0));
  let lean = (w.dir * w.strength + vec2f(dp.y, -dp.x) * ${CURL_GAIN} * w.strength) * shelter;
  return vec4f(lean.x, 0.0, lean.y, max(0.0, w.strength * (0.5 + 0.5 * psi)) * shelter);
}
`;

/**
 * Wake field compute kernel. One thread per physical slot, 8x8 groups,
 * dispatched 16x16. Recenter, decay and stamping happen in one pass: a slot
 * whose represented cell was outside the old rectangle starts from zero.
 */
export const WIND_KERNEL_WGSL = /* wgsl */`
struct WindParams {
  origin: vec2i,
  oldOrigin: vec2i,
  decay: f32,
  wakeCount: u32,
  flags: u32,       // bit 0 previous valid, bit 1 suppressed
  impulse: f32,
}
@group(0) @binding(0) var<uniform> P: WindParams;
@group(0) @binding(1) var<storage, read> wakes: array<vec4f>;
@group(0) @binding(2) var prevField: texture_2d<f32>;
@group(0) @binding(3) var nextField: texture_storage_2d<rgba16float, write>;

fn modPositive(a: i32, n: i32) -> i32 { return ((a % n) + n) % n; }

@compute @workgroup_size(${WIND_WORKGROUP}, ${WIND_WORKGROUP}, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let slot = vec2i(gid.xy);
  if (any(slot >= vec2i(${WIND_N}))) { return; }
  let cell = P.origin + vec2i(modPositive(slot.x - P.origin.x, ${WIND_N}), modPositive(slot.y - P.origin.y, ${WIND_N}));
  let inOld = (P.flags & 1u) != 0u && all(cell >= P.oldOrigin) && all(cell < P.oldOrigin + vec2i(${WIND_N}));
  var v = select(vec4f(0.0), textureLoad(prevField, slot, 0), inOld);
  if ((P.flags & 2u) != 0u) { v = vec4f(0.0); }
  v *= P.decay;
  if (length(v.xy) < ${WAKE_ZERO}) { v = vec4f(0.0, 0.0, v.zw); }
  if (v.z < ${WAKE_ZERO}) { v.z = 0.0; }
  if (v.w < ${WAKE_ZERO}) { v.w = 0.0; }
  let p = (vec2f(cell) + 0.5) * ${WIND_CELL_M};
  let n = select(P.wakeCount, 0u, (P.flags & 2u) != 0u || P.impulse <= 0.0);
  for (var i = 0u; i < n; i++) {
    let seg = wakes[2u * i];
    let mv = wakes[2u * i + 1u];
    let r = mv.z;
    let ab = seg.zw - seg.xy;
    let t = clamp(dot(p - seg.xy, ab) / max(dot(ab, ab), 1e-4), 0.0, 1.0);
    let rel = p - (seg.xy + ab * t);
    let d = length(rel);
    if (d >= 1.45 * r) { continue; }
    let fall = 1.0 - smoothstep(0.25 * r, 1.45 * r, d);
    let speed = length(mv.xy);
    let outward = select(vec2f(0.0), rel / d, d > 1e-6);
    var disp = fall * (outward + ${WAKE_VELOCITY_GAIN} * mv.xy / max(1.0, speed)) * mv.w * P.impulse;
    let m = length(disp);
    if (m > ${WAKE_MAX_M}) { disp *= ${WAKE_MAX_M} / m; }
    if (dot(disp, disp) > dot(v.xy, v.xy)) { v = vec4f(disp, v.zw); }
    v.z = max(v.z, fall * mv.w * P.impulse);
    v.w = max(v.w, fall * mv.w * P.impulse * min(1.0, speed / ${SPEED_REF}));
  }
  textureStore(nextField, slot, v);
}
`;

/** CPU reference for the wake field. The WebGPU path runs WIND_KERNEL_WGSL. */
export class WindWake {
  readonly data = new Float32Array(WIND_N * WIND_N * 4);
  /** Previous frame's field and origin, for previous-position geometry. */
  readonly previous = new Float32Array(WIND_N * WIND_N * 4);
  ox = 0;
  oz = 0;
  prevOx = 0;
  prevOz = 0;
  valid = false;

  /** Move the window so it is centred on the focus. Keeps the overlap. */
  recenter(focusX: number, focusZ: number): void {
    const nx = windOrigin(focusX), nz = windOrigin(focusZ);
    if (!this.valid) {
      this.data.fill(0);
      this.ox = nx; this.oz = nz; this.valid = true;
      return;
    }
    const dx = nx - this.ox, dz = nz - this.oz;
    if (Math.abs(dx) >= WIND_N || Math.abs(dz) >= WIND_N) {
      this.data.fill(0);
    } else {
      // Newly exposed columns are [old+N, new+N) moving +, [new, old) moving -.
      const c0 = dx > 0 ? this.ox + WIND_N : nx, c1 = dx > 0 ? nx + WIND_N : this.ox;
      for (let c = c0; c < c1; c++) this.clearColumn(modPositive(c, WIND_N));
      const r0 = dz > 0 ? this.oz + WIND_N : nz, r1 = dz > 0 ? nz + WIND_N : this.oz;
      for (let r = r0; r < r1; r++) this.clearRow(modPositive(r, WIND_N));
    }
    this.ox = nx; this.oz = nz;
  }

  /** One frame: snapshot previous, recenter, decay, then stamp this frame's wakes. */
  step(wakes: PackedRows, gate: EnvGate, focusX: number, focusZ: number): void {
    this.previous.set(this.data);
    this.prevOx = this.ox; this.prevOz = this.oz;
    if (gate.reset || gate.suppressed) this.valid = false;
    this.recenter(focusX, focusZ);
    this.decay(wakeDecay(gate.dt));
    if (!gate.suppressed && gate.impulseScale > 0) {
      const n = Math.min(wakes.count, wakes.data.length / WAKE_STRIDE);
      for (let i = 0; i < n; i++) this.stamp(wakes.data, i * WAKE_STRIDE, gate.impulseScale);
    }
    if (gate.reset) {
      this.previous.set(this.data);
      this.prevOx = this.ox; this.prevOz = this.oz;
    }
  }

  decay(f: number): void {
    const d = this.data;
    for (let i = 0; i < d.length; i += 4) {
      const x = d[i] * f, z = d[i + 1] * f, b = d[i + 2] * f, a = d[i + 3] * f;
      const small = x * x + z * z < WAKE_ZERO * WAKE_ZERO;
      d[i] = small ? 0 : x; d[i + 1] = small ? 0 : z;
      d[i + 2] = b < WAKE_ZERO ? 0 : b; d[i + 3] = a < WAKE_ZERO ? 0 : a;
    }
  }

  /** Capsule wake: ax,az,bx,bz, vx,vz,radius,strength at offset o. */
  stamp(rows: Float32Array, o: number, scale: number): void {
    const ax = rows[o], az = rows[o + 1], bx = rows[o + 2], bz = rows[o + 3];
    const vx = rows[o + 4], vz = rows[o + 5], r = rows[o + 6], strength = rows[o + 7] * scale;
    if (!(r > 0) || !(strength > 0) || !Number.isFinite(ax + az + bx + bz + vx + vz)) return;
    const reach = 1.45 * r, abx = bx - ax, abz = bz - az, len2 = Math.max(abx * abx + abz * abz, 1e-4);
    const speed = Math.sqrt(vx * vx + vz * vz), vs = WAKE_VELOCITY_GAIN / Math.max(1, speed);
    const gust = Math.min(1, speed / SPEED_REF);
    const c0 = Math.max(this.ox, Math.floor((Math.min(ax, bx) - reach) / WIND_CELL_M));
    const c1 = Math.min(this.ox + WIND_N - 1, Math.floor((Math.max(ax, bx) + reach) / WIND_CELL_M));
    const r0 = Math.max(this.oz, Math.floor((Math.min(az, bz) - reach) / WIND_CELL_M));
    const r1 = Math.min(this.oz + WIND_N - 1, Math.floor((Math.max(az, bz) + reach) / WIND_CELL_M));
    const d = this.data;
    for (let cz = r0; cz <= r1; cz++) {
      const pz = (cz + 0.5) * WIND_CELL_M, row = modPositive(cz, WIND_N) * WIND_N;
      for (let cx = c0; cx <= c1; cx++) {
        const px = (cx + 0.5) * WIND_CELL_M;
        const t = Math.min(1, Math.max(0, ((px - ax) * abx + (pz - az) * abz) / len2));
        const rx = px - (ax + abx * t), rz = pz - (az + abz * t), dist = Math.sqrt(rx * rx + rz * rz);
        if (dist >= reach) continue;
        const fall = 1 - smoothstep(0.25 * r, reach, dist);
        const ox = dist > 1e-6 ? rx / dist : 0, oz = dist > 1e-6 ? rz / dist : 0;
        let dx = fall * (ox + vs * vx) * strength, dz = fall * (oz + vs * vz) * strength;
        const m = Math.sqrt(dx * dx + dz * dz);
        if (m > WAKE_MAX_M) { dx *= WAKE_MAX_M / m; dz *= WAKE_MAX_M / m; }
        const i = (row + modPositive(cx, WIND_N)) * 4;
        if (dx * dx + dz * dz > d[i] * d[i] + d[i + 1] * d[i + 1]) { d[i] = dx; d[i + 1] = dz; }
        d[i + 2] = Math.max(d[i + 2], fall * strength);
        d[i + 3] = Math.max(d[i + 3], fall * strength * gust);
      }
    }
  }

  /** Stored value at an absolute cell, or zero outside the window. */
  cell(cx: number, cz: number, out: Vec4Out, previous = false): Vec4Out {
    const ox = previous ? this.prevOx : this.ox, oz = previous ? this.prevOz : this.oz;
    if (!this.valid || cx < ox || cx >= ox + WIND_N || cz < oz || cz >= oz + WIND_N) {
      out.x = out.y = out.z = out.w = 0;
      return out;
    }
    const d = previous ? this.previous : this.data;
    const i = (modPositive(cz, WIND_N) * WIND_N + modPositive(cx, WIND_N)) * 4;
    out.x = d[i]; out.z = d[i + 1]; out.y = d[i + 2]; out.w = d[i + 3];
    return out;
  }

  private readonly tap = { x: 0, y: 0, z: 0, w: 0 };
  private readonly amb = { x: 0, y: 0, z: 0, w: 0 };

  /**
   * Bilinear wake at cell centres, masked outside the window and blended to
   * zero over the outer 2 m. Out: x,z displacement, y trample, w gust.
   */
  sampleWake(x: number, z: number, out: Vec4Out, previous = false): Vec4Out {
    out.x = out.y = out.z = out.w = 0;
    if (!this.valid) return out;
    const ox = (previous ? this.prevOx : this.ox) * WIND_CELL_M, oz = (previous ? this.prevOz : this.oz) * WIND_CELL_M;
    const edge = Math.min(x - ox, ox + WIND_SPAN_M - x, z - oz, oz + WIND_SPAN_M - z);
    const mask = Math.min(1, Math.max(0, edge / WIND_EDGE_BLEND_M));
    if (mask <= 0) return out;
    const fx = x / WIND_CELL_M - 0.5, fz = z / WIND_CELL_M - 0.5;
    const cx = Math.floor(fx), cz = Math.floor(fz), tx = fx - cx, tz = fz - cz;
    for (let k = 0; k < 4; k++) {
      const ix = cx + (k & 1), iz = cz + (k >> 1);
      const w = ((k & 1) ? tx : 1 - tx) * ((k >> 1) ? tz : 1 - tz) * mask;
      this.cell(ix, iz, this.tap, previous);
      out.x += this.tap.x * w; out.y += this.tap.y * w; out.z += this.tap.z * w; out.w += this.tap.w * w;
    }
    return out;
  }

  /** Wake plus ambient, added only here so ambient never enters the grid. */
  sample(x: number, z: number, t: number, cover: number, wind: AmbientWind, out: Vec4Out, previous = false): Vec4Out {
    this.sampleWake(x, z, out, previous);
    ambientWind(x, z, t, cover, wind, this.amb);
    out.x += this.amb.x; out.z += this.amb.z; out.w += this.amb.w;
    return out;
  }

  private clearColumn(slot: number): void {
    for (let r = 0; r < WIND_N; r++) this.data.fill(0, (r * WIND_N + slot) * 4, (r * WIND_N + slot) * 4 + 4);
  }
  private clearRow(slot: number): void {
    this.data.fill(0, slot * WIND_N * 4, (slot + 1) * WIND_N * 4);
  }
}

export interface BendOut { along: number; up: number; angle: number }

export function bendTheta(displacement: number, trample: number): number {
  return Math.min(BEND_MAX, Math.max(0, displacement * (0.75 + 0.55 * trample)));
}

/**
 * Circular-arc bend of a straight blade of rest length L at arclength s. The
 * neutral axis keeps its length: `along` is offset in the push direction,
 * `up` the height, `angle` the rotation to apply to cross-sections and normals.
 */
export function bendBlade(displacement: number, trample: number, L: number, s: number, out: BendOut): BendOut {
  const theta = bendTheta(displacement, trample), kappa = theta / L;
  if (kappa < 1e-6) {
    out.along = 0.5 * kappa * s * s; out.up = s; out.angle = kappa * s;
    return out;
  }
  out.along = (1 - Math.cos(kappa * s)) / kappa;
  out.up = Math.sin(kappa * s) / kappa;
  out.angle = kappa * s;
  return out;
}

/**
 * Bend a pre-curved polyline (xyz triples, root first) by rotating each rest
 * segment about up x push by kappa * s at its midpoint. Segment lengths are
 * unchanged and the root stays pinned.
 */
export function bendPolyline(rest: Float32Array, count: number, pushX: number, pushZ: number,
                             trample: number, out: Float32Array): void {
  let L = 0;
  for (let k = 1; k < count; k++) {
    L += Math.sqrt((rest[3 * k] - rest[3 * k - 3]) ** 2 + (rest[3 * k + 1] - rest[3 * k - 2]) ** 2 + (rest[3 * k + 2] - rest[3 * k - 1]) ** 2);
  }
  const mag = Math.sqrt(pushX * pushX + pushZ * pushZ);
  out[0] = rest[0]; out[1] = rest[1]; out[2] = rest[2];
  const kappa = L > 0 ? bendTheta(mag, trample) / L : 0;
  // Rotation axis n = up x push = (pz, 0, -px) for unit push.
  const px = mag > 1e-9 ? pushX / mag : 0, pz = mag > 1e-9 ? pushZ / mag : 0;
  const nx = pz, nz = -px;
  let s = 0;
  for (let k = 1; k < count; k++) {
    const tx = rest[3 * k] - rest[3 * k - 3], ty = rest[3 * k + 1] - rest[3 * k - 2], tz = rest[3 * k + 2] - rest[3 * k - 1];
    const seg = Math.sqrt(tx * tx + ty * ty + tz * tz), a = kappa * (s + 0.5 * seg), c = Math.cos(a), sn = Math.sin(a);
    // Rodrigues with ny = 0: v c + (n x v) s + n (n.v)(1 - c).
    const crossX = -nz * ty, crossY = nz * tx - nx * tz, crossZ = nx * ty;
    const dot = nx * tx + nz * tz;
    out[3 * k] = out[3 * k - 3] + tx * c + crossX * sn + nx * dot * (1 - c);
    out[3 * k + 1] = out[3 * k - 2] + ty * c + crossY * sn;
    out[3 * k + 2] = out[3 * k - 1] + tz * c + crossZ * sn + nz * dot * (1 - c);
    s += seg;
  }
}

/**
 * WebGL2 fallback: at most 24 decaying breadcrumbs instead of a grid. Upload
 * `data` as vec4 pairs: (x, z, radius, strength), (pushX, pushZ, trample, age).
 */
export class LocalBendSources {
  readonly data = new Float32Array(WEBGL_BEND_SOURCES * 8);
  count = 0;

  step(wakes: PackedRows, gate: EnvGate): void {
    const d = this.data;
    if (gate.reset || gate.suppressed) { d.fill(0); this.count = 0; }
    const f = Math.exp(-WAKE_DECAY_RATE * gate.dt);
    for (let i = 0; i < WEBGL_BEND_SOURCES; i++) {
      const o = i * 8;
      if (d[o + 3] <= 0) continue;
      d[o + 3] *= f; d[o + 4] *= f; d[o + 5] *= f; d[o + 6] *= f; d[o + 7] += gate.dt;
      if (d[o + 3] < WAKE_ZERO) d.fill(0, o, o + 8);
    }
    if (!gate.suppressed && gate.impulseScale > 0) {
      const n = Math.min(wakes.count, wakes.data.length / WAKE_STRIDE);
      for (let i = 0; i < n; i++) this.add(wakes.data, i * WAKE_STRIDE, gate.impulseScale);
    }
    let c = 0;
    for (let i = 0; i < WEBGL_BEND_SOURCES; i++) if (d[i * 8 + 3] > 0) c++;
    this.count = c;
  }

  private add(rows: Float32Array, o: number, scale: number): void {
    const x = rows[o + 2], z = rows[o + 3], vx = rows[o + 4], vz = rows[o + 5], r = rows[o + 6];
    const strength = Math.min(1, rows[o + 7] * scale);
    if (!(r > 0) || !(strength > 0) || !Number.isFinite(x + z + vx + vz)) return;
    const speed = Math.sqrt(vx * vx + vz * vz), vs = WAKE_VELOCITY_GAIN / Math.max(1, speed);
    const d = this.data;
    let slot = -1, weakest = -1, weakestS = Infinity;
    for (let i = 0; i < WEBGL_BEND_SOURCES; i++) {
      const p = i * 8;
      if (d[p + 3] > 0 && Math.sqrt((d[p] - x) ** 2 + (d[p + 1] - z) ** 2) < 0.5 * r) { slot = i; break; }
      if (d[p + 3] < weakestS) { weakestS = d[p + 3]; weakest = i; }
    }
    if (slot < 0) {
      if (weakestS >= strength) return;
      slot = weakest;
      d.fill(0, slot * 8, slot * 8 + 8);
    }
    const p = slot * 8;
    d[p] = x; d[p + 1] = z; d[p + 2] = r;
    if (strength >= d[p + 3]) {
      d[p + 3] = strength; d[p + 4] = vs * vx * strength; d[p + 5] = vs * vz * strength; d[p + 7] = 0;
    }
    d[p + 6] = Math.max(d[p + 6], strength);
  }

  /** Strongest local displacement at (x,z): x,z push (outward + motion), y trample. */
  sample(x: number, z: number, out: Vec4Out): Vec4Out {
    out.x = out.y = out.z = out.w = 0;
    const d = this.data;
    let best = 0;
    for (let i = 0; i < WEBGL_BEND_SOURCES; i++) {
      const p = i * 8, s = d[p + 3];
      if (s <= 0) continue;
      const r = d[p + 2], rx = x - d[p], rz = z - d[p + 1], dist = Math.sqrt(rx * rx + rz * rz);
      if (dist >= 1.45 * r) continue;
      const fall = 1 - smoothstep(0.25 * r, 1.45 * r, dist);
      let dx = fall * ((dist > 1e-6 ? rx / dist : 0) * s + d[p + 4]);
      let dz = fall * ((dist > 1e-6 ? rz / dist : 0) * s + d[p + 5]);
      const m = Math.sqrt(dx * dx + dz * dz);
      if (m > WAKE_MAX_M) { dx *= WAKE_MAX_M / m; dz *= WAKE_MAX_M / m; }
      if (dx * dx + dz * dz > best) { best = dx * dx + dz * dz; out.x = dx; out.z = dz; }
      out.y = Math.max(out.y, fall * d[p + 6]);
    }
    return out;
  }
}
