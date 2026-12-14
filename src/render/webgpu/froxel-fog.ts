import * as T from 'three/webgpu';
import { Fn, If, Loop, clamp, float, mix, globalId, int, ivec2, ivec3, mx_noise_float, select, smoothstep, texture3D, textureLoad, textureStore, uniform, vec2, vec3, vec4 } from 'three/tsl';
import { SH_ATLAS_BYTES, shScratchBytes } from './gi-probes';
import { bilerp } from './shadows-csm';

// E2 froxel atmosphere. Two RGBA16F history volumes hold per-froxel source
// (rgb, radiance per metre) and extinction (a); the third holds integrated
// in-scatter (rgb) and transmittance (a) at each slice's far boundary. A 256²
// R8 world cloud sheet at 900 m shades the key in sky, surfaces and froxels.

type V3 = T.Node<'vec3'>;
type F = T.Node<'float'>;

/** Integer clamp; the typings only model float clamp but WGSL clamp is generic. */
const iclamp = (x: T.Node<'int'>, lo: T.Node<'int'> | number, hi: T.Node<'int'> | number) =>
  (clamp as unknown as (a: T.Node<'int'>, b: unknown, c: unknown) => T.Node<'int'>)(x, lo, hi);

/** Dispatch a kernel over explicit workgroup counts (the typings only model 1D counts). */
const kernel = (node: T.Node, groups: number[], size: number[]) =>
  (node as unknown as { compute(count: number[], size: number[]): T.ComputeNode }).compute(groups, size);

const MIB = 1_048_576;
export const FROXEL_HIGH = [96, 54, 48] as const;
export const FROXEL_SMOOTH = [48, 27, 24] as const;
export const FROXEL_NEAR = 0.4;
export const FROXEL_FAR = 180;
export const FROXEL_VOLUMES = 3;
export const FROXEL_INJECT_GROUP = [4, 4, 4] as const;
export const FROXEL_COLUMN_GROUP = [8, 8, 1] as const;
export const FOG_WEIGHT_STABLE = 0.08;
export const FOG_WEIGHT_TRAVEL = 0.25;
export const CLOUD_SIZE = 256;
export const CLOUD_HEIGHT = 900;
/** Sheet extent tiles 12 × 240 m and 32 × 90 m noise cells exactly. */
export const CLOUD_EXTENT = 2880;
export const CLOUD_BANDS = [240, 90] as const;
export const CLOUD_MAX_REDUCTION = 0.7;
const RGBA16F = 8;

export const froxelDims = (smooth: boolean) => smooth ? FROXEL_SMOOTH : FROXEL_HIGH;
export function froxelBytes(smooth: boolean): number {
  const [w, h, d] = froxelDims(smooth);
  return FROXEL_VOLUMES * w * h * d * RGBA16F;
}
export const cloudBytes = () => CLOUD_SIZE * CLOUD_SIZE;
export const ATMOSPHERE_POOL_HIGH = 6.5 * MIB;
export const ATMOSPHERE_POOL_SMOOTH = 1.5 * MIB;
/** Fog + SH + cloud pool, including the SH blend scratch. */
export const atmosphereBytes = (smooth: boolean) => froxelBytes(smooth) + SH_ATLAS_BYTES + shScratchBytes(smooth) + cloudBytes();

// ---------------------------------------------------------------- CPU references

/** Exponential slice boundary z(k) = 0.4 · (180 / 0.4)^(k / Nz), positive view Z in metres. */
export const sliceDepth = (k: number, nz: number) => FROXEL_NEAR * Math.pow(FROXEL_FAR / FROXEL_NEAR, k / nz);
/** Continuous boundary index of a positive view Z. */
export const sliceIndex = (z: number, nz: number) => nz * Math.log(Math.max(z, FROXEL_NEAR) / FROXEL_NEAR) / Math.log(FROXEL_FAR / FROXEL_NEAR);

/** Dawn envelope: peaks at 06:30 EAT, zero outside 05:30–07:30, C¹ at the ends. */
export function dawnEnvelope(hourEAT: number): number {
  const t = hourEAT - 6.5;
  return Math.abs(t) >= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * t);
}

