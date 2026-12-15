// The UI's chimp snapshot on the WebGPU scene: the picture creatures/portrait.ts takes on WebGL2, taken here.
//
// The creature layer keeps one instance of its finest body on PORTRAIT_LAYER. When the UI asks, the scene is drawn once
// more after the main frame with a camera that sees only that layer, into a 176 px half-float target with four samples
// (the only multisampled target of this renderer). The resolved pixels come back through a mapped buffer some frames
// later and are developed on the CPU with the WebGL2 picture's own exposure and curve, so the two pictures differ only
// by what the two body materials differ by. The main camera never sees the layer; the picture never reads World.
//
// A picture is taken at most every PORTRAIT_INTERVAL_MS, never while one is on its way back, and never on a frame the
// scene calls busy (a field swap slice, an asset upload). The first picture of a mesh waits for its pipeline, which is
// built off the frame.
import * as T from 'three/webgpu';
import { vec4 } from 'three/tsl';
import { PORTRAIT_BUST_MAX_VERTICES, isPortraitBustValid } from '../creatures/body-hero';
import { PORTRAIT_LAYER, PORTRAIT_SIZE, develop, exposureGain, type PortraitSource, type PortraitSubject } from '../creatures/portrait';
import type { LightBridge } from './env-bridge-stub';
import { attributeBytes } from './gpu-objects';
import { BODY_ATTRIBUTES, BODY_STRIDE } from './tsl-chimp';

export { PORTRAIT_BUST_MAX_VERTICES };

/** At most one picture in this many milliseconds. */
export const PORTRAIT_INTERVAL_MS = 100;
const N = PORTRAIT_SIZE, SAMPLES = 4;
// The framing of creatures/portrait.ts, which keeps these to itself. A test holds the two cameras together.
const FOV = 26, FRAME = 0.52, YAW = 0.5, RISE = 0.08;
/** Texels from one row of a read-back picture to the next: a copy out of a texture pads its rows to 256 bytes. */
export const PORTRAIT_ROW = Math.ceil(N * 8 / 256) * 256 / 8;
/** Bytes of the copy that comes back: padded rows, the last one bare. */
export const PORTRAIT_READBACK_BYTES = (N - 1) * PORTRAIT_ROW * 8 + N * 8;
/** GPU bytes of a picture: four colour samples, the resolved colour, four depth samples, and the copy that comes back. */
export const PORTRAIT_BYTES = N * N * (SAMPLES * 8 + 8 + SAMPLES * 4) + PORTRAIT_READBACK_BYTES;

/**
 * The light of the picture. It is its own small view from an arm's length: what the bridge takes from the main view's
 * screen (occlusion) is left neutral, and there is no air between the camera and the face.
 */
export function portraitLight(light: LightBridge): LightBridge {
  return {
    keyDir: light.keyDir, keyRadiance: light.keyRadiance,
    keyVisibility: (p, n) => light.keyVisibility(p, n),
    occlusion: () => vec4(0.5, 0.5, 1, 1),
    irradiance: (p, dir) => light.irradiance(p, dir),
    reflection: (r, roughness) => light.reflection(r, roughness),
    air: () => vec4(0, 0, 0, 0),
  };
}

const side = /*@__PURE__*/ new T.Vector3();
/** Stands `camera` in front of the face, three-quarter and slightly above, the head upright whatever the pose. */
export function framePortrait(subject: PortraitSubject, camera: T.PerspectiveCamera): void {
  const dist = (FRAME * subject.size * 0.5) / Math.tan(T.MathUtils.degToRad(FOV / 2));
  side.crossVectors(subject.up, subject.face).normalize();
  camera.position.copy(subject.head).addScaledVector(subject.face, Math.cos(YAW) * dist).addScaledVector(side, Math.sin(YAW) * dist).addScaledVector(subject.up, RISE * dist);
  camera.up.copy(subject.up);
  camera.lookAt(subject.head);
}

/**
 * Read-back half floats (rows `stride` texels apart, the top row first) to canvas bytes, the way the WebGL2 picture
 * is developed: colour over coverage, exposed on the animal's own median, then the curve. `lin` (4 per pixel) and
 * `lum` (1 per pixel) are the caller's scratch. False when the animal covers too little of the frame to be a picture.
 */
