import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { MOUNTAIN_TINT, SKY_LUMA, SKY_CEILING, SUN_DISC_CEILING, HAZE_START_PERSPECTIVE, OVERVIEW_MATTE, Owner, setAtmosphere, type EnvFrame, type EnvState, type SharedUniforms } from './shared';

// Sky, sun, moon and ambient light as one rig driven by EnvState. The
// Preetham sky from three/addons is extended in place with overcast,
// stars, a phase-correct moon and lightning; the same sky feeds a PMREM
// environment map so wet leaves, water and fur pick up its reflections.

/**
 * Bloom guard (stage W2). The Preetham dome reaches 40 to 130 scene units round a low sun and 19,000 on the disc,
 * against a forest at 0.02 and a bloom threshold of 2.2; the bloom pass spread that over the whole frame (a cream
 * white-out facing a low sun, a pale veil under bright midday sky). The dome now rolls off to SKY_CEILING, under the
 * threshold with room for what is drawn over it (sun shafts add up to ~0.1), and the disc to SUN_DISC_CEILING, which
 * leaves a glow a few degrees wide. Both are far past the tone curve's shoulder at every exposure the rig uses, so the
 * sky itself looks the same. Stylization: display limits, not a sky model.
 */


/**
 * One horizon colour (stage W2). Distance fades to the fog colour, so the fog colour is also what the sky must be
 * where it meets the land. Before, the dome came from the Preetham model and a separate overcast grey while the fog
 * came from the FOG_COLOR ramp: at sunrise and in rain a pale haze band sat under a dark sky (the haze 12 to 24 times
 * the sky above it at 07:03, 5 to 7 times in rain) and through twilight the dome was darker than at night under a
 * forest lit like day (haze 50 to 130 times the dome; docs/staging/w2-bloom-sky.md). Now one function feeds three
 * things: the fog, the lowest band of the dome (painted with it, HORIZON_BAND_* of sine elevation high, wider in
 * rain and dawn mist) and the overcast dome (OVERCAST_DOME of it at the horizon). Stylization: the fog ramp is a
 * hand-set palette, and the sky is brought to it rather than the other way round so that the look inside the forest
 * does not change.
 */
function horizonColor(env: EnvState, dayLevel: number, overcast: number, rain: number, out: THREE.Color) {
  ramp(env, FOG_COLOR, out);
  return out.lerp(tmpA.setRGB(0.3, 0.34, 0.36).multiplyScalar(0.2 + dayLevel * 0.8), Math.min(1, overcast + rain * 0.3));
}
const HORIZON_BAND_CLEAR = 0.06, HORIZON_BAND_HAZE = 0.26;   // sine of elevation: about 3.4 and 15 degrees
const OVERCAST_DOME = 0.5;
/**
 * Luminance floor of the dome (stage W2). A sky cannot be darker than a white card lying under it, so the dome is
 * held at or above the radiance of a white matte surface lit by the rig's own sky light (the hemisphere light) plus
 * SKY_FLOOR_SUN of the key light while the sun carries it. The Preetham model goes dark below about 6 degrees of sun
 * while the key light keeps 72% of its strength down to 3 degrees (the long golden hour), which left a sunlit forest
 * under a night-blue dome; by day the dome is about 3 to 25 times this floor, so it acts at low sun, through twilight
 * and under heavy cloud only, and it fades out with nightfall (the night dome is its own gradient). Stylization.
 */
const SKY_FLOOR_SUN = 0.08;
/**
 * The Rwenzori massif, ~60 km west-southwest of Ngogo, as part of the dome (stage W2): a ridge line by bearing
 * (215 to 310 degrees from north, up to about 5 degrees high, the span and height the old mesh had), filled with the
 * sky behind it darkened by about a fifth and cooled, so it can never be brighter than that sky; its foot stands in
 * the horizon band. It fades out under cloud (from 50% cover) and rain, when a range that far away cannot be seen.
 * Stylization: the outline is noise, not the range's real profile.
 */
const [LR, LG, LB] = SKY_LUMA;
const luma = (c: THREE.Color) => LR * c.r + LG * c.g + LB * c.b;
/** Skyglow floor for the strategy view at night (linear irradiance multiplier on albedo). */
const NIGHT_FLOOR_RTS = 0.08;
const tmpA = new THREE.Color(); const tmpB = new THREE.Color();

/** OVERVIEW_MATTE's radiance on an upward face: albedo × ((key · max(0, keyDir.y) + sky light) / π + fill). Writes `out`. */
export function lightMatte(out: THREE.Color, keyColor: THREE.Color, keyIrradiance: number, skyColor: THREE.Color, skyIntensity: number, fill: THREE.Color) {
  const k = keyIrradiance / Math.PI, h = skyIntensity / Math.PI;
  return out.setRGB(
    OVERVIEW_MATTE.r * (keyColor.r * k + skyColor.r * h + fill.r),
    OVERVIEW_MATTE.g * (keyColor.g * k + skyColor.g * h + fill.g),
    OVERVIEW_MATTE.b * (keyColor.b * k + skyColor.b * h + fill.b));
}
const ramp = (env: EnvState, stops: [number, number][], out: THREE.Color) => {
  const x = THREE.MathUtils.radToDeg(env.sunAltitude);
  if (x <= stops[0][0]) return out.setHex(stops[0][1]);
  for (let i = 1; i < stops.length; i++) {
    if (x <= stops[i][0]) {
      const t = (x - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]);
      return out.copy(tmpA.setHex(stops[i - 1][1])).lerp(tmpB.setHex(stops[i][1]), t * t * (3 - 2 * t));
    }
  }
  return out.setHex(stops[stops.length - 1][1]);
};

// Palettes keyed by sun altitude in degrees.
const SUN_COLOR: [number, number][] = [[-4, 0xff5a1e], [1, 0xff6a2a], [6, 0xff9a55], [14, 0xffc98f], [28, 0xffe9cf], [50, 0xfff6ea]];
// Blue hour stays blue and bright enough to read: the sky, not the sun, lights the forest between −8° and 0°.
const HEMI_SKY: [number, number][] = [[-18, 0x233a6e], [-9, 0x34477e], [-3, 0x6a82b8], [3, 0x8a9cc4], [14, 0xa3bad2], [40, 0xa8c6e2]];
const HEMI_GROUND: [number, number][] = [[-18, 0x05070a], [-2, 0x241c1c], [8, 0x3b3322], [30, 0x3a4424]];
// Mist stays cool against warm low sun: the contrast is what reads as dawn in a humid forest.
const FOG_COLOR: [number, number][] = [[-18, 0x0b1424], [-8, 0x1a2338], [-2, 0x56627e], [3, 0x9aaabb], [9, 0xbcc2c0], [20, 0xaebfc0], [45, 0xa3b6b6]];

// Separate numeric cells keep V8 from boxing floats on every write to a mixed uniform shape.
export class ScalarUniform implements THREE.IUniform<number> {
  value = NaN;
  constructor(value: number) { this.value = value; }
}

type ShadowReason = 'cut' | 'swap' | 'keyFlip' | 'sunMove' | 'camMove' | 'cadence' | 'first' | 'manual';
type EnvReason = 'first' | 'manual' | 'sunMove' | 'weather';

function diagnostics() {
  return {
    requests: 0, full: 0, exact: 0, hits: 0, misses: 0, builds: 0, bypasses: 0,
    failures: 0, preexistingGlErrors: 0, lastPreexistingGlError: 0, lastCopyGlError: 0,
    projectionHash: 0, casterDirty: true, rigidDirty: true, dynamicOnly: false,
    reason: 'first' as ShadowReason,
    reasons: { cut: 0, swap: 0, keyFlip: 0, sunMove: 0, camMove: 0, cadence: 0, first: 0, manual: 0 },
    pmrem: 0, pmremReason: 'first' as EnvReason,
    pmremReasons: { first: 0, manual: 0, sunMove: 0, weather: 0 },
    // Fitted extrusion toward the light: requested reach, the reach used after the cap,
    // and the tallest caster (m above the receiver floor) still inside at the light-ward edge.
    reach: { wanted: 0, used: 0, clamped: false, casterHeight: 0 },
  };
}

