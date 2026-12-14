import * as T from 'three/webgpu';
import { CSMFrustum } from 'three/addons/csm/CSMFrustum.js';
import type { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { Fn, If, clamp, float, int, ivec2, max, select, textureLoad, uniform, vec2, vec4 } from 'three/tsl';

// E2 cascaded key shadows. CSMShadowNode's frustum and split math is reused
// through its public CSMFrustum. Astra's explicit depth-only passes replace the
// addon's cloned lights, nodes and companion targets.

type V3 = T.Node<'vec3'>;
type F = T.Node<'float'>;

/** Integer clamp; the typings only model float clamp but WGSL clamp is generic. */
const iclamp = (x: T.Node<'int'>, lo: T.Node<'int'> | number, hi: T.Node<'int'> | number) =>
  (clamp as unknown as (a: T.Node<'int'>, b: unknown, c: unknown) => T.Node<'int'>)(x, lo, hi);

const MIB = 1_048_576;
export const CSM_CASCADES = 3;
/** Far edge of each perspective split in metres. Cascade 0 starts at camera.near. */
export const CSM_SPLITS = [10, 46, 180] as const;
export const CSM_MAX_FAR = 180;
export const CSM_LIGHT_MARGIN = 220;
/** Each cascade also fits the last 10% of its predecessor so the blend band is covered twice. */
export const CSM_OVERLAP = 0.1;
/** Visibility blends into the next cascade (or terrain cover after the last) over a cascade's last 10%. */
export const CSM_BLEND = 0.1;
export const CSM_SPAN_STEP = 0.25;
export const CSM_KEY_DRIFT_DEG = 0.25;
export const CSM_C2_PERIOD = 4;
export const CSM_MAPS_HIGH = [1280, 896, 768] as const;
/** C1 static cache copy, same size as cascade 1. */
export const CSM_CACHE_HIGH = 896;
export const CSM_MAP_SMOOTH = 1024;
export const CSM_POOL_HIGH = 15 * MIB;
export const CSM_POOL_SMOOTH = 4 * MIB;
/** Sun angular radius in radians, the PCSS penumbra slope. */
export const SUN_ANGULAR_RADIUS = 0.00465;
export const PCSS_BLOCKERS = [8, 6, 0] as const;
export const PCSS_TAPS = [12, 8, 4] as const;
export const SMOOTH_PCF_TAPS = 4;
export const CONTACT_STEPS = 12;
export const CONTACT_STEP_M = 0.25;
export const CONTACT_RANGE_M = 15;

const D32 = 4;
/** Depth-only D32 bytes. High counts the three cascades plus the C1 static copy. */
export function shadowBytes(smooth: boolean): number {
  if (smooth) return CSM_MAP_SMOOTH * CSM_MAP_SMOOTH * D32;
  return [...CSM_MAPS_HIGH, CSM_CACHE_HIGH].reduce((sum, n) => sum + n * n * D32, 0);
}

/** Reverse-Z blocker test from the brief. Off-map taps count as lit. */
export const VISIBLE_REV_WGSL = `fn visibleRev(d: texture_depth_2d, xy: vec2i, z: f32, bias: f32) -> f32 {
  let n = vec2i(textureDimensions(d, 0));
  if (any(xy < vec2i(0)) || any(xy >= n)) { return 1.0; }
  return select(0.0, 1.0, textureLoad(d, xy, 0) <= z + bias);
}`;

// ---------------------------------------------------------------- CPU math

/** Stable Vogel disk including the centre: radius sqrt(i/(n-1)), golden-angle turns. */
export function vogelDisk(n: number): Float32Array {
  const out = new Float32Array(2 * n), golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const r = n > 1 ? Math.sqrt(i / (n - 1)) : 0, a = i * golden;
    out[2 * i] = r * Math.cos(a); out[2 * i + 1] = r * Math.sin(a);
  }
  return out;
}

