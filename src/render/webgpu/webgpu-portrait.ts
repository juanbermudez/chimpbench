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
import { PORTRAIT_BUST_MAX_VERTICES, validatePortraitBust } from '../creatures/body-hero';
import { PORTRAIT_LAYER, PORTRAIT_SIZE, develop, exposureGain, type PortraitSource, type PortraitSubject } from '../creatures/portrait';
import type { LightBridge } from './env-bridge-stub';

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
     */
    reserveBust: (bytes: number) => boolean;
    /** Releases bytes previously reserved via `reserveBust`. */
    releaseBust: (bytes: number) => void;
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

/** GPU vertex + index bytes of a bust geometry, deduplicating shared interleaved buffers. */
export function portraitBustBytes(geometry: T.BufferGeometry): number {
  let bytes = 0;
  const seen = new Set<object>();
  for (const attr of Object.values(geometry.attributes)) {
    const interleaved = (attr as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
      ? (attr as T.InterleavedBufferAttribute).data
      : null;
    const holder = interleaved ?? attr;
    if (seen.has(holder)) continue;
    seen.add(holder);
    bytes += (holder.array as ArrayBufferView).byteLength;
  }
  const idx = geometry.getIndex();
  if (idx && !seen.has(idx)) bytes += (idx.array as ArrayBufferView).byteLength;
  return bytes;
}

export function createGpuPortrait(host: PortraitHost) {
  const { renderer, scene } = host, shadows = host.shadows ?? [];
  const counted = <R>(fn: () => R): R => (host.within ? host.within(fn) : fn());
  const camera = new T.PerspectiveCamera(FOV, 1, 0.05, 60);
  camera.layers.set(PORTRAIT_LAYER);
  const subject: PortraitSubject = { head: new T.Vector3(), face: new T.Vector3(0, 0, 1), up: new T.Vector3(0, 1, 0), size: 1 };
  const lin = new Float32Array(N * N * 4), lum = new Float32Array(N * N), clear = new T.Color();
  const auto = shadows.map(() => true), stale = shadows.map(() => false);
  let target: T.RenderTarget | null = null, image: ImageData | null = null;
  let want: { id: number; canvas: HTMLCanvasElement } | null = null, busy = false, disposed = false, last = -Infinity;
  // The mesh whose pipeline for this target exists.
  let builtMaterial: T.Material | T.Material[] | null = null, builtGeometry: T.BufferGeometry | null = null;
  // Optional <6,000-vertex dedicated bust path: one active wrapper & one ledger reservation at a time.
  let activeBustRaw: T.BufferGeometry | null = null;
  let activeBustWrap: T.BufferGeometry | null = null;
  let activeBustBytes = 0;
  let bustMesh: T.Mesh | null = null, bustInstanced = false;
  let lastHeroMesh: T.Mesh | null = null, lastUsedBust = false;
  const stats = { taken: 0, failed: 0, refused: 0, drawMs: 0, developMs: 0, bustDraws: 0, heroFallbacks: 0 };

  function retireActiveBust() {
    if (activeBustWrap) {
      if (builtGeometry === activeBustWrap) builtGeometry = null;
      activeBustWrap.dispose();
      activeBustWrap = null;
    }
    if (activeBustBytes > 0) {
      const bytes = activeBustBytes;
      activeBustBytes = 0;
      host.releaseBust?.(bytes);
    }
    activeBustRaw = null;
  }

  function syncBustWrapper(rawBust: T.BufferGeometry, heroMesh: T.Mesh): T.BufferGeometry {
    if (activeBustRaw !== rawBust || !activeBustWrap) {
      if (activeBustWrap) {
        if (builtGeometry === activeBustWrap) builtGeometry = null;
        activeBustWrap.dispose();
      }
      const wrap = new T.BufferGeometry();
      for (const [name, attr] of Object.entries(rawBust.attributes)) wrap.setAttribute(name, attr);
      wrap.setIndex(rawBust.getIndex());
      activeBustRaw = rawBust;
      activeBustWrap = wrap;
    }
    const wrap = activeBustWrap;
    const slot = heroMesh.geometry.getAttribute('aSlot');
    const fade = heroMesh.geometry.getAttribute('aLodFade');
    if (slot && wrap.getAttribute('aSlot') !== slot) wrap.setAttribute('aSlot', slot);
    if (fade && wrap.getAttribute('aLodFade') !== fade) wrap.setAttribute('aLodFade', fade);
    return wrap;
  }

  function resolveBustMesh(id: number, heroMesh: T.Mesh): T.Mesh | null {
    const rawBust = host.bust?.(id);
    if (!rawBust) { retireActiveBust(); return null; }
    const pos = rawBust.getAttribute('position');
    if (!pos || pos.count === 0 || pos.count >= PORTRAIT_BUST_MAX_VERTICES) { retireActiveBust(); return null; }
    const isNewRaw = activeBustRaw !== rawBust;
    if (isNewRaw && validatePortraitBust(rawBust).length > 0) { retireActiveBust(); return null; }
    if (isNewRaw) {
      retireActiveBust();
      if (host.reserveBust) {
        // Reject unpaired ledger callbacks at runtime: never reserve bust bytes without a paired releaseBust.
        if (typeof host.releaseBust !== 'function') return null;
        const bytes = portraitBustBytes(rawBust);
        if (!host.reserveBust(bytes)) {
          stats.refused++;
          return null;
        }
        activeBustBytes = bytes;
      }
    }
    const wrap = syncBustWrapper(rawBust, heroMesh);
    const isInstanced = (heroMesh as T.InstancedMesh).isInstancedMesh === true;
    if (!bustMesh || bustInstanced !== isInstanced) {
      if (bustMesh) {
        bustMesh.removeFromParent();
        if (bustInstanced) (bustMesh as T.InstancedMesh).dispose();
      }
      bustMesh = isInstanced
        ? new T.InstancedMesh(wrap, heroMesh.material, 1)
        : new T.Mesh(wrap, heroMesh.material);
      bustMesh.name = 'chimp-portrait-bust';
      bustMesh.castShadow = false;
      bustMesh.receiveShadow = true;
      bustMesh.frustumCulled = false;
      bustMesh.layers.set(PORTRAIT_LAYER);
      bustMesh.visible = false;
      scene.add(bustMesh);
      bustInstanced = isInstanced;
    } else if (bustMesh.geometry !== wrap) {
      bustMesh.geometry = wrap;
    }
    if (isInstanced) (bustMesh as T.InstancedMesh).instanceMatrix.copy((heroMesh as T.InstancedMesh).instanceMatrix);
    const bound = host.bindBust ? host.bindBust(bustMesh, rawBust) : host.bind(bustMesh);
    if (!bound) {
      // Roll back reservation & dispose unused wrapper immediately on bind refusal.
      retireActiveBust();
      return null;
    }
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
      }
      const { id, canvas } = want;
      want = null;
      const heroMesh = source?.portrait?.(id, subject) ? scene.getObjectByName('chimp-portrait') as T.Mesh | undefined : undefined;
      if (!heroMesh) { fail(canvas); return; }
      const activeBust = resolveBustMesh(id, heroMesh);
      const useBust = activeBust !== null;
      const drawMesh = useBust ? activeBust : heroMesh;
      if (!useBust && !host.bind(heroMesh)) { fail(canvas); return; }
      lastHeroMesh = heroMesh;
      lastUsedBust = useBust;
      framePortrait(subject, camera);
      if (drawMesh.material !== builtMaterial || drawMesh.geometry !== builtGeometry) {
        // New to this target: its pipeline is built off the frame and the picture is taken once it is there.
        const { material, geometry } = drawMesh;
        busy = true;
        aimed(() => renderer.compileAsync(drawMesh, camera, scene), heroMesh, useBust).then(() => {
          busy = false; builtMaterial = material; builtGeometry = geometry;
          if (!disposed) want ??= { id, canvas };
        }, () => { busy = false; stats.failed++; });
        return;
      }
      last = now;
      if (useBust) stats.bustDraws++; else stats.heroFallbacks++;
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
      aimed(() => renderer.render(scene, camera), lastHeroMesh, lastUsedBust);
      return true;
    },
    dispose() {
      disposed = true; want = null;
      if (bustMesh) {
        bustMesh.removeFromParent();
        if (bustInstanced) (bustMesh as T.InstancedMesh).dispose();
        bustMesh = null;
      }
      retireActiveBust();
      lastHeroMesh = null; lastUsedBust = false;
      target?.dispose(); target = null;
    },
  };
}
export type GpuPortrait = ReturnType<typeof createGpuPortrait>;