export interface FogSample {
  y: number;
  /** Height above ground, max(0, y − ground). */
  h: number;
  valley: number;
  dawn: number;
  humidity: number;
  rain: number;
}

/** E2 extinction per metre before noise and focal clearance. */
export function extinction(s: FogSample): number {
  const base = 0.0025 * (0.5 + s.humidity);
  return base * (0.55 * Math.exp(-Math.max(0, s.y - 0.32) / 70)
    + 1.6 * s.valley * (1 + 1.5 * s.dawn) * Math.exp(-s.h / 5)) + 0.008 * s.rain;
}

/** σt with advected noise in [0,1] and the 15–23 m focal clearance (close views only). */
export function sigmaT(ext: number, noise: number, cameraDistance: number, clearance: boolean): number {
  const k = clearance ? smoothstepJS(15, 23, cameraDistance) : 1;
  return ext * (0.75 + 0.5 * noise) * k;
}

function smoothstepJS(a: number, b: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Normalised Henyey–Greenstein phase, μ = cos between the camera ray and the direction to the light. */
export const hg = (g: number, mu: number) => (1 - g * g) / (4 * Math.PI * Math.pow(1 + g * g - 2 * g * mu, 1.5));
export const dualPhase = (mu: number) => 0.72 * hg(0.62, mu) + 0.28 * hg(0.85, mu);

/** In-scatter source per metre. */
export const fogSource = (sigma: number, ambient: number, litKey: number, mu: number) =>
  0.91 * sigma * (ambient + litKey * dualPhase(mu));

export interface TemporalState {
  reset: boolean;
  cut: boolean;
  flash: boolean;
  outside: boolean;
  /** Relative density jump between the history and the fresh froxel. */
  densityJump: number;
  /** Camera translation speed in m/s. */
  speed: number;
}

/** Current-frame weight: 0.08 stable, ≥ 0.25 while travelling, 1 on reset, cut, flash, off-history or density jumps > 50%. */
export function temporalWeight(s: TemporalState): number {
  if (s.reset || s.cut || s.flash || s.outside || s.densityJump > 0.5) return 1;
  if (s.speed > 0.5) return Math.min(1, FOG_WEIGHT_TRAVEL + 0.75 * Math.min(1, (s.speed - 0.5) / 20));
  return FOG_WEIGHT_STABLE;
}

/**
 * Front-to-back column integration: t = exp(−σt ds), S += T·src·(1−t)/max(σt, 1e−6), T *= t.
 * `rayLen` is the off-axis length per metre of view Z. Returns S and T per far boundary.
 */
export function integrateColumn(sigma: ArrayLike<number>, source: ArrayLike<number>, nz: number, rayLen = 1) {
  const S = new Float64Array(nz), Tr = new Float64Array(nz);
  let s = 0, tr = 1;
  for (let k = 0; k < nz; k++) {
    const ds = (sliceDepth(k + 1, nz) - sliceDepth(k, nz)) * rayLen;
    const t = Math.exp(-sigma[k] * ds);
    s += tr * source[k] * (1 - t) / Math.max(sigma[k], 1e-6);
    tr *= t;
    S[k] = s; Tr[k] = tr;
  }
  return { S, T: Tr };
}

/** Analytic haze past 180 m continuing from the final S, T. */
export function analyticTail(S: number, Tr: number, sigma: number, source: number, distance: number) {
  const t = Math.exp(-sigma * distance);
  return { S: S + Tr * source * (1 - t) / Math.max(sigma, 1e-6), T: Tr * t };
}

// ---------------------------------------------------------------- cloud sheet

function hash2(x: number, y: number, seed: number) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Periodic value noise over `cells` lattice cells across the unit square. */
function periodicNoise(u: number, v: number, cells: number, seed: number) {
  const x = u * cells, y = v * cells, ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy, sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const w = (a: number) => ((a % cells) + cells) % cells;
  const a = hash2(w(ix), w(iy), seed), b = hash2(w(ix + 1), w(iy), seed);
  const c = hash2(w(ix), w(iy + 1), seed), d = hash2(w(ix + 1), w(iy + 1), seed);
  return a + (b - a) * sx + (c - a + (a - b - c + d) * sx) * sy;
}

/** Deterministic seamless 256² sheet: 240 m and 90 m bands over 2,880 m. */
export function cloudSheet(seed: number, out = new Uint8Array(CLOUD_SIZE * CLOUD_SIZE)): Uint8Array {
  const [a, b] = CLOUD_BANDS.map(m => CLOUD_EXTENT / m);
  for (let j = 0; j < CLOUD_SIZE; j++) for (let i = 0; i < CLOUD_SIZE; i++) {
    const u = (i + 0.5) / CLOUD_SIZE, v = (j + 0.5) / CLOUD_SIZE;
    const n = 0.65 * periodicNoise(u, v, a, seed) + 0.35 * periodicNoise(u, v, b, seed + 1);
    out[j * CLOUD_SIZE + i] = Math.round(Math.min(1, Math.max(0, n)) * 255);
  }
  return out;
}

/** Kilometre modulation that breaks the 2,880 m repeat. */
export const kmModulation = (x: number, z: number) =>
  0.8 + 0.2 * Math.sin(x * 0.00113 + 1.7) * Math.sin(z * 0.00089 + 0.4);

/** Clamped grazing projection of a world point along the key onto the 900 m sheet. */
export function cloudProject(px: number, py: number, pz: number, key: T.Vector3, out = new T.Vector2()): T.Vector2 {
  const t = Math.max(0, CLOUD_HEIGHT - py) / Math.max(key.y, 0.1);
  const ox = key.x * t, oz = key.z * t, l = Math.hypot(ox, oz), k = l > 4000 ? 4000 / l : 1;
  return out.set(px + ox * k, pz + oz * k);
}

/** Direct-light transmittance through the sheet: reduction up to 0.70, zero at night. */
export function cloudTransmittance(density: number, cloudAmount: number, daylight: number): number {
  const c = smoothstepJS(1 - cloudAmount - 0.15, 1 - cloudAmount + 0.15, density);
  return 1 - CLOUD_MAX_REDUCTION * c * Math.min(1, Math.max(0, daylight));
}

/** Wind advection speed in m/s for the sheet. */
export const cloudSpeed = (wind: number) => 5 + 5 * wind;

/** The 256² R8 sheet plus its advection state. Generated once; advection moves the lookup. */
export class CloudSheet {
  readonly data: Uint8Array;
  readonly texture: T.DataTexture;
  readonly offset = uniform(new T.Vector2());
  /** x cloud amount, y daylight. */
  readonly params = uniform(new T.Vector2());
  readonly keyDir = uniform(new T.Vector3(0, 1, 0));

  constructor(seed: number) {
    this.data = cloudSheet(seed);
    const t = this.texture = new T.DataTexture(this.data, CLOUD_SIZE, CLOUD_SIZE, T.RedFormat, T.UnsignedByteType);
    t.minFilter = t.magFilter = T.NearestFilter; t.generateMipmaps = false;
    t.wrapS = t.wrapT = T.RepeatWrapping; t.name = 'cloud-sheet'; t.needsUpdate = true;
  }

  update(dt: number, windDir: T.Vector2, wind: number, cloudAmount: number, daylight: number, keyDir: T.Vector3) {
    const v = cloudSpeed(wind) * dt, l = Math.max(1e-6, windDir.length());
    const o = this.offset.value;
    o.x = (o.x + windDir.x / l * v) % CLOUD_EXTENT; o.y = (o.y + windDir.y / l * v) % CLOUD_EXTENT;
    this.params.value.set(cloudAmount, daylight);
    this.keyDir.value.copy(keyDir);
  }

  /** TSL transmittance at a world point: manual bilinear over four raw loads, no sampler. */
  transmittance(p: V3): F {
    return Fn(() => {
      const key = this.keyDir;
      const t = float(CLOUD_HEIGHT).sub(p.y).max(0).div(key.y.max(0.1));
      const off = key.xz.mul(t), l = off.length();
      const q = p.xz.add(off.mul(float(4000).div(l.max(4000))));
      const s = q.sub(this.offset).div(CLOUD_EXTENT / CLOUD_SIZE).sub(0.5);
      const base = s.floor(), f = s.sub(base);
      const tap = (x: number, y: number) => {
        const c = ivec2(base.add(vec2(x, y)).mod(CLOUD_SIZE).add(CLOUD_SIZE).mod(CLOUD_SIZE));
        return textureLoad(this.texture, c, int(0)).r;
      };
      const n = bilerp(tap(0, 0), tap(1, 0), tap(0, 1), tap(1, 1), f);
      const km = q.x.mul(0.00113).add(1.7).sin().mul(q.y.mul(0.00089).add(0.4).sin()).mul(0.2).add(0.8);
      const amt = this.params.x;
      const c = smoothstep(amt.oneMinus().sub(0.15), amt.oneMinus().add(0.15), n.mul(km));
      return c.mul(this.params.y.clamp(0, 1)).mul(-CLOUD_MAX_REDUCTION).add(1);
    })() as F;
  }
}

// ---------------------------------------------------------------- GPU volume

export interface FogSiteNodes {
  ground(xz: T.Node<'vec2'>): F;
  /** Valley mask V in [0,1]. */
  valley(xz: T.Node<'vec2'>): F;
  /** Cascade key visibility at a world point, including off-screen and oblique sunlight. */
  visibility(p: V3): F;
  /** World cloud transmittance of the key. */
  cloud(p: V3): F;
}

export class FogUniforms {
  /** Unjittered receiver camera. */
  readonly inverseProjection = uniform(new T.Matrix4());
  readonly projection = uniform(new T.Matrix4());
  readonly view = uniform(new T.Matrix4());
  readonly cameraWorld = uniform(new T.Matrix4());
  readonly previousViewProjection = uniform(new T.Matrix4());
  readonly cameraPosition = uniform(new T.Vector3());
  readonly keyDir = uniform(new T.Vector3(0, 1, 0));
  readonly keyRadiance = uniform(new T.Vector3());
  readonly ambient = uniform(new T.Vector3());
  readonly moonDir = uniform(new T.Vector3(0, -1, 0));
  readonly moonRadiance = uniform(new T.Vector3());
  readonly flash = uniform(new T.Vector3());
  /** x humidity, y rain, z dawn, w focal clearance 0/1. */
  readonly air = uniform(new T.Vector4(0.8, 0, 0, 1));
  /** x slice jitter [0,1), y current weight, z time s, w wind m/s. */
  readonly frame = uniform(new T.Vector4(0.5, 1, 0, 0));
  readonly windDir = uniform(new T.Vector2(1, 0));
  /** x tail σ, y enabled. */
  readonly tail = uniform(new T.Vector2(0, 1));
}

export interface FogFrame {
  readonly camera: T.PerspectiveCamera;
  readonly previousViewProjection: T.Matrix4;
  readonly serial: number;
  readonly elapsed: number;
  readonly hourEAT: number;
  readonly humidity: number;
  readonly rain: number;
  readonly wind: number;
  readonly windDir: T.Vector2;
  readonly keyDir: T.Vector3;
  readonly keyRadiance: T.Color;
  readonly ambient: T.Color;
  readonly moonDir: T.Vector3;
  readonly moonRadiance: T.Color;
  readonly flash: T.Color;
  /** Close perspective views keep the 15–23 m clearance; other views omit it. */
  readonly clearance: boolean;
  readonly reset: boolean;
  /** Camera cut: history is discarded like a reset. */
  readonly cut: boolean;
  /** Camera translation speed in m/s for the travel weight. */
  readonly speed: number;
}

/** Halton base-2 jitter within a slice from the frame sequence. */
export function sliceJitter(serial: number): number {
  let f = 1, r = 0, i = (serial % 16) + 1;
  while (i > 0) { f /= 2; r += f * (i % 2); i = Math.floor(i / 2); }
  return r;
}

export class FroxelFog {
  readonly dims: readonly [number, number, number];
  readonly volumes: T.Storage3DTexture[];
  readonly uniforms = new FogUniforms();
  /** inject[i] reads volume i and writes volume 1 − i. */
  readonly inject: T.ComputeNode[];
  /** integrate[i] reads volume i and writes the integrated volume. */
  readonly integrate: T.ComputeNode[];
  private parity = 0;
  private flashWas = false;

  constructor(readonly sites: FogSiteNodes, readonly smooth = false) {
    this.dims = froxelDims(smooth);
    const [w, h, d] = this.dims;
    this.volumes = ['fog-a', 'fog-b', 'fog-integrated'].map(name => {
      const v = new T.Storage3DTexture(w, h, d);
      v.name = name; v.type = T.HalfFloatType; v.format = T.RGBAFormat; v.generateMipmaps = false;
      v.minFilter = v.magFilter = name === 'fog-integrated' ? T.NearestFilter : T.LinearFilter;
      v.wrapS = v.wrapT = v.wrapR = T.ClampToEdgeWrapping;
      return v;
    });
    const g = FROXEL_INJECT_GROUP;
    this.inject = [0, 1].map(i => kernel(injectKernel(this, i), [Math.ceil(w / g[0]), Math.ceil(h / g[1]), Math.ceil(d / g[2])], [...g]));
    this.integrate = [0, 1].map(i => kernel(integrateKernel(this, i),
      [Math.ceil(w / FROXEL_COLUMN_GROUP[0]), Math.ceil(h / FROXEL_COLUMN_GROUP[1]), 1], [...FROXEL_COLUMN_GROUP]));
  }

  get integrated() { return this.volumes[2]; }

  /** Upload per-frame state. Reset, cut and flash force weight 1. */
  update(f: FogFrame) {
    const u = this.uniforms, c = f.camera;
    u.inverseProjection.value.copy(c.projectionMatrixInverse);
    u.projection.value.copy(c.projectionMatrix);
    u.view.value.copy(c.matrixWorldInverse);
    u.cameraWorld.value.copy(c.matrixWorld);
    u.previousViewProjection.value.copy(f.previousViewProjection);
    u.cameraPosition.value.setFromMatrixPosition(c.matrixWorld);
    const rgb = (v: T.Vector3, c: T.Color) => v.set(c.r, c.g, c.b);
    u.keyDir.value.copy(f.keyDir); rgb(u.keyRadiance.value, f.keyRadiance); rgb(u.ambient.value, f.ambient);
    u.moonDir.value.copy(f.moonDir); rgb(u.moonRadiance.value, f.moonRadiance); rgb(u.flash.value, f.flash);
    u.air.value.set(f.humidity, f.rain, dawnEnvelope(f.hourEAT), +f.clearance);
    // A flash forces weight 1 on its first and last frame and while lit.
    const lit = f.flash.r + f.flash.g + f.flash.b > 0, flash = lit || this.flashWas;
    this.flashWas = lit;
    const weight = temporalWeight({ reset: f.reset, cut: f.cut, flash, outside: false, densityJump: 0, speed: f.speed });
    u.frame.value.set(sliceJitter(f.serial), weight, f.elapsed, cloudSpeed(f.wind));
    u.windDir.value.copy(f.windDir).normalize();
    const yc = u.cameraPosition.value.y;
    u.tail.value.x = 0.0025 * (0.5 + f.humidity) * 0.55 * Math.exp(-Math.max(0, yc - 0.32) / 70) + 0.008 * f.rain;
  }

  /** Inject into the next history volume, then integrate it. Separate dispatches order write before read. */
  run(renderer: Pick<T.WebGPURenderer, 'compute'>) {
    const i = this.parity;
    renderer.compute([this.inject[i], this.integrate[1 - i]]);
    this.parity = 1 - i;
  }

  dispose() {
    for (const v of this.volumes) v.dispose();
    for (const n of [...this.inject, ...this.integrate]) n.dispose();
  }
}

const LOG_RATIO = Math.log(FROXEL_FAR / FROXEL_NEAR);
const sliceDepthNode = (k: F, nz: number) => float(FROXEL_NEAR).mul(k.div(nz).mul(LOG_RATIO).exp());

function hgNode(g: number, mu: F): F {
  return float((1 - g * g) / (4 * Math.PI)).div(mu.mul(-2 * g).add(1 + g * g).pow(1.5)) as F;
}
export const dualPhaseNode = (mu: F) => hgNode(0.62, mu).mul(0.72).add(hgNode(0.85, mu).mul(0.28)) as F;

/** View-space ray with z = −1 through a froxel column centre. */
function columnRay(fog: FroxelFog, xy: T.Node<'vec2'>): V3 {
  const [w, h] = fog.dims;
  const uv = xy.add(0.5).div(vec2(w, h));
  const v = fog.uniforms.inverseProjection.mul(vec4(uv.x.mul(2).sub(1), uv.y.mul(-2).add(1), 0.5, 1));
  const r = v.xyz.div(v.w);
  return r.div(r.z.negate()) as V3;
}

function injectKernel(fog: FroxelFog, read: number) {
  const [w, h, d] = fog.dims, u = fog.uniforms, s = fog.sites;
  const history = texture3D(fog.volumes[read]), target = fog.volumes[1 - read];
  return Fn(() => {
    const id = ivec3(globalId);
    If(id.x.lessThan(w).and(id.y.lessThan(h)).and(id.z.lessThan(d)), () => {
      const r = columnRay(fog, vec2(id.xy));
      const z = sliceDepthNode(float(id.z).add(u.frame.x), d);
      const p = u.cameraWorld.mul(vec4(r.mul(z), 1)).xyz.toVar();
      const dist = r.length().mul(z);
      const hAbove = p.y.sub(s.ground(p.xz)).max(0);
      const base = u.air.x.add(0.5).mul(0.0025);
      const ext = base.mul(p.y.sub(0.32).max(0).div(-70).exp().mul(0.55)
        .add(s.valley(p.xz).mul(1.6).mul(u.air.z.mul(1.5).add(1)).mul(hAbove.div(-5).exp())))
        .add(u.air.y.mul(0.008));
      const wind = vec3(u.windDir.x, 0, u.windDir.y).mul(u.frame.w.mul(u.frame.z));
      const noise = mx_noise_float(p.sub(wind).mul(0.08)).mul(0.5).add(0.5).clamp(0, 1);
      const clear = select(u.air.w.greaterThan(0.5), smoothstep(15, 23, dist), float(1));
      const sigma = ext.mul(noise.mul(0.5).add(0.75)).mul(clear).toVar();
      const ray = r.normalize(), rayW = u.cameraWorld.mul(vec4(ray, 0)).xyz;
      const lit = u.keyRadiance.mul(s.visibility(p)).mul(s.cloud(p)).mul(dualPhaseNode(rayW.dot(u.keyDir)));
      const moon = u.moonRadiance.mul(dualPhaseNode(rayW.dot(u.moonDir)));
      const flash = u.flash.mul(1 / (4 * Math.PI));
      const source = u.ambient.add(lit).add(moon).add(flash).mul(sigma.mul(0.91));
      // Reproject the unjittered froxel centre into the previous frustum.
      const centre = u.cameraWorld.mul(vec4(r.mul(sliceDepthNode(float(id.z).add(0.5), d)), 1)).xyz;
      const clip = u.previousViewProjection.mul(vec4(centre, 1));
      const ndc = clip.xy.div(clip.w.max(1e-5));
      // Bounds use the raw previous view Z; the clamped copy only keeps log() and the fetch safe.
      const outside = clip.w.lessThan(FROXEL_NEAR).or(clip.w.greaterThan(FROXEL_FAR))
        .or(ndc.x.lessThan(-1)).or(ndc.x.greaterThan(1)).or(ndc.y.lessThan(-1)).or(ndc.y.greaterThan(1));
      const prevZ = clip.w.clamp(FROXEL_NEAR, FROXEL_FAR);
      const uvw = vec3(ndc.x.mul(0.5).add(0.5), ndc.y.mul(-0.5).add(0.5), prevZ.div(FROXEL_NEAR).log().div(LOG_RATIO));
      const prev = history.sample(clamp(uvw, vec3(0), vec3(1))).level(float(0));
      const jump = prev.a.sub(sigma).abs().greaterThan(prev.a.max(sigma).mul(0.5).add(1e-7));
      const weight = select(outside.or(jump), float(1), u.frame.y);
      textureStore(target, id, mix(prev, vec4(source, sigma), weight));
    });
  })();
}

function integrateKernel(fog: FroxelFog, read: number) {
  const [w, h, d] = fog.dims;
  const current = fog.volumes[read], out = fog.volumes[2];
  return Fn(() => {
    const id = ivec2(globalId.xy);
    If(id.x.lessThan(w).and(id.y.lessThan(h)), () => {
      const rayLen = columnRay(fog, vec2(id)).length();
      const S = vec3(0).toVar(), Tr = float(1).toVar();
      Loop({ start: 0, end: d, type: 'int' }, ({ i }: { i: T.Node<'int'> }) => {
        const k = float(i);
        const ds = sliceDepthNode(k.add(1), d).sub(sliceDepthNode(k, d)).mul(rayLen);
        const v = texture3D(current).load(ivec3(id.x, id.y, i));
        const sigma = v.a.max(0), t = sigma.mul(ds).negate().exp();
        S.addAssign(v.rgb.mul(Tr).mul(t.oneMinus()).div(sigma.max(1e-6)));
        Tr.mulAssign(t);
        textureStore(out, ivec3(id.x, id.y, i), vec4(S, Tr));
      });
    });
  })();
}

// ---------------------------------------------------------------- evaluation

/**
 * LightBridge.air: premultiplied in-scatter (rgb) and opacity 1 − T (a),
 * blended as source one, destination one-minus-source-alpha. Manual trilinear
 * over eight raw loads at positive view Z, value k at slice boundary k + 1,
 * (0, 0, 0, 1) at the near plane. Past 180 m it continues analytically.
 */
export function airEvaluator(fog: FroxelFog): (p: V3) => T.Node<'vec4'> {
  const [w, h, d] = fog.dims, u = fog.uniforms, vol = fog.integrated;
  return (p: V3) => Fn(() => {
    const pv = u.view.mul(vec4(p, 1)).xyz;
    const z = pv.z.negate().max(FROXEL_NEAR);
    const clip = u.projection.mul(vec4(pv, 1));
    const ndc = clip.xy.div(clip.w.max(1e-5));
    const px = vec2(ndc.x.mul(0.5).add(0.5).mul(w), ndc.y.mul(-0.5).add(0.5).mul(h)).sub(0.5);
    const kz = z.div(FROXEL_NEAR).log().div(LOG_RATIO).mul(d).min(d).sub(1);
    const base = vec3(px, kz).floor(), f = vec3(px, kz).sub(base);
    const tap = (x: number, y: number, k: number) => {
      const c = ivec3(base.add(vec3(x, y, k)));
      const cl = ivec3(iclamp(c.x, 0, int(w - 1)), iclamp(c.y, 0, int(h - 1)), iclamp(c.z, 0, int(d - 1)));
      return select(c.z.lessThan(0), vec4(0, 0, 0, 1), texture3D(vol).load(cl));
    };
    const lerpXY = (k: number) => mix(mix(tap(0, 0, k), tap(1, 0, k), f.x), mix(tap(0, 1, k), tap(1, 1, k), f.x), f.y);
    const v = mix(lerpXY(0), lerpXY(1), f.z).toVar();
    // Analytic tail beyond the last slice along the actual ray length.
    const far = z.sub(FROXEL_FAR).max(0).mul(p.distance(u.cameraPosition).div(z));
    const sigma = u.tail.x.max(1e-6), mu = p.sub(u.cameraPosition).normalize().dot(u.keyDir);
    const src = u.ambient.add(u.keyRadiance.mul(dualPhaseNode(mu))).mul(sigma.mul(0.91));
    const t = sigma.mul(far).negate().exp();
    const S = v.rgb.add(src.mul(v.a).mul(t.oneMinus()).div(sigma));
    const Tr = v.a.mul(t);
    return select(u.tail.y.greaterThan(0.5), vec4(S, Tr.oneMinus()), vec4(0, 0, 0, 0));
  })() as T.Node<'vec4'>;
}