/** Texel pitch p in metres for an orthographic cascade. */
export const texelPitch = (spanM: number, mapWidth: number) => spanM / mapWidth;

/** Light-space depth bias normalised by the light depth range. */
export function pcssBias(nDotL: number, pitchM: number, depthRange: number): number {
  const s = Math.min(1, Math.max(0, nDotL));
  const metres = Math.min(0.025, Math.max(0.0005, (0.35 + 1.25 * (1 - s)) * pitchM));
  return metres / depthRange;
}

/** Blocker search radius in texels. */
export const searchRadius = (pitchM: number) => Math.min(14, Math.max(2, SUN_ANGULAR_RADIUS * 25 / pitchM));
/** Filter radius in texels from blocker–receiver separation in metres. */
export const penumbraRadius = (separationM: number, pitchM: number) =>
  Math.min(11, Math.max(0.75, SUN_ANGULAR_RADIUS * separationM / pitchM));

/** Quantise a light-space span upward to 0.25 m. */
export const quantizeSpan = (width: number) => Math.ceil(width / CSM_SPAN_STEP - 1e-9) * CSM_SPAN_STEP;
/** Snap a light-space coordinate to the cascade texel grid (span / mapSize), matching the addon's floor. */
export const snapTexel = (v: number, span: number, mapSize: number) => Math.floor(v / (span / mapSize)) * (span / mapSize);

export interface SplitPlan {
  /** Normalised far breaks over min(camera.far, maxFar), last exactly 1 (CSMShadowNode convention). */
  readonly breaks: number[];
  /** Slice edges in metres, [near_i, far_i]. Empty slices collapse to zero length. */
  readonly near: number[];
  readonly far: number[];
  /** Fitted edges with the 10% overlap toward the previous cascade. */
  readonly fitNear: number[];
  readonly fitFar: number[];
  readonly active: number;
}

/**
 * Splits [near, min(far, 180)] at 10 / 46 m. Short frusta clamp every edge;
 * spans that collapse are dropped from `active` and the last live break is 1.
 */
export function planSplits(near: number, far: number, single = false, maxFar = CSM_MAX_FAR): SplitPlan {
  const end = Math.max(near, Math.min(far, maxFar));
  const edges = single ? [end] : CSM_SPLITS.map(s => Math.min(Math.max(s, near), end));
  const plan: SplitPlan = { breaks: [], near: [], far: [], fitNear: [], fitFar: [], active: 0 };
  let start = near;
  for (let i = 0; i < edges.length; i++) {
    const f = i === edges.length - 1 ? end : edges[i];
    if (f - start <= 1e-6 && i !== edges.length - 1) continue;
    if (f - start <= 1e-6 && plan.near.length) break;
    const prev = plan.near.length ? plan.far[plan.far.length - 1] - plan.near[plan.near.length - 1] : 0;
    plan.near.push(start); plan.far.push(f);
    plan.fitNear.push(Math.max(near, start - CSM_OVERLAP * prev)); plan.fitFar.push(f);
    plan.breaks.push(f / end);
    start = f;
  }
  plan.breaks[plan.breaks.length - 1] = 1;
  (plan as { active: number }).active = plan.near.length;
  return plan;
}

/**
 * `customSplitsCallback` for a stock CSMShadowNode in mode 'custom'. It pushes
 * the same normalised breaks as planSplits so the reference validator can
 * compare the addon with this adapter.
 */
export function csmCustomSplits(cascades: number, near: number, far: number, target: number[]) {
  const plan = planSplits(near, far, cascades === 1);
  for (const b of plan.breaks) target.push(b);
  while (target.length < cascades) target.push(1);
}