/** Default cap (m) on the fitted extrusion toward a low sun. Chrome DPR-2 checks at sun Y 0.117,
 * 0.078 and 0.052 (four headings each, identical time and pose) changed at most 0.0014% of pixels
 * against a 4 km cap, so no far cascade is needed for distant low-sun casters. */
export const SHADOW_REACH_CAP = 220;

// The fitted orthographic volume includes upstream casters. Its eight corners bound the
// displacement everywhere inside (affine transform). Include depth in world-texel units.
export function compatibleShadowProjection(current: THREE.Matrix4, cached: THREE.Matrix4,
  camera: THREE.OrthographicCamera, size: number) {
  if (current.equals(cached)) return true;
  const delta = new THREE.Matrix4().copy(cached).invert().premultiply(current);
  const depth = (camera.far - camera.near) / Math.min(camera.right - camera.left, camera.top - camera.bottom);
  const p = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    const x = i & 1, y = (i >> 1) & 1, z = i >> 2;
    p.set(x, y, z).applyMatrix4(delta);
    if (!(Math.hypot(p.x - x, p.y - y, (p.z - z) * depth) * size <= 0.5)) return false;
  }
  return true;
}

// Only culler's rigid twins qualify. New kinds, wind, articulated bodies and hand props
// always take the dynamic path. Rings share names but have separate buffers and counts.
const rigidTwin = /^(trunks|limbs|buttresses|boles|knees|rocks|logs)-shadow(-inner)?$/;
type Stamp = unknown[];
function same(a: Stamp, b: Stamp) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function stampCaster(stamp: Stamp, mesh: THREE.Mesh) {
  const g = mesh.geometry, m = mesh.material, depth = mesh.customDepthMaterial;
  stamp.push(mesh, ...mesh.matrixWorld.elements, g, g.drawRange.start, g.drawRange.count,
    g.index, g.index?.version, depth, depth?.version, m);
  if (!Array.isArray(m)) stamp.push(m.visible, m.version, m.side, m.shadowSide, m.alphaTest);
  if (mesh instanceof THREE.InstancedMesh) stamp.push(mesh.count, mesh.instanceMatrix, mesh.instanceMatrix.version);
  for (const name in g.attributes) {
    const a = g.attributes[name];
    stamp.push(a, 'data' in a ? a.data.version : a.version);
  }
}

/** Install once before warm-up. Observe Three's actual shadow submissions after matrixWorld
 * updates. Other scenes, lights and post draws pass through without touching renderer state. */
