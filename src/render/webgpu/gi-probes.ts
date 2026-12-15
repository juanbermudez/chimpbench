import * as T from 'three/webgpu';
import { Fn, If, array, float, mix, getShIrradianceAt, globalId, instancedArray, int, ivec3, smoothstep, texture3D, textureStore, uniform, uint, vec2, vec3, vec4 } from 'three/tsl';

// E2 canopy irradiance volume: 32 × 8 × 32 L2 SH probes over the 256 × 40 × 256 m
// window, packed in LightProbeGridNode's slab layout. Radiance from 16
// equal-solid-angle Fibonacci directions is projected into Three's SH basis
// and cosine-convolved once at evaluation.

type V3 = T.Node<'vec3'>;
type F = T.Node<'float'>;

/** Dispatch a kernel over explicit workgroup counts (the typings only model 1D counts). */
const kernel = (node: T.Node, groups: number[], size: number[]) =>
  (node as unknown as { compute(count: number[], size: number[]): T.ComputeNode }).compute(groups, size);

export const SH_NX = 32, SH_NY = 8, SH_NZ = 32;
export const SH_PITCH = [8, 5, 8] as const;
export const SH_EXTENT = [256, 40, 256] as const;
export const SH_PROBES = SH_NX * SH_NY * SH_NZ;
export const SH_SLABS = 7;
/** Each slab carries the Z range plus one guard slice at either end. */
export const SH_SLAB_DEPTH = SH_NZ + 2;
export const SH_ATLAS_DEPTH = SH_SLAB_DEPTH * SH_SLABS;
const RGBA16F = 8;
export const SH_ATLAS_BYTES = SH_NX * SH_NY * SH_ATLAS_DEPTH * RGBA16F;
export const SH_DIRECTIONS = 16;
export const SH_WEIGHT = 4 * Math.PI / SH_DIRECTIONS;
export const SH_BUDGET_HIGH = 1024, SH_BUDGET_SMOOTH = 512;
export const SH_BLEND_S = 0.25;
/** GPU blend scratch: one batch of seven vec4<f32> rows. */
export const shScratchBytes = (smooth: boolean) => (smooth ? SH_BUDGET_SMOOTH : SH_BUDGET_HIGH) * SH_SLABS * 16;
export const shBytes = (smooth: boolean) => SH_ATLAS_BYTES + shScratchBytes(smooth);
/** Calls per fragment allowed by the LightBridge contract. */
export const SH_CALLS_HIGH = 3, SH_CALLS_SMOOTH = 1;

// ---------------------------------------------------------------- SH basis and quadrature

/** Three's SphericalHarmonics3 real basis. */
export function shBasis(x: number, y: number, z: number, out = new Float64Array(9)): Float64Array {
  out[0] = 0.282095;
  out[1] = 0.488603 * y; out[2] = 0.488603 * z; out[3] = 0.488603 * x;
  out[4] = 1.092548 * x * y; out[5] = 1.092548 * y * z; out[6] = 0.315392 * (3 * z * z - 1);
  out[7] = 1.092548 * x * z; out[8] = 0.546274 * (x * x - y * y);
  return out;
}

/** 16 Fibonacci directions on equal-area latitude bands, xyz interleaved. */
export const SH_DIRS: Float32Array = (() => {
  const d = new Float32Array(SH_DIRECTIONS * 3), golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < SH_DIRECTIONS; i++) {
    const y = 1 - (2 * i + 1) / SH_DIRECTIONS, r = Math.sqrt(1 - y * y), a = i * golden;
    d[3 * i] = r * Math.cos(a); d[3 * i + 1] = y; d[3 * i + 2] = r * Math.sin(a);
  }
  return d;
})();

/** Plain 4π/16 quadrature rows: Q[k][j] = w Y_k(ω_j). */
export const SH_QUADRATURE: Float64Array = (() => {
  const q = new Float64Array(9 * SH_DIRECTIONS), b = new Float64Array(9);
  for (let j = 0; j < SH_DIRECTIONS; j++) {
    shBasis(SH_DIRS[3 * j], SH_DIRS[3 * j + 1], SH_DIRS[3 * j + 2], b);
    for (let k = 0; k < 9; k++) q[k * SH_DIRECTIONS + j] = SH_WEIGHT * b[k];
  }
  return q;
})();

/**
 * Projection rows P = (Q·B)⁻¹·Q. Sixteen Fibonacci points are not a
 * spherical design: on the linear test field 0.6 + 0.2x − 0.3y + 0.25z the
 * plain 4π/16 sum is off by 0.117 absolute irradiance (≈4.2% relative max).
 * The 9 × 9 Gram correction keeps the same samples and weights and makes any
 * radiance inside L ≤ 2 project exactly. It does not guarantee positive
 * reconstruction for high-contrast fields; evaluation clamps final irradiance.
 */