/** Weight of cascade i at view distance d, linear blend over the last 10% of each slice. */
export function cascadeWeights(d: number, plan: SplitPlan, out = new Float32Array(CSM_CASCADES)): Float32Array {
  out.fill(0);
  for (let i = 0; i < plan.active; i++) {
    const n = plan.near[i], f = plan.far[i], band = CSM_BLEND * (f - n);
    if (d < (i === 0 ? -Infinity : n) || d > f) continue;
    const t = band > 0 ? Math.min(1, Math.max(0, (d - (f - band)) / band)) : 0;
    out[i] += 1 - t;
    if (i + 1 < plan.active) out[i + 1] += t;
    return out;
  }
  return out;
}

/** Reverse-Z device depth to positive view distance. */
export const reverseZToViewZ = (d: number, near: number, far: number) => near * far / (d * (far - near) + near);

// ---------------------------------------------------------------- fit

export interface CascadeFit {
  index: number;
  empty: boolean;
  near: number;
  far: number;
  mapSize: number;
  span: number;
  pitch: number;
  /** Light camera near/far along the key direction in metres. */
  lightNear: number;
  lightFar: number;
  /** Snapped light-space centre (x, y) and the world-space light camera position. */
  readonly center: T.Vector2;
  readonly position: T.Vector3;
  /** Orthographic reverse-Z projection used by the depth-only pass. */
  readonly projection: T.Matrix4;
  /** World → light view. */
  readonly view: T.Matrix4;
  /** World → (texel u, texel v, reverse depth), u/v in [0,1] with v downward. */
  readonly matrix: T.Matrix4;
}

const _up = new T.Vector3(0, 1, 0), _alt = new T.Vector3(0, 0, 1), _zero = new T.Vector3(), _orient = new T.Matrix4(), _orientInv = new T.Matrix4();
const _camToLight = new T.Matrix4(), _box = new T.Box3(), _c = new T.Vector3();
const _bias = new T.Matrix4().set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);

function makeFit(index: number): CascadeFit {
  return { index, empty: true, near: 0, far: 0, mapSize: 0, span: 0, pitch: 0, lightNear: 0, lightFar: 0,
    center: new T.Vector2(), position: new T.Vector3(), projection: new T.Matrix4(), view: new T.Matrix4(),
    matrix: new T.Matrix4() };
}

/** Frustum slice between two view distances, lerped exactly like CSMFrustum.split. */
function slice(main: CSMFrustum, n: number, f: number, out: CSMFrustum) {
  const nz = main.vertices.near[0].z, fz = main.vertices.far[0].z;
  const a = (-n - nz) / (fz - nz), b = (-f - nz) / (fz - nz);
  for (let j = 0; j < 4; j++) {
    out.vertices.near[j].lerpVectors(main.vertices.near[j], main.vertices.far[j], Math.max(0, a));
    out.vertices.far[j].lerpVectors(main.vertices.near[j], main.vertices.far[j], Math.min(1, b));
  }
}

/** Rotation-invariant width used by CSMShadowNode._updateShadowBounds. */
function boundWidth(fr: CSMFrustum) {
  const p1 = fr.vertices.far[0], far2 = fr.vertices.far[2], near2 = fr.vertices.near[2];
  return Math.max(p1.distanceTo(far2), p1.distanceTo(near2));
}

export interface FitInput {
  /** Unjittered receiver camera with an up-to-date projection and world matrix. */
  readonly camera: T.Camera & { near: number; far: number };
  /** Unit direction toward the key light. */
  readonly keyDir: T.Vector3;
  /** True when the camera projection was built with reversed depth. */
  readonly reversedDepth?: boolean;
  /** Smooth and far RTS: one fitted 1024² map. */
  readonly single: boolean;
}

/** Fits all cascades. Allocation-free after construction. */
export class CascadeFitter {
  readonly fits = [makeFit(0), makeFit(1), makeFit(2)];
  plan: SplitPlan = planSplits(0.1, CSM_MAX_FAR);
  private readonly main = new CSMFrustum();
  private readonly main2 = new CSMFrustum({ reversedDepth: true });
  private readonly part = new CSMFrustum();
  private readonly lightSpace = new CSMFrustum();

