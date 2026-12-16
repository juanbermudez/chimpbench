import * as T from 'three/webgpu';
import { CSMFrustum } from 'three/addons/csm/CSMFrustum.js';
import type { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { Fn, If, Loop, array, clamp, float, int, ivec2, max, mix, select, texture, textureLoad, uniform, vec2, vec4, wgslFn } from 'three/tsl';

// E2 cascaded key shadows. CSMShadowNode's frustum and split math is reused
// through its public CSMFrustum. Astra's explicit depth-only passes replace the
// addon's cloned lights, nodes and companion targets.

type V3 = T.Node<'vec3'>;
type F = T.Node<'float'>;

const iclamp = (x: T.Node<'int'>, lo: T.Node<'int'> | number, hi: T.Node<'int'> | number) =>
  (clamp as unknown as (a: T.Node<'int'>, b: unknown, c: unknown) => T.Node<'int'>)(x, lo, hi);
const depthNode = (t: T.DepthTexture): T.Node => ((t as unknown as { isNode?: boolean }).isNode ? (t as unknown as T.Node) : texture(t));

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
const R8 = 1;
/** Depth-only D32 bytes. High counts the three cascades plus the C1 static copy. */
export function shadowBytes(smooth: boolean): number {
  if (smooth) return CSM_MAP_SMOOTH * CSM_MAP_SMOOTH * D32;
  return [...CSM_MAPS_HIGH, CSM_CACHE_HIGH].reduce((sum, n) => sum + n * n * D32, 0);
}
/** Companion r8unorm color attachment bytes required by Three r186 Textures.updateRenderTarget. */
export function shadowColorAttachmentBytes(smooth: boolean): number {
  if (smooth) return CSM_MAP_SMOOTH * CSM_MAP_SMOOTH * R8;
  return [...CSM_MAPS_HIGH, CSM_CACHE_HIGH].reduce((sum, n) => sum + n * n * R8, 0);
}
/** Total shadow RenderTarget bytes (D32 depth + r8unorm color attachment). */
export function shadowTargetTotalBytes(smooth: boolean): number {
  return shadowBytes(smooth) + shadowColorAttachmentBytes(smooth);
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
  /** Normalised far breaks over min(camera.far, maxFar), last live entry exactly 1 (CSMShadowNode convention). */
  readonly breaks: number[];
  /** Slice edges in metres, [near_i, far_i]. Entries at or past `active` hold the end distance. */
  readonly near: number[];
  readonly far: number[];
  /** Fitted edges with the 10% overlap toward the previous cascade. */
  readonly fitNear: number[];
  readonly fitFar: number[];
  active: number;
}

/** Fixed three-entry plan, reused every frame so the frame loop does not allocate. */
export const createSplitPlan = (): SplitPlan =>
  ({ breaks: [1, 1, 1], near: [0, 0, 0], far: [0, 0, 0], fitNear: [0, 0, 0], fitFar: [0, 0, 0], active: 0 });

/**
 * Splits [near, min(far, 180)] at 10 / 46 m into `plan`. Short frusta clamp
 * every edge; spans that collapse are dropped from `active` and the last live
 * break is 1.
 */
export function planSplits(near: number, far: number, single = false, maxFar = CSM_MAX_FAR,
                           plan: SplitPlan = createSplitPlan()): SplitPlan {
  const end = Math.max(near, Math.min(far, maxFar)), count = single ? 1 : CSM_CASCADES;
  let start = near, n = 0;
  for (let i = 0; i < count; i++) {
    const f = i === count - 1 ? end : Math.min(Math.max(CSM_SPLITS[i], near), end);
    if (f - start <= 1e-6) {
      if (i !== count - 1) continue;
      if (n) break;
    }
    const prev = n ? plan.far[n - 1] - plan.near[n - 1] : 0;
    plan.near[n] = start; plan.far[n] = f; plan.fitFar[n] = f;
    plan.fitNear[n] = Math.max(near, start - CSM_OVERLAP * prev);
    plan.breaks[n] = f / end;
    n++; start = f;
  }
  plan.breaks[n - 1] = 1;
  for (let i = n; i < CSM_CASCADES; i++) {
    plan.near[i] = plan.far[i] = plan.fitNear[i] = plan.fitFar[i] = end; plan.breaks[i] = 1;
  }
  plan.active = n;
  return plan;
}

/**
 * `customSplitsCallback` for a stock CSMShadowNode in mode 'custom'. It pushes
 * the same normalised breaks as planSplits so the reference validator can
 * compare the addon with this adapter.
 */
export function csmCustomSplits(cascades: number, near: number, far: number, target: number[]) {
  const plan = planSplits(near, far, cascades === 1);
  for (let i = 0; i < plan.active; i++) target.push(plan.breaks[i]);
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

/** Light-space depth slack above and below a slice, so small motion stays inside a cached C1 transform. */
export const CSM_DEPTH_PAD = 8;

/** Everything a depth pass and its receivers need. C1 keeps an owned copy of the one it rendered. */
export interface CascadeTransform {
  index: number;
  mapSize: number;
  span: number;
  pitch: number;
  /** Light camera near/far along the key direction in metres. */
  lightNear: number;
  lightFar: number;
  /** Snapped light-space centre (x, y). */
  readonly center: T.Vector2;
  /** World-space light camera position. */
  readonly position: T.Vector3;
  /** Key direction the transform was fitted for. */
  readonly keyDir: T.Vector3;
  /** Orthographic reverse-Z projection used by the depth-only pass. */
  readonly projection: T.Matrix4;
  /** World → light view. */
  readonly view: T.Matrix4;
  /** World → (texel u, texel v, reverse depth), u/v in [0,1] with v downward. */
  readonly matrix: T.Matrix4;
}

export interface CascadeFit extends CascadeTransform {
  empty: boolean;
  near: number;
  far: number;
  /** World-space corners of the fitted receiver slice (near 0–3, far 4–7). */
  readonly corners: readonly T.Vector3[];
}

export function createTransform(index = 0): CascadeTransform {
  return { index, mapSize: 0, span: 0, pitch: 0, lightNear: 0, lightFar: 0, center: new T.Vector2(),
    position: new T.Vector3(), keyDir: new T.Vector3(0, 1, 0), projection: new T.Matrix4(), view: new T.Matrix4(),
    matrix: new T.Matrix4() };
}

export function copyTransform(src: Readonly<CascadeTransform>, dst: CascadeTransform): CascadeTransform {
  dst.index = src.index; dst.mapSize = src.mapSize; dst.span = src.span; dst.pitch = src.pitch;
  dst.lightNear = src.lightNear; dst.lightFar = src.lightFar;
  dst.center.copy(src.center); dst.position.copy(src.position); dst.keyDir.copy(src.keyDir);
  dst.projection.copy(src.projection); dst.view.copy(src.view); dst.matrix.copy(src.matrix);
  return dst;
}

const _up = new T.Vector3(0, 1, 0), _alt = new T.Vector3(0, 0, 1), _zero = new T.Vector3(), _orient = new T.Matrix4(), _orientInv = new T.Matrix4();
const _camToLight = new T.Matrix4(), _box = new T.Box3(), _c = new T.Vector3();
const _bias = new T.Matrix4().set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);

function makeFit(index: number): CascadeFit {
  return { ...createTransform(index), empty: true, near: 0, far: 0,
    corners: Array.from({ length: 8 }, () => new T.Vector3()) };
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
  /** Optional far cap in metres (defaults to CSM_MAX_FAR = 180). */
  readonly maxFar?: number;
}

/** Fits all cascades. Allocation-free after construction. */
export class CascadeFitter {
  readonly fits = [makeFit(0), makeFit(1), makeFit(2)];
  readonly plan: SplitPlan = createSplitPlan();
  private readonly main = new CSMFrustum();
  private readonly main2 = new CSMFrustum({ reversedDepth: true });
  private readonly part = new CSMFrustum();
  private readonly lightSpace = new CSMFrustum();

  fit(input: FitInput): CascadeFit[] {
    const { camera, keyDir } = input;
    const maxFar = input.maxFar ?? CSM_MAX_FAR;
    const main = input.reversedDepth ? this.main2 : this.main;
    main.setFromProjectionMatrix(camera.projectionMatrix, maxFar);
    const plan = planSplits(camera.near, camera.far, input.single, maxFar, this.plan);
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
      for (let j = 0; j < 4; j++) {
        fit.corners[j].copy(this.part.vertices.near[j]).applyMatrix4(camera.matrixWorld);
        fit.corners[j + 4].copy(this.part.vertices.far[j]).applyMatrix4(camera.matrixWorld);
      }
      fit.keyDir.copy(keyDir);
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
      // Light camera looks down -Z of its orientation: light margin plus pad above the slice, pad below.
      fit.lightNear = 0;
      fit.lightFar = (_box.max.z - _box.min.z) + CSM_LIGHT_MARGIN + 2 * CSM_DEPTH_PAD;
      fit.position.set(fit.center.x, fit.center.y, _box.max.z + CSM_LIGHT_MARGIN + CSM_DEPTH_PAD).applyMatrix4(_orient);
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

const _q = new T.Vector3();

/**
 * True when every slice corner lands inside the transform's map and at least
 * the 220 m light margin below its camera, i.e. the rendered depth still
 * holds every receiver and sunward caster for this slice.
 */
export function coversSlice(t: Readonly<CascadeTransform>, corners: readonly T.Vector3[]): boolean {
  const range = t.lightFar - t.lightNear, top = 1 - CSM_LIGHT_MARGIN / range;
  for (const c of corners) {
    _q.copy(c).applyMatrix4(t.matrix);
    if (_q.x < 0 || _q.x > 1 || _q.y < 0 || _q.y > 1 || _q.z < 0 || _q.z > top) return false;
  }
  return true;
}

/**
 * C1 static depth cache: terrain, rigid wood, rocks and logs only. It owns a
 * copy of the transform it was rendered with. While that transform still
 * covers the slice, C1 dynamic casters, culling and receivers must use
 * `rendered`, never the fresh fit.
 */
export class StaticCascadeCache {
  valid = false;
  readonly rendered = createTransform(1);
  private epoch = -1;
  private version = -1;

  /** True when the cached static depth no longer matches and must be redrawn before restoring. */
  dirty(input: CacheInput): boolean {
    const { fit } = input, r = this.rendered;
    if (!this.valid || input.cut || input.epoch !== this.epoch || input.staticVersion !== this.version) return true;
    if (fit.span !== r.span || fit.mapSize !== r.mapSize) return true;
    const cos = Math.min(1, Math.max(-1, r.keyDir.dot(input.keyDir)));
    if (Math.acos(cos) * 180 / Math.PI >= CSM_KEY_DRIFT_DEG) return true;
    return !coversSlice(r, fit.corners);
  }

  /** Copy the transform the static depth was just rendered with. */
  store(input: CacheInput) {
    this.valid = true;
    copyTransform(input.fit, this.rendered);
    this.rendered.keyDir.copy(input.keyDir);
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

  /**
   * `used[i]` is the transform cascade i was rendered with this frame: the
   * fresh fit for C0 and Smooth, `StaticCascadeCache.rendered` for C1, null
   * when empty. Undrawn C2 keeps its previous matrix.
   */
  update(used: readonly (Readonly<CascadeTransform> | null)[], camera: T.Camera, plan: SplitPlan, drawn: readonly boolean[]) {
    for (let i = 0; i < CSM_CASCADES; i++) {
      const t = used[i], p = this.params[i].value;
      if (!t) { p.w = 0; continue; }
      if (!drawn[i]) continue;
      this.matrix[i].value.copy(t.matrix);
      p.set(t.pitch, t.lightFar - t.lightNear, t.mapSize, 1);
    }
    const n = plan.active;
    this.splits.value.set(plan.near[0], plan.far[0], plan.far[Math.min(1, n - 1)], plan.far[n - 1]);
    if (n < 3) this.params[2].value.w = 0;
    if (n < 2) this.params[1].value.w = 0;
    this.view.value.copy(camera.matrixWorldInverse);
  }
}

/**
 * Bilinear combine of four taps at fraction f. Uses standalone mix: in r186
 * `t.mix(a, b)` means mix(a, b, t), with the receiver as the weight.
 */
export function bilerp(v00: F, v10: F, v01: F, v11: F, f: T.Node<'vec2'>): F {
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y) as F;
}

const pcssOneWgsl = wgslFn(`
fn pcssOne(tex: texture_depth_2d, mat: mat4x4f, params: vec4f, p: vec3f, n: vec3f, keyDir: vec3f,
           blockers: i32, taps: i32, radius0: f32, skipBackface: i32) -> f32 {
  let ndl = dot(n, keyDir);
  if (skipBackface != 0 && ndl <= 0.001) { return 0.0; }
  if (params.w < 0.5) { return 1.0; }
  let pitch = params.x;
  let range = params.y;
  let size = params.z;
  let c = (mat * vec4f(p + n * pitch, 1.0)).xyz;
  let z = c.z;
  if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || z < 0.0 || z > 1.0) { return 1.0; }
  let texel = c.xy * size;
  let m = i32(size) - 1;
  let nl = clamp(ndl, 0.0, 1.0);
  let bias = clamp(((1.0 - nl) * 1.25 + 0.35) * pitch, 0.0005, 0.025) / range;
  let zBias = z + bias;
  var radius = radius0;
  if (blockers > 0) {
    let sr = clamp(${SUN_ANGULAR_RADIUS * 25.0} / pitch, 2.0, 14.0);
    // Precomputed 3-sample Vogel disk unit vectors (0 runtime sqrt/cos/sin).
    const bDisk = array<vec2f, 3>(
      vec2f(0.40824829, 0.0),
      vec2f(-0.52147949, 0.47755537),
      vec2f(0.08069473, -0.90929892),
    );
    var bSum = 0.0;
    var bCnt = 0.0;
    let bLim = min(blockers, 3);
    for (var i = 0; i < bLim; i++) {
      let q = vec2i(floor(texel + bDisk[i] * sr));
      if (q.x >= 0 && q.y >= 0 && q.x <= m && q.y <= m) {
        let d = textureLoad(tex, q, 0);
        if (d > zBias) { bSum += d; bCnt += 1.0; }
      }
    }
    if (bCnt <= 0.0) { return 1.0; }
    let sep = (bSum / bCnt - z) * range;
    let penumbra = clamp(${SUN_ANGULAR_RADIUS} * sep / pitch, 0.75, 11.0);
    if (bCnt >= f32(bLim) - 0.5 && penumbra <= sr) { return 0.0; }
    radius = penumbra;
  }
  let cell = floor(texel * 4.0);
  let ign = fract(52.9829189 * fract(cell.x * 0.06711056 + cell.y * 0.00583715)) * 6.2831853;
  let ca = cos(ign);
  let sa = sin(ign);
  // Precomputed 4-sample Vogel disk unit vectors rotated once by (ca, sa).
  const tDisk = array<vec2f, 4>(
    vec2f(0.35355339, 0.0),
    vec2f(-0.45161448, 0.41357509),
    vec2f(0.06988368, -0.78747593),
    vec2f(0.55670629, 0.75171677),
  );
  var lit = 0.0;
  var wSum = 0.0;
  let tLim = min(taps, 4);
  for (var i = 0; i < tLim; i++) {
    let v = tDisk[i] * radius;
    let rot = vec2f(ca * v.x - sa * v.y, sa * v.x + ca * v.y);
    let q = vec2i(floor(texel + rot));
    if (q.x >= 0 && q.y >= 0 && q.x <= m && q.y <= m) {
      let d = textureLoad(tex, q, 0);
      lit += select(0.0, 1.0, d <= zBias);
      wSum += 1.0;
    }
  }
  return select(1.0, lit / max(wSum, 1e-4), wSum > 0.0);
}`);

const pcssFastOneWgsl = wgslFn(`
fn pcssFastOne(tex: texture_depth_2d, mat: mat4x4f, params: vec4f, p: vec3f, n: vec3f, keyDir: vec3f, taps: i32) -> f32 {
  if (params.w < 0.5) { return 1.0; }
  let pitch = params.x;
  let range = params.y;
  let size = params.z;
  let c = (mat * vec4f(p + n * pitch, 1.0)).xyz;
  let z = c.z;
  if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || z < 0.0 || z > 1.0) { return 1.0; }
  let texel = c.xy * size;
  let m = i32(size) - 1;
  let nl = clamp(dot(n, keyDir), 0.0, 1.0);
  let bias = clamp(((1.0 - nl) * 1.25 + 0.35) * pitch, 0.0005, 0.025) / range;
  let zBias = z + bias;
  let cell = floor(texel * 4.0);
  let jx = fract(52.9829189 * fract(cell.x * 0.06711056 + cell.y * 0.00583715)) - 0.5;
  let jy = fract(52.9829189 * fract(cell.x * 0.03171056 + cell.y * 0.07133715)) - 0.5;
  let off = vec2f(jx, jy) * 1.5;
  if (taps <= 1) {
    let q = vec2i(floor(texel + off));
    if (q.x < 0 || q.y < 0 || q.x > m || q.y > m) { return 1.0; }
    return select(0.0, 1.0, textureLoad(tex, q, 0) <= zBias);
  }
  let q0 = clamp(vec2i(floor(texel + off)), vec2i(0), vec2i(m));
  let q1 = clamp(vec2i(floor(texel - off)), vec2i(0), vec2i(m));
  let l0 = select(0.0, 1.0, textureLoad(tex, q0, 0) <= zBias);
  let l1 = select(0.0, 1.0, textureLoad(tex, q1, 0) <= zBias);
  return 0.5 * (l0 + l1);
}`);

const csm3HighWgsl = wgslFn(`
fn csm3High(
  t0: texture_depth_2d, t1: texture_depth_2d, t2: texture_depth_2d,
  m0: mat4x4f, m1: mat4x4f, m2: mat4x4f,
  p0: vec4f, p1: vec4f, p2: vec4f,
  splits: vec4f, viewMat: mat4x4f,
  p: vec3f, n: vec3f, keyDir: vec3f,
  b0: i32, k0: i32, b1: i32, k1: i32, k2: i32, flags: i32
) -> f32 {
  if ((flags & 1) != 0 && dot(n, keyDir) <= 0.001) { return 0.0; }
  let d = -(viewMat[0].z * p.x + viewMat[1].z * p.y + viewMat[2].z * p.z + viewMat[3].z);
  let jit = fract(52.9829189 * fract(p.x * 0.06711056 + p.z * 0.00583715 + p.y * 0.0317));
  let w0 = (splits.y - splits.x) * ${CSM_BLEND};
  let w1 = (splits.z - splits.y) * ${CSM_BLEND};
  let w2 = (splits.w - splits.z) * ${CSM_BLEND};
  if (d <= splits.y - jit * w0 && p0.w > 0.5) {
    return pcssOne(t0, m0, p0, p, n, keyDir, b0, k0, 0.75, 0);
  } else if (d <= splits.z - jit * w1 && p1.w > 0.5) {
    if (b1 == 0 && (flags & 2) != 0) {
      return pcssFastOne(t1, m1, p1, p, n, keyDir, k1);
    }
    return pcssOne(t1, m1, p1, p, n, keyDir, b1, k1, 0.75, 0);
  } else if (d <= splits.w - jit * w2 && p2.w > 0.5) {
    if ((flags & 2) != 0) {
      return pcssFastOne(t2, m2, p2, p, n, keyDir, k2);
    }
    return pcssOne(t2, m2, p2, p, n, keyDir, 0, k2, 0.75, 0);
  }
  return -1.0;
}`, [pcssOneWgsl as unknown as never, pcssFastOneWgsl as unknown as never]);

const csm3FastWgsl = wgslFn(`
fn csm3Fast(
  t0: texture_depth_2d, t1: texture_depth_2d, t2: texture_depth_2d,
  m0: mat4x4f, m1: mat4x4f, m2: mat4x4f,
  p0: vec4f, p1: vec4f, p2: vec4f,
  splits: vec4f, viewMat: mat4x4f,
  p: vec3f, n: vec3f, keyDir: vec3f,
  taps: i32, skipBackface: i32
) -> f32 {
  if (skipBackface != 0 && dot(n, keyDir) <= 0.001) { return 0.0; }
  let d = -(viewMat[0].z * p.x + viewMat[1].z * p.y + viewMat[2].z * p.z + viewMat[3].z);
  if (d <= splits.y && p0.w > 0.5) {
    if (taps >= 4) { return pcssOne(t0, m0, p0, p, n, keyDir, 0, taps, 1.15, 0); }
    return pcssFastOne(t0, m0, p0, p, n, keyDir, taps);
  } else if (d <= splits.z && p1.w > 0.5) {
    if (taps >= 4) { return pcssOne(t1, m1, p1, p, n, keyDir, 0, taps, 1.15, 0); }
    return pcssFastOne(t1, m1, p1, p, n, keyDir, taps);
  } else if (d <= splits.w && p2.w > 0.5) {
    if (taps >= 4) { return pcssOne(t2, m2, p2, p, n, keyDir, 0, taps, 1.15, 0); }
    return pcssFastOne(t2, m2, p2, p, n, keyDir, taps);
  }
  return -1.0;
}`, [pcssOneWgsl as unknown as never, pcssFastOneWgsl as unknown as never]);

const csm1FastWgsl = wgslFn(`
fn csm1Fast(
  t0: texture_depth_2d, m0: mat4x4f, p0: vec4f,
  splits: vec4f, viewMat: mat4x4f,
  p: vec3f, n: vec3f, keyDir: vec3f,
  taps: i32, skipBackface: i32
) -> f32 {
  if (skipBackface != 0 && dot(n, keyDir) <= 0.001) { return 0.0; }
  let d = -(viewMat[0].z * p.x + viewMat[1].z * p.y + viewMat[2].z * p.z + viewMat[3].z);
  if (d <= splits.w && p0.w > 0.5) {
    if (taps >= 4) { return pcssOne(t0, m0, p0, p, n, keyDir, 0, taps, 1.15, 0); }
    return pcssFastOne(t0, m0, p0, p, n, keyDir, taps);
  }
  return -1.0;
}`, [pcssOneWgsl as unknown as never, pcssFastOneWgsl as unknown as never]);

const csmSingleTap1Wgsl = wgslFn(`
fn csmSingleTap1(t0: texture_depth_2d, m0: mat4x4f, p0: vec4f, p: vec3f) -> f32 {
  if (p0.w < 0.5) { return 1.0; }
  let c = (m0 * vec4f(p, 1.0)).xyz;
  if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z < 0.0 || c.z > 1.0) { return 1.0; }
  let bias = clamp(p0.x * 0.8, 0.001, 0.03) / p0.y;
  let m = i32(p0.z) - 1;
  let q = clamp(vec2i(floor(c.xy * p0.z)), vec2i(0), vec2i(m));
  return select(0.0, 1.0, textureLoad(t0, q, 0) <= c.z + bias);
}`);

const csmSingleTap3Wgsl = wgslFn(`
fn csmSingleTap3(
  t0: texture_depth_2d, t1: texture_depth_2d, t2: texture_depth_2d,
  m0: mat4x4f, m1: mat4x4f, m2: mat4x4f,
  p0: vec4f, p1: vec4f, p2: vec4f,
  splits: vec4f, viewMat: mat4x4f, p: vec3f
) -> f32 {
  let d = -(viewMat[0].z * p.x + viewMat[1].z * p.y + viewMat[2].z * p.z + viewMat[3].z);
  if (d <= splits.y && p0.w > 0.5) { return csmSingleTap1(t0, m0, p0, p); }
  else if (d <= splits.z && p1.w > 0.5) { return csmSingleTap1(t1, m1, p1, p); }
  else if (d <= splits.w && p2.w > 0.5) { return csmSingleTap1(t2, m2, p2, p); }
  return 1.0;
}`, [csmSingleTap1Wgsl as unknown as never]);

const VOGEL_ARRAYS = new Map<number, ReturnType<typeof array>>();
function vogelArray(n: number) {
  let arr = VOGEL_ARRAYS.get(n);
  if (!arr) {
    const d = vogelDisk(n), pts: T.Node<'vec2'>[] = [];
    for (let i = 0; i < n; i++) pts.push(vec2(d[2 * i], d[2 * i + 1]));
    arr = array(pts);
    VOGEL_ARRAYS.set(n, arr);
  }
  return arr;
}

/** TSL PCSS body for standalone unit/contract callers (`pcssCascade` & `sceneTuned = false`). */
function pcssCascadeInline(tex: T.DepthTexture, u: CascadeUniforms, index: number, p: V3, n: V3, keyDir: V3,
                           smooth = false, skipBackface = true, blockerCount?: number, tapCount?: number): F {
  const blockers = smooth ? 0 : (blockerCount ?? PCSS_BLOCKERS[index]);
  const taps = smooth ? (tapCount ?? SMOOTH_PCF_TAPS) : (tapCount ?? PCSS_TAPS[index]);
  const searchArr = vogelArray(Math.max(1, blockers || 8)), filterArr = vogelArray(taps);
  const result = float(skipBackface ? 0 : 1).toVar();
  const evaluate = () => {
    result.assign(1);
    const params = u.params[index], pitch = params.x, range = params.y, size = params.z;
    const c = u.matrix[index].mul(vec4(p.add(n.mul(pitch)), 1)).xyz.toVar();
    const z = c.z;
    const outside = c.x.lessThan(0).or(c.x.greaterThan(1)).or(c.y.lessThan(0)).or(c.y.greaterThan(1))
      .or(z.lessThan(0)).or(z.greaterThan(1)).or(params.w.lessThan(0.5));
    const runFilter = float(0).toVar();
    const radius = float(smooth ? 1.15 : 0.75).toVar();
    const texel = c.xy.mul(size).toVar();
    const m = int(size).sub(1).toVar();
    const nl = n.dot(keyDir).clamp(0, 1);
    const bias = nl.oneMinus().mul(1.25).add(0.35).mul(pitch).clamp(0.0005, 0.025).div(range).toVar();
    const zBias = z.add(bias).toVar();
    if (blockers > 0) {
      If(outside.not(), () => {
        const sr = float(SUN_ANGULAR_RADIUS * 25).div(pitch).clamp(2, 14).toVar();
        const sum = float(0).toVar(), count = float(0).toVar();
        Loop(blockers, ({ i }) => {
          const off = searchArr.element(i) as T.Node<'vec2'>;
          const q = ivec2(texel.add(off.mul(sr)).floor()).toVar();
          const inside = q.x.greaterThanEqual(0).and(q.y.greaterThanEqual(0))
            .and(q.x.lessThanEqual(m)).and(q.y.lessThanEqual(m));
          const d = textureLoad(tex, ivec2(iclamp(q.x, 0, m), iclamp(q.y, 0, m)), int(0)).x.toVar();
          const hit = inside.and(d.greaterThan(zBias)).toVar();
          sum.addAssign(select(hit, d, float(0)));
          count.addAssign(select(hit, float(1), float(0)));
        });
        const separation = sum.div(count.max(1)).sub(z).mul(range);
        const penumbra = float(SUN_ANGULAR_RADIUS).mul(separation).div(pitch).clamp(0.75, 11).toVar();
        radius.assign(penumbra);
        const fullUmbra = count.greaterThanEqual(blockers - 0.5).and(penumbra.lessThanEqual(sr));
        result.assign(select(fullUmbra, float(0), float(1)));
        runFilter.assign(select(count.greaterThan(0).and(fullUmbra.not()), float(1), float(0)));
      });
    } else {
      runFilter.assign(select(outside, float(0), float(1)));
    }
    If(runFilter.greaterThan(0.5), () => {
      const cell = texel.mul(4).floor().toVar();
      const ign = cell.x.mul(0.06711056).add(cell.y.mul(0.00583715)).fract().mul(52.9829189).fract().mul(Math.PI * 2).toVar();
      const cosA = ign.cos().toVar(), sinA = ign.sin().toVar();
      const acc = vec2(0, 0).toVar();
      Loop(taps, ({ i }) => {
        const off = filterArr.element(i) as T.Node<'vec2'>;
        const rx = cosA.mul(off.x).sub(sinA.mul(off.y));
        const ry = sinA.mul(off.x).add(cosA.mul(off.y));
        const q = ivec2(texel.add(vec2(rx, ry).mul(radius)).floor()).toVar();
        const inside = q.x.greaterThanEqual(0).and(q.y.greaterThanEqual(0))
          .and(q.x.lessThanEqual(m)).and(q.y.lessThanEqual(m));
        const d = textureLoad(tex, ivec2(iclamp(q.x, 0, m), iclamp(q.y, 0, m)), int(0)).x;
        const lit = select(d.lessThanEqual(zBias), float(1), float(0));
        acc.addAssign(select(inside, vec2(lit, 1), vec2(0, 0)));
      });
      result.assign(select(acc.y.greaterThan(0), acc.x.div(acc.y.max(1e-4)), float(1)));
    });
  };
  if (skipBackface) If(n.dot(keyDir).greaterThan(0.001), evaluate);
  else evaluate();
  return result as F;
}

export function pcssCascade(tex: T.DepthTexture, u: CascadeUniforms, index: number, p: V3, n: V3, keyDir: V3,
                            smooth = false, skipBackface = true, blockerCount?: number, tapCount?: number): F {
  return Fn(() => pcssCascadeInline(tex, u, index, p, n, keyDir, smooth, skipBackface, blockerCount, tapCount))() as F;
}

const SCENE_HIGH_BLOCKERS = [2, 0, 0] as const;
const SCENE_HIGH_TAPS = [3, 1, 1] as const;

/**
 * Cascade visibility at a world point: `sceneTuned = true` uses compact `wgslFn` (fast compile,
 * zero StackNode explosion), while `sceneTuned = false` preserves pure TSL for E2 contract tests.
 */
export function cascadeVisibility(maps: readonly T.DepthTexture[], u: CascadeUniforms, p: V3, n: V3, keyDir: V3, smooth: boolean,
                                  cover: (p: V3) => F = () => float(1) as F, skipBackface = true, sceneTuned = false): F {
  if (!sceneTuned) {
    return Fn(() => {
      const vis = float(0).toVar();
      const run = () => {
        const d = u.view.mul(vec4(p, 1)).z.negate().toVar();
        const s = u.splits;
        if (smooth) {
          If(d.lessThanEqual(s.w).and(u.params[0].w.greaterThan(0.5)), () => {
            vis.assign(pcssCascadeInline(maps[0], u, 0, p, n, keyDir, true, false));
          }).Else(() => { vis.assign(cover(p)); });
        } else {
          const jit = p.x.mul(0.06711056).add(p.z.mul(0.00583715)).add(p.y.mul(0.0317)).fract().mul(52.9829189).fract().toVar();
          const b0 = s.y.sub(s.x).mul(CSM_BLEND), b1 = s.z.sub(s.y).mul(CSM_BLEND), b2 = s.w.sub(s.z).mul(CSM_BLEND);
          If(d.lessThanEqual(s.y.sub(jit.mul(b0))).and(u.params[0].w.greaterThan(0.5)), () => {
            vis.assign(pcssCascadeInline(maps[0], u, 0, p, n, keyDir, false, false));
          }).ElseIf(d.lessThanEqual(s.z.sub(jit.mul(b1))).and(u.params[1].w.greaterThan(0.5)), () => {
            vis.assign(pcssCascadeInline(maps[1], u, 1, p, n, keyDir, false, false));
          }).ElseIf(d.lessThanEqual(s.w.sub(jit.mul(b2))).and(u.params[2].w.greaterThan(0.5)), () => {
            vis.assign(pcssCascadeInline(maps[2], u, 2, p, n, keyDir, false, false));
          }).Else(() => { vis.assign(cover(p)); });
        }
      };
      if (skipBackface) If(n.dot(keyDir).greaterThan(0.001), run);
      else run();
      return vis;
    })() as F;
  }
  return Fn(() => {
    const raw = (smooth
      ? csm1FastWgsl(
        depthNode(maps[0]), u.matrix[0], u.params[0], u.splits, u.view, p, n, keyDir,
        int(1), int(skipBackface ? 1 : 0),
      )
      : csm3HighWgsl(
        depthNode(maps[0]), depthNode(maps[1]), depthNode(maps[2]),
        u.matrix[0], u.matrix[1], u.matrix[2],
        u.params[0], u.params[1], u.params[2],
        u.splits, u.view, p, n, keyDir,
        int(SCENE_HIGH_BLOCKERS[0]), int(SCENE_HIGH_TAPS[0]),
        int(SCENE_HIGH_BLOCKERS[1]), int(SCENE_HIGH_TAPS[1]),
        int(SCENE_HIGH_TAPS[2]), int((skipBackface ? 1 : 0) | 2),
      )) as F;
    const out = raw.toVar();
    If(out.lessThan(0), () => { out.assign(cover(p)); });
    return out;
  })() as F;
}

/**
 * Lightweight strict single-cascade visibility for high-overdraw foliage and actors using a single `wgslFn`.
 */
export function cascadeVisibilityFoliage(maps: readonly T.DepthTexture[], u: CascadeUniforms, p: V3, n: V3, keyDir: V3,
                                         cover: (p: V3) => F = () => float(1) as F,
                                         single = false, taps: 1 | 2 | 4 = 2, skipBackface = false): F {
  return Fn(() => {
    const raw = (single
      ? csm1FastWgsl(
        depthNode(maps[0]), u.matrix[0], u.params[0], u.splits, u.view, p, n, keyDir,
        int(taps), int(skipBackface ? 1 : 0),
      )
      : csm3FastWgsl(
        depthNode(maps[0]), depthNode(maps[1]), depthNode(maps[2]),
        u.matrix[0], u.matrix[1], u.matrix[2],
        u.params[0], u.params[1], u.params[2],
        u.splits, u.view, p, n, keyDir,
        int(taps), int(skipBackface ? 1 : 0),
      )) as F;
    const out = raw.toVar();
    If(out.lessThan(0), () => { out.assign(cover(p)); });
    return out;
  })() as F;
}

/**
 * Single-tap reverse-Z cascade lookup for volumetric froxel injection (921k cells/frame):
 * picks the first active cascade covering view distance and performs 1 depth load (0 samplers).
 */
export function cascadeVisibilitySingleTap(maps: readonly T.DepthTexture[], u: CascadeUniforms, p: V3, single: boolean): F {
  if (single) return csmSingleTap1Wgsl(depthNode(maps[0]), u.matrix[0], u.params[0], p) as F;
  return csmSingleTap3Wgsl(
    depthNode(maps[0]), depthNode(maps[1]), depthNode(maps[2]),
    u.matrix[0], u.matrix[1], u.matrix[2],
    u.params[0], u.params[1], u.params[2],
    u.splits, u.view, p,
  ) as F;
}

/** View-space positive depth from reverse-Z device depth. */
export function reverseZToViewZNode(d: F, near: F, far: F): F {
  return near.mul(far).div(d.mul(far.sub(near)).add(near)) as F;
}

export interface ContactInputs {
  readonly depth: T.DepthTexture;
  /** World → clip with the same jittered projection that rasterised `depth`. */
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

/**
 * LightBridge.keyVisibility: cascade shadow times world cloud transmittance,
 * applied once. Direct contact comes separately from occlusion().a. `cover`
 * supplies terrain cover visibility past the last split.
 */
export function keyVisibilityNode(maps: readonly T.DepthTexture[], u: CascadeUniforms, keyDir: V3, smooth: boolean,
                                  cloud: (p: V3) => F, cover?: (p: V3) => F) {
  return (p: V3, n: V3): F => cascadeVisibility(maps, u, p, n, keyDir, smooth, cover).mul(cloud(p)) as F;
}