export const SH_PROJECTION: Float32Array = (() => {
  const n = 9, g = new Float64Array(n * 2 * n), b = new Float64Array(9);
  for (let j = 0; j < SH_DIRECTIONS; j++) {
    shBasis(SH_DIRS[3 * j], SH_DIRS[3 * j + 1], SH_DIRS[3 * j + 2], b);
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) g[r * 2 * n + c] += SH_QUADRATURE[r * SH_DIRECTIONS + j] * b[c];
  }
  for (let r = 0; r < n; r++) g[r * 2 * n + n + r] = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(g[r * 2 * n + c]) > Math.abs(g[p * 2 * n + c])) p = r;
    for (let k = 0; k < 2 * n; k++) [g[c * 2 * n + k], g[p * 2 * n + k]] = [g[p * 2 * n + k], g[c * 2 * n + k]];
    const d = g[c * 2 * n + c];
    for (let k = 0; k < 2 * n; k++) g[c * 2 * n + k] /= d;
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = g[r * 2 * n + c];
      for (let k = 0; k < 2 * n; k++) g[r * 2 * n + k] -= f * g[c * 2 * n + k];
    }
  }
  const out = new Float32Array(9 * SH_DIRECTIONS);
  for (let r = 0; r < n; r++) for (let j = 0; j < SH_DIRECTIONS; j++) {
    let s = 0;
    for (let k = 0; k < n; k++) s += g[r * 2 * n + n + k] * SH_QUADRATURE[k * SH_DIRECTIONS + j];
    out[r * SH_DIRECTIONS + j] = s;
  }
  return out;
})();

/** Project 16 RGB radiance samples (48 floats) into 27 SH floats, coefficient-major RGB. */
export function projectRadiance(radiance: ArrayLike<number>, out = new Float32Array(27), rows: ArrayLike<number> = SH_PROJECTION): Float32Array {
  out.fill(0);
  for (let k = 0; k < 9; k++) for (let j = 0; j < SH_DIRECTIONS; j++) {
    const w = rows[k * SH_DIRECTIONS + j];
    out[3 * k] += w * radiance[3 * j]; out[3 * k + 1] += w * radiance[3 * j + 1]; out[3 * k + 2] += w * radiance[3 * j + 2];
  }
  return out;
}

/** Cosine-convolved irradiance (getShIrradianceAt), negatives clamped. */
export function shIrradiance(c: ArrayLike<number>, x: number, y: number, z: number, out = [0, 0, 0]): number[] {
  for (let ch = 0; ch < 3; ch++) {
    const k = (i: number) => c[3 * i + ch];
    const e = k(0) * 0.886227
      + 2 * 0.511664 * (k(1) * y + k(2) * z + k(3) * x)
      + 2 * 0.429043 * (k(4) * x * y + k(5) * y * z + k(7) * x * z)
      + k(6) * (0.743125 * z * z - 0.247708) + 0.429043 * k(8) * (x * x - y * y);
    out[ch] = Math.max(0, e);
  }
  return out;
}

/** Closed-form SH of L(ω) = a + b·ω.y per channel (the analytic initialiser). */
export function shFromVertical(a: ArrayLike<number>, b: ArrayLike<number>, out = new Float32Array(27)): Float32Array {
  out.fill(0);
  for (let ch = 0; ch < 3; ch++) {
    out[ch] = a[ch] * 0.282095 * 4 * Math.PI;
    out[3 + ch] = b[ch] * 0.488603 * 4 * Math.PI / 3;
  }
  return out;
}

// ---------------------------------------------------------------- atlas packing

/** Slab-stacked atlas texel index (RGBA) for cell (x, y), atlas slice zA. */
export const atlasIndex = (x: number, y: number, zA: number) => ((zA * SH_NY + y) * SH_NX + x) * 4;

/** Atlas slices written for cell z in slab t, including the duplicated guards. */
export function slabSlices(t: number, z: number): number[] {
  const base = t * SH_SLAB_DEPTH, out = [base + 1 + z];
  if (z === 0) out.push(base);
  if (z === SH_NZ - 1) out.push(base + SH_SLAB_DEPTH - 1);
  return out;
}

/** Pack 27 coefficients into the seven RGBA16F slabs, last lane zero. */
export function packProbe(data: Uint16Array, x: number, y: number, z: number, c: ArrayLike<number>) {
  for (let t = 0; t < SH_SLABS; t++) {
    for (const zA of slabSlices(t, z)) {
      const i = atlasIndex(x, y, zA);
      for (let l = 0; l < 4; l++) {
        const f = 4 * t + l;
        data[i + l] = T.DataUtils.toHalfFloat(f < 27 ? c[f] : 0);
      }
    }
  }
}

export function unpackProbe(data: Uint16Array, x: number, y: number, z: number, out = new Float32Array(27)): Float32Array {
  for (let f = 0; f < 27; f++) {
    const t = f >> 2, l = f & 3;
    out[f] = T.DataUtils.fromHalfFloat(data[atlasIndex(x, y, t * SH_SLAB_DEPTH + 1 + z) + l]);
  }
  return out;
}