  fit(input: FitInput): CascadeFit[] {
    const { camera, keyDir } = input;
    const main = input.reversedDepth ? this.main2 : this.main;
    main.setFromProjectionMatrix(camera.projectionMatrix, CSM_MAX_FAR);
    const plan = this.plan = planSplits(camera.near, camera.far, input.single);
    _c.copy(keyDir).negate();
    _orient.lookAt(_zero, _c, Math.abs(keyDir.y) > 0.999 ? _alt : _up);
    _orientInv.copy(_orient).invert();
    _camToLight.multiplyMatrices(_orientInv, camera.matrixWorld);
    for (let i = 0; i < CSM_CASCADES; i++) {
      const fit = this.fits[i];
      fit.empty = i >= plan.active;
      if (fit.empty) continue;
      fit.near = plan.near[i]; fit.far = plan.far[i];
      fit.mapSize = input.single ? CSM_MAP_SMOOTH : CSM_MAPS_HIGH[i];
      slice(main, plan.fitNear[i], plan.fitFar[i], this.part);
      fit.span = quantizeSpan(boundWidth(this.part));
      fit.pitch = texelPitch(fit.span, fit.mapSize);
      this.part.toSpace(_camToLight, this.lightSpace);
      _box.makeEmpty();
      for (let j = 0; j < 4; j++) {
        _box.expandByPoint(this.lightSpace.vertices.near[j]);
        _box.expandByPoint(this.lightSpace.vertices.far[j]);
      }
      _box.getCenter(_c);
      fit.center.set(snapTexel(_c.x, fit.span, fit.mapSize), snapTexel(_c.y, fit.span, fit.mapSize));
      // Light camera looks down -Z of its orientation; start the light margin above the slice.
      fit.lightNear = 0;
      fit.lightFar = (_box.max.z - _box.min.z) + CSM_LIGHT_MARGIN;
      fit.position.set(fit.center.x, fit.center.y, _box.max.z + CSM_LIGHT_MARGIN).applyMatrix4(_orient);
      fit.view.copy(_orient).setPosition(fit.position).invert();
      const h = fit.span / 2;
      fit.projection.makeOrthographic(-h, h, h, -h, fit.lightNear, fit.lightFar, T.WebGPUCoordinateSystem, true);
      fit.matrix.multiplyMatrices(_bias, fit.projection).multiply(fit.view);
    }
    return this.fits;
  }
}

/**
 * Validates the adapter against an unjittered stock CSMShadowNode in custom
 * mode. The shim drives only the addon's split and frustum steps, which in
 * r186 need `camera` and `mainFrustum` set before the private `_getBreaks` and
 * `_initCascades`. Returns the largest corner error in metres.
 */
export function validateAgainstStock(node: CSMShadowNode, camera: T.PerspectiveCamera, reversedDepth = false): number {
  if (T.REVISION !== '186') throw Error('CSM shim is version-tested on r186 only, got r' + T.REVISION);
  const shim = node as unknown as {
    camera: T.Camera; mainFrustum: CSMFrustum; frustums: CSMFrustum[]; breaks: number[];
    mode: string; maxFar: number; cascades: number; _getBreaks(): void; _initCascades(): void;
  };
  if (shim.mode !== 'custom' || shim.maxFar !== CSM_MAX_FAR || shim.cascades !== CSM_CASCADES)
    throw Error('Stock reference must be custom mode, maxFar 180, 3 cascades');
  shim.camera = camera;
  shim.mainFrustum = new CSMFrustum({ webGL: false, reversedDepth });
  shim._getBreaks();
  shim._initCascades();
  const main = new CSMFrustum({ reversedDepth });
  main.setFromProjectionMatrix(camera.projectionMatrix, CSM_MAX_FAR);
  const plan = planSplits(camera.near, camera.far), part = new CSMFrustum();
  let error = 0;
  for (let i = 0; i < plan.active; i++) {
    slice(main, plan.near[i], plan.far[i], part);
    const ref = shim.frustums[i];
    for (let j = 0; j < 4; j++) {
      error = Math.max(error, ref.vertices.near[j].distanceTo(part.vertices.near[j]),
        ref.vertices.far[j].distanceTo(part.vertices.far[j]));
    }
  }
  return error;
}