export function developPortrait(half: Uint16Array, stride: number, out: Uint8ClampedArray, lin: Float32Array, lum: Float32Array): boolean {
  const float = T.DataUtils.fromHalfFloat;
  let n = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const s = (y * stride + x) * 4, d = (y * N + x) * 4;
    const a = float(half[s + 3]), k = a > 0.004 ? 1 / a : 0;   // the target holds colour × coverage
    const r = float(half[s]) * k, g = float(half[s + 1]) * k, b = float(half[s + 2]) * k;
    lin[d] = r; lin[d + 1] = g; lin[d + 2] = b; lin[d + 3] = a;
    if (a > 0.9) lum[n++] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  if (n < N * N * 0.03) return false;
  const gain = exposureGain(lum, n);
  for (let d = 0; d < N * N * 4; d += 4) {
    out[d] = develop(lin[d] * gain) * 255; out[d + 1] = develop(lin[d + 1] * gain) * 255; out[d + 2] = develop(lin[d + 2] * gain) * 255;
    out[d + 3] = Math.min(1, lin[d + 3]) * 255;
  }
  return true;
}

/** What the picture needs of the renderer. */
export type PortraitRenderer = Pick<T.WebGPURenderer, 'getRenderTarget' | 'setRenderTarget' | 'getClearColor' | 'getClearAlpha' | 'setClearColor'
  | 'render' | 'compileAsync' | 'readRenderTargetPixelsAsync'>;
export type PortraitBustLedger =
  | { reserveBust?: undefined; releaseBust?: undefined }
  | {
    /**
     * Ledger reservation for a bust geometry when the host accounts bust bytes outside `bind()` (one owner per
     * buffer). Must be paired with `releaseBust` for rejection, bust replacement, fallback retirement, and `dispose()`.
     * Optional `token` ties each reservation to a monotonic generation so stale releases never touch a successor row.
     */
    reserveBust: (bytes: number, token?: number) => boolean;
    /** Releases bytes previously reserved via `reserveBust` for the matching reservation `token`. */
    releaseBust: (bytes: number, token?: number) => void;
  };

export type PortraitHost = {
  renderer: PortraitRenderer;
  scene: T.Scene;
  /** Gives the layer's portrait hero mesh this renderer's body material and buffers. False: it cannot be drawn now. */
  bind(mesh: T.Mesh): boolean;
  /**
   * Optional distinct binding hook for dedicated `<6,000`-vertex portrait busts (e.g. assigning `createChimpBustStill`
   * without hero LOD3 morph banks). Falls back to `bind(mesh)` when omitted; hero fallback always uses `bind(mesh)`.
   */
  bindBust?: (mesh: T.Mesh, bust: T.BufferGeometry) => boolean;
  /** Asked once, before the target exists, for PORTRAIT_BYTES. False: no picture now; asked again on the next request. */
  reserve(bytes: number): boolean;
  /** Optional release hook for the portrait target reservation (`PORTRAIT_BYTES`), called when the target retires. */
  release?: () => void;
  /**
   * Optional GPU completion fence hook: runs `fn` once previously submitted frames finish (e.g. `ledger.retire`),
   * or immediately when no frame is in flight. Prevents destroying previously drawn wrappers/targets before completion.
   */
  deferDispose?: (fn: () => void) => void;
  /**
   * Optional transactional bracket around bust binding & material rotation: while active, superseded bust materials
   * wait until `endBustBind()` so retiring wrappers & meshes always dispose strictly before superseded materials on
   * both deferred and already-retired synchronous paths.
   */
  beginBustBind?: () => void;
  endBustBind?: () => void;
  /** Runs what makes the picture's GPU resources (its target on the first draw, its readback buffer), so they are counted with it. */
  within?<R>(fn: () => R): R;
  /** Shadow maps the main frame has just drawn. The picture reads them as they are and never draws them again. */
  shadows?: readonly T.LightShadow[];
  /**
   * Optional dedicated `<6,000`-vertex portrait bust geometry provider (e.g. from `body-hero.ts`).
   * Returning null/undefined, `>= 6,000` vertices, or an invalid geometry falls back silently to the
   * creature layer's `chimp-portrait` hero mesh.
   */
  bust?: (id: number) => T.BufferGeometry | null | undefined;
} & PortraitBustLedger;

