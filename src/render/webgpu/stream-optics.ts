import * as T from 'three/webgpu';
import {
  cameraPosition, cameraProjectionMatrix, cameraProjectionMatrixInverse, cameraViewMatrix, cameraWorldMatrix,
  float, ivec2, mix, positionWorld, reflect, refract, screenCoordinate, smoothstep, storage, texture, textureLoad,
  uint, uniform, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import type { LightBridge } from './env-passes';

// Wave E3 physical stream optics for the Kibale channel and pools.
//
// CPU: a 256² RGBA16F obstacle flow chart (flowX, flowZ, signed water distance
// in m, signed wake weight) and a periodic 256² R8 caustic tile.
// GPU: a half-res opaque snapshot (linear RGB + positive view Z), a High-only
// half-res SSR hit pass packed into RGBA8, and the resolved water surface:
// refraction against the snapshot, tannin Beer–Lambert transmission, Schlick
// Fresnel against SSR/probe reflection, a bounded key specular and micro-foam.
// Fragment samplers: snapshot (bound once, read by depth-matched loads), slope,
// flow chart, plus the bridge's PMREM, fog and, on High, SH. SSR words, the
// stream bitset (storage buffer) and caustics cost no sampler.

type V2 = T.Node<'vec2'>;
type V3 = T.Node<'vec3'>;
type V4 = T.Node<'vec4'>;
type F = T.Node<'float'>;
type B = T.Node<'bool'>;

const MiB = 1_048_576;
export type StreamTier = 'high' | 'smooth';

export const WATER_IOR = 1.333;
export const TANNIN_SIGMA = [2.1, 2.7, 4.4] as const;
export const SCATTER_SIGMA = 0.25;
export const TANNIN_INSCATTER = [0.035, 0.040, 0.014] as const;
export const WATER_F0 = 0.0204;
export const PATH_CAP_M = 3;
export const SPECULAR_CAP = 4;
export const REFRACT_UV_CAP = 0.045;
export const SURFACE_EPS_M = 0.01;
export const ROUGHNESS_MIN = 0.08, ROUGHNESS_MAX = 0.14, ROUGHNESS_SHELTERED = 0.04;
export const FOAM_ALBEDO = [0.52, 0.53, 0.48] as const;

export const FLOW_CHART_SIZE = 256;
export const FLOW_CHART_CELL_M = 0.125;
export const FLOW_CHART_SPAN_M = FLOW_CHART_SIZE * FLOW_CHART_CELL_M;
export const FLOW_SPEED_CAP = 1.5;
export const OBSTACLE_INFLUENCE_M = 0.9;
export const WAKE_DECAY_M = 1.2;
export const PRESSURE_REACH_M = 0.35;
export const LAP_MAX_M = 0.04;

export const CAUSTIC_SIZE = 256;
export const CAUSTIC_MIN = 0.6, CAUSTIC_MAX = 1.65;
export const CAUSTIC_FREQ = 0.6, CAUSTIC_RATIO = 1.37;
export const CAUSTIC_DRIFT_A = [0.021, 0.013] as const;
export const CAUSTIC_DRIFT_B = [-0.017, 0.020] as const;
export const CAUSTIC_FADE_M = [0.08, 0.85] as const;

export const SSR_STEPS = 12, SSR_RANGE_M = 8, SSR_REFINE = 4, SSR_TOLERANCE_M = 0.08, SSR_EDGE_UV = 0.08, SSR_ROUGH_CUT = 0.6;
export const MAX_SSR_POOLS = 4;

// ---------------------------------------------------------------------------
// Ledger (E/1 §1 "Opaque copy and SSR"; flow and caustic live in the E4 pool)
// ---------------------------------------------------------------------------

export const STREAM_INTERNAL: Readonly<Record<StreamTier, readonly [number, number]>> = { high: [1920, 1200], smooth: [1440, 900] };
export const STREAM_CAP_BYTES: Readonly<Record<StreamTier, number>> = { high: 6.75 * MiB, smooth: 2.5 * MiB };
export const FLOW_CHART_BYTES = FLOW_CHART_SIZE * FLOW_CHART_SIZE * 8;
export const CAUSTIC_TILE_BYTES = CAUSTIC_SIZE * CAUSTIC_SIZE;

export function halfSize(width: number, height: number): [number, number] {
  return [Math.max(1, Math.ceil(width / 2)), Math.max(1, Math.ceil(height / 2))];
}
/** Half-linear RGBA16F snapshot (8 B/px) plus, on High, RGBA8 SSR hits (4 B/px). */
export function streamOpticsBytes(tier: StreamTier, width = STREAM_INTERNAL[tier][0], height = STREAM_INTERNAL[tier][1]) {
  const [w, h] = halfSize(width, height);
  const snapshot = w * h * 8, ssr = tier === 'high' ? w * h * 4 : 0;
  return { snapshot, ssr, total: snapshot + ssr, cap: STREAM_CAP_BYTES[tier] };
}

// ---------------------------------------------------------------------------
// Pure optics (the TSL below mirrors these)
// ---------------------------------------------------------------------------

type Out = { [index: number]: number };

export function waterTransmittance(pathM: number, out: Out): Out {
  const p = Math.min(PATH_CAP_M, Math.max(0, pathM));
  for (let c = 0; c < 3; c++) out[c] = Math.exp(-p * (TANNIN_SIGMA[c] + SCATTER_SIGMA));
  return out;
}
const tScratch = new Float64Array(3);
/** bedRGB·T + inscatter·ambient·(1 − T). */
export function transmittedLight(bed: ArrayLike<number>, ambient: ArrayLike<number>, pathM: number, out: Out): Out {
  const t = waterTransmittance(pathM, tScratch);
  for (let c = 0; c < 3; c++) out[c] = bed[c] * t[c] + TANNIN_INSCATTER[c] * ambient[c] * (1 - t[c]);
  return out;
}
export function fresnelWater(cosNV: number): number {
  const x = 1 - Math.min(1, Math.max(0, cosNV));
  return WATER_F0 + (1 - WATER_F0) * x * x * x * x * x;
}
export function capSpecular(v: number): number { return Math.min(SPECULAR_CAP, Math.max(0, v)); }
/** Optical path between the surface point and the reconstructed bed point. One distance, no extra cosine divide. */
export function opticalPath(sx: number, sy: number, sz: number, bx: number, by: number, bz: number): number {
  return Math.min(PATH_CAP_M, Math.hypot(bx - sx, by - sy, bz - sz));
}
export function streamRoughness(speed: number, sheltered: number): number {
  const s = Math.min(1, Math.max(0, speed / FLOW_SPEED_CAP));
  const r = ROUGHNESS_MIN + (ROUGHNESS_MAX - ROUGHNESS_MIN) * s;
  return r + (ROUGHNESS_SHELTERED - r) * Math.min(1, Math.max(0, sheltered));
}
/** Clamp a screen-space refraction offset to 0.045 UV, then scale by the local pool/wet mask. */
export function clampRefractOffset(dx: number, dy: number, mask: number, out: Out): Out {
  const l = Math.hypot(dx, dy), k = Math.min(1, REFRACT_UV_CAP / Math.max(l, 1e-6)) * Math.min(1, Math.max(0, mask));
  out[0] = dx * k; out[1] = dy * k;
  return out;
}
/** [phase0, phase1, w0, w1] of the two half-period advection taps (triangular weights, Σw = 1). */
export function advectionWeights(time: number, period: number, out: Out): Out {
  const c = time / period, p0 = c - Math.floor(c), p1 = c + 0.5 - Math.floor(c + 0.5);
  const w0 = 1 - Math.abs(2 * p0 - 1);
  out[0] = p0; out[1] = p1; out[2] = w0; out[3] = 1 - w0;
  return out;
}
/** Torn downstream streak envelope exp(−s/1.2) for s ≥ 0 metres behind an obstacle. */
export function streakEnvelope(s: number): number { return s >= 0 ? Math.exp(-s / WAKE_DECAY_M) : 0; }
/** Irregular waterline lap width from a [0, 1) noise value. Always below 4 cm. */
export function lapWidth(noise: number): number { return LAP_MAX_M * (0.2 + 0.8 * Math.min(0.999, Math.max(0, noise))); }
export function causticFade(depth: number): number {
  const s = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  return (1 - s(CAUSTIC_FADE_M[0], CAUSTIC_FADE_M[1], depth)) * s(0, 0.02, depth);
}

/** CPU twin of causticNode's blend. Dry support or zero depth returns exactly 1; gate is shadow × cloud, applied once. */
export function causticApply(c: number, depth: number, gate: number, wet: number): number {
  if (!(wet > 0) || !(depth > 0)) return 1;
  const k = causticFade(depth) * Math.min(1, Math.max(0, gate)) * Math.min(1, wet);
  return (1 - k) + Math.min(CAUSTIC_MAX, Math.max(CAUSTIC_MIN, c)) * k;
}
/** Two 16-bit normalized UVs in four bytes. 65535 in both words (all ones) is reserved for a miss. */
export function packSSR(u: number, v: number, out: Out): Out {
  const qu = Math.min(65534, Math.round(Math.min(1, Math.max(0, u)) * 65535));
  const qv = Math.min(65534, Math.round(Math.min(1, Math.max(0, v)) * 65535));
  out[0] = qu >> 8; out[1] = qu & 255; out[2] = qv >> 8; out[3] = qv & 255;
  return out;
}
export const SSR_MISS = [255, 255, 255, 255] as const;
/** Writes [u, v] and returns false for the miss sentinel. */
export function unpackSSR(bytes: ArrayLike<number>, out: Out): boolean {
  if (bytes[0] === 255 && bytes[1] === 255 && bytes[2] === 255 && bytes[3] === 255) return false;
  out[0] = (bytes[0] * 256 + bytes[1]) / 65535;
  out[1] = (bytes[2] * 256 + bytes[3]) / 65535;
  return true;
}
export function ssrConfidence(u: number, v: number, residualM: number, roughness: number): number {
  const s = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const edge = s(0, SSR_EDGE_UV, Math.min(u, v, 1 - u, 1 - v));
  const thick = Math.min(1, Math.max(0, 1 - residualM / (2 * SSR_TOLERANCE_M)));
  return edge * thick * Math.min(1, Math.max(0, 1 - roughness / SSR_ROUGH_CUT));
}

// ---------------------------------------------------------------------------
// Obstacle flow chart (CPU raster, sampled filtered on the GPU)
//
// One chart serves E3 optics and E4 waves: E4 binds `texture` (B ≤ 0 is solid)
// and `bitsNode` instead of allocating a private flow texture. The lower corner
// snaps to E4's absolute cell lattice, see flowChartOrigin().
// ---------------------------------------------------------------------------

export const FLOW_CHART_BITS_BYTES = FLOW_CHART_SIZE * FLOW_CHART_SIZE / 8;
/** A texel is dry when the water above its bed is shallower than this (E4 ruling). */
export const FLOW_DRY_DEPTH_M = 0.015;
/** Lower chart corner on E4's absolute 0.125 m lattice: (floor(focus/0.125) − 128)·0.125. */
export function flowChartOrigin(focus: number): number {
  return (Math.floor(focus / FLOW_CHART_CELL_M) - FLOW_CHART_SIZE / 2) * FLOW_CHART_CELL_M;
}

/** Field spline samples in world metres. speed is the analytic surface speed at the centreline (m/s). */
// Typed arrays only: mixing plain arrays and typed arrays makes the raster loop
// polymorphic, and V8 then boxes every element read (the zero-alloc build breaks).
export interface StreamSpline {
  readonly count: number;
  readonly x: Float32Array;
  readonly z: Float32Array;
  readonly halfWidth: Float32Array;
  readonly speed: Float32Array;
  /** Optional: 0 at a means no channel between samples a and a + 1 (disconnected spans). */
  readonly connected?: Uint8Array;
}
/** Actual footprints. stones (x, z, r) as in the ford triples; logs (ax, az, bx, bz, r) submerged sections; pools (x, z, r). */
export interface StreamObstacles {
  readonly stones: Float32Array;
  readonly stoneCount: number;
  readonly logs: Float32Array;
  readonly logCount: number;
  readonly pools: Float32Array;
  readonly poolCount: number;
}

const N = FLOW_CHART_SIZE;

export class FlowChart {
  readonly size = N;
  readonly span = FLOW_CHART_SPAN_M;
  /**
   * RGBA float mirror of the GPU chart, row-major with rows along +Z:
   * flowX, flowZ (m/s), B = signed wet distance (m, > 0 open water, ≤ 0
   * bank/stone/log/dry bed), A = wake (> 0 downstream streak, < 0 upstream pressure).
   */
  readonly data = new Float32Array(N * N * 4);
  readonly half = new Uint16Array(N * N * 4);
  /** Stream-membership bitset, bit (j·256 + i): open water belonging to the channel, not a pool. */
  readonly bits = new Uint32Array(N * N / 32);
  readonly texture: T.DataTexture;
  readonly bitsAttribute = new T.StorageBufferAttribute(this.bits, 1);
  readonly bitsNode = storage(this.bitsAttribute, 'uint', N * N / 32).toReadOnly();
  readonly origin = new T.Vector2();
  readonly originNode = uniform(this.origin);
  private segments = new Int32Array(64);
  private segmentCount = 0;
  private spline: StreamSpline | null = null;
  private obstacles: StreamObstacles | null = null;
  private depth: Float32Array | null = null;
  private builtX = NaN;
  private builtZ = NaN;
  private builtVersion = NaN;

  constructor() {
    const t = new T.DataTexture(this.half, N, N, T.RGBAFormat, T.HalfFloatType);
    t.magFilter = t.minFilter = T.LinearFilter;
    t.wrapS = t.wrapT = T.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.colorSpace = T.NoColorSpace;
    this.texture = t;
  }

  /**
   * Rebuild only for a new origin or a new geometry version. Returns true when
   * it rebuilt. `depth` (optional, 256² water depth above the bed in m, same
   * texel order) marks beds shallower than 1.5 cm as dry.
   */
  update(spline: StreamSpline, obstacles: StreamObstacles, originX: number, originZ: number, version: number,
         depth: Float32Array | null = null): boolean {
    if (originX === this.builtX && originZ === this.builtZ && version === this.builtVersion &&
        spline === this.spline && obstacles === this.obstacles && depth === this.depth) return false;
    this.build(spline, obstacles, originX, originZ, depth);
    this.builtVersion = version;
    return true;
  }

  /** Rasterize with the lower corner at (originX, originZ). Allocation-free once the segment list has grown. */
  build(spline: StreamSpline, obstacles: StreamObstacles, originX: number, originZ: number, depth: Float32Array | null = null): void {
    if (depth && depth.length < N * N) throw new RangeError(`flow chart depth grid needs ${N * N} values, got ${depth.length}`);
    this.spline = spline; this.obstacles = obstacles; this.depth = depth;
    this.builtX = originX; this.builtZ = originZ; this.builtVersion = NaN;
    this.origin.set(originX, originZ);
    this.collectSegments(spline, originX, originZ);
    this.bits.fill(0);
    for (let j = 0; j < N; j++) this.row(j);
    const d = this.data, h = this.half;
    for (let k = 0; k < d.length; k++) h[k] = T.DataUtils.toHalfFloat(d[k]);
    this.texture.needsUpdate = true;
    this.bitsAttribute.needsUpdate = true;
  }

  // One row per call keeps the hot loop in an optimized frame (no OSR re-entry)
  // and uses only locals: no closures, no boxed doubles, no Math.hypot.
  private row(j: number): void {
    const spline = this.spline!, o = this.obstacles!, depth = this.depth;
    const d = this.data, bits = this.bits, segs = this.segments, count = this.segmentCount;
    const sx = spline.x, sz = spline.z, shw = spline.halfWidth, ssp = spline.speed;
    const stones = o.stones, logs = o.logs, pools = o.pools;
    const cell = FLOW_CHART_CELL_M, qz = this.origin.y + (j + 0.5) * cell, x0 = this.origin.x;
    for (let i = 0; i < N; i++) {
      const qx = x0 + (i + 0.5) * cell, lin = j * N + i, k = lin * 4;
      // Nearest capped segment: open ends get round caps instead of an endless channel.
      let best = Infinity, tx = 1, tz = 0, hw = 0, s0 = 0;
      for (let m = 0; m < count; m++) {
        const a = segs[m], b = a + 1;
        const ax = sx[a], az = sz[a], ex = sx[b] - ax, ez = sz[b] - az;
        const len2 = ex * ex + ez * ez;
        if (len2 < 1e-10) continue;
        const u = Math.min(1, Math.max(0, ((qx - ax) * ex + (qz - az) * ez) / len2));
        const dx = qx - (ax + ex * u), dz = qz - (az + ez * u), dd = dx * dx + dz * dz;
        if (dd < best) {
          best = dd;
          const l = Math.sqrt(len2);
          tx = ex / l; tz = ez / l;
          hw = shw[a] + (shw[b] - shw[a]) * u;
          s0 = ssp[a] + (ssp[b] - ssp[a]) * u;
        }
      }
      const dist = count > 0 ? Math.sqrt(best) : 1e9;
      let sd = count > 0 ? hw - dist : -99;
      const inStream = sd > 0;
      for (let p = 0; p < o.poolCount; p++) {
        const dx = qx - pools[p * 3], dz = qz - pools[p * 3 + 1];
        const ps = pools[p * 3 + 2] - Math.sqrt(dx * dx + dz * dz);
        if (ps > sd) sd = ps;
      }
      // Obstacles: signed distance positive in water, outward unit normal of the nearest one.
      let obs = Infinity, nx = 0, nz = 0;
      for (let s = 0; s < o.stoneCount; s++) {
        const dx = qx - stones[s * 3], dz = qz - stones[s * 3 + 1], r = Math.sqrt(dx * dx + dz * dz), e = r - stones[s * 3 + 2];
        if (e < obs) { obs = e; nx = r > 1e-6 ? dx / r : 1; nz = r > 1e-6 ? dz / r : 0; }
      }
      for (let g = 0; g < o.logCount; g++) {
        const ax = logs[g * 5], az = logs[g * 5 + 1], ex = logs[g * 5 + 2] - ax, ez = logs[g * 5 + 3] - az;
        const len2 = Math.max(1e-8, ex * ex + ez * ez);
        const u = Math.min(1, Math.max(0, ((qx - ax) * ex + (qz - az) * ez) / len2));
        const dx = qx - (ax + ex * u), dz = qz - (az + ez * u), r = Math.sqrt(dx * dx + dz * dz), e = r - logs[g * 5 + 4];
        if (e < obs) { obs = e; nx = r > 1e-6 ? dx / r : 1; nz = r > 1e-6 ? dz / r : 0; }
      }
      sd = Math.min(sd, obs);
      if (depth !== null && !(depth[lin] >= FLOW_DRY_DEPTH_M)) sd = Math.min(sd, -0.5 * cell); // NaN = failed query = dry
      if (sd <= 0) { d[k] = 0; d[k + 1] = 0; d[k + 2] = sd; d[k + 3] = 0; continue; }
      if (inStream) bits[lin >>> 5] |= 1 << (lin & 31);
      // Analytic velocity with bank shear; still in a pool off the channel.
      const across = hw > 0 ? dist / hw : 1;
      const speed0 = inStream ? s0 * (1 - 0.65 * Math.min(1, across * across)) : 0;
      let vx = tx * speed0, vz = tz * speed0;
      if (obs < OBSTACLE_INFLUENCE_M && speed0 > 0) {
        // Remove the velocity component into the obstacle, then restore speed with a mild acceleration around it.
        const t = Math.min(1, Math.max(0, obs / OBSTACLE_INFLUENCE_M)), kk = 1 - t * t * (3 - 2 * t);
        const vn = vx * nx + vz * nz;
        if (vn < 0) { vx -= nx * vn * kk; vz -= nz * vn * kk; }
        const l = Math.sqrt(vx * vx + vz * vz);
        if (l > 1e-6) { const scale = speed0 * (1 + 0.35 * kk) / l; vx *= scale; vz *= scale; }
      }
      // Never upstream: keep at least 5% of the speed along the downstream tangent.
      const sp = Math.sqrt(vx * vx + vz * vz), along = vx * tx + vz * tz, minAlong = 0.05 * sp;
      if (sp > 0 && along < minAlong) { vx += tx * (minAlong - along); vz += tz * (minAlong - along); }
      const cap = Math.sqrt(vx * vx + vz * vz);
      if (cap > FLOW_SPEED_CAP) { vx *= FLOW_SPEED_CAP / cap; vz *= FLOW_SPEED_CAP / cap; }
      // Wake: exp(−s/1.2) streaks behind each obstacle, pressure cushion within 0.35 m in front.
      let wake = 0, pressure = 0;
      if (speed0 > 0) {
        const total = o.stoneCount + o.logCount;
        for (let s = 0; s < total; s++) {
          let cx: number, cz: number, r: number;
          if (s < o.stoneCount) { cx = stones[s * 3]; cz = stones[s * 3 + 1]; r = stones[s * 3 + 2]; }
          else {
            // A log section acts at the point of its axis nearest to this texel's streamline.
            const g = s - o.stoneCount, ax = logs[g * 5], az = logs[g * 5 + 1], ex = logs[g * 5 + 2] - ax, ez = logs[g * 5 + 3] - az;
            const den = -ex * tz + ez * tx;
            const u = Math.abs(den) > 1e-6 ? Math.min(1, Math.max(0, (-(qx - ax) * tz + (qz - az) * tx) / den)) : 0.5;
            cx = ax + ex * u; cz = az + ez * u; r = logs[g * 5 + 4];
          }
          const rx = qx - cx, rz = qz - cz, al = rx * tx + rz * tz, side = Math.abs(rx * tz - rz * tx);
          if (al >= r) {
            const sDown = al - r, w0 = 0.6 * r, w1 = r + 0.12 * sDown + 0.1;
            const t = Math.min(1, Math.max(0, (side - w0) / (w1 - w0)));
            const w = Math.exp(-sDown / WAKE_DECAY_M) * (1 - t * t * (3 - 2 * t));
            if (w > wake) wake = w;
          } else if (-al >= r * 0.2) {
            const sUp = Math.max(0, -al - r);
            if (sUp < PRESSURE_REACH_M) {
              const t = Math.min(1, Math.max(0, (side - 0.5 * r) / (0.6 * r)));
              const p = (1 - sUp / PRESSURE_REACH_M) * (1 - t * t * (3 - 2 * t));
              if (p > pressure) pressure = p;
            }
          }
        }
      }
      d[k] = vx; d[k + 1] = vz; d[k + 2] = sd;
      d[k + 3] = (wake >= pressure ? wake : -pressure) * Math.min(1, speed0 / 0.3);
    }
  }

  private collectSegments(spline: StreamSpline, ox: number, oz: number) {
    this.segmentCount = 0;
    for (let a = 0; a + 1 < spline.count; a++) {
      if (spline.connected && spline.connected[a] === 0) continue;
      const reach = Math.max(spline.halfWidth[a], spline.halfWidth[a + 1]) + 2;
      const minX = Math.min(spline.x[a], spline.x[a + 1]) - reach, maxX = Math.max(spline.x[a], spline.x[a + 1]) + reach;
      const minZ = Math.min(spline.z[a], spline.z[a + 1]) - reach, maxZ = Math.max(spline.z[a], spline.z[a + 1]) + reach;
      if (maxX < ox || minX > ox + this.span || maxZ < oz || minZ > oz + this.span) continue;
      if (this.segmentCount === this.segments.length) {
        const grown = new Int32Array(this.segments.length * 2);
        grown.set(this.segments);
        this.segments = grown;
      }
      this.segments[this.segmentCount++] = a;
    }
  }

  /** CPU twin of streamMember(). */
  isStream(i: number, j: number): boolean {
    if (i < 0 || j < 0 || i >= N || j >= N) return false;
    const lin = j * N + i;
    return ((this.bits[lin >>> 5] >>> (lin & 31)) & 1) === 1;
  }

  dispose() { this.texture.dispose(); }
}

/**
 * Filtered chart lookup with a 1 m blend to the analytic spline flow outside
 * the chart. `hard` is 1 strictly inside the chart, `raw` the unblended texel.
 */
export function sampleFlowChart(chart: FlowChart, q: V2, fallbackFlow: V2, fallbackDistance: F) {
  const uv = q.sub(chart.originNode).div(chart.span);
  const s = texture(chart.texture, uv) as unknown as V4;
  const edge = uv.min(uv.oneMinus());
  const e = edge.x.min(edge.y);
  const inside = smoothstep(0, 1 / chart.span, e);
  return {
    flow: mix(fallbackFlow, s.xy, inside),
    distance: mix(fallbackDistance, s.z, inside),
    wake: s.w.mul(inside),
    inside,
    hard: e.greaterThan(0).select(float(1), float(0)),
    raw: s,
  };
}

/** 1 where q is open channel water (stream bitset), 0 for pools, banks and outside the chart. One storage read, no sampler. */
export function streamMember(chart: FlowChart, q: V2): F {
  const c = q.sub(chart.originNode).div(FLOW_CHART_CELL_M).floor();
  const inside = c.x.greaterThanEqual(0).and(c.y.greaterThanEqual(0)).and(c.x.lessThan(N)).and(c.y.lessThan(N));
  const cc = c.clamp(0, N - 1);
  const lin = uint(cc.y.mul(N).add(cc.x));
  const word = chart.bitsNode.element(lin.shiftRight(uint(5))) as unknown as T.Node<'uint'>;
  const bit = word.shiftRight(lin.bitAnd(uint(31))).bitAnd(uint(1));
  return inside.select(float(bit), float(0));
}

// ---------------------------------------------------------------------------
// Periodic caustic tile (CPU) and its samplerless projection (GPU)
// ---------------------------------------------------------------------------

// Integer wave vectors keep the tile exactly periodic with period 1.
const CAUSTIC_WAVES = [
  [1, 2, 0.21, 0.3], [3, -1, 0.18, 1.7], [-2, 3, 0.16, 4.1], [4, 1, 0.13, 2.6],
  [2, 5, 0.10, 5.3], [-5, 2, 0.09, 0.9], [6, -3, 0.07, 3.4], [1, 7, 0.06, 6.0],
] as const;

/**
 * Ratio of undistorted to refracted footprint area for a periodic surface:
 * 1 / |det(I − Hessian)|, with the Hessian of a sum of integer-frequency waves.
 */
export function causticRaw(u: number, v: number): number {
  let hxx = 0, hyy = 0, hxy = 0;
  for (const [a, b, amp, phase] of CAUSTIC_WAVES) {
    const c = Math.cos(2 * Math.PI * (a * u + b * v) + phase), k2 = a * a + b * b;
    hxx += amp * (a * a / k2) * c; hyy += amp * (b * b / k2) * c; hxy += amp * (a * b / k2) * c;
  }
  const det = (1 - hxx) * (1 - hyy) - hxy * hxy;
  return 1 / Math.max(Math.abs(det), 0.2);
}
export const decodeCaustic = (byte: number) => CAUSTIC_MIN + (CAUSTIC_MAX - CAUSTIC_MIN) * byte / 255;

/** Unit-mean intensities clamped to [0.6, 1.65], quantized to R8 (decodeCaustic). */
export function buildCausticTile(out = new Uint8Array(CAUSTIC_SIZE * CAUSTIC_SIZE)): Uint8Array {
  const n = CAUSTIC_SIZE, values = new Float64Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) values[y * n + x] = causticRaw(x / n, y / n);
  // Scale then clamp until the clamped field has unit mean.
  for (let iter = 0; iter < 32; iter++) {
    let sum = 0;
    for (let k = 0; k < values.length; k++) sum += values[k];
    const mean = sum / values.length;
    if (Math.abs(mean - 1) < 1e-5) break;
    for (let k = 0; k < values.length; k++) values[k] = Math.min(CAUSTIC_MAX, Math.max(CAUSTIC_MIN, values[k] / mean));
  }
  // Quantize with error feedback so the decoded mean stays at 1.
  let carry = 0;
  for (let k = 0; k < values.length; k++) {
    const target = (values[k] - CAUSTIC_MIN) / (CAUSTIC_MAX - CAUSTIC_MIN) * 255 + carry;
    const q = Math.min(255, Math.max(0, Math.round(target)));
    carry = target - q;
    out[k] = q;
  }
  return out;
}
export function createCausticTexture(bytes = buildCausticTile()): T.DataTexture {
  const t = new T.DataTexture(bytes, CAUSTIC_SIZE, CAUSTIC_SIZE, T.RedFormat, T.UnsignedByteType);
  t.magFilter = t.minFilter = T.NearestFilter;
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.generateMipmaps = false;
  t.colorSpace = T.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

const causticTapFn = wgslFn(`
fn streamCausticTap(tile: texture_2d<f32>, uv: vec2f) -> f32 {
  let p=uv*256.-.5;
  let i=floor(p);
  let f=p-i;
  let a=vec2i(i)&vec2i(255);
  let b=(a+vec2i(1))&vec2i(255);
  let v00=textureLoad(tile,a,0).r;
  let v10=textureLoad(tile,vec2i(b.x,a.y),0).r;
  let v01=textureLoad(tile,vec2i(a.x,b.y),0).r;
  let v11=textureLoad(tile,b,0).r;
  return .6+1.05*mix(mix(v00,v10,f.x),mix(v01,v11,f.x),f.y);
}`);

/**
 * Projected caustic multiplier for submerged bed direct diffuse, applied once.
 * Manual periodic bilinear over loads, so it costs no sampler in ground shaders.
 */
export function causticNode(o: { tile: T.Texture; bed: V3; depth: F; keyDir: V3; slope: V2; time: F; gate: F; wet: F;
  tier: StreamTier }): F {
  const proj = o.bed.xz.sub(o.keyDir.xz.mul(o.depth).div(o.keyDir.y.max(0.2))).add(o.slope.mul(o.depth).mul(0.6));
  const tile = texture(o.tile).setSampler(false); // periodic manual bilinear over loads
  const tap = (uv: V2) => causticTapFn({ tile, uv }) as unknown as F;
  const a = tap(proj.mul(CAUSTIC_FREQ).add(vec2(...CAUSTIC_DRIFT_A).mul(o.time)));
  const b = o.tier === 'high' ? tap(proj.mul(CAUSTIC_FREQ * CAUSTIC_RATIO).add(vec2(...CAUSTIC_DRIFT_B).mul(o.time))) : float(1);
  const c = a.mul(b).clamp(CAUSTIC_MIN, CAUSTIC_MAX);
  const fade = smoothstep(CAUSTIC_FADE_M[0], CAUSTIC_FADE_M[1], o.depth).oneMinus().mul(smoothstep(0, 0.02, o.depth));
  // gate = key visibility (shadow × cloud), applied once; dry support returns exactly 1.
  const lit = mix(float(1), c, fade.mul(o.gate.clamp(0, 1)).mul(o.wet.clamp(0, 1)));
  return o.wet.greaterThan(0).and(o.depth.greaterThan(0)).select(lit, float(1));
}

// ---------------------------------------------------------------------------
// Surface helpers
// ---------------------------------------------------------------------------

/** Two half-period slope taps advected by the flow, triangular weights. Decode maps a texel to a signed slope. */
export function advectedSlope(o: { slopes: T.Texture; q: V2; flow: V2; time: F; period?: number; scale?: number;
  decode?: (s: V4) => V2 }): V2 {
  const period = o.period ?? 1, scale = o.scale ?? 0.25;
  const decode = o.decode ?? ((s: V4) => s.xy.mul(2).sub(1));
  const c = o.time.div(period), p0 = c.fract(), p1 = c.add(0.5).fract();
  const w0 = p0.mul(2).sub(1).abs().oneMinus();
  const tap = (p: F, offset: number) =>
    decode(texture(o.slopes, o.q.sub(o.flow.mul(p.mul(period))).mul(scale).add(offset)) as unknown as V4);
  return tap(p0, 0).mul(w0).add(tap(p1, 0.37).mul(w0.oneMinus()));
}

const noiseFn = wgslFn(`
fn streamNoise(p: vec2f) -> f32 {
  let i=floor(p);
  let f=p-i;
  let u=f*f*(3.-2.*f);
  var h=array<f32,4>();
  for(var k=0;k<4;k++) {
    let c=vec2u(vec2i(i)+vec2i(k&1,k>>1u)+vec2i(1<<20));
    var x=(c.x*1597334677u)^(c.y*3812015801u);
    x=(x^(x>>16u))*2246822519u;
    x=x^(x>>13u);
    h[k]=f32(x)/4294967295.;
  }
  return mix(mix(h[0],h[1],u.x),mix(h[2],h[3],u.x),u.y);
}`);
// Torn downstream streaks, broken upstream pressure and irregular <4 cm laps.
// No term is a constant-width band, so the waterline never reads as an outline.
const foamFn = wgslFn(`
fn streamFoam(q: vec2f, flow: vec2f, sd: f32, wake: f32, time: f32) -> f32 {
  let sp=length(flow);
  let dir=select(vec2f(1.,0.),flow/max(sp,.0001),sp>.0001);
  let a=dot(q,dir);
  let c=dot(q,vec2f(-dir.y,dir.x));
  let torn=smoothstep(.35,.75,streamNoise(vec2f(a*1.6-time*sp*1.6,c*9.)));
  let streak=max(wake,0.)*torn;
  let pressure=max(-wake,0.)*(.55+.45*streamNoise(q*7.+vec2f(time*.7)));
  let n=streamNoise(q*3.1+vec2f(time*.15,-time*.11));
  let width=.04*(.2+.8*min(n,.999));
  let gate=smoothstep(.3,.6,streamNoise(q*1.7-vec2f(time*.05)));
  let lap=(1.-smoothstep(0.,width,sd))*gate*select(0.,1.,sd>0.);
  return clamp(streak*.8+pressure*.7+lap*.6,0.,1.);
}`, [noiseFn as never]);

const projectFn = wgslFn(`
fn streamProject(p: vec3f, view: mat4x4f, proj: mat4x4f) -> vec3f {
  let v=view*vec4f(p,1.);
  let c=proj*v;
  let n=c.xy/max(abs(c.w),.00001);
  return vec3f(n.x*.5+.5,.5-n.y*.5,-v.z);
}`);
const reconstructFn = wgslFn(`
fn streamReconstruct(uv: vec2f, z: f32, projInv: mat4x4f, world: mat4x4f) -> vec3f {
  let h=projInv*vec4f(uv.x*2.-1.,1.-uv.y*2.,.5,1.);
  let d=h.xyz/h.w;
  return (world*vec4f(d*(z/max(-d.z,.00001)),1.)).xyz;
}`);
const clampOffsetFn = wgslFn(`
fn streamClampOffset(base: vec2f, dest: vec2f, mask: f32) -> vec2f {
  let o=dest-base;
  return base+o*min(1.,.045/max(length(o),.000001))*clamp(mask,0.,1.);
}`);
const unpackFn = wgslFn(`
fn streamUnpackSSR(c: vec4f) -> vec3f {
  let b=round(c*255.);
  let miss=all(b>=vec4f(255.));
  return vec3f((b.x*256.+b.y)/65535.,(b.z*256.+b.w)/65535.,select(1.,0.,miss));
}`);
// SSR hit colour (reflection rules differ from refraction): the four snapshot
// texels around uv with positive view Z beyond zMin. Returns (Σ w·rgb, Σ w).
const bedSampleFn = wgslFn(`
fn streamBedSample(snap: texture_2d<f32>, uv: vec2f, zMin: f32) -> vec4f {
  let size=vec2f(textureDimensions(snap));
  let hi=vec2i(size)-1;
  let p=uv*size-.5;
  let i=floor(p);
  let f=p-i;
  var acc=vec4f(0.);
  for(var k=0;k<4;k++) {
    let o=vec2i(k&1,k>>1u);
    let c=vec2i(i)+o;
    if(any(c<vec2i(0)) || any(c>hi)) { continue; }
    let w=select(1.-f.x,f.x,o.x==1)*select(1.-f.y,f.y,o.y==1);
    let t=textureLoad(snap,c,0);
    if(w>0. && t.w>zMin) { acc+=vec4f(t.xyz*w,w); }
  }
  return acc;
}`);

// Hard wet mask: point load of chart B at an integer cell, -1 outside the
// chart. Never filtered, so wet neighbours cannot relight a dry stone or bar.
const cellBFn = wgslFn(`
fn streamCellB(chart: texture_2d<f32>, c: vec2i) -> f32 {
  if(any(c<vec2i(0)) || any(c>vec2i(${FLOW_CHART_SIZE - 1}))) { return -1.; }
  return textureLoad(chart,c,0).z;
}`);
const pointBFn = wgslFn(`
fn streamPointB(chart: texture_2d<f32>, q: vec2f, origin: vec2f) -> f32 {
  return streamCellB(chart,vec2i(floor((q-origin)/${FLOW_CHART_CELL_M})));
}`, [cellBFn as never]);
/** Longest receiver-to-bed walk in chart cells; longer refraction paths fall back. */
export const REACH_MAX_CELLS = 40;
// Connected water body: walk the chart cells on the segment a → b one axis at a
// time and fail on any cell with B ≤ 0 or outside the chart. A step through a
// cell corner checks both orthogonal neighbours, so water never leaks
// diagonally between two dry cells. Returns 1 when b is reachable.
const reachFn = wgslFn(`
fn streamReach(chart: texture_2d<f32>, a: vec2f, b: vec2f, origin: vec2f) -> f32 {
  let pa=(a-origin)/${FLOW_CHART_CELL_M};
  let pb=(b-origin)/${FLOW_CHART_CELL_M};
  var c=vec2i(floor(pa));
  let e=vec2i(floor(pb));
  if(abs(e.x-c.x)+abs(e.y-c.y)>${REACH_MAX_CELLS}) { return 0.; }
  if(streamCellB(chart,c)<=0. || streamCellB(chart,e)<=0.) { return 0.; }
  let d=pb-pa;
  let s=vec2i(select(vec2f(-1.),vec2f(1.),d>=vec2f(0.)));
  let inv=1./max(abs(d),vec2f(.000000001));
  let fr=pa-floor(pa);
  var tm=select(fr,1.-fr,d>=vec2f(0.))*inv;
  for(var k=0;k<${REACH_MAX_CELLS};k++) {
    if(all(c==e)) { return 1.; }
    let mx=c.x!=e.x;
    let my=c.y!=e.y;
    if(mx && my && abs(tm.x-tm.y)<=.00001*max(tm.x,1.)) {
      if(streamCellB(chart,c+vec2i(s.x,0))<=0. || streamCellB(chart,c+vec2i(0,s.y))<=0.) { return 0.; }
      c+=s;
      tm+=inv;
    } else if(mx && (!my || tm.x<tm.y)) {
      c.x+=s.x;
      tm.x+=inv.x;
    } else {
      c.y+=s.y;
      tm.y+=inv.y;
    }
    if(streamCellB(chart,c)<=0.) { return 0.; }
  }
  return select(0.,1.,all(c==e));
}`, [cellBFn as never]);
// Refraction colour: the four bilinear snapshot texels around uv, each kept
// only if its view Z matches the validated bed texel (zRef) and its own
// reconstructed point lies on a wet chart cell (B > 0); weights renormalize
// in the caller. A distant background texel next to the bed is dropped, so
// it can never tint the foreground. Returns (Σ w·rgb, Σ w).
const refractSampleFn = wgslFn(`
fn streamRefractSample(snap: texture_2d<f32>, chart: texture_2d<f32>, uv: vec2f, zRef: f32, origin: vec2f,
                       projInv: mat4x4f, world: mat4x4f) -> vec4f {
  let size=vec2f(textureDimensions(snap));
  let hi=vec2i(size)-1;
  let p=uv*size-.5;
  let i=floor(p);
  let f=p-i;
  let tol=.1+.05*zRef;
  var acc=vec4f(0.);
  for(var k=0;k<4;k++) {
    let o=vec2i(k&1,k>>1u);
    let c=vec2i(i)+o;
    if(any(c<vec2i(0)) || any(c>hi)) { continue; }
    let w=select(1.-f.x,f.x,o.x==1)*select(1.-f.y,f.y,o.y==1);
    let t=textureLoad(snap,c,0);
    if(w<=0. || t.w<=0. || abs(t.w-zRef)>tol) { continue; }
    let bed=streamReconstruct((vec2f(c)+.5)/size,t.w,projInv,world);
    if(streamPointB(chart,bed.xz,origin)<=0.) { continue; }
    acc+=vec4f(t.xyz*w,w);
  }
  return acc;
}`, [reconstructFn as never, pointBFn as never]);

// ---------------------------------------------------------------------------
// Water surface
// ---------------------------------------------------------------------------

/** Texel dimensions of a texture as a vec2 uniform refreshed per render, for samplerless loads. */
function sizeOf(tex: T.Texture): V2 {
  const v = new T.Vector2(1, 1);
  return uniform(v).onRenderUpdate(() => {
    const img = tex.image as { width?: number; height?: number } | null;
    return v.set(img?.width ?? 1, img?.height ?? 1);
  }) as unknown as V2;
}

export interface StreamSurfaceInputs {
  readonly light: LightBridge;
  readonly tier: StreamTier;
  /** Half-res RGBA16F opaque snapshot: linear RGB, A positive view Z (0 = none). */
  readonly snapshot: T.Texture;
  readonly slopes: T.Texture;
  readonly chart: FlowChart;
  /** High-only RGBA8 SSR hit words. */
  readonly ssr: T.Texture | null;
  readonly time: F;
  /** Registered stream or pool surface level at this point (m). */
  readonly level: F;
  /** Analytic bed height below the surface (m). */
  readonly bedHeight: F;
  /** Analytic bed for the last-resort fallback, split so caustics touch direct diffuse only. */
  readonly bedDirect: V3;
  readonly bedAmbient: V3;
  readonly fallbackFlow: V2;
  /** Signed wet distance outside the chart (m, > 0 water). */
  readonly fallbackDistance: F;
  /** 1 inside the local stream/pool wet region. Scales the refraction offset. */
  readonly poolMask: F;
  /** 1 in sheltered pools (roughness 0.04). */
  readonly sheltered: F;
  /** Sky visibility through the canopy, applied to reflected probe misses. */
  readonly canopyVisibility: F;
  readonly caustics?: T.Texture;
  readonly slopeDecode?: (s: V4) => V2;
}

export function streamSurfaceNodes(o: StreamSurfaceInputs) {
  const { light } = o;
  const high = o.tier === 'high';
  const p = positionWorld, q = p.xz;
  const V = cameraPosition.sub(p).normalize();
  const depth = o.level.sub(o.bedHeight).max(0);
  const chart = sampleFlowChart(o.chart, q, o.fallbackFlow, o.fallbackDistance);
  const slope = advectedSlope({ slopes: o.slopes, q, flow: chart.flow, time: o.time, decode: o.slopeDecode })
    .mul(smoothstep(0, 0.12, depth)).mul(0.12);
  const N = vec3(slope.x.negate(), 1, slope.y.negate()).normalize();
  const speed = chart.flow.length();
  const roughness = mix(mix(float(ROUGHNESS_MIN), float(ROUGHNESS_MAX), speed.div(FLOW_SPEED_CAP).clamp(0, 1)),
    float(ROUGHNESS_SHELTERED), o.sheltered.clamp(0, 1));

  // Refraction against the snapshot: guess, shorten against the sampled bed,
  // validate the shifted sample, retry unshifted, then use the analytic bed.
  const size = sizeOf(o.snapshot);
  const snap = texture(o.snapshot);
  const loadZ = (uv: V2) => (textureLoad(o.snapshot,
    ivec2(uv.mul(size).floor().clamp(vec2(0, 0), size.sub(1)))) as unknown as V4).w;
  const project = (x: V3) => projectFn({ p: x, view: cameraViewMatrix, proj: cameraProjectionMatrix }) as unknown as V3;
  const reconstruct = (uv: V2, z: F) =>
    reconstructFn({ uv, z, projInv: cameraProjectionMatrixInverse, world: cameraWorldMatrix }) as unknown as V3;
  const surf = project(p), zSurf = surf.z;
  const offset = (dest: V2) => clampOffsetFn({ base: surf.xy, dest, mask: o.poolMask }) as unknown as V2;
  const onScreen = (uv: V2): B => uv.x.greaterThanEqual(0).and(uv.x.lessThanEqual(1)).and(uv.y.greaterThanEqual(0)).and(uv.y.lessThanEqual(1));
  const memberHere = streamMember(o.chart, q);
  const chartTex = texture(o.chart.texture), origin = o.chart.originNode;
  // Receiver wet mask from the unfiltered chart cell (analytic distance outside
  // the chart). Gates refraction and caustics; filtered B stays for foam only.
  const receiverB = chart.hard.greaterThan(0.5)
    .select(pointBFn({ chart: chartTex, q, origin }) as unknown as F, o.fallbackDistance);
  const wet = depth.greaterThan(0.005).and(o.poolMask.greaterThan(0)).and(receiverB.greaterThan(0));
  const zMin = zSurf.add(SURFACE_EPS_M);
  // A candidate is valid only when its reconstructed point is a submerged bed
  // in the receiver's own connected water: beyond the surface, below the
  // level, reachable from the receiver over wet chart cells only (never across
  // a bank, stone, log, dry bar or the chart edge) and with the same stream
  // membership (a pool joined to the channel is still a different body).
  const candidate = (uv: V2) => {
    const z = loadZ(uv);
    const bed = reconstruct(uv, z);
    const s = refractSampleFn({ snap, chart: chartTex, uv, zRef: z, origin,
      projInv: cameraProjectionMatrixInverse, world: cameraWorldMatrix }) as unknown as V4;
    const reach = reachFn({ chart: chartTex, a: q, b: bed.xz, origin }) as unknown as F;
    const sameBody = streamMember(o.chart, bed.xz).equal(memberHere);
    const ok = wet.and(onScreen(uv)).and(s.w.greaterThan(1e-4)).and(z.greaterThan(zMin))
      .and(bed.y.lessThan(o.level.sub(0.005))).and(reach.greaterThan(0.5)).and(sameBody);
    return { ok, rgb: s.xyz.div(s.w.max(1e-4)), bed };
  };
  const r = refract(V.negate(), N, 1 / WATER_IOR) as unknown as V3;
  const tBed = depth.div(r.y.negate().max(0.2));
  const uvGuess = offset(project(p.add(r.mul(tBed))).xy);
  const z1 = loadZ(uvGuess);
  const shortT = z1.greaterThan(0).and(onScreen(uvGuess))
    .select(tBed.min(p.distance(reconstruct(uvGuess, z1))), tBed);
  const shifted = candidate(offset(project(p.add(r.mul(shortT))).xy));
  const flat = candidate(surf.xy);
  const screen = shifted.ok.or(flat.ok);
  const bedPoint = shifted.ok.select(shifted.bed, flat.bed);
  const path = screen.select(p.distance(bedPoint), depth.div(r.y.negate().max(0.25))).min(PATH_CAP_M);
  const refractMode = shifted.ok.select(float(2), flat.ok.select(float(1), float(0)));
  const keyVis = light.keyVisibility(p, N);
  // Caustics only on wet support, gated once by key visibility (shadow × cloud). Dry returns exactly 1.
  const caustic = o.caustics ? causticNode({ tile: o.caustics, bed: vec3(q.x, o.bedHeight, q.y), depth,
    keyDir: light.keyDir, slope, time: o.time, gate: keyVis, wet: wet.select(float(1), float(0)), tier: o.tier }) : float(1);
  const analytic = o.bedDirect.mul(caustic).add(o.bedAmbient);
  const bed = shifted.ok.select(shifted.rgb, flat.ok.select(flat.rgb, analytic));
  const Tr = vec3(...TANNIN_SIGMA).add(SCATTER_SIGMA).mul(path.negate()).exp();
  // High: local SH for in-scatter and foam (no extra canopy factor, the SH is
  // already local). Smooth: roughest PMREM lobe, keeping five samplers.
  const up = vec3(0, 1, 0);
  const irradianceUp: V3 = high ? light.irradiance(p, up)
    : light.reflection(up, float(1)).mul(o.canopyVisibility.mul(0.6).add(0.4)).mul(Math.PI);
  const ambient = irradianceUp.mul(1 / Math.PI);
  const transmitted = bed.mul(Tr).add(vec3(...TANNIN_INSCATTER).mul(ambient).mul(Tr.oneMinus()));

  // Reflection: SSR where confident, otherwise PMREM × canopy visibility.
  const R = reflect(V.negate(), N) as unknown as V3;
  const probe = light.reflection(R, roughness).mul(o.canopyVisibility);
  let reflection: V3 = probe, confidence: F = float(0);
  if (o.ssr && high) {
    const ssrTex = o.ssr, ssrSize = sizeOf(ssrTex);
    const word = textureLoad(ssrTex, ivec2(surf.xy.mul(ssrSize).floor().clamp(vec2(0, 0), ssrSize.sub(1)))) as unknown as V4;
    const hit = unpackFn({ c: word }) as unknown as V3;
    const hitUV = hit.xy;
    const hitPoint = reconstruct(hitUV, loadZ(hitUV));
    const hitColor = bedSampleFn({ snap, uv: hitUV, zMin: float(1e-4) }) as unknown as V4;
    const residual = R.cross(hitPoint.sub(p)).length();
    const edgeUV = hitUV.min(hitUV.oneMinus());
    const edge = smoothstep(0, SSR_EDGE_UV, edgeUV.x.min(edgeUV.y));
    const thick = residual.div(2 * SSR_TOLERANCE_M).oneMinus().clamp(0, 1);
    const rough = roughness.div(SSR_ROUGH_CUT).oneMinus().clamp(0, 1);
    confidence = hit.z.mul(edge).mul(thick).mul(rough).mul(hitColor.w.greaterThan(1e-4).select(float(1), float(0)));
    reflection = mix(probe, hitColor.xyz.div(hitColor.w.max(1e-4)), confidence);
  }
  const cosNV = N.dot(V).clamp(0, 1);
  const fresnel = float(WATER_F0).add(cosNV.oneMinus().pow(5).mul(1 - WATER_F0));

  // Bounded GGX key highlight (implicit visibility), capped before bloom.
  const L = light.keyDir, H = V.add(L).normalize();
  const nl = N.dot(L).max(0), nh = N.dot(H).max(0);
  const a2 = roughness.mul(roughness).mul(roughness.mul(roughness));
  const dd = nh.mul(nh).mul(a2.sub(1)).add(1);
  const D = a2.div(dd.mul(dd).mul(Math.PI).max(1e-6));
  const fh = float(WATER_F0).add(V.dot(H).clamp(0, 1).oneMinus().pow(5).mul(1 - WATER_F0));
  const specular = light.keyRadiance.mul(keyVis).mul(D.mul(fh).mul(nl).mul(0.25)).min(vec3(SPECULAR_CAP, SPECULAR_CAP, SPECULAR_CAP));

  const surface = mix(transmitted, reflection, fresnel).add(specular);
  const foam = foamFn({ q, flow: chart.flow, sd: chart.distance, wake: chart.wake, time: o.time }) as unknown as F;
  const foamLit = vec3(...FOAM_ALBEDO).mul(1 / Math.PI).mul(light.keyRadiance.mul(keyVis).mul(nl).add(irradianceUp));
  const lit = mix(surface, foamLit, foam);
  const air = light.air(p);
  const color = lit.mul(air.w.oneMinus()).add(air.xyz);
  return { color, normal: N, roughness, foam, confidence, fresnel, path, refractMode, caustic,
    flow: chart.flow, transmittance: Tr };
}

/** Opaque-equivalent material for the resolved optical surface. air() is applied once inside. */
export function createStreamMaterial(o: StreamSurfaceInputs) {
  const nodes = streamSurfaceNodes(o);
  const material = new T.MeshBasicNodeMaterial();
  material.colorNode = vec4(nodes.color, 1);
  material.fog = false;
  material.transparent = false;
  material.name = 'stream-optics';
  return { material, nodes };
}

// ---------------------------------------------------------------------------
// Passes: half-res opaque snapshot and High SSR
// ---------------------------------------------------------------------------

const mat4Uniform = () => uniform(new T.Matrix4());
interface CameraUniforms {
  view: ReturnType<typeof mat4Uniform>;
  proj: ReturnType<typeof mat4Uniform>;
  projInv: ReturnType<typeof mat4Uniform>;
  world: ReturnType<typeof mat4Uniform>;
}
function cameraUniforms(): CameraUniforms {
  return { view: mat4Uniform(), proj: mat4Uniform(), projInv: mat4Uniform(), world: mat4Uniform() };
}
function copyCamera(u: CameraUniforms, camera: T.Camera) {
  u.view.value.copy(camera.matrixWorldInverse);
  u.proj.value.copy(camera.projectionMatrix);
  u.projInv.value.copy(camera.projectionMatrixInverse);
  u.world.value.copy(camera.matrixWorld);
}
function halfTarget(width: number, height: number, type: T.TextureDataType) {
  const [w, h] = halfSize(width, height);
  const target = new T.RenderTarget(w, h, { type, format: T.RGBAFormat, depthBuffer: false, generateMipmaps: false,
    magFilter: type === T.HalfFloatType ? T.LinearFilter : T.NearestFilter,
    minFilter: type === T.HalfFloatType ? T.LinearFilter : T.NearestFilter });
  target.texture.colorSpace = T.NoColorSpace;
  return target;
}
function renderInto(renderer: T.WebGPURenderer, target: T.RenderTarget, quad: T.QuadMesh) {
  const previous = renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  quad.render(renderer);
  renderer.setRenderTarget(previous);
}

const snapshotZFn = wgslFn(`
fn streamViewZ(uv: vec2f, raw: f32, projInv: mat4x4f, reversed: f32) -> f32 {
  let far=select(raw>=1.,raw<=0.,reversed>.5);
  let h=projInv*vec4f(uv.x*2.-1.,1.-uv.y*2.,raw,1.);
  let z=-h.z/h.w;
  return select(select(0.,z,z>0. && z<100000.),0.,far);
}`);

/**
 * Half-res opaque copy. For each output texel take the nearest of the 2 × 2
 * source depths and the RGB of that same texel, so colour never bleeds across a
 * silhouette. Draw only when water is visible.
 */
export function createOpaqueSnapshot(o: { width: number; height: number; reversedDepth: boolean }) {
  const target = halfTarget(o.width, o.height, T.HalfFloatType);
  const cam = cameraUniforms();
  const colorPlaceholder = new T.DataTexture(new Uint16Array(4), 1, 1, T.RGBAFormat, T.HalfFloatType);
  const depthPlaceholder = new T.DepthTexture(1, 1);
  const full = uniform(new T.Vector2(o.width, o.height));
  const base = screenCoordinate.xy.floor().mul(2);
  const at = (dx: number, dy: number) => ivec2(base.add(vec2(dx, dy)).min(full.sub(1)));
  const depthNodes: T.TextureNode[] = [], colorNodes: T.TextureNode[] = [];
  const raw = (dx: number, dy: number) => {
    const n = textureLoad(depthPlaceholder, at(dx, dy)); depthNodes.push(n);
    return (n as unknown as V4).x;
  };
  const rgb = (dx: number, dy: number) => {
    const n = textureLoad(colorPlaceholder, at(dx, dy)); colorNodes.push(n);
    return (n as unknown as V4).xyz;
  };
  const d00 = raw(0, 0), d10 = raw(1, 0), d01 = raw(0, 1), d11 = raw(1, 1);
  const nearer = (a: F, b: F): B => (o.reversedDepth ? a.greaterThan(b) : a.lessThan(b));
  const pickA = nearer(d10, d00), dA = pickA.select(d10, d00), cA = pickA.select(rgb(1, 0), rgb(0, 0));
  const pickB = nearer(d11, d01), dB = pickB.select(d11, d01), cB = pickB.select(rgb(1, 1), rgb(0, 1));
  const pick = nearer(dB, dA), depth = pick.select(dB, dA), color = pick.select(cB, cA);
  const uv = screenCoordinate.xy.floor().add(0.5).div(full.mul(0.5));
  const z = snapshotZFn({ uv, raw: depth, projInv: cam.projInv, reversed: float(o.reversedDepth ? 1 : 0) }) as unknown as F;
  const material = new T.NodeMaterial();
  material.fragmentNode = vec4(color, z);
  material.name = 'stream-opaque-snapshot';
  const quad = new T.QuadMesh(material);
  return {
    target, material,
    bytes: target.width * target.height * 8,
    setSources(color: T.Texture, depth: T.Texture) {
      for (const n of colorNodes) n.value = color;
      for (const n of depthNodes) n.value = depth;
      const img = color.image as { width?: number; height?: number };
      full.value.set(img.width ?? o.width, img.height ?? o.height);
    },
    render(renderer: T.WebGPURenderer, camera: T.Camera) { copyCamera(cam, camera); renderInto(renderer, target, quad); },
    dispose() { target.dispose(); material.dispose(); colorPlaceholder.dispose(); depthPlaceholder.dispose(); },
  };
}

// Camera ray through a half-res pixel and its hit on the registered stream
// level: (q.xz, t, valid). The caller checks stream membership at q.
const ssrRayFn = wgslFn(`
fn streamSSRRay(pix: vec2f, size: vec2f, level: f32, projInv: mat4x4f, world: mat4x4f) -> vec4f {
  let uv=(pix+.5)/size;
  let cam=world[3].xyz;
  let dir=normalize(streamReconstruct(uv,1.,projInv,world)-cam);
  if(abs(dir.y)<.0001) { return vec4f(0.,0.,-1.,0.); }
  let t=(level-cam.y)/dir.y;
  return vec4f(cam.xz+dir.xz*t,t,select(0.,1.,t>0.));
}`, [reconstructFn as never]);

// One jittered reflected ray per covered half-res pixel. The water body is
// identified before any plane test: the stream plane only where the stream
// bitset says channel (streamT > 0), registered pools at their own levels,
// everything else misses to the probe. ≤12 steps with t ≤ 8 m against the
// snapshot's nearest-of-2×2 depth (single-level, not Hi-Z), 4 bisections,
// 0.08 m tolerance.
const ssrFn = wgslFn(`
fn streamSSR(pix: vec2f, snap: texture_2d<f32>, streamT: f32,
             pool0: vec4f, pool1: vec4f, pool2: vec4f, pool3: vec4f, levels: vec4f,
             view: mat4x4f, proj: mat4x4f, projInv: mat4x4f, world: mat4x4f, frame: f32, roughness: f32) -> vec4f {
  let size=vec2f(textureDimensions(snap));
  let hi=vec2i(size)-1;
  let uv=(pix+.5)/size;
  let cam=world[3].xyz;
  let dir=normalize(streamReconstruct(uv,1.,projInv,world)-cam);
  let miss=vec4f(1.);
  if(abs(dir.y)<.0001) { return miss; }
  var tBest=1e9;
  if(streamT>0.) { tBest=streamT; }
  let pools=array<vec4f,4>(pool0,pool1,pool2,pool3);
  for(var k=0;k<4;k++) {
    let pl=pools[k];
    if(pl.z<=0.) { continue; }
    let tp=(levels[k]-cam.y)/dir.y;
    if(tp>0. && tp<tBest && length(cam.xz+dir.xz*tp-pl.xy)<pl.z) { tBest=tp; }
  }
  if(tBest>1e8) { return miss; }
  let P=cam+dir*tBest;
  let zP=-(view*vec4f(P,1.)).z;
  let zHere=textureLoad(snap,clamp(vec2i(pix),vec2i(0),hi),0).w;
  if(zHere>0. && zHere<zP-.02) { return miss; }
  let j=fract(52.9829189*fract(dot(pix+vec2f(frame*5.588),vec2f(.06711056,.00583715))));
  let j2=fract(j*1.618034+frame*.1376);
  let spread=roughness*.5*sqrt(j);
  let N=normalize(vec3f(cos(j2*6.2831853)*spread,1.,sin(j2*6.2831853)*spread));
  let R=reflect(dir,N);
  if(R.y<=0.) { return miss; }
  var tPrev=0.;
  for(var i=0;i<12;i++) {
    let s=(f32(i)+j)/12.;
    let t=.05+7.95*s*s;
    let c=streamProject(P+R*t,view,proj);
    if(any(c.xy<vec2f(0.)) || any(c.xy>vec2f(1.))) { return miss; }
    let zs=textureLoad(snap,min(vec2i(c.xy*size),hi),0).w;
    if(zs>0. && c.z>zs) {
      var lo=tPrev;
      var up=t;
      for(var r=0;r<4;r++) {
        let m=.5*(lo+up);
        let cm=streamProject(P+R*m,view,proj);
        let zm=textureLoad(snap,min(vec2i(clamp(cm.xy,vec2f(0.),vec2f(1.))*size),hi),0).w;
        if(zm>0. && cm.z>zm) { up=m; } else { lo=m; }
      }
      let ch=streamProject(P+R*up,view,proj);
      let zh=textureLoad(snap,min(vec2i(clamp(ch.xy,vec2f(0.),vec2f(1.))*size),hi),0).w;
      if(abs(ch.z-zh)>.08) { return miss; }
      let q=min(vec2u(round(clamp(ch.xy,vec2f(0.),vec2f(1.))*65535.)),vec2u(65534u));
      return vec4f(f32(q.x>>8u),f32(q.x&255u),f32(q.y>>8u),f32(q.y&255u))/255.;
    }
    tPrev=t;
  }
  return miss;
}`, [reconstructFn as never, projectFn as never]);

/** High-tier SSR hit pass. Returns null on Smooth, which has no SSR. */
export function createStreamSSR(o: { tier: StreamTier; width: number; height: number; snapshot: T.Texture; chart: FlowChart;
  level: number; roughness?: number }) {
  if (o.tier !== 'high') return null;
  const target = halfTarget(o.width, o.height, T.UnsignedByteType);
  const cam = cameraUniforms();
  const level = uniform(o.level), frame = uniform(0), roughness = uniform(o.roughness ?? ROUGHNESS_MAX);
  const pools = Array.from({ length: MAX_SSR_POOLS }, () => uniform(new T.Vector4(0, 0, 0, 0)));
  const poolLevels = uniform(new T.Vector4(0, 0, 0, 0));
  const pix = screenCoordinate.xy.floor();
  const ray = ssrRayFn({ pix, size: sizeOf(o.snapshot), level, projInv: cam.projInv, world: cam.world }) as unknown as V4;
  const inStream = ray.w.mul(streamMember(o.chart, ray.xy));
  const streamT = inStream.greaterThan(0.5).select(ray.z, float(-1));
  const word = ssrFn({
    pix, snap: texture(o.snapshot), streamT,
    pool0: pools[0], pool1: pools[1], pool2: pools[2], pool3: pools[3], levels: poolLevels,
    view: cam.view, proj: cam.proj, projInv: cam.projInv, world: cam.world, frame, roughness,
  }) as unknown as V4;
  const material = new T.NodeMaterial();
  material.fragmentNode = word;
  material.name = 'stream-ssr';
  const quad = new T.QuadMesh(material);
  return {
    target, material,
    bytes: target.width * target.height * 4,
    /** Register up to four pools (x, z, r, level); surplus pools miss to the probe. */
    setPools(data: ArrayLike<number>, count: number) {
      const n = Math.min(MAX_SSR_POOLS, count);
      for (let i = 0; i < MAX_SSR_POOLS; i++) {
        const k = i * 4;
        if (i < n) {
          pools[i].value.set(data[k], data[k + 1], data[k + 2], 0);
          poolLevels.value.setComponent(i, data[k + 3]);
        } else pools[i].value.set(0, 0, 0, 0);
      }
    },
    render(renderer: T.WebGPURenderer, camera: T.Camera, serial: number, streamLevel = o.level) {
      copyCamera(cam, camera);
      frame.value = serial % 64;
      level.value = streamLevel;
      renderInto(renderer, target, quad);
    },
    dispose() { target.dispose(); material.dispose(); },
  };
}