// ---------------------------------------------------------------- cache and cadence

export interface CacheInput {
  readonly fit: CascadeFit;
  readonly keyDir: T.Vector3;
  readonly epoch: number;
  readonly cut: boolean;
  /** Bumped by the owner on static LOD, geometry or caster classification changes. */
  readonly staticVersion: number;
}

/** C1 static depth cache: terrain, rigid wood, rocks and logs only. */
export class StaticCascadeCache {
  valid = false;
  private readonly center = new T.Vector2();
  private readonly key = new T.Vector3();
  private span = 0;
  private size = 0;
  private epoch = -1;
  private version = -1;

  /** True when the cached static depth no longer matches and must be redrawn. */
  dirty(input: CacheInput): boolean {
    const { fit } = input;
    if (!this.valid || input.cut || input.epoch !== this.epoch || input.staticVersion !== this.version) return true;
    if (fit.span !== this.span || fit.mapSize !== this.size || !fit.center.equals(this.center)) return true;
    const cos = Math.min(1, Math.max(-1, this.key.dot(input.keyDir)));
    return Math.acos(cos) * 180 / Math.PI >= CSM_KEY_DRIFT_DEG;
  }

  /** Record the state the static depth was just rendered with. */
  store(input: CacheInput) {
    this.valid = true;
    this.center.copy(input.fit.center); this.key.copy(input.keyDir);
    this.span = input.fit.span; this.size = input.fit.mapSize;
    this.epoch = input.epoch; this.version = input.staticVersion;
  }

  invalidate() { this.valid = false; }
}

/** Restores the whole matching D32 subresource. Both textures need COPY_SRC/COPY_DST. */
export function restoreStaticDepth(renderer: Pick<T.WebGPURenderer, 'copyTextureToTexture'>,
                                   cache: T.DepthTexture, target: T.DepthTexture) {
  const a = cache.image as { width: number; height: number }, b = target.image as { width: number; height: number };
  if (a.width !== b.width || a.height !== b.height) throw Error('Static cascade cache size mismatch');
  renderer.copyTextureToTexture(cache, target);
}

export type CasterGroup = 'static' | 'dynamic' | 'all';
export interface CascadeStep {
  /** Cascade drawn this frame. */
  draw: boolean;
  /** Redraw static casters into the cache (C1) before restoring it. */
  redrawStatic: boolean;
  /** Copy the cache into the live map, then draw `dynamic`. */
  restore: boolean;
  group: CasterGroup;
}

/** C0 every frame, C1 cache + dynamic, C2 every fourth frame or on invalidation. */
export function scheduleCascade(index: number, serial: number, invalidated: boolean, staticDirty: boolean,
                                single: boolean, out: CascadeStep): CascadeStep {
  out.redrawStatic = false; out.restore = false; out.group = 'all'; out.draw = true;
  if (single || index === 0) return out;
  if (index === 1) {
    out.redrawStatic = staticDirty; out.restore = true; out.group = 'dynamic';
    return out;
  }
  out.draw = invalidated || serial % CSM_C2_PERIOD === 0;
  return out;
}

/** Depth-only D32 targets. Fable's ledger reserves `shadowBytes` before calling this. */
export function createShadowTextures(smooth: boolean): { maps: T.DepthTexture[]; cache: T.DepthTexture | null } {
  const make = (n: number, name: string) => {
    const d = new T.DepthTexture(n, n, T.FloatType);
    d.name = name; d.minFilter = d.magFilter = T.NearestFilter;
    d.compareFunction = null; d.generateMipmaps = false;
    return d;
  };
  if (smooth) return { maps: [make(CSM_MAP_SMOOTH, 'csm-smooth')], cache: null };
  return { maps: CSM_MAPS_HIGH.map((n, i) => make(n, 'csm-' + i)), cache: make(CSM_CACHE_HIGH, 'csm-cache-1') };
}