const BODY_ATTR_SET = /*@__PURE__*/ new Set<string>(BODY_ATTRIBUTES.map(([name]) => name));
const padded4 = (bytes: number): number => (bytes + 3) & ~3;

/**
 * Exact GPU vertex + index buffer bytes Three's WebGPU backend allocates for a packed bust geometry:
 * predicts the packed Float32 interleaved body buffer (`BODY_STRIDE` = 26 floats/vert) plus deduplicated
 * `attributeBytes` for remaining per-vertex attributes (`uv`, `aPart`, `tangent`) and widened `index`
 * (`Uint16` -> `Uint32` per Three `WebGPUAttributeUtils.js`), excluding shared per-instance attributes.
 * Invariant before and after Three widens index buffers in place.
 */
export function portraitBustBytes(geometry: T.BufferGeometry): number {
  let bytes = 0;
  const seen = new Set<object>();
  const pos = geometry.getAttribute('position') as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
  const hasAllBodyAttrs = !!pos && BODY_ATTRIBUTES.every(([name, size]) => {
    const a = geometry.getAttribute(name);
    return !!a && a.itemSize === size && a.count === pos.count;
  });
  if (hasAllBodyAttrs && pos) {
    bytes += padded4(pos.count * BODY_STRIDE * 4);
    for (const [name] of BODY_ATTRIBUTES) {
      const a = geometry.getAttribute(name) as T.BufferAttribute | T.InterleavedBufferAttribute;
      const holder = (a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
        ? (a as T.InterleavedBufferAttribute).data
        : a;
      seen.add(holder);
    }
  }
  for (const [name, rawAttr] of Object.entries(geometry.attributes)) {
    if (hasAllBodyAttrs && BODY_ATTR_SET.has(name)) continue;
    const attr = rawAttr as T.BufferAttribute | T.InterleavedBufferAttribute;
    if ((attr as { isInstancedBufferAttribute?: boolean }).isInstancedBufferAttribute) continue;
    const holder = (attr as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
      ? (attr as T.InterleavedBufferAttribute).data
      : attr;
    if (seen.has(holder)) continue;
    seen.add(holder);
    bytes += attributeBytes(attr);
  }
  const idx = geometry.getIndex();
  if (idx && !seen.has(idx)) bytes += attributeBytes(idx);
  return bytes;
}

const STAMP_ATTR_NAMES = [
  'position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC', 'uv', 'aPart', 'tangent',
] as const;

function attrHolder(attr: T.BufferAttribute | T.InterleavedBufferAttribute | undefined): object | null {
  if (!attr) return null;
  return (attr as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
    ? (attr as T.InterleavedBufferAttribute).data
    : attr;
}

function attrVersion(attr: T.BufferAttribute | T.InterleavedBufferAttribute | undefined): number {
  if (!attr) return -1;
  return (attr as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
    ? (attr as T.InterleavedBufferAttribute).data.version
    : (attr as T.BufferAttribute).version;
}

function sanitizeBustTangent(
  tan: T.BufferAttribute | T.InterleavedBufferAttribute,
): T.BufferAttribute | T.InterleavedBufferAttribute {
  if ((tan as T.InterleavedBufferAttribute).isInterleavedBufferAttribute) return tan;
  const arr = (tan as T.BufferAttribute).array;
  if (!(arr instanceof Float32Array)) return tan;
  const n = tan.count;
  let needsFix = false;
  for (let v = 0; v < n; v++) {
    const o = v * 4;
    const tx = arr[o], ty = arr[o + 1], tz = arr[o + 2], tw = arr[o + 3];
    const l2 = tx * tx + ty * ty + tz * tz;
    if (Math.abs(l2 - 1) > 1e-4 || (tw !== 1 && tw !== -1)) { needsFix = true; break; }
  }
  if (!needsFix) return tan;
  const clean = new Float32Array(n * 4);
  for (let v = 0; v < n; v++) {
    const o = v * 4;
    const tx = arr[o], ty = arr[o + 1], tz = arr[o + 2], tw = arr[o + 3];
    const l2 = tx * tx + ty * ty + tz * tz;
    if (Number.isFinite(l2) && l2 > 1e-12 && l2 < 1e30) {
      const inv = 1 / Math.sqrt(l2);
      clean[o] = tx * inv; clean[o + 1] = ty * inv; clean[o + 2] = tz * inv;
      clean[o + 3] = tw < 0 ? -1 : 1;
    } else {
      clean[o] = 1; clean[o + 1] = 0; clean[o + 2] = 0; clean[o + 3] = 1;
    }
  }
  return new T.BufferAttribute(clean, 4);
}

export function createGpuPortrait(host: PortraitHost) {
  const { renderer, scene } = host, shadows = host.shadows ?? [];
  const counted = <R>(fn: () => R): R => (host.within ? host.within(fn) : fn());
  const defer = (fn: () => void): void => { if (host.deferDispose) host.deferDispose(fn); else fn(); };
  const camera = new T.PerspectiveCamera(FOV, 1, 0.05, 60);
  camera.layers.set(PORTRAIT_LAYER);
  const subject: PortraitSubject = { head: new T.Vector3(), face: new T.Vector3(0, 0, 1), up: new T.Vector3(0, 1, 0), size: 1 };
  const lin = new Float32Array(N * N * 4), lum = new Float32Array(N * N), clear = new T.Color();
  const auto = shadows.map(() => true), stale = shadows.map(() => false);
  let target: T.RenderTarget | null = null, targetDrawn = false, image: ImageData | null = null;
  let want: { id: number; canvas: HTMLCanvasElement } | null = null, busy = false, disposed = false, last = -Infinity;
  // The mesh whose pipeline for this target exists.
  let builtMaterial: T.Material | T.Material[] | null = null, builtGeometry: T.BufferGeometry | null = null;
  // Optional <6,000-vertex dedicated bust path: one active wrapper & one token-scoped ledger reservation at a time.
  let activeBustRaw: T.BufferGeometry | null = null;
  let activeBustWrap: T.BufferGeometry | null = null;
  let activeBustBytes = 0;
  let activeBustToken = 0;
  let activeBustDrawn = false;
  let activeBustTouched = false;
  let nextBustToken = 1;
  let bustMesh: T.Mesh | null = null, bustInstanced = false;
  let lastHeroMesh: T.Mesh | null = null, lastUsedBust = false;
  // All live wrappers (active + queued for fenced disposal) so retiring a wrapper never destroys buffers still in use.
  const liveWraps = new Set<T.BufferGeometry>();
  // Pre-allocated flat attribute reference & version stamp for the active raw bust (zero allocations on check).
  const stampRefs: (object | null)[] = new Array(STAMP_ATTR_NAMES.length + 1).fill(null);
  const stampVers = new Int32Array(STAMP_ATTR_NAMES.length + 1).fill(-1);
  const stats = { taken: 0, failed: 0, refused: 0, drawMs: 0, developMs: 0, bustDraws: 0, heroFallbacks: 0 };

  function clearActiveStamp(): void {
    for (let i = 0; i < stampRefs.length; i++) { stampRefs[i] = null; stampVers[i] = -1; }
  }

  function recordActiveStamp(rawBust: T.BufferGeometry): void {
    for (let i = 0; i < STAMP_ATTR_NAMES.length; i++) {
      const a = rawBust.getAttribute(STAMP_ATTR_NAMES[i]) as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
      stampRefs[i] = a ?? null;
      stampVers[i] = attrVersion(a);
    }
    const idx = rawBust.getIndex();
    stampRefs[STAMP_ATTR_NAMES.length] = idx ?? null;
    stampVers[STAMP_ATTR_NAMES.length] = idx ? idx.version : -1;
  }

  function matchesActiveStamp(rawBust: T.BufferGeometry): boolean {
    for (let i = 0; i < STAMP_ATTR_NAMES.length; i++) {
      const a = rawBust.getAttribute(STAMP_ATTR_NAMES[i]) as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
      if ((a ?? null) !== stampRefs[i] || attrVersion(a) !== stampVers[i]) return false;
    }
    const idx = rawBust.getIndex();
    return (idx ?? null) === stampRefs[STAMP_ATTR_NAMES.length] && (idx ? idx.version : -1) === stampVers[STAMP_ATTR_NAMES.length];
  }

  function detachSharedAndDispose(wrap: T.BufferGeometry): void {
    // Never dispose per-instance attributes borrowed from heroMesh.
    wrap.deleteAttribute('aSlot');
    wrap.deleteAttribute('aLodFade');
    if (liveWraps.size > 0) {
      const shared = new Set<object>();
      for (const other of liveWraps) {
        if (other === wrap) continue;
        for (const a of Object.values(other.attributes)) {
          const h = attrHolder(a as T.BufferAttribute | T.InterleavedBufferAttribute);
          if (h) shared.add(h);
        }
        const oi = other.getIndex();
        if (oi) shared.add(oi);
      }
      for (const name of Object.keys(wrap.attributes)) {
        const h = attrHolder(wrap.attributes[name] as T.BufferAttribute | T.InterleavedBufferAttribute);
        if (h && shared.has(h)) wrap.deleteAttribute(name);
      }
      const wi = wrap.getIndex();
      if (wi && shared.has(wi)) wrap.setIndex(null);
    }
    wrap.dispose();
  }

  function retireActiveBust(forceImmediate = false): void {
    const wrap = activeBustWrap;
    const mesh = bustMesh;
    const wasInstanced = bustInstanced;
    const wasDrawn = activeBustDrawn;
    const bytes = activeBustBytes;
    const token = activeBustToken;
    activeBustWrap = null;
    bustMesh = null;
    bustInstanced = false;
    activeBustRaw = null;
    activeBustDrawn = false;
    activeBustTouched = false;
    activeBustBytes = 0;
    activeBustToken = 0;
    clearActiveStamp();
    if (mesh) mesh.removeFromParent();
    if (wrap || (mesh && wasInstanced)) {
      if (wrap && builtGeometry === wrap) builtGeometry = null;
      const cleanup = () => {
        // Dispose wrapper BEFORE its mesh so Three's RenderObject.onGeometryDispose clears cached node attributes
        // before Geometries.onDispose runs; shared/borrowed attributes detached here are never destroyed.
        if (wrap) {
          liveWraps.delete(wrap);
          detachSharedAndDispose(wrap);
        }
        if (mesh && wasInstanced) (mesh as T.InstancedMesh).dispose();
      };
      if (forceImmediate || !wasDrawn) cleanup();
      else defer(cleanup);
    }
    if (bytes > 0) {
      host.releaseBust?.(bytes, token);
    }
  }

  function makeBustMesh(
    wrap: T.BufferGeometry, heroMesh: T.Mesh, material: T.Material | T.Material[], isInstanced: boolean,
  ): T.Mesh {
    const mesh = isInstanced
      ? new T.InstancedMesh(wrap, material, 1)
      : new T.Mesh(wrap, material);
    mesh.name = 'chimp-portrait-bust';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.layers.set(PORTRAIT_LAYER);
    mesh.visible = false;
    if (isInstanced) (mesh as T.InstancedMesh).instanceMatrix.copy((heroMesh as T.InstancedMesh).instanceMatrix);
    return mesh;
  }

  function createBustMeshFor(wrap: T.BufferGeometry, heroMesh: T.Mesh, material: T.Material | T.Material[]): T.Mesh {
    const isInstanced = (heroMesh as T.InstancedMesh).isInstancedMesh === true;
    const mesh = makeBustMesh(wrap, heroMesh, material, isInstanced);
    // Track before scene.add so a throwing childadded listener still removes & disposes the mesh on rollback.
    bustMesh = mesh;
    bustInstanced = isInstanced;
    scene.add(mesh);
    return mesh;
  }

  function buildBustWrapper(rawBust: T.BufferGeometry, heroMesh: T.Mesh): T.BufferGeometry {
    const wrap = new T.BufferGeometry();
    for (const [name, attr] of Object.entries(rawBust.attributes)) {
      const typed = attr as T.BufferAttribute | T.InterleavedBufferAttribute;
      wrap.setAttribute(name, name === 'tangent' ? sanitizeBustTangent(typed) : typed);
    }
    wrap.setIndex(rawBust.getIndex());
    const slot = heroMesh.geometry.getAttribute('aSlot');
    const fade = heroMesh.geometry.getAttribute('aLodFade');
    if (slot) wrap.setAttribute('aSlot', slot);
    if (fade) wrap.setAttribute('aLodFade', fade);
    return wrap;
  }

  function syncBustWrapper(rawBust: T.BufferGeometry, heroMesh: T.Mesh, forceNew: boolean): T.BufferGeometry {
    if (forceNew || activeBustRaw !== rawBust || !activeBustWrap) {
      const wrap = buildBustWrapper(rawBust, heroMesh);
      activeBustRaw = rawBust;
      activeBustWrap = wrap;
      activeBustDrawn = false;
      activeBustTouched = false;
      recordActiveStamp(rawBust);
      liveWraps.add(wrap);
      return wrap;
    }
    const wrap = activeBustWrap;
    const slot = heroMesh.geometry.getAttribute('aSlot');
    const fade = heroMesh.geometry.getAttribute('aLodFade');
    if (slot && wrap.getAttribute('aSlot') !== slot) wrap.setAttribute('aSlot', slot);
    if (fade && wrap.getAttribute('aLodFade') !== fade) wrap.setAttribute('aLodFade', fade);
    return wrap;
  }

  function resolveBustMesh(id: number, heroMesh: T.Mesh): T.Mesh | null {
    let rawBust: T.BufferGeometry | null | undefined;
    try {
      rawBust = host.bust?.(id);
    } catch {
      stats.refused++;
      retireActiveBust(false);
      return null;
    }
    if (!rawBust) { retireActiveBust(false); return null; }
    const pos = rawBust.getAttribute('position');
    if (!pos || pos.count === 0 || pos.count >= PORTRAIT_BUST_MAX_VERTICES || !isPortraitBustValid(rawBust)) {
      retireActiveBust(false);
      return null;
    }

    const isInstanced = (heroMesh as T.InstancedMesh).isInstancedMesh === true;
    const isNewRaw = activeBustRaw !== rawBust || !matchesActiveStamp(rawBust) || (bustMesh !== null && bustInstanced !== isInstanced);
    if (isNewRaw) {
      retireActiveBust(false);
      if (host.reserveBust) {
        // Reject unpaired ledger callbacks at runtime: never reserve bust bytes without a paired releaseBust.
        if (typeof host.releaseBust !== 'function') return null;
        const bytes = portraitBustBytes(rawBust);
        const token = nextBustToken++;
        let reserved = false;
        try {
          reserved = host.reserveBust(bytes, token);
        } catch {
          reserved = false;
        }
        if (!reserved) {
          stats.refused++;
          return null;
        }
        activeBustBytes = bytes;
        activeBustToken = token;
      }
    }

    // Atomic transaction for wrapper creation, dedicated mesh setup, and binding: each wrapper owns a distinct mesh
    // (never mutating `mesh.geometry` across swaps so Three r186 RenderObjects keeps onGeometryDispose bound to the
    // owning wrapper). `beginBustBind`/`endBustBind` holds superseded material disposal until retiring wrappers &
    // meshes dispose first on both deferred and already-retired synchronous paths. Any false result or thrown
    // exception rolls back unused replacements immediately, retires drawn predecessors at their fence, releases the
    // reservation once, and falls back cleanly to the hero path.
    let bound = false;
    host.beginBustBind?.();
    try {
      const wrap = syncBustWrapper(rawBust, heroMesh, isNewRaw);
      const mesh = bustMesh ?? createBustMeshFor(wrap, heroMesh, heroMesh.material);
      if (isInstanced) (mesh as T.InstancedMesh).instanceMatrix.copy((heroMesh as T.InstancedMesh).instanceMatrix);
      const priorMat = mesh.material;
      const wasTouchedBeforeBind = activeBustTouched;
      const wasDrawnBeforeBind = activeBustDrawn;
      bound = host.bindBust ? host.bindBust(mesh, rawBust) : host.bind(mesh);
      if (bound && wasTouchedBeforeBind && mesh.material !== priorMat) {
        // Material swapped on a compiled/drawn wrapper: build, pack, bind, and attach a fresh (wrapper, mesh) pair
        // while the predecessor stays protected in `liveWraps`, then retire the predecessor strictly BEFORE
        // `endBustBind()` retires the superseded material (both deferred and synchronous).
        const newMat = mesh.material;
        const oldWrap = activeBustWrap!;
        const oldMesh = mesh;
        const oldInstanced = bustInstanced;
        let oldRetired = false;
        const retireOld = () => {
          if (oldRetired) return;
          oldRetired = true;
          oldMesh.removeFromParent();
          if (builtGeometry === oldWrap) builtGeometry = null;
          const cleanupOld = () => {
            liveWraps.delete(oldWrap);
            detachSharedAndDispose(oldWrap);
            if (oldInstanced) (oldMesh as T.InstancedMesh).dispose();
          };
          if (wasDrawnBeforeBind) defer(cleanupOld);
          else cleanupOld();
        };

        let nextWrap: T.BufferGeometry | null = null;
        let nextMesh: T.Mesh | null = null;
        let nextInstanced = false;
        try {
          nextWrap = buildBustWrapper(rawBust, heroMesh);
          liveWraps.add(nextWrap);
          nextInstanced = isInstanced;
          nextMesh = makeBustMesh(nextWrap, heroMesh, newMat, nextInstanced);
          // Pack & bind successor BEFORE retiring predecessor so liveWraps already references the packed holder.
          bound = host.bindBust ? host.bindBust(nextMesh, rawBust) : host.bind(nextMesh);
          if (!bound) throw new Error('bust-rotation-bind-refused');
          scene.add(nextMesh);
          activeBustRaw = rawBust;
          activeBustWrap = nextWrap;
          activeBustDrawn = false;
          activeBustTouched = false;
          recordActiveStamp(rawBust);
          bustMesh = nextMesh;
          bustInstanced = nextInstanced;
          retireOld();
        } catch {
          if (nextMesh) nextMesh.removeFromParent();
          if (nextWrap) {
            liveWraps.delete(nextWrap);
            detachSharedAndDispose(nextWrap);
          }
          if (nextMesh && nextInstanced) (nextMesh as T.InstancedMesh).dispose();
          activeBustWrap = null;
          bustMesh = null;
          bustInstanced = false;
          activeBustRaw = null;
          activeBustDrawn = false;
          activeBustTouched = false;
          clearActiveStamp();
          retireOld();
          const bytes = activeBustBytes;
          const token = activeBustToken;
          activeBustBytes = 0;
          activeBustToken = 0;
          if (bytes > 0) host.releaseBust?.(bytes, token);
          bound = false;
        }
      }
    } catch {
      bound = false;
    } finally {
      if (!bound) {
        stats.refused++;
        retireActiveBust(!activeBustDrawn);
      }
      host.endBustBind?.();
    }

    if (!bound) return null;
    return bustMesh;
  }

  /** Runs `fn` with the renderer pointed at the picture: its target, a clear to nothing, the shadow maps left alone. */
  function aimed<R>(fn: () => R, heroMesh: T.Mesh | null = lastHeroMesh, useBust = lastUsedBust): R {
    const priorTarget = renderer.getRenderTarget(), priorAlpha = renderer.getClearAlpha(), priorBackground = scene.background;
    const priorHeroVis = heroMesh?.visible ?? true, priorBustVis = bustMesh?.visible ?? false;
    renderer.getClearColor(clear);
    for (let i = 0; i < shadows.length; i++) {
      auto[i] = shadows[i].autoUpdate; stale[i] = shadows[i].needsUpdate;
      shadows[i].autoUpdate = false; shadows[i].needsUpdate = false;
    }
    if (useBust && bustMesh) {
      if (heroMesh) heroMesh.visible = false;
      bustMesh.visible = true;
    } else if (bustMesh) {
      bustMesh.visible = false;
    }
    scene.background = null;
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, 0);
    try { return counted(fn); } finally {
      renderer.setRenderTarget(priorTarget);
      renderer.setClearColor(clear, priorAlpha);
      scene.background = priorBackground;
      if (heroMesh) heroMesh.visible = priorHeroVis;
      if (bustMesh) bustMesh.visible = priorBustVis;
      for (let i = 0; i < shadows.length; i++) { shadows[i].autoUpdate = auto[i]; shadows[i].needsUpdate = stale[i]; }
    }
  }
  function fail(canvas: HTMLCanvasElement) { stats.failed++; if (!canvas.hidden) canvas.hidden = true; }
  function paint(canvas: HTMLCanvasElement, half: Uint16Array): boolean {
    const context = canvas.getContext('2d');
    if (!context) return false;
    if (canvas.width !== N || canvas.height !== N) { canvas.width = N; canvas.height = N; }
    image ??= context.createImageData(N, N);
    if (!developPortrait(half, PORTRAIT_ROW, image.data, lin, lum)) return false;
    context.putImageData(image, 0, 0);
    return true;
  }

  return {
    stats, camera,
    /** Probe: the picture's target, null before the first request that could be drawn. */
    get target() { return target; },
    /** Probe: true when the last portrait draw used the dedicated `<6,000`-vertex bust path. */
    get usingBust() { return lastUsedBust; },
    /** UI: ask for a new picture of animal `id` in `canvas`. The latest request wins; false after dispose. */
    request(id: number, canvas: HTMLCanvasElement): boolean {
      if (disposed) return false;
      want = { id, canvas };
      return true;
    },
    /**
     * Scene: once per frame, after the main frame is submitted. `now` is in milliseconds; `quiet` is false on a frame
     * that carries a field swap slice or an asset upload. Takes at most one picture.
     */
    render(source: PortraitSource | null, now: number, quiet: boolean): void {
      if (!want || busy || disposed || !quiet || now - last < PORTRAIT_INTERVAL_MS) return;
      if (!target) {
        if (!host.reserve(PORTRAIT_BYTES)) { stats.refused++; fail(want.canvas); want = null; return; }
        target = new T.RenderTarget(N, N, { type: T.HalfFloatType, samples: SAMPLES, depthBuffer: true, stencilBuffer: false, generateMipmaps: false,
          // Only the resolved colour is read: the samples themselves need not outlive the pass.
          storeMultisampledColorBuffer: false, storeMultisampledDepthBuffer: false });
        target.texture.name = 'output'; // the scene's colour output, by the name its outputs are routed by
        targetDrawn = false;
      }
      const { id, canvas } = want;
      want = null;
      const heroMesh = source?.portrait?.(id, subject) ? scene.getObjectByName('chimp-portrait') as T.Mesh | undefined : undefined;
      if (!heroMesh) { fail(canvas); return; }
      const activeBust = resolveBustMesh(id, heroMesh);
      const useBust = activeBust !== null;
      const drawMesh = useBust ? activeBust : heroMesh;
      if (!useBust) {
        let heroBound = false;
        try { heroBound = host.bind(heroMesh); } catch { heroBound = false; }
        if (!heroBound) { fail(canvas); return; }
      }
      lastHeroMesh = heroMesh;
      lastUsedBust = useBust;
      framePortrait(subject, camera);
      if (drawMesh.material !== builtMaterial || drawMesh.geometry !== builtGeometry) {
        // New to this target: its pipeline is built off the frame and the picture is taken once it is there.
        const { material, geometry } = drawMesh;
        if (useBust) activeBustTouched = true;
        busy = true;
        aimed(() => renderer.compileAsync(drawMesh, camera, scene), heroMesh, useBust).then(() => {
          busy = false; builtMaterial = material; builtGeometry = geometry;
          if (!disposed) want ??= { id, canvas };
        }, () => { busy = false; stats.failed++; });
        return;
      }
      last = now;
      if (useBust) { stats.bustDraws++; activeBustDrawn = true; activeBustTouched = true; } else stats.heroFallbacks++;
      targetDrawn = true;
      const t0 = performance.now();
      aimed(() => renderer.render(scene, camera), heroMesh, useBust);
      stats.drawMs = performance.now() - t0;
      busy = true;
      counted(() => renderer.readRenderTargetPixelsAsync(target!, 0, 0, N, N)).then(pixels => {
        busy = false;
        if (disposed) return;
        const t1 = performance.now(), ok = paint(canvas, pixels as Uint16Array);
        stats.developMs = performance.now() - t1;
        if (ok) { stats.taken++; canvas.dataset.chimp = String(id); if (canvas.hidden) canvas.hidden = false; }
        else fail(canvas);
      }, () => { busy = false; stats.failed++; });
    },
    /** Probe: the picture's pass alone, drawn again for the last subject. False before the first picture. */
    redraw(): boolean {
      if (disposed || !target || !builtGeometry) return false;
      targetDrawn = true;
      if (lastUsedBust && activeBustWrap) { activeBustDrawn = true; activeBustTouched = true; }
      aimed(() => renderer.render(scene, camera), lastHeroMesh, lastUsedBust);
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true; want = null;
      retireActiveBust(false);
      lastHeroMesh = null; lastUsedBust = false;
      if (target) {
        const oldTarget = target;
        const wasTargetDrawn = targetDrawn;
        target = null;
        targetDrawn = false;
        host.release?.();
        if (wasTargetDrawn) defer(() => oldTarget.dispose());
        else oldTarget.dispose();
      }
    },
  };
}
export type GpuPortrait = ReturnType<typeof createGpuPortrait>;