// ---------------------------------------------------------------- radiance model

/** Scene-linear inputs shared by the CPU reference and the compute kernels. */
export interface ProbeLight {
  zenith: T.Color;
  horizon: T.Color;
  keyRadiance: T.Color;
  keyDir: T.Vector3;
  leafAlbedo: T.Color;
  earthAlbedo: T.Color;
  wet: number;
}
export interface ProbeSite {
  /** Height above ground in metres. */
  h: number;
  /** Canopy cover in [0,1]. */
  cover: number;
  /** C2 key visibility at the probe in [0,1]. */
  vis: number;
}

const ch = (c: T.Color, i: number) => i === 0 ? c.r : i === 1 ? c.g : c.b;
const smooth = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
/** Overhead canopy fraction: full cover below 2 m, open above 17 m. */
export const canopyFraction = (s: ProbeSite) => s.cover * (1 - smooth(2, 17, s.h));

/**
 * Radiance toward a probe from direction ω (pointing away from the probe).
 * Sky has no solar disc. Leaves above are lit by the key and sky, damp earth
 * below by the canopy-filtered key and sky.
 */
export function probeRadiance(l: ProbeLight, s: ProbeSite, x: number, y: number, z: number, out = [0, 0, 0]): number[] {
  void x; void z;
  const occ = canopyFraction(s), sunY = Math.max(l.keyDir.y, 0);
  const up = smooth(-0.1, 0.1, y), sy = Math.max(y, 0), earth = 1 - 0.45 * l.wet;
  for (let c = 0; c < 3; c++) {
    const zen = ch(l.zenith, c), hor = ch(l.horizon, c), key = ch(l.keyRadiance, c);
    const skyAvg = 0.5 * (zen + hor);
    const sky = hor + (zen - hor) * sy;
    const leaf = ch(l.leafAlbedo, c) * (key * sunY * s.vis * 0.5 / Math.PI + skyAvg * 0.5);
    const above = sky + (leaf - sky) * occ;
    const eg = key * sunY * s.vis + Math.PI * skyAvg * (1 - 0.72 * occ);
    const below = ch(l.earthAlbedo, c) * earth * eg / Math.PI;
    out[c] = below + (above - below) * up;
  }
  return out;
}

/** Closed-form initialiser: mean upper/lower radiance as a vertical linear field. */
export function analyticProbe(l: ProbeLight, s: ProbeSite, out = new Float32Array(27)): Float32Array {
  const a = [0, 0, 0], b = [0, 0, 0], hi = [0, 0, 0], lo = [0, 0, 0], mid = [0, 0, 0];
  probeRadiance(l, s, 0, 1, 0, hi); probeRadiance(l, s, 0, -1, 0, lo); probeRadiance(l, s, 1, 0.5, 0, mid);
  for (let ch = 0; ch < 3; ch++) {
    const upper = 0.5 * (hi[ch] + mid[ch]);
    a[ch] = 0.5 * (upper + lo[ch]); b[ch] = 0.5 * (upper - lo[ch]);
  }
  return shFromVertical(a, b, out);
}

// ---------------------------------------------------------------- grid placement

export interface GridFrame {
  /** Window origin XZ in metres. */
  originX: number;
  originZ: number;
  /** Area minimum ground height in metres. */
  minGround: number;
}

/** World-space min corner: XZ centred on the window, Y from min ground − 1 m. */
export function gridMin(f: GridFrame, out = new T.Vector3()): T.Vector3 {
  return out.set(f.originX - SH_EXTENT[0] / 2, f.minGround - 1, f.originZ - SH_EXTENT[2] / 2);
}

export function cellCenter(min: T.Vector3, x: number, y: number, z: number, out = new T.Vector3()): T.Vector3 {
  return out.set(min.x + (x + 0.5) * SH_PITCH[0], min.y + (y + 0.5) * SH_PITCH[1], min.z + (z + 0.5) * SH_PITCH[2]);
}

export const cellOf = (i: number) => [i % SH_NX, Math.floor(i / SH_NX) % SH_NY, Math.floor(i / (SH_NX * SH_NY))] as const;

/** Fade weight from 1 inside the cell-centre support to 0 one cell beyond it. */
export function supportWeight(min: T.Vector3, p: T.Vector3): number {
  const g = [(p.x - min.x) / SH_PITCH[0] - 0.5, (p.y - min.y) / SH_PITCH[1] - 0.5, (p.z - min.z) / SH_PITCH[2] - 0.5];
  const n = [SH_NX, SH_NY, SH_NZ];
  let e = 0;
  for (let i = 0; i < 3; i++) e = Math.max(e, -g[i], g[i] - (n[i] - 1));
  return 1 - smooth(0, 1, e);
}

// ---------------------------------------------------------------- CPU reference volume

export type SiteSampler = (p: T.Vector3, out: ProbeSite) => void;