// ---------------------------------------------------------------- shading

/** Per-cascade uniforms. The C2 matrix holds its last rendered fit until refreshed. */
export class CascadeUniforms {
  readonly matrix = [0, 1, 2].map(() => uniform(new T.Matrix4()));
  /** x pitch m, y depth range m, z map size, w enabled. */
  readonly params = [0, 1, 2].map(() => uniform(new T.Vector4()));
  /** x near0, y far0, z far1, w far2. */
  readonly splits = uniform(new T.Vector4(0.1, 10, 46, 180));
  /** World → unjittered view, for cascade selection by view distance. */
  readonly view = uniform(new T.Matrix4());

  update(fits: readonly CascadeFit[], camera: T.Camera, plan: SplitPlan, drawn: readonly boolean[]) {
    for (let i = 0; i < CSM_CASCADES; i++) {
      const fit = fits[i], p = this.params[i].value;
      if (fit.empty) { p.w = 0; continue; }
      if (!drawn[i]) continue;
      this.matrix[i].value.copy(fit.matrix);
      p.set(fit.pitch, fit.lightFar - fit.lightNear, fit.mapSize, 1);
    }
    const n = plan.active;
    this.splits.value.set(plan.near[0], plan.far[0], plan.far[Math.min(1, n - 1)], plan.far[n - 1]);
    if (n < 3) this.params[2].value.w = 0;
    if (n < 2) this.params[1].value.w = 0;
    this.view.value.copy(camera.matrixWorldInverse);
  }
}

/** Reverse-Z comparison (visibleRev): off-map texels count as lit, loads stay in bounds. */
function visible(tex: T.DepthTexture, xy: T.Node<'ivec2'>, size: F, z: F, bias: F): F {
  const n = int(size);
  const off = xy.x.lessThan(0).or(xy.y.lessThan(0)).or(xy.x.greaterThanEqual(n)).or(xy.y.greaterThanEqual(n));
  const d = textureLoad(tex, ivec2(iclamp(xy.x, 0, n.sub(1)), iclamp(xy.y, 0, n.sub(1))), int(0)).x;
  return select(off.or(d.lessThanEqual(z.add(bias))), float(1), float(0)) as F;
}

/** Bilinear comparison PCF with four raw loads. Returns (lit, 1), or (0, 0) for a skipped off-map tap. */
function bilinearTap(tex: T.DepthTexture, uvTexel: T.Node<'vec2'>, size: F, z: F, bias: F): T.Node<'vec2'> {
  const base = uvTexel.sub(0.5).floor(), f = uvTexel.sub(0.5).sub(base);
  const i0 = ivec2(base);
  const inside = uvTexel.x.greaterThanEqual(0).and(uvTexel.y.greaterThanEqual(0))
    .and(uvTexel.x.lessThan(size)).and(uvTexel.y.lessThan(size));
  const v00 = visible(tex, i0, size, z, bias), v10 = visible(tex, i0.add(ivec2(1, 0)), size, z, bias);
  const v01 = visible(tex, i0.add(ivec2(0, 1)), size, z, bias), v11 = visible(tex, i0.add(ivec2(1, 1)), size, z, bias);
  const lit = v00.mix(v10, f.x).mix(v01.mix(v11, f.x), f.y);
  return select(inside, vec2(lit, 1), vec2(0, 0)) as T.Node<'vec2'>;
}

/**
 * Raw `texture_depth_2d` PCSS for one cascade: Vogel blocker search, metric
 * penumbra and bilinear PCF. Off-map taps are skipped and the rest
 * renormalised. No blockers means lit. Uses zero sampler bindings.
 */