function trackShadows(renderer: THREE.WebGLRenderer, scene: THREE.Scene, rig: SkyRig, u: SharedUniforms) {
  const key = rig.key, shadow = key.shadow;
  let pass = renderer.shadowMap, render = pass.render;
  const stats = rig.diagnostics;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const control = {
    enabled: false, reason: 'cadence' as ShadowReason,
    dispose() {
      renderer.domElement?.removeEventListener('webglcontextrestored', reconnect);
      if (pass.render === wrapped) pass.render = render;
      release();
    },
  };
  let layer: THREE.WebGLRenderTarget | null = null;
  let working: THREE.RenderTarget | null = null;
  let valid = false, misses = 0, cooldown = 0;
  const cached = new THREE.Matrix4(), light = new THREE.Matrix4(), target = new THREE.Matrix4(), up = new THREE.Vector3();
  const previous = new THREE.Matrix4(), lastFinal = new THREE.Matrix4(), projection = new THREE.Matrix4();
  const dir = new THREE.Vector3(), origin = new THREE.Vector2();
  let source = rig.keySource, size = 0;
  let rigid: Stamp = [], dynamic: Stamp = [], oldRigid: Stamp = [], oldDynamic: Stamp = [];
  const wood: THREE.Mesh[] = [], moving: THREE.Mesh[] = [];
  const floats = new Float32Array(16), bits = new Uint32Array(floats.buffer);
  function recordProjection() {
    floats.set(shadow.matrix.elements);
    let hash = 2166136261 ^ size;
    for (const word of bits) hash = Math.imul(hash ^ word, 16777619);
    stats.projectionHash = hash >>> 0; // diagnostic only, never used for equality
    lastFinal.copy(shadow.matrix);
  }
  function release() {
    layer?.dispose();
    layer = null;
    valid = false;
  }
  function reconnect() {
    // Three has recreated WebGLShadowMap. Disposing old targets here would delete
    // handles owned by the lost context through the new one.
    layer = null;
    valid = false;
    working = null;
    shadow.map = null;
    if (pass.render === wrapped) pass.render = render;
    pass = renderer.shadowMap;
    render = pass.render;
    pass.render = wrapped;
    pass.needsUpdate = shadow.needsUpdate = true;
  }

  function restoreDepth(src: THREE.RenderTarget, dst: THREE.RenderTarget): boolean {
    const framebuffer = (rt: THREE.RenderTarget) =>
      (renderer.properties.get(rt) as { __webglFramebuffer?: WebGLFramebuffer }).__webglFramebuffer;
    const read = framebuffer(src), write = framebuffer(dst);
    if (!read || !write || read === write || gl.isContextLost()) return false;

    // getError consumes the flag. Surface any existing error separately and leave the
    // rest of the queue alone. It cannot certify this copy, even if both FBOs are complete.
    const prior = gl.getError();
    if (prior !== gl.NO_ERROR) {
      stats.lastPreexistingGlError = prior;
      stats.preexistingGlErrors++;
      console.warn('Shadow cache skipped depth copy due to pre-existing WebGL error', prior);
      return false;
    }
    function attached(rt: THREE.RenderTarget, binding: number) {
      const depth = rt.depthTexture;
      if (!depth || depth.format !== THREE.DepthFormat || depth.type !== THREE.UnsignedIntType ||
          rt.samples || rt.width !== size || rt.height !== size || depth.image.width !== size || depth.image.height !== size) return false;
      const texture = (renderer.properties.get(depth) as { __webglTexture?: WebGLTexture }).__webglTexture;
      return !!texture && gl.checkFramebufferStatus(binding) === gl.FRAMEBUFFER_COMPLETE &&
        gl.getFramebufferAttachmentParameter(binding, gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) === texture;
    }
    const previousRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    let copied = false;
    try {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      if (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) === read &&
          gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) === write &&
          attached(src, gl.READ_FRAMEBUFFER) && attached(dst, gl.DRAW_FRAMEBUFFER)) {
        gl.blitFramebuffer(0, 0, size, size, 0, 0, size, size, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
        copied = true;
      }
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousRead);
    }
    const error = gl.getError();
    if (error !== gl.NO_ERROR) stats.lastCopyGlError = error;
    return copied && error === gl.NO_ERROR && !gl.isContextLost();
  }

  function wrapped(lights: THREE.Light[], root: THREE.Scene, camera: THREE.Camera) {
    if (root !== scene || !pass.enabled || !(pass.autoUpdate || pass.needsUpdate) || lights.length !== 1 ||
        lights[0] !== key || pass.type !== THREE.PCFShadowMap || !(shadow.autoUpdate || shadow.needsUpdate)) {
      if (root === scene && lights.includes(key) && (pass.autoUpdate || pass.needsUpdate)) { valid = false; working = null; }
      return render.call(pass, lights, root, camera);
    }
    const draw = () => render.call(pass, lights, root, camera);
    const map = shadow.map, sc = shadow.camera;
    const reason = control.reason;
    control.reason = 'cadence';
    const first = !map || map !== working || size !== shadow.mapSize.x || map.width !== size || map.height !== size;
    const swap = !origin.equals(u.uOrigin.value) || reason === 'swap';
    const flip = source !== rig.keySource || reason === 'keyFlip';
    const forced = first || swap || flip || reason === 'cut' || reason === 'manual' || reason === 'sunMove';
    shadow.updateMatrices(key);
    const unchanged = previous.equals(shadow.matrix) && dir.equals(u.uKeyDir.value);
    const compatible = !forced && projection.equals(sc.projectionMatrix) &&
      compatibleShadowProjection(shadow.matrix, valid ? cached : previous, sc, size);
    stats.reason = first ? 'first' : swap ? 'swap' : flip ? 'keyFlip' : reason !== 'cadence' ? reason :
      !compatible ? (dir.equals(u.uKeyDir.value) ? 'camMove' : 'sunMove') : 'cadence';
    function count(result: 'full' | 'builds' | 'hits' | 'exact') {
      stats.requests++;
      stats.reasons[stats.reason]++;
      stats[result]++;
    }
    stats.dynamicOnly = false;
    wood.length = moving.length = rigid.length = dynamic.length = 0;
    let exactSafe = true;
    root.traverseVisible(o => {
      if (!o.castShadow || !o.layers.test(camera.layers)) return;
      if (!(o instanceof THREE.Mesh)) {
        if (o instanceof THREE.Line || o instanceof THREE.Points) exactSafe = false;
        return;
      }
      if (o.userData.shadowOnly && rigidTwin.test(o.name)) {
        wood.push(o);
        stampCaster(rigid, o);
      } else {
        moving.push(o);
        stampCaster(dynamic, o);
        if (o.name === 'chimps-shadow' && o.customDepthMaterial) {
          const props = renderer.properties.get(o.customDepthMaterial) as { uniforms?: { uBones?: { value: THREE.Texture } } };
          const bones = props.uniforms?.uBones?.value;
          if (!bones) exactSafe = false;
          dynamic.push(bones, bones?.version);
        } else if (o instanceof THREE.SkinnedMesh || o.morphTargetInfluences || Array.isArray(o.material)) exactSafe = false;
      }
    });
    dynamic.push(u.uTime.value, u.uWind.value, u.uWindDir.value.x, u.uWindDir.value.y,
      u.uNoise.value, u.uNoise.value.version, u.uFeedCount.value);
    for (let i = 0; i < u.uFeedCount.value; i++) dynamic.push(...u.uFeed.value[i].toArray());
    stats.rigidDirty = !same(rigid, oldRigid);
    stats.casterDirty = stats.rigidDirty || !exactSafe || !same(dynamic, oldDynamic);
    [oldRigid, rigid] = [rigid, oldRigid];
    [oldDynamic, dynamic] = [dynamic, oldDynamic];
    previous.copy(shadow.matrix);
    projection.copy(sc.projectionMatrix);
    origin.copy(u.uOrigin.value);
    dir.copy(u.uKeyDir.value);
    size = shadow.mapSize.x;
    source = rig.keySource;
    function recover() {
      release();
      working = null;
      misses = 0;
      cooldown = 24;
      stats.failures++;
      stats.dynamicOnly = false;
      pass.needsUpdate = shadow.needsUpdate = true;
      // No GL work is possible while lost. reconnect forces a fresh first submission.
      if (gl.isContextLost()) return;
      full();
      working = null; // Do not allow an exact skip immediately after recovery.
    }
    if (control.enabled && gl.isContextLost()) return recover();
    if (control.enabled && !forced && unchanged && !stats.casterDirty) {
      shadow.matrix.copy(lastFinal);
      pass.needsUpdate = shadow.needsUpdate = false;
      count('exact');
      return;
    }

    function full() {
      valid = false;
      draw();
      working = shadow.map;
      recordProjection();
      count('full');
    }
    const depth = map?.depthTexture;
    if (!control.enabled || !(camera instanceof THREE.PerspectiveCamera) || !wood.length || !exactSafe ||
        !map || !depth || depth.type !== THREE.UnsignedIntType || depth.compareFunction !== THREE.LessEqualCompare ||
        map.samples || typeof gl.blitFramebuffer !== 'function') {
      release();
      return full();
    }
    // Rebuild only after a compatible pair. Back off under sustained motion or repacking.
    if (cooldown > 0) { cooldown--; stats.bypasses++; return full(); }
    if (!compatible || stats.rigidDirty) {
      stats.misses++;
      if (++misses >= 4) { cooldown = 24; misses = 0; release(); }
      return full();
    }
    const building = !valid;
    if (building) {
      stats.misses++;
      if (layer?.width !== size) {
        release();
        layer = new THREE.WebGLRenderTarget(size, size, { format: THREE.RedFormat,
          depthTexture: new THREE.DepthTexture(size, size, THREE.UnsignedIntType) });
        layer.depthTexture!.compareFunction = THREE.LessEqualCompare;
      }
      // Three owns allocation, culling and draw order in both passes.
      shadow.map = layer;
      for (const o of moving) o.castShadow = false;
      try { draw(); } finally {
        shadow.map = map;
        for (const o of moving) o.castShadow = true;
      }
      if (gl.isContextLost()) return recover();
      cached.copy(shadow.matrix);
      light.copy(key.matrixWorld); target.copy(key.target.matrixWorld); up.copy(sc.up);
    }
    // Pin both passes to the cached basis. Let Three finish unwinding the dynamic
    // pass even on a rejected copy, then redraw before any receiver can sample it.
    const clear = renderer.clear;
    const liveLight = key.matrixWorld, liveTarget = key.target.matrixWorld, liveUp = sc.up;
    let restored = false;
    renderer.clear = function(...args) {
      if (renderer.getRenderTarget() !== map) return clear.apply(renderer, args);
      try {
        restored = !!layer && restoreDepth(layer, map);
      } catch {
        restored = false;
      }
    };
    key.matrixWorld = light; key.target.matrixWorld = target; sc.up = up;
    for (const o of wood) o.castShadow = false;
    pass.needsUpdate = shadow.needsUpdate = true;
    try { draw(); } finally {
      for (const o of wood) o.castShadow = true;
      key.matrixWorld = liveLight; key.target.matrixWorld = liveTarget; sc.up = liveUp;
      shadow.map = map;
      renderer.clear = clear;
    }
    if (!restored || gl.isContextLost()) return recover();
    valid = true;
    stats.dynamicOnly = !building;
    if (!building) misses = 0;
    count(building ? 'builds' : 'hits');
    recordProjection();
  }
  renderer.domElement?.addEventListener('webglcontextrestored', reconnect);
  pass.render = wrapped;
  return control;
}

export type BounceTint = (sky: THREE.Color, canopy: THREE.Vector4, daylight: number, dt: number) => void;

export interface SkyRig {
  readonly diagnostics: ReturnType<typeof diagnostics>;
  trackShadows(renderer: THREE.WebGLRenderer, scene: THREE.Scene): ReturnType<typeof trackShadows>;
  setOverviewWeight(weight: number): void;
  readonly terrain: Pick<SharedUniforms, 'uHeight' | 'uHeightHalf' | 'uOrigin'>;
  readonly canopyBounce: THREE.Vector4;
  readonly overcastIbl: THREE.Color;
  readonly sunColor: THREE.Color;
  sunIntensity: number;
  wetDay: number;
  shadowVis: number;
  shadowTarget: number;
  shadowFrozenOK: boolean;
  keySource: 'sun' | 'moon';
  sky: Sky; key: THREE.DirectionalLight; envTexture: THREE.Texture | null; hemi: THREE.HemisphereLight; flash: THREE.DirectionalLight;
  fog: THREE.Fog; exposure: number; fogColor: THREE.Color; keyIntensity: number; twilight: number;
  update(frame: EnvFrame, renderer: THREE.WebGLRenderer | null, scene: THREE.Scene, perspective: boolean, tint?: BounceTint): void;
  followShadow(target: THREE.Vector3, extent: number): void;
  followShadowFitted(camera: THREE.Camera, target: THREE.Vector3, maxSlice: number, groundYAt?: (x: number, z: number) => number): void;
  /** Extrusion cap (m) for followShadowFitted. Diagnostic knob for low-sun caster-reach checks. */
  shadowReachCap: number;
  setShadowSize(size: number): void;
  /** Spike (plan G3): a lean shadow target (R8 colour, 16-bit depth) instead of three's RGBA8 + 32-bit; null = three's. */
  setLeanShadow(on: boolean): void;
  /** Regenerate the IBL on the next update (after a warm-up frame rendered it at a placeholder time). */
  refreshEnv(): void;
}