/**
 * CPU reference for the budgeted update. It writes the same packed atlas the
 * GPU path fills and doubles as the WebGPU fallback upload.
 */
export class ShVolumeCPU {
  readonly data = new Uint16Array(SH_NX * SH_NY * SH_ATLAS_DEPTH * 4);
  readonly texture = new T.Data3DTexture(this.data, SH_NX, SH_NY, SH_ATLAS_DEPTH);
  readonly coeffs = new Float32Array(SH_PROBES * 27);
  readonly valid = new Uint8Array(SH_PROBES);
  readonly updated = new Float64Array(SH_PROBES);
  readonly min = new T.Vector3();
  cursor = 0;
  private epoch = -1;
  private regime = -1;
  private readonly site: ProbeSite = { h: 0, cover: 0, vis: 1 };
  private readonly p = new T.Vector3();
  private readonly rad = new Float32Array(SH_DIRECTIONS * 3);
  private readonly target = new Float32Array(27);
  private readonly tmp = [0, 0, 0];

  constructor(readonly budget = SH_BUDGET_HIGH) {
    this.texture.type = T.HalfFloatType; this.texture.format = T.RGBAFormat;
    this.texture.minFilter = this.texture.magFilter = T.LinearFilter;
    this.texture.wrapS = this.texture.wrapT = this.texture.wrapR = T.ClampToEdgeWrapping;
    this.texture.generateMipmaps = false;
  }

  /** Analytic init for every cell and full validity refresh on epoch or regime change. */
  reset(frame: GridFrame, light: ProbeLight, sites: SiteSampler, epoch: number, regime: number) {
    gridMin(frame, this.min);
    this.epoch = epoch; this.regime = regime; this.cursor = 0;
    this.valid.fill(0);
    for (let i = 0; i < SH_PROBES; i++) {
      const [x, y, z] = cellOf(i);
      sites(cellCenter(this.min, x, y, z, this.p), this.site);
      const c = this.coeffs.subarray(27 * i, 27 * i + 27);
      analyticProbe(light, this.site, c);
      packProbe(this.data, x, y, z, c);
    }
    this.texture.needsUpdate = true;
  }

  /** Update one budget of probes. Returns the number written. */
  update(frame: GridFrame, light: ProbeLight, sites: SiteSampler, epoch: number, regime: number, now: number): number {
    if (epoch !== this.epoch || regime !== this.regime) this.reset(frame, light, sites, epoch, regime);
    for (let n = 0; n < this.budget; n++) {
      const i = this.cursor, [x, y, z] = cellOf(i);
      this.cursor = (this.cursor + 1) % SH_PROBES;
      sites(cellCenter(this.min, x, y, z, this.p), this.site);
      for (let j = 0; j < SH_DIRECTIONS; j++) {
        probeRadiance(light, this.site, SH_DIRS[3 * j], SH_DIRS[3 * j + 1], SH_DIRS[3 * j + 2], this.tmp);
        this.rad[3 * j] = this.tmp[0]; this.rad[3 * j + 1] = this.tmp[1]; this.rad[3 * j + 2] = this.tmp[2];
      }
      projectRadiance(this.rad, this.target);
      const alpha = this.valid[i] ? Math.min(1, (now - this.updated[i]) / SH_BLEND_S) : 1;
      const c = this.coeffs.subarray(27 * i, 27 * i + 27);
      for (let k = 0; k < 27; k++) c[k] += (this.target[k] - c[k]) * alpha;
      packProbe(this.data, x, y, z, c);
      this.valid[i] = 1; this.updated[i] = now;
    }
    this.texture.needsUpdate = true;
    return this.budget;
  }
}

// ---------------------------------------------------------------- GPU volume

export interface ShSiteNodes {
  /** Ground height at world XZ. */
  ground(xz: T.Node<'vec2'>): F;
  /** Canopy cover in [0,1] at world XZ. */
  cover(xz: T.Node<'vec2'>): F;
  /** C2 key visibility at a world point. */
  visibility(p: V3): F;
}

/** Light inputs as uniforms, refreshed from the same ProbeLight object the CPU path reads. */
export class ShUniforms {
  readonly min = uniform(new T.Vector3());
  readonly zenith = uniform(new T.Vector3());
  readonly horizon = uniform(new T.Vector3());
  readonly keyRadiance = uniform(new T.Vector3());
  readonly keyDir = uniform(new T.Vector3(0, 1, 0));
  readonly leafAlbedo = uniform(new T.Vector3());
  readonly earthAlbedo = uniform(new T.Vector3());
  /** x wet, y first cell of the batch, z blend alpha, w batch size. */
  readonly params = uniform(new T.Vector4());

  set(light: ProbeLight, min: T.Vector3) {
    this.min.value.copy(min);
    const rgb = (v: T.Vector3, c: T.Color) => v.set(c.r, c.g, c.b);
    rgb(this.zenith.value, light.zenith); rgb(this.horizon.value, light.horizon);
    rgb(this.keyRadiance.value, light.keyRadiance); this.keyDir.value.copy(light.keyDir);
    rgb(this.leafAlbedo.value, light.leafAlbedo); rgb(this.earthAlbedo.value, light.earthAlbedo);
    this.params.value.x = light.wet;
  }
}