export function pcssCascade(tex: T.DepthTexture, u: CascadeUniforms, index: number, p: V3, n: V3, keyDir: V3, smooth = false): F {
  const blockers = smooth ? 0 : PCSS_BLOCKERS[index], taps = smooth ? SMOOTH_PCF_TAPS : PCSS_TAPS[index];
  const search = vogelDisk(8), filter = vogelDisk(taps);
  return Fn(() => {
    const params = u.params[index], pitch = params.x, range = params.y, size = params.z;
    const nl = n.dot(keyDir).clamp(0, 1);
    const bias = nl.oneMinus().mul(1.25).add(0.35).mul(pitch).clamp(0.0005, 0.025).div(range);
    // Normal offset applied once here, one texel along the receiver normal.
    const c = u.matrix[index].mul(vec4(p.add(n.mul(pitch)), 1)).xyz;
    const texel = c.xy.mul(size), z = c.z;
    const radius = float(0).toVar();
    if (blockers > 0) {
      const sr = float(SUN_ANGULAR_RADIUS * 25).div(pitch).clamp(2, 14);
      const sum = float(0).toVar(), count = float(0).toVar();
      for (let i = 0; i < blockers; i++) {
        const q = ivec2(texel.add(vec2(search[2 * i], search[2 * i + 1]).mul(sr)).floor());
        const m = int(size).sub(1);
        const inside = q.x.greaterThanEqual(0).and(q.y.greaterThanEqual(0))
          .and(q.x.lessThanEqual(m)).and(q.y.lessThanEqual(m));
        const d = textureLoad(tex, ivec2(iclamp(q.x, 0, m), iclamp(q.y, 0, m)), int(0)).x;
        const hit = inside.and(d.greaterThan(z.add(bias)));
        sum.addAssign(select(hit, d, float(0)));
        count.addAssign(select(hit, float(1), float(0)));
      }
      const separation = sum.div(count.max(1)).sub(z).mul(range);
      radius.assign(select(count.greaterThan(0),
        float(SUN_ANGULAR_RADIUS).mul(separation).div(pitch).clamp(0.75, 11), float(-1)));
    } else radius.assign(0.75);
    const acc = vec2(0, 0).toVar();
    for (let i = 0; i < taps; i++) {
      acc.addAssign(bilinearTap(tex, texel.add(vec2(filter[2 * i], filter[2 * i + 1]).mul(radius.max(0))), size, z, bias));
    }
    const outside = c.x.lessThan(0).or(c.x.greaterThan(1)).or(c.y.lessThan(0)).or(c.y.greaterThan(1))
      .or(z.lessThan(0)).or(z.greaterThan(1)).or(params.w.lessThan(0.5));
    const lit = select(acc.y.greaterThan(0), acc.x.div(acc.y.max(1e-4)), float(1));
    return select(outside.or(radius.lessThan(0)), float(1), lit);
  })() as F;
}

/**
 * Cascade visibility at a world point: pick by unjittered view distance, blend
 * over the last 10% of each slice and fade to 1 (terrain cover) after the last.
 */