/** @deprecated Explicit sizes are now honoured without promotion. */
export const FITTED_SHADOW_SIZE = 2560;
export const FLASH_COLOR = 0xc8d4ff;
const CANOPY_HEIGHT = 32;

// Leave room for centre snapping and the PCF footprint. Keep the current
// half-metre bin through small rotations near a rounding boundary.
function stableSpan(span: number, previous: number) {
  const spare = previous - span;
  return spare >= 0.25 && spare <= 1 ? previous : Math.ceil((span + 0.4) * 2) / 2;
}

function createShadowFit(key: THREE.DirectionalLight, direction: THREE.Vector3, reachStats: ReturnType<typeof diagnostics>['reach']) {
  const corners = Array.from({ length: 8 }, () => new THREE.Vector3());
  const right = new THREE.Vector3(), upL = new THREE.Vector3(), dir = new THREE.Vector3();
  const point = new THREE.Vector3(), projected = new THREE.Vector3(), bounds = new THREE.Box3();
  let width = 0, height = 0;
  function include(p: THREE.Vector3) {
    bounds.expandByPoint(projected.set(p.dot(right), p.dot(upL), p.dot(dir)));
  }
  function intersect(a: THREE.Vector3, b: THREE.Vector3, y: number) {
    if ((a.y < y) !== (b.y < y)) include(point.lerpVectors(a, b, (y - a.y) / (b.y - a.y)));
  }

  return function fit(camera: THREE.Camera, target: THREE.Vector3, maxSlice: number, size: number,
    groundYAt?: (x: number, z: number) => number, cap = SHADOW_REACH_CAP) {
    if (!(camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera)) return;
    const n = camera.near, f = Math.min(camera.far, maxSlice);
    if (!(f > n)) return;
    camera.updateWorldMatrix(true, false);
    dir.copy(direction).normalize();
    right.crossVectors(worldUp, dir);
    if (right.lengthSq() < 1e-12) right.set(1, 0, 0);
    right.normalize();
    upL.crossVectors(dir, right).normalize();
    // Unproject both rings, preserving lens shifts, zoom and asymmetric views.
    for (let base = 0; base <= 4; base += 4) {
      const z = point.set(0, 0, base ? -f : -n).applyMatrix4(camera.projectionMatrix).z;
      for (let i = 0; i < 4; i++) corners[base + i].set(i & 1 ? 1 : -1, i & 2 ? 1 : -1, z).unproject(camera);
    }
    const focusDepth = -point.copy(target).applyMatrix4(camera.matrixWorldInverse).z;
    point.applyMatrix4(camera.projectionMatrix);
    const inSlice = focusDepth >= n && focusDepth <= f && Math.max(Math.abs(point.x), Math.abs(point.y)) <= 1;
    // Sample the footprint and allow for ridges and channels between samples.
    let low = Infinity, high = -Infinity;
    if (groundYAt) {
      const focusY = inSlice ? groundYAt(target.x, target.z) : NaN;
      if (Number.isFinite(focusY)) low = high = focusY;
      bounds.setFromPoints(corners);
      for (let row = 0; row <= 4; row++) {
        const z = THREE.MathUtils.lerp(bounds.min.z, bounds.max.z, row / 4);
        for (let col = 0; col <= 4; col++) {
          const x = THREE.MathUtils.lerp(bounds.min.x, bounds.max.x, col / 4);
          const y = groundYAt(x, z);
          if (Number.isFinite(y)) { low = Math.min(low, y); high = Math.max(high, y); }
        }
      }
    }
    const floor = Number.isFinite(low) ? low - 2 : Math.min(-2, target.y - 4);
    const ceiling = (Number.isFinite(high) ? high + 2 : Math.max(9, target.y)) + CANOPY_HEIGHT;
    // The clipped polyhedron's vertices are surviving corners plus crossings
    // of the twelve original edges with either horizontal plane.
    bounds.makeEmpty();
    for (let i = 0; i < 8; i++) {
      const a = corners[i];
      if (a.y >= floor && a.y <= ceiling) include(a);
      for (let bit = 1; bit <= 4; bit *= 2) {
        if (i & bit) continue;
        const b = corners[i | bit];
        intersect(a, b, floor);
        intersect(a, b, ceiling);
      }
    }
    // Retain the focal animal at a slice edge, including a high perch.
    if (bounds.isEmpty() || inSlice) {
      include(target);
      bounds.expandByPoint(point.copy(projected).addScalar(-1.5));
      bounds.expandByPoint(point.copy(projected).addScalar(1.5));
    }
    const { min, max } = bounds;
    width = stableSpan(max.x - min.x, width);
    height = stableSpan(max.y - min.y, height);
    const shadow = key.shadow, sc = shadow.camera;
    shadow.mapSize.set(size, size);
    const dx = width / size, dy = height / size;
    const x = Math.round((max.x + min.x) / (2 * dx)) * dx;
    const y = Math.round((max.y + min.y) / (2 * dy)) * dy;
    // Extrude only toward the source. At grazing angles the caster can be
    // across the entire local terrain window. The back plane hugs receivers.
    const wanted = (ceiling - floor) / Math.max(0.01, dir.y);
    const reach = Math.min(cap > 0 ? cap : SHADOW_REACH_CAP, wanted);
    reachStats.wanted = wanted;
    reachStats.used = reach;
    reachStats.clamped = reach < wanted;
    reachStats.casterHeight = reach * Math.max(0.01, dir.y);
    const front = Math.ceil(max.z + reach) + 2, back = Math.floor(min.z) - 1;
    key.target.position.copy(right).multiplyScalar(x).addScaledVector(upL, y).addScaledVector(dir, back);
    key.position.copy(key.target.position).addScaledVector(dir, front - back);
    key.target.updateMatrixWorld();
    sc.up.copy(upL);
    sc.left = -width / 2; sc.right = width / 2; sc.bottom = -height / 2; sc.top = height / 2;
    sc.near = 1; sc.far = front - back;
    sc.updateProjectionMatrix();
    const pitch = Math.max(dx, dy), grazing = 1 - Math.abs(dir.y);
    shadow.normalBias = pitch * (1.25 + 1.1 * grazing);
    shadow.bias = -pitch * (0.4 + 0.6 * grazing) / (sc.far - sc.near);
  };
}