/** TSL mirror of probeRadiance. */
function radianceNode(u: ShUniforms, h: F, cover: F, vis: F, dir: V3): V3 {
  const occ = cover.mul(smoothstep(2, 17, h).oneMinus());
  const sunY = u.keyDir.y.max(0), up = smoothstep(-0.1, 0.1, dir.y), sy = dir.y.max(0);
  const skyAvg = u.zenith.add(u.horizon).mul(0.5);
  const sky = u.horizon.add(u.zenith.sub(u.horizon).mul(sy));
  const leaf = u.leafAlbedo.mul(u.keyRadiance.mul(sunY.mul(vis).mul(0.5 / Math.PI)).add(skyAvg.mul(0.5)));
  const above = mix(sky, leaf, occ);
  const eg = u.keyRadiance.mul(sunY.mul(vis)).add(skyAvg.mul(occ.mul(-0.72).add(1).mul(Math.PI)));
  const below = u.earthAlbedo.mul(u.params.x.mul(-0.45).add(1)).mul(eg).div(Math.PI);
  return mix(below, above, up) as V3;
}

function cellCoords(cell: T.Node<'uint'>) {
  return ivec3(int(cell.mod(uint(SH_NX))), int(cell.div(uint(SH_NX)).mod(uint(SH_NY))), int(cell.div(uint(SH_NX * SH_NY))));
}

function cellCenterNode(u: ShUniforms, c: T.Node<'ivec3'>): V3 {
  return u.min.add(vec3(c).add(0.5).mul(vec3(...SH_PITCH))) as V3;
}

/** Writes one slab texel and its guard duplicates. */
function storeSlab(atlas: T.Storage3DTexture, c: T.Node<'ivec3'>, t: number, value: T.Node<'vec4'>) {
  const base = t * SH_SLAB_DEPTH;
  textureStore(atlas, ivec3(c.x, c.y, c.z.add(base + 1)), value);
  If(c.z.equal(0), () => { textureStore(atlas, ivec3(c.x, c.y, int(base)), value); });
  If(c.z.equal(SH_NZ - 1), () => { textureStore(atlas, ivec3(c.x, c.y, int(base + SH_SLAB_DEPTH - 1)), value); });
}

/**
 * GPU volume. `init` writes the analytic field to every cell; `gather` reads a
 * batch's previous coefficients, projects 16 fresh radiance samples and blends
 * into scratch; `scatter` writes scratch back with guards. Separate dispatches
 * keep the atlas from being sampled and stored in one scope.
 */
export class ShVolumeGPU {
  readonly atlas: T.Storage3DTexture;
  readonly uniforms = new ShUniforms();
  readonly scratch: T.StorageBufferNode<'vec4'>;
  readonly init: T.ComputeNode;
  readonly gather: T.ComputeNode;
  readonly scatter: T.ComputeNode;
  cursor = 0;
  /** Last successful dispatch time per batch (8 High, 16 Smooth); −∞ means never visited since reset. */
  readonly visits: Float64Array;
  private epoch = -1;
  private regime = -1;