export function cascadeVisibility(maps: readonly T.DepthTexture[], u: CascadeUniforms, p: V3, n: V3, keyDir: V3, smooth: boolean): F {
  return Fn(() => {
    const d = u.view.mul(vec4(p, 1)).z.negate();
    const s = u.splits;
    const near = [s.x, s.y, s.z], far = [s.y, s.z, s.w];
    const vis = float(0).toVar(), weight = float(0).toVar();
    const count = smooth ? 1 : CSM_CASCADES;
    for (let i = 0; i < count; i++) {
      const f = smooth ? s.w : far[i], n0 = smooth ? s.x : near[i];
      const band = f.sub(n0).mul(CSM_BLEND).max(1e-4);
      const t = d.sub(f.sub(band)).div(band).clamp(0, 1);
      const inSlice = (i === 0 ? d.greaterThanEqual(-1e9) : d.greaterThanEqual(n0)).and(d.lessThanEqual(f));
      const prevBand = i > 0 ? near[i].sub(near[i - 1]).mul(CSM_BLEND).max(1e-4) : float(1);
      // Weight from this slice's own range plus the previous slice's blend tail.
      const own = select(inSlice, t.oneMinus(), float(0));
      const tail = i > 0 ? select(d.greaterThan(n0.sub(prevBand)).and(d.lessThan(n0)),
        d.sub(n0.sub(prevBand)).div(prevBand).clamp(0, 1), float(0)) : float(0);
      const w = (count === 1 ? own : own.add(tail)).mul(u.params[i].w);
      const wi = w.toVar();
      // Branch so only the one or two live cascades run their kernels.
      If(wi.greaterThan(1e-4), () => {
        vis.addAssign(pcssCascade(maps[i], u, i, p, n, keyDir, smooth).mul(wi));
        weight.addAssign(wi);
      });
    }
    // Past the last split (or between missing cascades) fade to unshadowed.
    return vis.add(weight.oneMinus().max(0));
  })() as F;
}

/** View-space positive depth from reverse-Z device depth. */
export function reverseZToViewZNode(d: F, near: F, far: F): F {
  return near.mul(far).div(d.mul(far.sub(near)).add(near)) as F;
}

export interface ContactInputs {
  readonly depth: T.DepthTexture;
  /** Unjittered world → clip. */
  readonly viewProjection: T.Node<'mat4'>;
  readonly cameraPosition: V3;
  readonly near: F;
  readonly far: F;
  /** Depth texture size in texels. */
  readonly size: T.Node<'vec2'>;
}

/**
 * 12-step, 0.25 m key-light contact trace in projected depth. Occluders must
 * sit 2–50 cm in front of the ray so background discontinuities and the
 * surface itself do not count. Fades out by 15 m from the camera. Returns
 * direct contact visibility (one channel, never multiplied with cascades).
 */
export function contactTrace(c: ContactInputs, p: V3, n: V3, keyDir: V3): F {
  return Fn(() => {
    const occlusion = float(0).toVar();
    const start = p.add(n.mul(0.02));
    for (let i = 1; i <= CONTACT_STEPS; i++) {
      const q = start.add(keyDir.mul(CONTACT_STEP_M * i));
      const clip = c.viewProjection.mul(vec4(q, 1));
      const ndc = clip.xyz.div(clip.w.max(1e-5));
      const uv = vec2(ndc.x.mul(0.5).add(0.5), ndc.y.mul(-0.5).add(0.5));
      const xy = ivec2(uv.mul(c.size).floor());
      const onScreen = uv.x.greaterThanEqual(0).and(uv.x.lessThan(1)).and(uv.y.greaterThanEqual(0)).and(uv.y.lessThan(1));
      const scene = reverseZToViewZNode(textureLoad(c.depth, xy, int(0)).x, c.near, c.far);
      const rayZ = clip.w;
      const gap = rayZ.sub(scene);
      const hit = onScreen.and(gap.greaterThan(0.02)).and(gap.lessThan(0.5));
      occlusion.assign(max(occlusion, select(hit, float(1 - (i - 1) / CONTACT_STEPS), float(0))));
    }
    const fade = p.distance(c.cameraPosition).div(CONTACT_RANGE_M).clamp(0, 1);
    return occlusion.mul(fade.mul(fade).oneMinus()).oneMinus();
  })() as F;
}

/** LightBridge.keyVisibility: cascade shadow times world cloud transmittance, applied once. */
export function keyVisibilityNode(maps: readonly T.DepthTexture[], u: CascadeUniforms, keyDir: V3, smooth: boolean,
                                  cloud: (p: V3) => F) {
  return (p: V3, n: V3): F => cascadeVisibility(maps, u, p, n, keyDir, smooth).mul(cloud(p)) as F;
}