export function createSky(uniforms: SharedUniforms, owner: Owner): SkyRig {
  const shadowVis = (uniforms as { uShadowVis?: { value: number } }).uShadowVis;
  if (shadowVis) shadowVis.value = 1;
  const slot = (uniforms as { uCanopyBounce?: { value: THREE.Vector4 } }).uCanopyBounce;
  const canopyBounce = slot?.value ?? new THREE.Vector4(0, 0, 0, 0);
  const bounceY = 0.2126 * 0.76 + 0.7152 * 1.12 + 0.0722 * 0.54;
  const baseBounce = new THREE.Vector4(0.76 / bounceY, 1.12 / bounceY, 0.54 / bounceY, 0);
  canopyBounce.copy(baseBounce);
  const sky = new Sky();
  sky.scale.setScalar(9000);
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  sky.name = 'sky';
  const material = sky.material as THREE.ShaderMaterial;
  owner.own(material); owner.own(sky.geometry);
  const skyU = material.uniforms;
  Object.assign(skyU, {
    uNight: { value: 0 }, uOvercast: { value: 0 }, uOvercastColor: { value: new THREE.Color() },
    uFlash: { value: 0 }, uMoonDir: { value: new THREE.Vector3(0, -1, 0) }, uSunDirW: { value: new THREE.Vector3(0, 1, 0) },
    uMoonLight: { value: 0 }, uNightTint: { value: new THREE.Color(0x0b1426) }, uSkyGain: { value: 0.5 },
    uSkyCeil: { value: SKY_CEILING }, uDiscCeil: { value: SUN_DISC_CEILING },
    // Stage W2: the horizon colour (= the fog colour), the height of the band painted with it (sine of elevation), the
    // dome's luminance floor (a colour whose luminance is the floor) and uDome, which switches the band, the floor and
    // the massif off for the image-based light and for the orthographic strategy view.
    uHorizon: { value: new THREE.Color() }, uHorizonBand: { value: HORIZON_BAND_CLEAR }, uSkyFloor: { value: new THREE.Color(0, 0, 0) }, uDome: { value: 1 },
    uMountain: { value: 1 }, uOverview: { value: 0 },
    // Shared with the map (overview.ts): one lit matte colour per frame.
    uOverviewMatte: uniforms.uOverviewMatte,
  });
  for (const name in skyU) {
    const value = skyU[name].value;
    if (typeof value === 'number') skyU[name] = new ScalarUniform(value);
  }
  material.fragmentShader = material.fragmentShader
    .replace('void main() {', /* glsl */`
      uniform float uNight; uniform float uOvercast; uniform vec3 uOvercastColor; uniform float uFlash;
      uniform vec3 uMoonDir; uniform vec3 uSunDirW; uniform float uMoonLight; uniform vec3 uNightTint; uniform float uSkyGain;
      uniform float uSkyCeil; uniform float uDiscCeil;
      uniform vec3 uHorizon; uniform float uHorizonBand; uniform vec3 uSkyFloor; uniform float uDome; uniform float uMountain; uniform float uOverview;
      uniform vec3 uOverviewMatte;
      // Tangent of the ridge line's elevation on this bearing (negative outside the massif).
      float ridgeTan( vec3 d ) {
        float az = degrees( atan( d.x, - d.z ) );
        float u = ( az + ( az < 0.0 ? 360.0 : 0.0 ) - 215.0 ) / 95.0;
        if ( u <= 0.0 || u >= 1.0 ) return -1.0;
        return pow( sin( u * 3.14159265 ), 0.7 ) * ( 260.0 + noise( vec2( u * 9.0, 1.7 ) ) * 110.0 + abs( noise( vec2( u * 31.0, 4.1 ) ) ) * 70.0 ) / 5200.0;
      }
      float starHash( vec3 p ) { p = fract( p * 0.3183099 + 0.1 ); p *= 17.0; return fract( p.x * p.y * p.z * ( p.x + p.y + p.z ) ); }
      // Per channel: unchanged below 80% of the ceiling m, then an exponential shoulder that never passes m.
      vec3 skyShoulder( vec3 c, float m ) { float a = m * 0.8, w = m - a; return min( c, vec3( a ) ) + w * ( 1.0 - exp( - max( c - a, 0.0 ) / w ) ); }
      void main() {`)
    .replace('gl_FragColor = vec4( texColor, 1.0 );', /* glsl */`
      // Preetham radiance is several times brighter than the scene's light units; scale it to sit behind the forest.
      vec3 col = texColor * uSkyGain;
      // The massif's cover of this pixel (one pixel of soft edge); it hides the moon and takes the sun's disc out below.
      float dirTan = direction.y / max( length( direction.xz ), 1e-4 ), dirFw = max( fwidth( dirTan ), 1e-6 );
      float ridge = dirTan < 0.1 ? ridgeTan( direction ) : -1.0;   // the ridge never passes 5 degrees: skip the rest of the sky
      float massif = ridge < 0.0 ? 0.0 : uMountain * uDome * smoothstep( - dirFw, dirFw, ridge - dirTan );
      // Night: deep blue gradient, stars, a faint Milky Way band and the moon with its lit limb toward the sun.
      float up = max( direction.y, 0.0 );
      col += uNightTint * uNight * ( 0.35 + 0.65 * ( 1.0 - up ) ) * ( 0.25 + uMoonLight * 1.2 );
      float starVis = uNight * ( 1.0 - clamp( cloudCoverage * 1.3, 0.0, 1.0 ) ) * smoothstep( 0.02, 0.25, direction.y );
      if ( starVis > 0.001 ) {
        vec3 sp = direction * 260.0;
        vec3 cell = floor( sp );
        float h = starHash( cell );
        vec3 fc = fract( sp ) - 0.5 - ( vec3( starHash( cell + 1.3 ), starHash( cell + 2.7 ), starHash( cell + 5.1 ) ) - 0.5 ) * 0.6;
        float star = step( 0.985, h ) * ( 1.0 - smoothstep( 0.0, 0.22, length( fc ) ) ) * ( 0.4 + 0.6 * fract( h * 91.0 ) );
        star *= 0.75 + 0.25 * sin( time * 0.004 + h * 400.0 );
        float bandD = dot( direction, normalize( vec3( 0.35, 0.25, 0.9 ) ) );
        float band = exp( - bandD * bandD * 18.0 );
        float dust = noise( direction.xz / max( direction.y, 0.1 ) * 3.0 ) * 0.5 + 0.5;
        col += vec3( 0.85, 0.9, 1.0 ) * star * 0.09 * starVis + vec3( 0.5, 0.55, 0.7 ) * band * dust * 0.006 * starVis;
      }
      float moonCos = dot( direction, uMoonDir );
      if ( uMoonDir.y > -0.05 ) {
        float moonR = 0.022;
        float disc = smoothstep( cos( moonR ), cos( moonR * 0.92 ), moonCos );
        if ( disc > 0.0 ) {
          vec3 t1 = normalize( cross( uMoonDir, vec3( 0.0, 1.0, 0.0 ) ) );
          vec3 t2 = cross( t1, uMoonDir );
          vec2 q = vec2( dot( direction, t1 ), dot( direction, t2 ) ) / moonR;
          vec3 sphereN = normalize( t1 * q.x + t2 * q.y - uMoonDir * sqrt( max( 0.0, 1.0 - dot( q, q ) ) ) );
          float lit = smoothstep( -0.05, 0.12, dot( sphereN, uSunDirW ) );
          float mare = noise( q * 3.0 + 7.0 ) * 0.12;
          col = mix( col, vec3( 0.9, 0.92, 1.0 ) * ( 0.02 + lit * ( 0.55 - mare ) ) * ( 1.0 - cloudCoverage * 0.8 ), disc * ( 1.0 - massif ) );
        }
        col += vec3( 0.55, 0.62, 0.8 ) * pow( max( moonCos, 0.0 ), 900.0 ) * 0.05 * uMoonLight * uNight;
      }
      // Overcast and rain flatten the sky into luminous grey with a brighter horizon.
      vec3 overcast = uOvercastColor * ( 0.6 + 0.4 * ( 1.0 - smoothstep( -0.05, 0.35, direction.y ) ) );
      col = mix( col, overcast, uOvercast );
      // Luminance floor (stage W2): a smooth maximum (4-norm) of the dome and the floor, a little brighter toward the
      // horizon; the floor's hue fills in where the dome is dark. Zero at night and in the image-based light.
      vec3 skyFloor = uSkyFloor * uDome * ( 1.1 - 0.4 * up );
      float floorL = dot( skyFloor, vec3( 0.2126, 0.7152, 0.0722 ) ), skyL = dot( col, vec3( 0.2126, 0.7152, 0.0722 ) );
      float s2 = skyL * skyL, f2 = floorL * floorL;
      col += skyFloor * ( ( sqrt( sqrt( s2 * s2 + f2 * f2 ) ) - skyL ) / max( floorL, 1e-5 ) );
      // The massif: the sky behind it (capped, so without the sun's disc), darker and cooler.
      col = mix( col, min( col, vec3( uSkyCeil ) ) * vec3( ${MOUNTAIN_TINT.join(', ')} ), massif );
      col += vec3( 0.55, 0.6, 0.8 ) * uFlash * ( 0.3 + 0.7 * smoothstep( -0.05, 0.4, direction.y ) );
      // One horizon colour (stage W2): the lowest band of the dome is the fog colour, so haze and sky meet without a seam.
      col = mix( col, uHorizon, uDome * ( 1.0 - smoothstep( 0.0, uHorizonBand, direction.y ) ) );
      // Bloom guard, so that nothing the dome adds can pass it: the sky stays under the bloom threshold, the disc at a fixed value.
      col = skyShoulder( col, mix( uSkyCeil, uDiscCeil, sundisc ) );
      // The survey surround, after the guard so it lands on exactly the lit colour the map's border ends on (the matte is
      // far below the bloom threshold). uOverview is this draw's private weight: 0 for the image-based light.
      if ( uOverview > 0.0 ) col = mix( col, uOverviewMatte, uOverview );
      gl_FragColor = vec4( col, 1.0 );`);

  const key = new THREE.DirectionalLight(0xffffff, 3);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.camera.near = 1;
  key.shadow.camera.far = 420;
  key.shadow.bias = -0.00025;
  key.shadow.normalBias = 0.06;
  key.shadow.radius = 2;
  key.name = 'key-light';
  const hemi = new THREE.HemisphereLight(0xa8c6e2, 0x3a4424, 1.1);
  const flash = new THREE.DirectionalLight(FLASH_COLOR, 0);
  flash.position.set(40, 200, -60);
  const fog = new THREE.Fog(0x9fb5bb, 0.003, 0);
  const fogColor = new THREE.Color();

  // PMREM environment from a private copy of the sky, refreshed when the light meaningfully changes.
  const envScene = new THREE.Scene();
  const envSky = new THREE.Mesh(sky.geometry, material);
  envSky.scale.setScalar(400);
  envScene.add(envSky);
  let pmrem: THREE.PMREMGenerator | null = null;
  let envTarget: THREE.WebGLRenderTarget | null = null;
  const lastEnv = new THREE.Vector4(0, -9, 0, 0);
  let lastEnvTime = -99;

  const sunColor = new THREE.Color(); const skyColor = new THREE.Color(); const groundColor = new THREE.Color();
  const keyColor = new THREE.Color();
  const overcastDome = new THREE.Color(); const overcastIbl = new THREE.Color();
  const flashPulses = [[0, 0.1, 1], [0.2, 0.08, 0.7], [0.38, 0.22, 1.1], [0.72, 0.14, 0.5]];
  let flashStart = -99;
  let lastLightning = NaN;
  let fallbackNextFlash = 4;
  let prevElapsed = NaN;
  let advancingFrames = 0;

  let requestedSize = key.shadow.mapSize.x;
  let manualEnv = false;
  let tracking: ReturnType<typeof trackShadows> | undefined;
  const stats = diagnostics();
  const fit = createShadowFit(key, uniforms.uKeyDir.value, stats.reach);
  const rig: SkyRig = {
    overcastIbl,
    diagnostics: stats,
    shadowReachCap: SHADOW_REACH_CAP,
    trackShadows(renderer, scene) {
      return tracking ??= owner.own(trackShadows(renderer, scene, rig, uniforms));
    },
    setOverviewWeight(weight) {
      // field.ts already eases the weight; easing again here would leave the sky behind the map (0.25 → 0.156).
      uniforms.uOverviewWeight.value = Number.isFinite(weight) ? THREE.MathUtils.clamp(weight, 0, 1) : 0;
    },
    terrain: uniforms, canopyBounce, sunColor, sunIntensity: 0, wetDay: 0,
    shadowVis: 1, shadowTarget: 1, shadowFrozenOK: false, keySource: 'sun',
    sky, key, hemi, flash, fog, exposure: 1, fogColor, keyIntensity: 3, envTexture: null, twilight: 0,
    update(frame, renderer, scene, perspective, tint) {
      const env = frame.env;
      const altDeg = THREE.MathUtils.radToDeg(env.sunAltitude);
      const cloud = env.cloud, rain = env.rain;
      const daylight = env.daylight * (1 - env.night);
      const dayGate = perspective ? daylight : 0;
      const wetDay = dayGate * THREE.MathUtils.smoothstep(rain, 0.25, 0.8) * THREE.MathUtils.smoothstep(cloud, 0.65, 0.95);
      rig.wetDay = wetDay;
      canopyBounce.copy(baseBounce);
      canopyBounce.w = dayGate * (0.045 + 0.035 * wetDay);
      // Sky model parameters: humid tropical haze even when clear.
      skyU.turbidity.value = 3.2 + cloud * 6 + rain * 4;
      skyU.rayleigh.value = THREE.MathUtils.lerp(1.6, 0.6, cloud);
      skyU.mieCoefficient.value = 0.006 + env.humidity * 0.004 + rain * 0.01;
      skyU.mieDirectionalG.value = 0.82;
      (skyU.sunPosition.value as THREE.Vector3).copy(env.sunDir).multiplyScalar(450000);
      skyU.cloudCoverage.value = THREE.MathUtils.clamp(cloud * 0.95, 0, 1);
      skyU.cloudDensity.value = 0.35 + rain * 0.6;
      skyU.cloudElevation.value = 0.55;
      skyU.cloudSpeed.value = 0.00002 * (0.4 + env.wind * 2);
      skyU.time.value = frame.elapsed * 1000;
      skyU.uNight.value = env.night;
      skyU.uMoonLight.value = env.moonLight;
      (skyU.uMoonDir.value as THREE.Vector3).copy(env.moonDir);
      (skyU.uSunDirW.value as THREE.Vector3).copy(env.sunDir);
      const overcast = THREE.MathUtils.smoothstep(cloud, 0.55, 0.95) * 0.85 + rain * 0.15;
      skyU.uOvercast.value = Math.min(0.95, overcast);
      skyU.uMountain.value = (1 - THREE.MathUtils.smoothstep(cloud, 0.5, 0.8)) * (1 - Math.min(1, rain * 4));
      const dayLevel = THREE.MathUtils.smoothstep(altDeg, -8, 20);
      // The overcast dome is a share of the horizon colour (stage W2). The image-based light keeps the grey it had.
      horizonColor(env, dayLevel, overcast, rain, fogColor);
      overcastDome.copy(fogColor).multiplyScalar(OVERCAST_DOME);
      overcastIbl.setRGB(0.05, 0.058, 0.062).multiplyScalar(0.06 + dayLevel * 0.94).lerp(tmpA.setRGB(0.012, 0.014, 0.02), rain * 0.5 * dayLevel);
      // The strategy camera is orthographic: it has no horizon and shows the dome only as the backdrop round the whole
      // map, so the horizon band, the floor and the massif are for perspective views.
      // The bloom guard stays on there: by day that backdrop is over the bloom threshold, and without the guard it
      // veils the whole map (mean brightness 212 of 255 at 12:36 before stage W2, 171 after; tests/render-sky.test.ts).
      const dome = perspective ? 1 : 0;
      const overview = uniforms.uOverviewWeight.value;
      skyU.uDome.value = dome;
      skyU.uOverview.value = perspective ? 0 : overview;
      // Sky.js puts the box at far depth. A rotated 8 km ortho viewport can be wider
      // than the original 9 km box, leaving black corners outside the survey footprint.
      if (overview > 0 && !perspective && frame.camera instanceof THREE.OrthographicCamera) {
        const { left, right, top, bottom, zoom } = frame.camera;
        sky.scale.setScalar(Math.max(9000, Math.ceil(Math.hypot(right - left, top - bottom) / zoom)));
      } else if (sky.scale.x !== 9000) sky.scale.setScalar(9000);
      skyU.uOvercastColor.value = dome ? overcastDome : overcastIbl;

      // Require consecutive real-time steps before triggering a flash so warm-up at elapsed=0
      // jumping to a frozen harness timestamp (e.g. &t=5) never locks lightning at peak.
      const elapsedStep = frame.elapsed - prevElapsed;
      if (elapsedStep > 0 && elapsedStep <= 1.0) advancingFrames++;
      else advancingFrames = 0;
      // Lightning: new strike time from the sim, or a fallback cadence in storms if the sim has no strikes.
      if (Number.isNaN(lastLightning)) lastLightning = env.lightningAt;   // don't flash for a strike older than the view
      else if (env.lightningAt !== lastLightning) {
        if (env.lightningAt >= 0 && advancingFrames >= 2) flashStart = frame.elapsed;
        lastLightning = env.lightningAt;
      } else if (env.lightningAt < 0 && env.weather === 'storm' && advancingFrames >= 2 && frame.elapsed > fallbackNextFlash) {
        flashStart = frame.elapsed;
        fallbackNextFlash = frame.elapsed + 6 + Math.random() * 14;
      }
      let flashLevel = 0;
      const since = frame.elapsed - flashStart;
      if (frame.weatherLayer && since < 1.2) {
        for (let i = 0; i < flashPulses.length; i++) {
          const pulse = flashPulses[i], t = since - pulse[0];
          if (t >= 0 && t < pulse[1]) flashLevel = Math.max(flashLevel, pulse[2] * (1 - t / pulse[1]));
        }
      }
      env.flash = flashLevel;
      skyU.uFlash.value = flashLevel;
      // The strike lights the whole scene from above: strong enough to read from the strategy camera.
      flash.intensity = flashLevel * (perspective ? 14 : 22);
      if (flashLevel > 0 && since < 0.02) flash.position.set((Math.random() - 0.5) * 200, 220, (Math.random() - 0.5) * 200);

      // Key light: the sun by day, the moon by night; both dim together at twilight so the swap never pops.
      ramp(env, SUN_COLOR, sunColor);
      const clearness = 1 - 0.85 * Math.pow(THREE.MathUtils.clamp(cloud, 0, 1), 1.6);
      // Golden hour: keep most of the sun's strength down to ~2° so the warm low light lasts through 18:30–18:50.
      const sunI = 3.4 * (THREE.MathUtils.smoothstep(altDeg, -3.5, 3) * 0.72 + THREE.MathUtils.smoothstep(altDeg, 3, 22) * 0.28) * clearness * (1 - rain * 0.35);
      rig.sunIntensity = sunI;
      const moonI = (perspective ? 0.95 : 0.7) * env.moonLight * (1 - cloud * 0.8) * env.night;
      const previousSource = rig.keySource;
      rig.keySource = sunI >= moonI ? 'sun' : 'moon';
      if (rig.keySource === 'sun') { keyColor.copy(sunColor); key.intensity = sunI; uniforms.uKeyDir.value.copy(env.sunDir); }
      else { keyColor.setRGB(0.55, 0.66, 1.0); key.intensity = moonI; uniforms.uKeyDir.value.copy(env.moonDir); }
      rig.keyIntensity = key.intensity;
      // Day-only looks (water.ts dayMix) key off the sun's height whichever light is the key: a high moon is not day.
      uniforms.uSunY.value = env.sunDir.y;
      key.color.copy(keyColor);
      uniforms.uKeyColor.value.copy(keyColor).multiplyScalar(key.intensity / 3.4);
      // castShadow stays on: toggling it changes every material's program (a 150 ms hitch at nightfall).
      // The scene skips shadow-map updates instead when the key light is negligible.

      ramp(env, HEMI_SKY, skyColor);
      ramp(env, HEMI_GROUND, groundColor);
      const grey = tmpA.setRGB(0.62, 0.66, 0.68).multiplyScalar(0.25 + dayLevel * 0.75);
      skyColor.lerp(grey, overcast * 0.8);
      hemi.color.copy(skyColor);
      hemi.groundColor.copy(groundColor);
      // Sky light fades later than the sun: the blue hour between −10° and 0° stays visibly lit.
      const skyLum = THREE.MathUtils.smoothstep(altDeg, -12, 4);
      const twilight = THREE.MathUtils.smoothstep(altDeg, -11, -2) * (1 - THREE.MathUtils.smoothstep(altDeg, -2, 7));
      const golden = THREE.MathUtils.smoothstep(altDeg, -3, 1) * (1 - THREE.MathUtils.smoothstep(altDeg, 4, 16)) * (1 - cloud * 0.6);
      hemi.color.lerp(tmpA.setHex(0xd9a07a), golden * 0.35);
      const dt = Number.isFinite(frame.dt) ? Math.max(0, frame.dt) : 1 / 60;
      tint?.(hemi.color, canopyBounce, daylight, dt);
      const skyLight = THREE.MathUtils.lerp((0.45 + env.moonLight * 0.35) * (perspective ? 1.6 : 1), 0.75, skyLum) * (1 + overcast * 0.6) * (1 + twilight * 0.9) * (1 + 0.08 * wetDay);
      hemi.intensity = skyLight + flashLevel * 2.5;
      // Use the actual key and fill in both projections. A source change always releases a frozen map.
      const beam = THREE.MathUtils.smoothstep(clearness, 0.20, 0.40);
      const fillLuma = hemi.intensity * luma(hemi.color);
      const contrast = key.intensity / Math.max(1e-5, key.intensity + fillLuma);
      rig.shadowTarget = beam * THREE.MathUtils.smoothstep(contrast, 0.05, 0.12);
      // Ease only the faint lunar tail into the freeze band. Preserve the
      // established contrast curve above 6% and all direct/fill luminance.
      if (rig.keySource === 'moon' && contrast < 0.06) rig.shadowTarget *= THREE.MathUtils.smoothstep(contrast, 0.055, 0.06);
      rig.shadowVis += (rig.shadowTarget - rig.shadowVis) * (1 - Math.exp(-dt / 0.6));
      key.shadow.intensity = rig.shadowVis;
      if (shadowVis) shadowVis.value = rig.shadowVis;
      if (rig.keySource !== previousSource || rig.shadowTarget > 0.06 || rig.shadowVis >= 0.04) rig.shadowFrozenOK = false;
      else if (rig.shadowVis < 0.04 && rig.shadowTarget <= 0.04) rig.shadowFrozenOK = true;

      // Dome floor: the radiance of a white card under this sky light plus a share of the sun, in the sky light's hue.
      const floorL = (1 - env.night) * (luma(hemi.color) * skyLight + SKY_FLOOR_SUN * luma(sunColor) * sunI) / Math.PI;
      (skyU.uSkyFloor.value as THREE.Color).copy(hemi.color).multiplyScalar(floorL / Math.max(1e-4, luma(hemi.color)));
      // Readability fill, added after canopy occlusion: a moonlit/blue-hour floor so close views never go black.
      // Night skyglow floor: present even under overcast at new moon (cloud scatters what little light
      // there is), so crowns, clearings and the stream stay legible. Moonlight adds on top when the sky is clear.
      const moonAdd = env.moonLight * (1 - cloud * 0.6);
      const nightFill = env.night * (perspective ? 0.11 + moonAdd * 0.04 : NIGHT_FLOOR_RTS + moonAdd * 0.03);
      const fillLevel = Math.max(nightFill, twilight * (perspective ? 0.24 : 0.16));
      // Blue-green, low saturation: reads as night without turning the forest into a blue filter.
      uniforms.uFill.value.setRGB(0.52, 0.66, 0.72).multiplyScalar(fillLevel);
      rig.twilight = twilight;
      // The overview matte lit as the map lights an upward face: Lambert key and sky light (three's BRDF_Lambert is
      // albedo / π) plus the readability fill. Shadows, cloud shade and the faint IBL are left out on purpose: the map's
      // border and the sky both end on this one colour, so its exact brightness never opens a seam.
      lightMatte(uniforms.uOverviewMatte.value, keyColor, key.intensity * Math.max(0, uniforms.uKeyDir.value.y), hemi.color, hemi.intensity, uniforms.uFill.value);

      // Fog and valley mist: thick at dawn in the humid wet season, lighter at midday, grey in rain.
      // The colour is the one horizon colour (set above); a lightning flash lifts fog and horizon together.
      fogColor.lerp(tmpA.setRGB(0.75, 0.8, 1.0), flashLevel * 0.4);
      fog.color.copy(fogColor);
      (skyU.uHorizon.value as THREE.Color).copy(fogColor);
      const hour = env.hour;
      const dawnMist = Math.max(0, 1 - Math.abs(hour - 6.9) / 2.2) * (0.5 + env.humidity * 0.5);
      skyU.uHorizonBand.value = THREE.MathUtils.lerp(HORIZON_BAND_CLEAR, HORIZON_BAND_HAZE, Math.min(1, Math.max(rain, dawnMist * 0.6)));
      const mist = THREE.MathUtils.clamp(dawnMist * 0.8 + env.night * 0.2 + rain * 0.3, 0, 0.95);
      const density = (perspective ? 0.0011 + rain * 0.006 : 0.0024 + rain * 0.0026) + dawnMist * (perspective ? 0.0012 : 0.002);
      // Perspective: no haze or ground mist within ~15 m so the followed animal is never erased at dawn.
      const start = perspective ? HAZE_START_PERSPECTIVE : frame.camera.position.distanceTo(frame.target) - 80;
      setAtmosphere(fog, density, start, mist);
      scene.background = null;

      // Exposure: day-for-night keeps moonlit scenes readable; storms lift slightly.
      // Under-canopy perspective views need more day-for-night lift than the open strategy view.
      const exposureTarget = THREE.MathUtils.lerp(perspective ? 3.0 : 2.1, perspective ? 1.45 : 1.25, dayLevel) * (1 + overcast * 0.12) * (1 + rig.twilight * 0.35);
      rig.exposure += (exposureTarget - rig.exposure) * (1 - Math.exp(-frame.dt * 1.5));
      if (renderer) renderer.toneMappingExposure = rig.exposure * (1 + flashLevel * 0.6);
      // The Preetham sky is very bright in these units; IBL stays mostly a specular source (wet leaves, water).
      scene.environmentIntensity = THREE.MathUtils.lerp(0.05, 0.13, dayLevel) * (1 + overcast * 0.5);

      // Refresh IBL when sun or cloud changes enough (a few ms each, at most every 1.5 s).
      const moved = Math.abs(env.sunDir.y - lastEnv.y) + Math.abs(env.sunDir.x - lastEnv.x) + Math.abs(cloud - lastEnv.z) * 2 + Math.abs(overcast - lastEnv.w);
      if (renderer && ((moved > 0.02 && frame.elapsed - lastEnvTime > 1.5) || !envTarget)) {
        pmrem ??= new THREE.PMREMGenerator(renderer);
        // The sun disc must stay out of the IBL: the key light already carries it. The bloom guard is lifted for
        // this render, so reflections (water, wet leaves) keep the sky's full range as before.
        // The horizon band, the floor and the new overcast dome are also left out of it (uDome 0): they correct what
        // the viewer sees of the sky, and the light on the forest, the water and wet leaves stays what it was.
        let next: THREE.WebGLRenderTarget;
        const disc = skyU.showSunDisc.value, ceiling = skyU.uSkyCeil.value;
        const visibleOverview = skyU.uOverview.value, visibleOvercast = skyU.uOvercastColor.value;
        try {
          skyU.showSunDisc.value = 0; skyU.uSkyCeil.value = 1e6; skyU.uDome.value = 0;
          skyU.uOvercastColor.value = overcastIbl; skyU.uOverview.value = 0;
          next = pmrem.fromScene(envScene, 0, 0.1, 1000);
        } finally {
          skyU.showSunDisc.value = disc; skyU.uSkyCeil.value = ceiling; skyU.uDome.value = dome;
          skyU.uOvercastColor.value = visibleOvercast; skyU.uOverview.value = visibleOverview;
        }
        stats.pmremReason = !envTarget ? 'first' : manualEnv ? 'manual' :
          Math.abs(cloud - lastEnv.z) * 2 + Math.abs(overcast - lastEnv.w) > moved / 2 ? 'weather' : 'sunMove';
        stats.pmremReasons[stats.pmremReason]++;
        stats.pmrem++;
        manualEnv = false;
        envTarget?.dispose();
        envTarget = next;
        scene.environment = envTarget.texture;
        rig.envTexture = envTarget.texture;
        lastEnv.set(env.sunDir.x, env.sunDir.y, cloud, overcast);
        lastEnvTime = frame.elapsed;
      }
      sky.position.copy(frame.camera.position);
      prevElapsed = frame.elapsed;
    },
    followShadowFitted(camera, target, maxSlice, groundYAt) {
      fit(camera, target, maxSlice, requestedSize, groundYAt, rig.shadowReachCap);
    },
    followShadow(target, extent) {
      const cam = key.shadow.camera;
      key.shadow.mapSize.set(requestedSize, requestedSize);
      cam.up.copy(worldUp);
      cam.near = 1; cam.far = 420;
      key.shadow.bias = -0.00025; key.shadow.normalBias = 0.06;
      cam.left = cam.bottom = -extent; cam.right = cam.top = extent;
      cam.updateProjectionMatrix();
      // Snap to shadow texels in light space so edges don't crawl as the camera pans.
      const texel = extent * 2 / key.shadow.mapSize.x;
      const dirL = uniforms.uKeyDir.value;
      const right = tmpVec.crossVectors(dirL, worldUp).normalize();
      if (right.lengthSq() < 1e-6) right.set(1, 0, 0);
      const upL = tmpVec2.crossVectors(right, dirL).normalize();
      const r = Math.round(target.dot(right) / texel) * texel - target.dot(right);
      const u = Math.round(target.dot(upL) / texel) * texel - target.dot(upL);
      key.target.position.copy(target).addScaledVector(right, r).addScaledVector(upL, u);
      key.position.copy(key.target.position).addScaledVector(dirL, 200);
      key.target.updateMatrixWorld();
    },
    refreshEnv() { manualEnv = true; lastEnvTime = -99; lastEnv.set(0, -9, 0, 0); },
    setShadowSize(size) {
      requestedSize = size;
      // three resizes the existing target when mapSize changes (no new program, no map rebinding).
      if (key.shadow.mapSize.x !== size) key.shadow.mapSize.set(size, size);
    },
    setLeanShadow(on) {
      const sz = key.shadow.mapSize.x;
      key.shadow.map?.depthTexture?.dispose();
      key.shadow.map?.dispose();
      if (!on) { key.shadow.map = null; return; }
      // three keeps a pre-set map (it only resizes it); PCF samples the depth texture with comparison.
      const target = new THREE.WebGLRenderTarget(sz, sz, { format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: true, generateMipmaps: false });
      const depth = new THREE.DepthTexture(sz, sz, THREE.UnsignedShortType);
      depth.format = THREE.DepthFormat;
      depth.compareFunction = THREE.LessEqualCompare;
      depth.minFilter = depth.magFilter = THREE.LinearFilter;
      depth.name = 'key-light.shadowMap';
      target.depthTexture = depth;
      key.shadow.map = target;
    },
  };
  owner.own({ dispose: () => { envTarget?.dispose(); pmrem?.dispose(); key.shadow.dispose(); } });
  return rig;
}

const tmpVec = new THREE.Vector3();
const tmpVec2 = new THREE.Vector3();
const worldUp = new THREE.Vector3(0, 1, 0);