  constructor(readonly sites: ShSiteNodes, readonly budget = SH_BUDGET_HIGH, nearest = false) {
    if (SH_PROBES % budget) throw Error('SH budget must divide the probe count');
    this.visits = new Float64Array(SH_PROBES / budget).fill(-Infinity);
    const a = this.atlas = new T.Storage3DTexture(SH_NX, SH_NY, SH_ATLAS_DEPTH);
    a.name = 'sh-atlas'; a.type = T.HalfFloatType; a.format = T.RGBAFormat;
    a.minFilter = a.magFilter = nearest ? T.NearestFilter : T.LinearFilter; a.generateMipmaps = false;
    a.wrapS = a.wrapT = a.wrapR = T.ClampToEdgeWrapping;
    this.scratch = instancedArray(budget * SH_SLABS, 'vec4') as unknown as T.StorageBufferNode<'vec4'>;
    // Directions and projection rows are compile-time constants inlined into WGSL.
    const u = this.uniforms;
    const dir = (j: number) => vec3(SH_DIRS[3 * j], SH_DIRS[3 * j + 1], SH_DIRS[3 * j + 2]);
    const weight = (k: number, j: number) => float(SH_PROJECTION[k * SH_DIRECTIONS + j]);

    const site = (c: T.Node<'ivec3'>) => {
      const p = cellCenterNode(u, c).toVar();
      return { p, h: p.y.sub(sites.ground(p.xz)), cover: sites.cover(p.xz).clamp(0, 1), vis: sites.visibility(p).clamp(0, 1) };
    };
    /** Flattened 27 coefficients packed into seven vec4 slabs. */
    const slabs = (coef: V3[]) => {
      const f: F[] = [];
      for (const c of coef) f.push(c.x, c.y, c.z);
      f.push(float(0));
      return Array.from({ length: SH_SLABS }, (_, t) => vec4(f[4 * t], f[4 * t + 1], f[4 * t + 2], f[4 * t + 3]));
    };

    const init = Fn(() => {
      const cell = globalId.x;
      If(cell.lessThan(uint(SH_PROBES)), () => {
        const c = cellCoords(cell), s = site(c);
        const hi = radianceNode(u, s.h, s.cover, s.vis, vec3(0, 1, 0));
        const lo = radianceNode(u, s.h, s.cover, s.vis, vec3(0, -1, 0));
        const mid = radianceNode(u, s.h, s.cover, s.vis, vec3(1, 0.5, 0));
        const upper = hi.add(mid).mul(0.5);
        const a = upper.add(lo).mul(0.5), b = upper.sub(lo).mul(0.5);
        const coef: V3[] = [a.mul(0.282095 * 4 * Math.PI), b.mul(0.488603 * 4 * Math.PI / 3)];
        for (let k = 2; k < 9; k++) coef.push(vec3(0));
        slabs(coef).forEach((v, t) => storeSlab(this.atlas, c, t, v));
      });
    })();
    this.init = kernel(init, [Math.ceil(SH_PROBES / 64), 1, 1], [64, 1, 1]);

    const gather = Fn(() => {
      const i = globalId.x;
      If(i.lessThan(uint(budget)), () => {
        const cell = uint(u.params.y).add(i).mod(uint(SH_PROBES));
        const c = cellCoords(cell), s = site(c);
        const coef: V3[] = Array.from({ length: 9 }, () => vec3(0).toVar());
        for (let j = 0; j < SH_DIRECTIONS; j++) {
          const L = radianceNode(u, s.h, s.cover, s.vis, dir(j)).toVar();
          for (let k = 0; k < 9; k++) (coef[k] as unknown as { addAssign(v: V3): void }).addAssign(L.mul(weight(k, j)));
        }
        const fresh = slabs(coef), alpha = u.params.z;
        const atlas = texture3D(this.atlas);
        fresh.forEach((v, t) => {
          const old = atlas.load(ivec3(c.x, c.y, c.z.add(t * SH_SLAB_DEPTH + 1)));
          this.scratch.element(i.mul(SH_SLABS).add(t)).assign(mix(old, v, alpha));
        });
      });
    })();
    this.gather = kernel(gather, [Math.ceil(budget / 64), 1, 1], [64, 1, 1]);

    const scatter = Fn(() => {
      const i = globalId.x;
      If(i.lessThan(uint(budget)), () => {
        const c = cellCoords(uint(u.params.y).add(i).mod(uint(SH_PROBES)));
        for (let t = 0; t < SH_SLABS; t++) storeSlab(this.atlas, c, t, this.scratch.element(i.mul(SH_SLABS).add(t)));
      });
    })();
    this.scatter = kernel(scatter, [Math.ceil(budget / 64), 1, 1], [64, 1, 1]);
  }

  /** Blend weight for batch b at `now`: 1 on its first visit after a reset, else clamp((now − lastVisit) / 0.25, 0, 1). */
  alphaFor(batch: number, now: number): number {
    const last = this.visits[batch];
    return Number.isFinite(last) ? Math.min(1, Math.max(0, (now - last) / SH_BLEND_S)) : 1;
  }

  /**
   * One frame. Epoch or regime changes run `init` over all 8,192 cells and
   * clear every batch clock, so each batch snaps on its first visit. The
   * cursor and the batch clock advance only after the dispatch was accepted.
   */
  update(renderer: Pick<T.WebGPURenderer, 'compute'>, frame: GridFrame, light: ProbeLight,
         epoch: number, regime: number, now: number) {
    const u = this.uniforms;
    u.set(light, gridMin(frame, u.min.value));
    if (epoch !== this.epoch || regime !== this.regime) {
      renderer.compute(this.init);
      this.epoch = epoch; this.regime = regime; this.cursor = 0;
      this.visits.fill(-Infinity);
    }
    const batch = this.cursor / this.budget;
    u.params.value.set(light.wet, this.cursor, this.alphaFor(batch, now), this.budget);
    renderer.compute([this.gather, this.scatter]);
    this.visits[batch] = now;
    this.cursor = (this.cursor + this.budget) % SH_PROBES;
  }

  dispose() {
    this.atlas.dispose();
    (this.scratch as unknown as { value?: { dispose?(): void } }).value?.dispose?.();
    this.init.dispose();
    this.gather.dispose();
    this.scatter.dispose();
  }
}

// ---------------------------------------------------------------- evaluation

/**
 * LightBridge.irradiance factory. One coefficient set (seven hardware
 * trilinear fetches from the single SH binding) per distinct position node,
 * shared by every direction evaluated at it. Any unit direction is valid,
 * including −N for transmission. Negatives clamp to zero; outside the support
 * the result fades to `sky` over one cell.
 */
export function irradianceEvaluator(atlas: T.Texture, min: T.Node<'vec3'>, sky: (dir: V3) => V3) {
  const sets = new WeakMap<object, { sh: ReturnType<typeof array>; weight: F }>();
  const tex = texture3D(atlas);
  const fetch = (p: V3) => {
    let set = sets.get(p);
    if (set) return set;
    const g = p.sub(min).div(vec3(...SH_PITCH)).sub(0.5).toVar();
    const hi = vec3(SH_NX - 1, SH_NY - 1, SH_NZ - 1);
    const gc = g.clamp(vec3(0), hi);
    const e = g.sub(gc).abs();
    const weight = smoothstep(0, 1, e.x.max(e.y).max(e.z)).oneMinus().toVar();
    const uv = gc.xy.add(0.5).div(vec2(SH_NX, SH_NY));
    const s = Array.from({ length: SH_SLABS }, (_, t) =>
      tex.sample(vec3(uv, gc.z.add(t * SH_SLAB_DEPTH + 1.5).div(SH_ATLAS_DEPTH))).toVar());
    const sh = array([
      s[0].xyz, vec3(s[0].w, s[1].xy), vec3(s[1].zw, s[2].x), s[2].yzw,
      s[3].xyz, vec3(s[3].w, s[4].xy), vec3(s[4].zw, s[5].x), s[5].yzw, s[6].xyz,
    ]);
    set = { sh, weight };
    sets.set(p, set);
    return set;
  };
  return (p: V3, worldDir: V3): V3 => {
    const { sh, weight } = fetch(p);
    const e = (getShIrradianceAt(worldDir, sh) as V3).max(vec3(0));
    return mix(sky(worldDir), e, weight) as V3;
  };
}

/**
 * Fast L0+L1 SH evaluator fetching only the first 3 slabs (c0..c3 = 3 texture3D
 * lookups instead of 7) for Smooth tier and high-overdraw foliage cards.
 */
export function irradianceEvaluatorL1(atlas: T.Texture, min: T.Node<'vec3'>, sky: (dir: V3) => V3) {
  const sets = new WeakMap<object, { c0: V3; c1: V3; c2: V3; c3: V3; weight: F }>();
  const tex = texture3D(atlas);
  const fetch = (p: V3) => {
    let set = sets.get(p);
    if (set) return set;
    const g = p.sub(min).div(vec3(...SH_PITCH)).sub(0.5).toVar();
    const hi = vec3(SH_NX - 1, SH_NY - 1, SH_NZ - 1);
    const gc = g.clamp(vec3(0), hi);
    const e = g.sub(gc).abs();
    const weight = smoothstep(0, 1, e.x.max(e.y).max(e.z)).oneMinus().toVar();
    const uv = gc.xy.add(0.5).div(vec2(SH_NX, SH_NY));
    const s0 = tex.sample(vec3(uv, gc.z.add(1.5).div(SH_ATLAS_DEPTH))).toVar();
    const s1 = tex.sample(vec3(uv, gc.z.add(SH_SLAB_DEPTH + 1.5).div(SH_ATLAS_DEPTH))).toVar();
    const s2 = tex.sample(vec3(uv, gc.z.add(2 * SH_SLAB_DEPTH + 1.5).div(SH_ATLAS_DEPTH))).toVar();
    set = {
      c0: s0.xyz,
      c1: vec3(s0.w, s1.xy),
      c2: vec3(s1.zw, s2.x),
      c3: s2.yzw,
      weight,
    };
    sets.set(p, set);
    return set;
  };
  return (p: V3, worldDir: V3): V3 => {
    const { c0, c1, c2, c3, weight } = fetch(p);
    const e = c0.mul(0.886227)
      .add(c1.mul(worldDir.y).add(c2.mul(worldDir.z)).add(c3.mul(worldDir.x)).mul(2 * 0.511664))
      .max(vec3(0));
    return mix(sky(worldDir), e, weight) as V3;
  };
}

/**
 * Single-fetch L0 SH evaluator (1 texture3D sample instead of 7) for high-overdraw
 * foliage cutout cards that already combine per-crown shell AO and canopy transmission.
 */
export function irradianceEvaluatorL0(atlas: T.Texture, min: T.Node<'vec3'>, sky: (dir: V3) => V3) {
  const sets = new WeakMap<object, { c0: V3; weight: F }>();
  const tex = texture3D(atlas);
  const fetch = (p: V3) => {
    let set = sets.get(p);
    if (set) return set;
    const g = p.sub(min).div(vec3(...SH_PITCH)).sub(0.5).toVar();
    const hi = vec3(SH_NX - 1, SH_NY - 1, SH_NZ - 1);
    const gc = g.clamp(vec3(0), hi);
    const e = g.sub(gc).abs();
    const weight = smoothstep(0, 1, e.x.max(e.y).max(e.z)).oneMinus().toVar();
    const uv = gc.xy.add(0.5).div(vec2(SH_NX, SH_NY));
    const s0 = tex.sample(vec3(uv, gc.z.add(1.5).div(SH_ATLAS_DEPTH))).toVar();
    set = { c0: s0.xyz, weight };
    sets.set(p, set);
    return set;
  };
  return (p: V3, worldDir: V3): V3 => {
    const { c0, weight } = fetch(p);
    const hemi = worldDir.y.mul(0.22).add(0.92);
    const e = c0.mul(0.886227).mul(hemi).max(vec3(0));
    return mix(sky(worldDir), e, weight) as V3;
  };
}

/**
 * Samplerless L0+L1 SH evaluator for Smooth tier (NearestFilter atlas + clamped integer .load()).
 * Emits 0 samplers in Three r186 WGSLNodeBuilder while preserving slab guard indexing and world-space IGN jitter.
 */
export function irradianceEvaluatorL1Nearest(atlas: T.Texture, min: T.Node<'vec3'>, sky: (dir: V3) => V3) {
  const sets = new WeakMap<object, { c0: V3; c1: V3; c2: V3; c3: V3; weight: F }>();
  const tex = texture3D(atlas);
  const fetch = (p: V3) => {
    let set = sets.get(p);
    if (set) return set;
    const g = p.sub(min).div(vec3(...SH_PITCH)).sub(0.5).toVar();
    const hi = vec3(SH_NX - 1, SH_NY - 1, SH_NZ - 1);
    const gc = g.clamp(vec3(0), hi);
    const e = g.sub(gc).abs();
    const weight = smoothstep(0, 1, e.x.max(e.y).max(e.z)).oneMinus().toVar();
    const jit = p.x.mul(0.06711056).add(p.z.mul(0.00583715)).add(p.y.mul(0.0317)).fract().mul(52.9829189).fract();
    const cell = gc.add(jit.sub(0.5)).round().clamp(vec3(0), hi);
    const ci = ivec3(int(cell.x), int(cell.y), int(cell.z)).toVar();
    const s0 = tex.load(ivec3(ci.x, ci.y, ci.z.add(1))).toVar();
    const s1 = tex.load(ivec3(ci.x, ci.y, ci.z.add(SH_SLAB_DEPTH + 1))).toVar();
    const s2 = tex.load(ivec3(ci.x, ci.y, ci.z.add(2 * SH_SLAB_DEPTH + 1))).toVar();
    set = {
      c0: s0.xyz,
      c1: vec3(s0.w, s1.xy),
      c2: vec3(s1.zw, s2.x),
      c3: s2.yzw,
      weight,
    };
    sets.set(p, set);
    return set;
  };
  return (p: V3, worldDir: V3): V3 => {
    const { c0, c1, c2, c3, weight } = fetch(p);
    const e = c0.mul(0.886227)
      .add(c1.mul(worldDir.y).add(c2.mul(worldDir.z)).add(c3.mul(worldDir.x)).mul(2 * 0.511664))
      .max(vec3(0));
    return mix(sky(worldDir), e, weight) as V3;
  };
}

/**
 * Samplerless 1-load L0 SH evaluator for Smooth foliage cards (NearestFilter atlas + clamped integer .load()).
 * Emits 0 samplers in Three r186 WGSLNodeBuilder.
 */
export function irradianceEvaluatorL0Nearest(atlas: T.Texture, min: T.Node<'vec3'>, sky: (dir: V3) => V3) {
  const sets = new WeakMap<object, { c0: V3; weight: F }>();
  const tex = texture3D(atlas);
  const fetch = (p: V3) => {
    let set = sets.get(p);
    if (set) return set;
    const g = p.sub(min).div(vec3(...SH_PITCH)).sub(0.5).toVar();
    const hi = vec3(SH_NX - 1, SH_NY - 1, SH_NZ - 1);
    const gc = g.clamp(vec3(0), hi);
    const e = g.sub(gc).abs();
    const weight = smoothstep(0, 1, e.x.max(e.y).max(e.z)).oneMinus().toVar();
    const jit = p.x.mul(0.06711056).add(p.z.mul(0.00583715)).add(p.y.mul(0.0317)).fract().mul(52.9829189).fract();
    const cell = gc.add(jit.sub(0.5)).round().clamp(vec3(0), hi);
    const ci = ivec3(int(cell.x), int(cell.y), int(cell.z)).toVar();
    const s0 = tex.load(ivec3(ci.x, ci.y, ci.z.add(1))).toVar();
    set = { c0: s0.xyz, weight };
    sets.set(p, set);
    return set;
  };
  return (p: V3, worldDir: V3): V3 => {
    const { c0, weight } = fetch(p);
    const hemi = worldDir.y.mul(0.22).add(0.92);
    const e = c0.mul(0.886227).mul(hemi).max(vec3(0));
    return mix(sky(worldDir), e, weight) as V3;
  };
}
