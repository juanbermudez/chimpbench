import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Interaction, InteractionKind, ViewMode, World } from '../../types';
import { axisSide, crossesLine, groupFrame, outsideDeadZone, pushOutOfTrunks, sightBlocked, tooSimilar, trunkBlocks } from './camera-rules';
import { POINT, boundRows, coverage, coverageScratch, createView, grazingEligible, scoreSubject, setBasis, type PoseSnapshot, type PosedProxy } from './camera-rules';
import { rtsDistanceFor, zoomForSpan } from './field';
import {
  CLOSE_FOLLOW_MIN, CLOSE_FOV, ORBIT_MAX, ORBIT_MIN, ORBIT_NOTCH, RTS_DISTANCE, RTS_NOTCH, RTS_ZOOM_MAX, RTS_ZOOM_MIN, ZOOM_TAU,
  WHEEL_BLEND_SECONDS, blendDuration, blendFrame, distanceForFrame, easeInOut, fovForFrame, frameHeightPersp, lensRadius, pitchForDistance,
  springStep, terrainLift, wheelBlendFrame, zoomBand, type ZoomBand,
} from './camera-zoom';
import { chaseArrived, chaseReset, chaseStep, createChase, createTrack, jumpFor, nextFollow, trackReset, trackStep, userPanned, type FollowEvent } from './follow';
import { hyp2 } from '../fastmath';

// Three cameras behind one rig on one zoom axis (docs/graphics-camera-plan.md §2): the tilted orthographic strategy
// view, a perspective close view that follows the focused chimp on a speed-capped spring (or looks freely at a ground
// point), and a cinematic auto-director that reads world.interactions. The wheel drives critically damped zoom springs
// in both user views; the wheel carries the same framing spring through the limits, anchored to the cursor on free ground
// or to the subject when following. The close
// camera's pitch follows its distance (near eye level up close) with the user's own tilt kept as an offset, and it
// lifts over terrain between itself and the subject. View changes blend instead of cutting (cut with reduced motion).
// Shots are validated against crown volumes and terrain before they are used, and must keep the subject at least 8%
// of the frame height.

type Getter = (id: number, out: THREE.Vector3) => boolean;
type Shot = 'orbit' | 'dolly' | 'crane' | 'low' | 'establish';
export interface Insets { left: number; right: number; top: number; bottom: number; }

// Narrative weight of each interaction kind for the director.
const KIND_WEIGHT: Partial<Record<InteractionKind, number>> = {
  fight: 6, kill: 7, infanticide: 7, takeover: 7, coalition: 5, intergroup: 6, hunt: 6, charge: 4.5, chase: 4.5,
  display: 4, 'rain-display': 4.5, alarm: 4, mate: 3, consort: 3, guard: 3, share: 3.5, beg: 3, transfer: 3.5,
  reconcile: 3, console: 3, groom: 2.2, play: 2.6, nurse: 2.2, 'pant-grunt': 2.4, patrol: 3.5,
};
const ACTION_WEIGHT: Record<string, number> = {
  attack: 5, charge: 4, display: 4, hunt: 5, patrol: 3.5, call: 3, alarm: 3.5, mate: 3, share: 3, beg: 2.5,
  groom: 2, play: 2.4, nurse: 2, climb: 1.8, forage: 1.4, travel: 1.2, drink: 1.6, nest: 2, shelter: 1.8,
};
const MIN_FRAME_SHARE = 0.08;   // subject height / frame height
/** Field map, stage W14: with an animal selected the cinematic director films it and the episodes within this distance
 * of it (m): its party, in the streamed forest window. A drawing rule. */
const CINE_NEAR_M = 60;
/** Stage W14: an episode is framed on its actor and the participants within this distance of it (m): a close group, not
 * the span of a call across a valley. A drawing rule. */
const CINE_GROUP_M = 12;
// (Stage W14: the close camera's speed cap and cut distance live with its tracking step, follow.ts TRACK_MAX_REL and
// TRACK_CUT. The cap now holds the spring's own correction, not the camera's whole speed.)
/** The close camera's lead ahead of a moving subject is at most this share of the frame height (stage W14: 0.3 s ahead
 * of a walker drawn at 21 m/s, at 1 min/s on the field map, was 6 m: the subject ran at the edge of the frame).
 * Design assumption (camera feel). */
const LEAD_MAX_FRAME = 0.1;
const CLOSE_DEFAULT = 11;       // orbit distance (m) when entering the close view with a key
const CLOSE_NEAR = 0.4, MACRO_NEAR = 0.1, MACRO_DISTANCE = 0.65;
const OFFSET_MAX = 20 * Math.PI / 180;   // the user's tilt away from the pitch curve
const RTS_ELEVATION = Math.atan2(148, hyp2(113, 161));   // 37°: the strategy view's default pitch

export interface CameraRig {
  readonly camera: THREE.OrthographicCamera | THREE.PerspectiveCamera;
  readonly mode: ViewMode;
  readonly target: THREE.Vector3;
  controls: OrbitControls<THREE.OrthographicCamera | THREE.PerspectiveCamera>;
  followId: number | null;
  /** Subject position for the close/cinematic cutaway, or null. */
  readonly subject: THREE.Vector3 | null;
  /** Camera subject ids (close follow; cinematic participants, up to 4) for the keep-clear list; subjectCount live. */
  readonly subjectIds: number[];
  readonly subjectCount: number;
  /** Trunk index (vegetation.trunkList / 4) of the primary subject's host tree, or −1; set by the scene each frame. */
  subjectHost: number;
  /** 0..1 brief exposure dip right after a cinematic cut. */
  readonly cutDip: number;
  /** Distance from the camera to the subject (m), for depth of field; 0 when there is none. */
  readonly focusDistance: number;
  /** Canopy lens (strategy view): centre in NDC, radius as a fraction of the frame height (0 = closed), strength,
   * and the focus height (m) above which crowns open. */
  readonly lens: { x: number; y: number; r: number; w: number; focusY: number };
  /** True while a view blend is running (the rendered camera is the blend camera). */
  readonly blending: boolean;
  /** Stage W14: what the cinematic director films now (an episode, or one animal when interactionId is −1), or null
   * outside the cinematic view; the interface's caption names it. One object, rewritten in place. */
  readonly shotSubject: { interactionId: number; chimpId: number } | null;
  /** Director and follow diagnostics (cuts with the rules they passed, occlusion re-framings, zoom-throughs). */
  readonly log: { cuts: { t: number; kind: string; interactionId: number; sameSubject: boolean; side: number; angle: number }[]; reframes: number; throughs: number };
  setView(mode: ViewMode, selectedId: number | null): void;
  /** Places the camera on the animal at once and follows it (setup, probes, entering the close view). */
  focusChimp(id: number): void;
  /**
   * Follows the animal in the strategy and close views: the focus glides to its rendered position on a critically
   * damped spring (follow.ts), then tracks it until the user pans, the camera is sent elsewhere or the view goes
   * cinematic. Zoom and orbit keep following. zoomIn: the strategy view also zooms in to at least the party framing.
   */
  follow(id: number, zoomIn?: boolean): void;
  /** Enter a 1.6 m upper-body follow. Detach, change subjects or zoom out past 3.5 m to restore ordinary zoom. */
  followClose(id: number): boolean;
  /** True while the focus is still gliding to a newly followed animal. */
  readonly followGliding: boolean;
  panTo(x: number, z: number): void;
  reset(): void;
  resize(width: number, height: number): void;
  setInsets(insets: Insets): void;
  update(dt: number, elapsed: number, selectedId: number | null, simRate?: number): void;
  pixelWorld(): number;
  /** Frame height at the focus (m): the one zoom scale shared by fades, detail and the audio mix. */
  frameHeight(): number;
  /** Zoom state for C5b and the UI: frame height, band and the view the rig is in (it can change by zoom-through).
   * One object, rewritten per call. */
  zoom(): { hf: number; band: ZoomBand; view: ViewMode };
  shadowExtent(): number;
  /** Probe hooks: close-view orbit at distance d, elevation (rad, null = the pitch curve), azimuth (rad as
   * atan2(offset.z, offset.x), null = keep); snap skips the springs. */
  setOrbit(d: number, elevation: number | null, azimuth: number | null, snap?: boolean): void;
  /** Follow the posed head at 0.65 m with setOrbit angles (0..1.5 rad elevation). False leaves the camera unchanged. */
  setHeadOrbit(id: number, elevation: number, azimuth: number): boolean;
  /** Probe hook: strategy-view zoom now (no spring). */
  setZoomNow(zoom: number): void;
  /** Snap to a vertical RTS span in metres. Field captures can frame the full map. */
  setFrameHeightNow(metres: number): boolean;
  /** Harness hook: a fixed close-view camera (free look) at c looking at l, any distance. */
  place(cx: number, cy: number, cz: number, lx: number, ly: number, lz: number): void;
  /** Field view (C5b): crown lobes and trunks of the current window (centred at ox, oz) for shot validation. */
  setObstacles(lobes: Float32Array, trunks: Float32Array, ox: number, oz: number): void;
  dispose(): void;
}

/** Crown lobes packed as (x, y, z, r, flatten); a coarse grid makes segment tests cheap. */
function createObstacles(lobes: Float32Array, height: (x: number, z: number) => number, ox = 0, oz = 0) {
  const CELL = 10, HALF = 240, N = Math.ceil(HALF * 2 / CELL);
  const cells: number[][] = Array.from({ length: N * N }, () => []);
  const count = lobes.length / 5;
  for (let i = 0; i < count; i++) {
    const x = lobes[i * 5] - ox, z = lobes[i * 5 + 2] - oz, r = lobes[i * 5 + 3];
    const x0 = Math.max(0, Math.floor((x - r + HALF) / CELL)), x1 = Math.min(N - 1, Math.floor((x + r + HALF) / CELL));
    const z0 = Math.max(0, Math.floor((z - r + HALF) / CELL)), z1 = Math.min(N - 1, Math.floor((z + r + HALF) / CELL));
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) cells[cz * N + cx].push(i);
  }
  /** 0 outside every crown; >0 how deep inside (1 = at a lobe centre). */
  function crownDepth(p: THREE.Vector3, shrink = 1): number {
    const cx = Math.floor((p.x - ox + HALF) / CELL), cz = Math.floor((p.z - oz + HALF) / CELL);
    if (cx < 0 || cz < 0 || cx >= N || cz >= N) return 0;
    let depth = 0;
    const cell = cells[cz * N + cx];
    for (let j = 0; j < cell.length; j++) {
      const i = cell[j];
      const r = lobes[i * 5 + 3] * shrink, f = lobes[i * 5 + 4];
      const dx = (p.x - lobes[i * 5]) / r, dy = (p.y - lobes[i * 5 + 1]) / (r * f), dz = (p.z - lobes[i * 5 + 2]) / r;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < 1) depth = Math.max(depth, 1 - d);
    }
    return depth;
  }
  const s = new THREE.Vector3();
  /** Fraction of a segment's samples inside crown cores, and whether terrain cuts it. */
  const result = { crowns: 0, ground: false };
  function segment(a: THREE.Vector3, b: THREE.Vector3, skipNear: THREE.Vector3, skipR: number): { crowns: number; ground: boolean } {
    const len = a.distanceTo(b);
    const steps = Math.max(4, Math.ceil(len / 0.8));
    let hits = 0, used = 0, ground = false;
    for (let k = 1; k < steps; k++) {
      s.lerpVectors(a, b, k / steps);
      if (s.y < height(s.x, s.z) + 0.25) ground = true;
      if (s.distanceTo(skipNear) < skipR) continue;
      used++;
      if (crownDepth(s, 0.8) > 0) hits++;
    }
    result.crowns = used ? hits / used : 0; result.ground = ground;
    return result;
  }
  return { crownDepth, segment };
}

/** Rig options: the map's extent (m). Above 1 km (the field profile, C5b) the strategy view zooms out to the whole map,
 * keeps its focus on the map and backs the orthographic camera off so km-scale frames stay inside its clip range. */
export interface RigOptions {
  mapSize?: number;
  keptProxies?: () => PoseSnapshot | undefined;
  trunkIndex?: (treeId: number) => number;
}

const chimpTargets = new Set<InteractionKind>(['groom', 'play', 'charge', 'chase', 'fight', 'pant-grunt', 'reconcile', 'console', 'mate', 'share', 'beg', 'nurse', 'guard', 'consort', 'coalition', 'infanticide', 'takeover', 'gesture']);
const noEpisodes: Interaction[] = [];
const noIds: number[] = [];

export function resolveGroup(it: Interaction | undefined, solo: number, pos: (id: number, out: Float64Array) => boolean,
  ids: number[], anchor: Float64Array, point: Float64Array) {
  ids.fill(-1);
  const participants = it?.participants ?? noIds;
  let n = 0;
  for (let i = -2; i < participants.length && n < 6; i++) {
    const id = i === -2 ? it?.actorId ?? solo : i === -1 ? it?.targetId ?? -1 : participants[i];
    if (id < 0 || ids.includes(id)) continue;
    if (i === -1 && it && ((!n && participants.length) || !chimpTargets.has(it.kind) || participants.length && !participants.includes(id))) continue;
    if (!pos(id, point)) continue;
    if (!n) anchor.set(point);
    if (hyp2(point[0] - anchor[0], point[2] - anchor[2]) <= CINE_GROUP_M) ids[n++] = id;
  }
  return n;
}

export function createCameraRig(dom: HTMLElement, world: World, height: (x: number, z: number) => number, getPosition: Getter, lobes: Float32Array, trunks: Float32Array = new Float32Array(0), opts: RigOptions = {}): CameraRig {
  const mapSize = opts.mapSize ?? world.size;
  const field = mapSize > 1000;
  const rts = new THREE.OrthographicCamera(-80, 80, 50, -50, 1, 1400);
  const close = new THREE.PerspectiveCamera(CLOSE_FOV, 1.6, CLOSE_NEAR, 9000);
  const cine = new THREE.PerspectiveCamera(36, 1.6, 0.4, 9000);
  // View blends render through their own perspective camera (a dolly zoom when the orthographic view is involved).
  const blendCam = new THREE.PerspectiveCamera(CLOSE_FOV, 1.6, 0.4, 9000);
  const cameras = [rts, close, cine, blendCam];
  let modeCam: THREE.OrthographicCamera | THREE.PerspectiveCamera = rts;
  let mode: ViewMode = 'rts';
  let obstacles = createObstacles(lobes, height);
  const controls = new OrbitControls<THREE.OrthographicCamera | THREE.PerspectiveCamera>(rts, dom);
  controls.enableDamping = true;
  const dragTau = 0.065, coastTau = 0.115;
  controls.dampingFactor = 1 - Math.exp(-1 / (60 * coastTau));
  controls.screenSpacePanning = false;
  // The rig's own wheel handler drives the zoom springs and the zoom-through; OrbitControls pans and rotates.
  controls.enableZoom = false;
  controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
  controls.mouseButtons.MIDDLE = THREE.MOUSE.DOLLY;
  controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
  let followId: number | null = null;
  // Follow glide (follow.ts): the focus glides onto a newly followed animal, then rides its path (strategy view) or the
  // close view's tracking spring takes over. The chase starts at rest on each attach (glideReady false).
  let gliding = false, glideReady = false;
  const chase = createChase();
  // A drag that moves the focus detaches the follow; a click (under 6 px of travel) or a rotation does not.
  let dragging = false, dragPx = 0, panGrace = 0, downX = 0, downY = 0;
  function followEvent(e: FollowEvent) {
    const s = nextFollow({ id: followId, gliding }, e);
    if (s.id === followId && s.gliding === gliding && e.type !== 'relocated') return;
    if (s.id !== followId || e.type === 'relocated') resetFollow();
    if (s.gliding && (!gliding || s.id !== followId)) glideReady = false;
    followId = s.id; gliding = s.gliding;
    configureControls();
  }
  function resetFollow() {
    if (placement === 'head' || placement === 'portrait') setPlacement('orbit');
    followReady = false; resetClose(); subjectHost = -1;
  }
  // Orbit limits are per mode: the orthographic camera stays far back (zoom frames the view, or its near plane cuts
  // into the hills); the close camera's distance and pitch are set by the rig, so OrbitControls must not clamp them.
  function configureControls() {
    controls.enabled = mode !== 'cinematic';
    if (mode === 'rts') {
      controls.minDistance = 200; controls.maxDistance = field ? 1e6 : 420; controls.minPolarAngle = 0.17; controls.maxPolarAngle = Math.PI * 0.46;
      controls.enablePan = true; controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
    } else if (mode === 'close') {
      controls.minDistance = 0.05; controls.maxDistance = 1e4; controls.minPolarAngle = 0.03; controls.maxPolarAngle = Math.PI / 2 - 0.02;
      // Free look (no animal followed): left-drag pans like the strategy view.
      controls.enablePan = followId === null; controls.mouseButtons.LEFT = followId === null ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
    }
  }
  let widthPx = 1440, heightPx = 900;
  const insets: Insets = { left: 0, right: 0, top: 0, bottom: 0 };
  const pos = new THREE.Vector3();
  const shift = new THREE.Vector3();
  const off = new THREE.Vector3();
  const subject = new THREE.Vector3();
  let hasSubject = false;
  const subjectIds = [-1, -1, -1, -1];
  let subjectCount = 0, subjectHost = -1;
  let cutDip = 0;
  // Close-follow spring state.
  const followPoint = new THREE.Vector3();
  const followGoal = new THREE.Vector3();
  const track = createTrack();
  let followReady = false;
  let lastRetarget = -99;
  // Look-ahead: the subject's smoothed ground velocity; host-trunk occlusion timer and a pending orbit.
  const subjVel = new THREE.Vector3(), lastDesired = new THREE.Vector3();
  let hasLastDesired = false, blockedFor = 0, orbitLeft = 0;
  const log: CameraRig['log'] = { cuts: new Array(200), reframes: 0, throughs: 0 };
  const PUSH = [0, 0];
  const reduceMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  // --- Zoom axis state (camera-zoom.ts): springs on log zoom / log distance, the pitch offset, the terrain lift.
  const rtsZoom = new Float64Array([Math.log(1.04), 0]);
  let rtsZoomTarget = 1.04, rtsZoomSet = 1.04;
  const orbit = new Float64Array([Math.log(CLOSE_DEFAULT), 0]);
  let orbitTarget = CLOSE_DEFAULT;
  let userOffset = 0, lift = 0, eSet = NaN, lastD = CLOSE_DEFAULT;
  let placement: 'orbit' | 'placed' | 'head' | 'portrait' = 'orbit';
  let rtsElevation = RTS_ELEVATION, rtsAzimuth = Math.atan2(113, 161);
  let anchored = false;
  const pointer = { x: 0, y: 0 };
  const lens = { x: 0, y: 0, r: 0, w: 0, focusY: 0 };
  const clampN = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
  const rtsFrame = (zoom: number) => (rts.top - rts.bottom) / zoom;
  // Field profile: zoomed out, the frame spans ~92% of the map; the camera backs off with the frame (rtsDistanceFor).
  const zoomMin = () => field ? rtsFrame(1) / (mapSize * 0.92) : RTS_ZOOM_MIN;
  const rtsDist = () => field ? rtsDistanceFor(rtsFrame(rts.zoom)) : RTS_DISTANCE;

  /** Places the RTS camera on its orbit around controls.target at (azimuth, elevation). */
  function placeRts(az: number, el: number) {
    const c = Math.cos(el);
    const D = rtsDist();
    rts.position.set(controls.target.x + Math.sin(az) * c * D, controls.target.y + Math.sin(el) * D, controls.target.z + Math.cos(az) * c * D);
    rts.lookAt(controls.target);
  }
  function orbitEye(out: THREE.Vector3, target: THREE.Vector3, az: number, el: number, d: number) {
    const c = Math.cos(el);
    out.set(target.x + Math.sin(az) * c * d, target.y + Math.sin(el) * d, target.z + Math.cos(az) * c * d);
  }
  function placeClose(az: number, el: number, d: number) {
    orbitEye(close.position, controls.target, az, el, d);
    close.lookAt(controls.target);
    eSet = el; lastD = d;
  }
  /** Azimuth (OrbitControls convention: offset = (sin, ·, cos)) and elevation of a camera around a focus. */
  function azimuthOf(cam: THREE.Camera, focus: THREE.Vector3): number {
    off.subVectors(cam.position, focus);
    if (Math.abs(off.x) + Math.abs(off.z) < 1e-6) { cam.getWorldDirection(off); return Math.atan2(-off.x, -off.z); }
    return Math.atan2(off.x, off.z);
  }
  function elevationOf(cam: THREE.Camera, focus: THREE.Vector3): number { off.subVectors(cam.position, focus); return Math.asin(clampN(off.y / Math.max(off.length(), 1e-6), -1, 1)); }
  function setZoomNow(z: number) {
    snapRtsZoom(clampN(z, zoomMin(), RTS_ZOOM_MAX));
  }
  function snapRtsZoom(z: number) {
    rtsZoomTarget = z;
    rtsZoom[0] = Math.log(rtsZoomTarget); rtsZoom[1] = 0;
    rts.zoom = rtsZoomSet = rtsZoomTarget;
    updateRtsProjection();
  }

  function findChimp(id?: number) {
    for (let i = 0; i < world.chimps.length; i++) {
      const chimp = world.chimps[i];
      if (id === undefined ? chimp.alive : chimp.id === id) return chimp;
    }
  }
  function reset() {
    stopNavigation(); blending = false;
    followEvent({ type: 'reset' });
    if (mode === 'rts') {
      controls.target.set(0, 4, 0);
      rtsAzimuth = Math.atan2(113, 161); rtsElevation = RTS_ELEVATION;
      // Field profile: the whole map (the overview), so all three communities' ranges are in view.
      if (field) setZoomNow(zoomMin() * 1.05);
      placeRts(rtsAzimuth, rtsElevation);
      if (!field) setZoomNow(1.04);
    } else if (mode === 'close') {
      const chimp = findChimp() ?? world.chimps[0];
      if (chimp) focusChimp(chimp.id);
    }
    configureControls();
    controls.update();
  }

  function focusChimp(id: number, switching = false) {
    if (!switching) stopNavigation();
    resetClose();
    const chimp = findChimp(id);
    if (!getPosition(id, pos)) {
      if (!chimp) return;
      pos.set(chimp.position[0], height(chimp.position[0], chimp.position[2]) + Math.max(0, chimp.position[1]), chimp.position[2]);
    }
    if (mode === 'close') {
      setPlacement('orbit');
      const az = azimuthOf(close, controls.target);
      controls.target.set(pos.x, pos.y + 1.1, pos.z);
      orbitTarget = clampN(orbitTarget, ORBIT_MIN, ORBIT_MAX);
      orbit[0] = Math.log(orbitTarget); orbit[1] = 0;
      placeClose(az, clampN(pitchForDistance(orbitTarget) + userOffset, 0.03, 1.5), orbitTarget);
      followId = id; gliding = false;
      followReady = false;
      configureControls();
    } else if (mode === 'rts') {
      panTo(pos.x, pos.z);
      rtsZoomTarget = Math.max(2.2, rtsZoomTarget);
      // Placed on the animal already: track it from here (no glide).
      followId = id; gliding = false; glideReady = false;
      configureControls();
    }
    controls.update();
  }

  function follow(id: number, zoomIn = false) {
    if (mode === 'cinematic' || !findChimp(id)) return;
    // The UI attaches the subject immediately after a close-view shortcut.
    // A held pan must still receive its key-up and coast in the new view.
    if (!(blending && mode === 'close' && followId === id && keys.size)) stopNavigation();
    followEvent({ type: 'attach', id });
    // A new attach ignores the tail of an earlier drag (the controls' damping can still carry it for a moment).
    panGrace = 0; dragPx = 0;
    if (zoomIn && mode === 'rts') {
      rtsZoomTarget = Math.max(2.2, rtsZoomTarget);
      if (reduceMotion.matches) setZoomNow(rtsZoomTarget);
    }
  }

  function followClose(id: number) {
    if (mode === 'cinematic' || !findChimp(id)?.alive || !getPosition(id, pos)) return false;
    setView('close', id);
    follow(id);
    if (placement !== 'portrait') {
      setPlacement('portrait');
      gliding = true; glideReady = false;
    }
    orbitTarget = CLOSE_FOLLOW_MIN;
    orbit[1] = 0;
    if (reduceMotion.matches) orbit[0] = Math.log(orbitTarget);
    return true;
  }

  function panTo(x: number, z: number) {
    stopNavigation(); blending = false;
    followEvent({ type: 'pan-to' });
    pos.set(x, height(x, z) + 2, z);
    shift.copy(pos).sub(controls.target);
    modeCam.position.add(shift);
    controls.target.copy(pos);
    controls.update();
  }

  // Panels cover parts of the canvas: shift the projection so the view centre (and thus focus) sits
  // in the middle of the unobstructed area. Raycasting uses the same projection, so picking stays exact.
  function applyInsets() {
    const ox = (insets.right - insets.left) / 2, oy = (insets.bottom - insets.top) / 2;
    for (const cam of cameras) {
      if (Math.abs(ox) < 0.5 && Math.abs(oy) < 0.5) cam.clearViewOffset();
      else cam.setViewOffset(widthPx, heightPx, ox, oy, widthPx, heightPx);
      cam.updateProjectionMatrix();
    }
  }

  // ---------------------------------------------------------------------
  // Close follow: a critically damped spring with a speed cap; big jumps cut.
  // ---------------------------------------------------------------------
  function updateFollow(dt: number, elapsed: number, desired: THREE.Vector3, simRate: number) {
    if (!followReady) { followPoint.copy(controls.target); followGoal.copy(desired); trackReset(track, followPoint.x, followPoint.y, followPoint.z); followReady = true; hasLastDesired = false; subjVel.setScalar(0); }
    // G1: aim 0.3 s ahead of the subject along its smoothed ground velocity.
    if (hasLastDesired && dt > 0) {
      shift.copy(desired).sub(lastDesired).divideScalar(dt); shift.y = 0;
      if (shift.length() > 30) shift.set(0, 0, 0); // a cut or relocation, not motion
      subjVel.lerp(shift, 1 - Math.exp(-dt * 3));
    }
    lastDesired.copy(desired); hasLastDesired = true;
    const frameH = 2 * close.position.distanceTo(controls.target) * Math.tan(THREE.MathUtils.degToRad(close.fov) / 2);
    // (Stage W14: the lead is capped to a tenth of the frame, so a subject drawn fast stays near the middle.)
    const lead = subjVel.length() * 0.3, leadMax = frameH * LEAD_MAX_FRAME;
    desired.addScaledVector(subjVel, lead > leadMax ? 0.3 * leadMax / lead : 0.3);
    // At fast sim speeds animals jump metres per frame: hold framing inside a dead zone and re-target at
    // most every ~0.8 s, so the camera glides between rests instead of chasing every step. At natural speeds a
    // soft dead zone (±8% of the frame height at the subject) ignores play-bout lurches.
    const fast = THREE.MathUtils.smoothstep(simRate, 300, 3600);
    const deadZone = Math.max(frameH * 0.08, 0.4 + fast * 3.5);
    const hold = fast * 0.8;
    if (fast >= 0.01) { if (desired.distanceTo(followGoal) > deadZone && elapsed - lastRetarget >= hold) { followGoal.copy(desired); lastRetarget = elapsed; } }
    else {
      const off = desired.distanceTo(followGoal);
      if (outsideDeadZone(off, frameH, 0.08)) followGoal.lerp(desired, (off - frameH * 0.08) / off);
    }
    // Stage W14 (follow.ts trackStep): the point travels with its goal and the spring corrects what is left, so a subject
    // drawn faster than the spring's cap (a walk at 1 min/s on the field map) is followed instead of lost and cut to.
    // Where the goal moves in held jumps (fast playback) nothing is carried: the camera glides between the rests.
    // A move beyond TRACK_CUT (teleported: fast sim, a long climb, a new focus) still cuts and keeps the framing.
    trackStep(track, followGoal.x, followGoal.y, followGoal.z, dt, 1 - fast);
    followPoint.set(track.p[0], track.p[1], track.p[2]);
    shift.copy(followPoint).sub(controls.target);
    controls.target.add(shift);
    close.position.add(shift);
  }

  // Follow chase (both user views): the focus glides onto the animal on a critically damped spring with its velocity
  // fed forward (follow.ts), then (lock) rides its interpolated path; the view camera moves with the focus, so framing,
  // pitch and orbit are kept: no snap, no whip. Returns true when a glide has arrived.
  let glideTau = 0.1;
  function chaseFocus(dt: number, px: number, py: number, pz: number, cam: THREE.Camera, frameH: number): boolean {
    const tg = controls.target;
    if (!glideReady) {
      chaseReset(chase, tg.x, tg.y, tg.z); glideReady = true;
      // Fix the response at attach time so a concurrent zoom cannot change the glide mid-flight.
      glideTau = 0.075 + 0.095 * Math.min(1, hyp2(px - tg.x, pz - tg.z) / (2 * frameH));
    }
    // Each step starts from where the focus is (a map clamp may have moved it) and keeps the chase's velocity.
    chase.f[0] = tg.x; chase.f[1] = tg.y; chase.f[2] = tg.z;
    // Animal positions come from the creature layer's previous frame (the scene updates the camera first): lead by one.
    if (chaseStep(chase, px, py, pz, dt, !gliding || reduceMotion.matches, reduceMotion.matches ? Infinity : jumpFor(frameH), 1, glideTau)) followEvent({ type: 'relocated' });
    shift.set(chase.f[0] - tg.x, chase.f[1] - tg.y, chase.f[2] - tg.z);
    tg.add(shift); cam.position.add(shift);
    return gliding && chaseArrived(chase, frameH);
  }

  // ---------------------------------------------------------------------
  // Cinematic director
  // ---------------------------------------------------------------------
  interface ShotState { quality: number; floor: boolean; kind: Shot; start: number; duration: number; interactionId: number; chimpId: number; score: number; angle: number; radius: number; heightA: number; heightB: number; side: number; fov: number; size: number; }
  let shot: ShotState | null = null;
  const cineLook = new THREE.Vector3();
  const cinePos = new THREE.Vector3();
  const desired = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const probe = new THREE.Vector3();
  const probeLook = new THREE.Vector3();
  const tmp2 = new THREE.Vector3();
  let nextCheck = 0;
  // G3 shot grammar: the last cut's subject, its side of the actor–target axis and the camera angle around it.
  let lastSide = 0, lastAngle = NaN;
  const pairA = new THREE.Vector3(), pairB = new THREE.Vector3(), leadVel = new THREE.Vector3(), lastSubject = new THREE.Vector3();
  let hasLastSubject = false;
  const handheld = { x: 0, y: 0, z: 0 };
  let rngState = world.seed * 97 + 1;
  const rand = () => { rngState = (rngState * 1664525 + 1013904223) >>> 0; return rngState / 4294967296; };

  function interactionScore(it: Interaction): number {
    const age = Math.max(0, world.time - it.start);
    const live = it.end === null || it.end > world.time ? 1.4 : 0.6;
    return (KIND_WEIGHT[it.kind] ?? 1.5) * (0.6 + Math.min(1, it.intensity ?? 0.5)) * live / (1 + age * 6);
  }
  /** Subject centre (out) and visual size in metres (participant spread, at least one animal). */
  // Stage W14 (camera-rules.ts groupFrame): positions are read into scratch of their own, never into `out` (callers pass
  // tmp, which the loop used to overwrite with each participant while summing into it).
  const gfV = new THREE.Vector3(), GF = new Float64Array(3), anchor = new Float64Array(3);
  const members = new Array<number>(6).fill(-1), memberIndex = new Int32Array(6);
  const scratch = coverageScratch(), sample = coverage(), view = createView();
  const fallback = Array.from({ length: 160 }, () => ({ id: -1, size: 1.4, low: false, carried: false, ageS: 0,
    hostTree: -1, points: new Float64Array(27) }));
  const rows = { serial: 0, count: 0, rows: new Array<PosedProxy>(160) };
  let snapshot: PoseSnapshot | undefined, prepared = false, memberCount = 0, hostId = -1, skipSerial = -1;
  function currentPoses() {
    const poses = opts.keptProxies?.();
    return poses?.serial === skipSerial ? undefined : poses;
  }
  function rowOf(id: number) {
    if (snapshot) for (let i = 0; i < snapshot.count; i++) {
      const r = snapshot.rows[i];
      if (r.id === id && r.ageS <= 0.30) return r;
    }
  }
  function prepare() {
    if (prepared) return;
    prepared = true;
    rows.count = 0;
    if (snapshot) for (let i = 0; i < snapshot.count && rows.count < 160; i++) {
      const row = snapshot.rows[i];
      if (row.ageS <= 0.30) rows.rows[rows.count++] = row;
    }
    for (let i = 0; i < world.chimps.length && rows.count < 160; i++) {
      const c = world.chimps[i];
      if (!c.alive || rowOf(c.id) || !getPosition(c.id, gfV)) continue;
      const r = fallback[rows.count], p = r.points;
      r.id = c.id;
      for (let j = 0; j < 27; j += 3) {
        p[j] = gfV.x; p[j + 2] = gfV.z;
        p[j + 1] = gfV.y + (j < 12 ? 0.55 + 0.09 * j : j < 18 ? 0.42 : 0);
      }
      rows.rows[rows.count++] = r;
    }
    boundRows(rows, scratch);
  }
  function posInto(id: number, o: Float64Array) {
    if (!getPosition(id, gfV)) return false;
    gfV.toArray(o);
    return true;
  }
  function group(s: ShotState, out: THREE.Vector3) {
    const its = world.interactions ?? noEpisodes;
    let it: Interaction | undefined;
    if (s.interactionId >= 0) for (let i = 0; i < its.length; i++) if (its[i].id === s.interactionId) { it = its[i]; break; }
    memberCount = resolveGroup(it, s.chimpId, posInto, members, anchor, GF);
    if (!memberCount) return 0;
    const size = groupFrame(members, members[0], posInto, CINE_GROUP_M, GF);
    out.fromArray(GF);
    getPosition(members[0], pairA);
    if (memberCount > 1) getPosition(members[1], pairB);
    return size;
  }
  function indexMembers() {
    prepare();
    for (let i = 0; i < memberCount; i++) {
      memberIndex[i] = -1;
      for (let j = 0; j < rows.count; j++) if (rows.rows[j].id === members[i]) { memberIndex[i] = j; break; }
      if (memberIndex[i] < 0) return false;
    }
    return true;
  }
  function host(r: PosedProxy) {
    if (opts.trunkIndex && r.hostTree >= 0) return opts.trunkIndex(r.hostTree);
    return r.id === hostId && r.id === members[0] ? subjectHost : -1;
  }
  function projectView(eye: THREE.Vector3, look: THREE.Vector3, cam: THREE.PerspectiveCamera, fov: number) {
    setBasis(view, eye.x, eye.y, eye.z, look.x, look.y, look.z);
    const m = view.projection, safe = view.safe;
    m[5] = cam.zoom / Math.tan(fov * Math.PI / 360); m[0] = m[5] / cam.aspect;
    m[8] = cam.projectionMatrix.elements[8]; m[9] = cam.projectionMatrix.elements[9];
    const u = 0.1 * (1 - (insets.left + insets.right) / widthPx), v = 0.1 * (1 - (insets.top + insets.bottom) / heightPx);
    safe[0] = -1 + 2 * insets.left / widthPx + u; safe[1] = 1 - 2 * insets.right / widthPx - u;
    safe[2] = -1 + 2 * insets.bottom / heightPx + v; safe[3] = 1 - 2 * insets.top / heightPx - v;
  }
  function shotPosition(s: ShotState, t: number, center: THREE.Vector3, out: THREE.Vector3) {
    t = Math.min(s.duration, Math.max(0, t));
    const u = t / s.duration;
    const ease = u * u * (3 - 2 * u);
    let a = s.angle, r = s.radius, h = s.heightA;
    if (s.kind === 'orbit') a += s.side * t * 0.08;
    else if (s.kind === 'dolly') r = THREE.MathUtils.lerp(s.radius * 1.5, s.radius * 0.85, ease);
    else if (s.kind === 'crane') { h = THREE.MathUtils.lerp(s.heightA, s.heightB, ease); a += s.side * t * 0.03; }
    else if (s.kind === 'low') { r = THREE.MathUtils.lerp(s.radius * 1.15, s.radius * 0.9, ease); a += s.side * t * 0.02; }
    else if (s.kind === 'establish') { a += s.side * t * 0.03; h = THREE.MathUtils.lerp(s.heightA, s.heightB, ease); }
    out.set(center.x + Math.cos(a) * r, 0, center.z + Math.sin(a) * r);
    out.y = Math.max(height(out.x, out.z) + 0.8, center.y + h);
  }
  const point = new THREE.Vector3();
  let primary = 0, partner = 0, head = 0, clipped = 0, overlap = 0, mean = 0, foliage = 0;
  let lastPrimary = -1, lastPartner = -1, requiredSide = 0;
  function pairSide(eye: THREE.Vector3) {
    return memberCount < 2 ? 0 : axisSide(pairA.x, pairA.z, pairB.x, pairB.z, eye.x, eye.z);
  }
  function measure(eye: THREE.Vector3, look: THREE.Vector3, s: ShotState, side: number) {
    const d = eye.distanceTo(look);
    if (d < 3 || d > s.size / (MIN_FRAME_SHARE * 2 * Math.tan(s.fov * Math.PI / 360)) ||
        eye.y < height(eye.x, eye.z) + 0.6 || obstacles.crownDepth(eye, 1.15) > 0 ||
        pushOutOfTrunks(eye.x, eye.z, trunks, 0.5, PUSH) ||
        side && crossesLine(side, pairA.x, pairA.z, pairB.x, pairB.z, eye.x, eye.z)) return false;
    projectView(eye, look, cine, s.fov);
    clipped = overlap = mean = foliage = 0;
    for (let i = 0; i < memberCount; i++) {
      const r = rows.rows[memberIndex[i]], p = r.points;
      point.set(p[6], p[7], p[8]);
      if (trunkBlocks(eye.x, eye.y, eye.z, point.x, point.y, point.z, trunks, host(r), 0.1)) return false;
      const seg = obstacles.segment(eye, point, point, 2.5);
      if (seg.ground) return false;
      foliage += seg.crowns;
      scoreSubject(view, r, rows, false, scratch, sample, true);
      const value = 0.75 * sample.seen / 16 + 0.25 * sample.headSeen / 4;
      if (!i) { primary = partner = value; head = sample.headSeen; }
      if (i === 1) partner = value;
      clipped += sample.outside; overlap += sample.otherHits; mean += value;
    }
    mean /= memberCount; foliage /= memberCount;
    return true;
  }
  function evaluate(s: ShotState, center: THREE.Vector3) {
    probeLook.copy(center).y += s.kind === 'establish' ? 0.3 : 1;
    let p = 1, b = 1, h = 4, total = 0, side = requiredSide;
    for (let k = 0; k < 5; k++) {
      shotPosition(s, s.duration * k / 4, center, probe);
      if (!side) side = pairSide(probe);
      if (!measure(probe, probeLook, s, side)) return false;
      p = Math.min(p, primary); b = Math.min(b, partner); h = Math.min(h, head);
      total += 0.2 * mean - 0.15 * foliage;
    }
    s.quality = 0.5 * p + 0.3 * b + total / 5;
    s.floor = p >= 0.85 && b >= 0.75 && h >= 3;
    return true;
  }
  // Stage W14: the selected animal (field map) the director keeps to, and what it films for the caption.
  let cineSel = -1, hasSelPos = false;
  const selPos = new THREE.Vector3();
  const shotView = { interactionId: -1, chimpId: -1 };
  /** Field profile (C5b): episodes near the current subject win, so the director does not cut kilometres away
   * (each cut far from the streamed window waits for a rebuild). 1 within ~250 m, falling off beyond.
   * Stage W14: with an animal selected, only episodes within CINE_NEAR_M of it count, nearer ones first. Before, the
   * director filmed episodes and animals 400 to 500 m from the selected animal while the caption named it. */
  function nearby(id: number): number {
    if (!field) return 1;
    if (!getPosition(id, tmp2)) return hasSelPos ? 0 : 0.1;
    if (hasSelPos) { const d = hyp2(tmp2.x - selPos.x, tmp2.z - selPos.z) / CINE_NEAR_M; return d > 1 ? 0 : 1 / (1 + d * d); }
    const ref = hasLastSubject ? lastSubject : controls.target;
    const d = hyp2(tmp2.x - ref.x, tmp2.z - ref.z) / 250;
    return 1 / (1 + d * d * d);
  }
  function blankShot(): ShotState {
    return { kind: 'orbit', start: 0, duration: 0, interactionId: -1, chimpId: -1, score: 0, angle: 0, radius: 0,
      heightA: 0, heightB: 0, side: 1, fov: 34, size: 0, quality: -Infinity, floor: false };
  }
  const active = blankShot(), candidate = blankShot(), winner = blankShot(), center = new THREE.Vector3();
  const kinds: Shot[] = ['orbit', 'dolly', 'low', 'crane', 'establish'];
  log.cuts.length = 0;
  const cutPool = Array.from({ length: 200 }, () => ({ t: 0, kind: '', interactionId: -1, sameSubject: false, side: 0, angle: 0 }));
  let attempt = -1, retry = 0, forced = false, recutFloor = -Infinity, cooldown = 0, searchPrimary = -1, searchPartner = -1;
  function beginSearch(elapsed: number, force: boolean) {
    const interactions = world.interactions ?? noEpisodes;
    let best: Interaction | null = null; let bestScore = 0;
    for (let i = 0; i < interactions.length; i++) {
      const it = interactions[i];
      const s = interactionScore(it) * Math.max(nearby(it.actorId), chimpTargets.has(it.kind) && it.targetId >= 0 && (!it.participants?.length || it.participants.includes(it.targetId)) ? nearby(it.targetId) : 0);
      if (s > bestScore) { bestScore = s; best = it; }
    }
    let chimpId = -1;
    if (!best && hasSelPos && cineSel >= 0) {
      // Stage W14: on the field map, nothing happening near the selected animal: film it.
      chimpId = cineSel;
      let act = '';
      for (let i = 0; i < world.chimps.length; i++) {
        const c = world.chimps[i];
        if (c.id === cineSel) { act = c.action; break; }
      }
      bestScore = (ACTION_WEIGHT[act] ?? 1) * 0.3;
    } else if (!best) {
      // No interaction feed: follow the most active-looking individual instead.
      let top = 0;
      for (let i = 0; i < world.chimps.length; i++) {
        const c = world.chimps[i];
        if (!c.alive) continue;
        const s = (ACTION_WEIGHT[c.action] ?? 1) * (0.6 + rand() * 0.8) * nearby(c.id);
        if (s > top) { top = s; chimpId = c.id; }
      }
      bestScore = top * 0.3;
    }
    const current = shot;
    const age = current ? elapsed - current.start : Infinity;
    // Shots last 4–12 s: a stronger episode can take over only after the 4 s minimum.
    if (!force && current && age < current.duration && !(bestScore > current.score * 1.8 && age > 4)) return;
    candidate.interactionId = best?.id ?? -1; candidate.chimpId = chimpId; candidate.score = bestScore;
    attempt = 0; forced = false;
    winner.quality = -Infinity; winner.floor = false;
  }
  function pickShot(elapsed: number) {
    if (elapsed < retry || shot && !forced && attempt < 0 && elapsed - shot.start < 4) return;
    if (attempt < 0) beginSearch(elapsed, forced || !shot);
    if (attempt < 0) return;
    const s = candidate;
    s.size = group(s, center);
    if (!s.size || !indexMembers()) { attempt = -1; retry = elapsed + 0.5; return; }
    if (members[0] !== searchPrimary || members[1] !== searchPartner) {
      searchPrimary = members[0]; searchPartner = members[1]; attempt = 0;
      winner.quality = -Infinity; winner.floor = false;
    }
    const paired = memberCount > 1;
    const reversed = paired && members[0] === lastPartner && members[1] === lastPrimary;
    const same = members[0] === lastPrimary || reversed;
    requiredSide = reversed ? -lastSide : same && paired && members[1] === lastPartner ? lastSide : 0;
    const i = attempt++, broad = paired && i < 4;
    s.kind = i === 15 ? 'crane' : broad ? 'orbit' : kinds[Math.floor(rand() * (s.score > 3 ? 4 : 5))];
    s.fov = s.kind === 'low' ? 30 : s.kind === 'establish' ? 40 : 34;
    s.angle = broad ? Math.atan2(pairB.z - pairA.z, pairB.x - pairA.x) + Math.PI * (i % 2 ? 1.5 : 0.5) : rand() * Math.PI * 2;
    const tan = Math.tan(s.fov * Math.PI / 360), aspect = cine.aspect * (1 - (insets.left + insets.right) / widthPx);
    let span = 0;
    for (let j = 0; j < memberCount; j++) {
      const p = rows.rows[memberIndex[j]].points;
      span = Math.max(span, Math.abs(p[POINT.head + 1] - center.y - 1) + 0.35);
    }
    const fit = Math.max(span / Math.max(0.1, 1 - (insets.top + insets.bottom) / heightPx), s.size / (2 * Math.max(0.1, aspect))) / (0.9 * tan);
    s.radius = Math.max(fit / (s.kind === 'dolly' ? 0.85 : 0.9), Math.min(0.7 * s.size / (MIN_FRAME_SHARE * 2 * tan),
      s.kind === 'low' ? 5.5 : s.kind === 'establish' ? 22 : 7 + rand() * 5));
    s.duration = s.kind === 'establish' ? 8 : 6.5 + rand() * 5;
    s.side = rand() < 0.5 ? -1 : 1;
    s.heightA = s.kind === 'low' ? 0.5 : broad ? (i < 2 ? 2 : 5) : s.kind === 'establish' ? Math.min(s.radius * 0.8, 18) : 2 + rand() * 2.5;
    s.heightB = s.kind === 'crane' ? Math.min(s.radius * 0.9, 9) : Math.min(s.radius, 20);
    if (i === 15) { s.heightA = s.heightB = Math.min(12, 0.65 * s.size / (MIN_FRAME_SHARE * 2 * tan)); s.side = 0; }
    if (!(same && tooSimilar(lastAngle, s.angle)) && evaluate(s, center) &&
        (s.floor && !winner.floor || s.floor === winner.floor && s.quality > winner.quality)) Object.assign(winner, s);
    if (attempt < 16 && !(winner.floor && winner.quality >= 0.95)) return;
    attempt = -1;
    if (!Number.isFinite(winner.quality) || same && winner.quality < recutFloor ||
        same && tooSimilar(lastAngle, winner.angle) || winner.angle !== s.angle && !evaluate(winner, center)) {
      retry = elapsed + 0.5; recutFloor = -Infinity; return;
    }
    if (shot) cutDip = 1;
    shot = Object.assign(active, winner); shot.start = elapsed;
    shotView.interactionId = shot.interactionId; shotView.chimpId = shot.chimpId;
    subject.copy(center); cine.fov = shot.fov; cine.updateProjectionMatrix();
    shotPosition(shot, 0, subject, cinePos); cineLook.copy(subject).y += shot.kind === 'establish' ? 0.3 : 1;
    lastSide = pairSide(cinePos); lastAngle = shot.angle; lastPrimary = members[0]; lastPartner = members[1];
    if (log.cuts.length < cutPool.length) log.cuts[log.cuts.length] = cutPool[log.cuts.length];
    else {
      const oldest = log.cuts[0]; log.cuts.copyWithin(0, 1); log.cuts[199] = oldest;
    }
    const entry = log.cuts[log.cuts.length - 1];
    entry.t = elapsed; entry.kind = shot.kind; entry.interactionId = shot.interactionId;
    entry.sameSubject = same; entry.side = lastSide; entry.angle = lastAngle;
    resetRecovery(); cooldown = elapsed + 2; nextCheck = elapsed + 0.5;
  }
  const midLook = new THREE.Vector3(), correctionEye = new THREE.Vector3(), correctionLook = new THREE.Vector3(), predicted = new THREE.Vector3();
  const nominal = new THREE.Vector3(), aim = new THREE.Vector3(), shiftAim = new THREE.Vector3(), bestAim = new THREE.Vector3();
  const priorPoint = new THREE.Vector3(), velocity = new THREE.Vector3();
  let previousSerial = -1, previousTime = 0, bad = 0, good = 0, liftTo = 0, angleTo = 0, raised = 0, turned = 0;
  let recovery = -1, baseP = 0, baseScore = 0, bestGain = 0, bestLift = 0, bestAngle = 0;
  function resetRecovery() {
    hasLastSubject = false; leadVel.setScalar(0); velocity.setScalar(0); previousSerial = -1;
    raised = turned = liftTo = angleTo = bad = good = 0; recovery = -1; recutFloor = -Infinity;
    shiftAim.setScalar(0); bestAim.setScalar(0);
  }
  function movedEye(out: THREE.Vector3, angle: number, up: number) {
    const x = nominal.x - subject.x, z = nominal.z - subject.z, c = Math.cos(angle), s = Math.sin(angle);
    out.set(subject.x + x * c - z * s, nominal.y + up, subject.z + x * s + z * c);
  }
  function checkShot(s: ShotState, elapsed: number) {
    if (!indexMembers()) { forced = true; return; }
    const side = pairSide(cinePos);
    if (!measure(cinePos, cineLook, s, side)) { forced = true; recutFloor = -Infinity; return; }
    baseP = primary; baseScore = 0.5 * primary + 0.3 * partner + 0.2 * mean;
    const aimOnly = clipped > 0 && !overlap;
    let loss = primary < 0.82 || partner < 0.70 || head < 3;
    shotPosition(s, elapsed - s.start + 0.25, predicted, correctionEye);
    correctionLook.copy(predicted).y += s.kind === 'establish' ? 0.3 : 1;
    if (!measure(correctionEye, correctionLook, s, side) || primary < 0.82 || partner < 0.70 || head < 3) loss = true;
    bad = loss ? bad + 1 : 0;
    good = measure(nominal, aim, s, side) && primary > 0.90 && partner > 0.80 ? good + 1 : 0;
    if (good >= 2 && !loss) { angleTo = liftTo = 0; shiftAim.setScalar(0); recovery = -1; }
    if (bad >= 2 && attempt < 0) {
      recovery = aimOnly ? 0 : 1; bestGain = 0;
      if (bad >= 3 && elapsed >= cooldown) {
        forced = true; recutFloor = baseScore + 0.10; cooldown = elapsed + 2; recovery = -1;
      }
    }
  }
  function recover(s: ShotState) {
    if (recovery < 0 || !indexMembers()) return;
    const i = recovery++, up = i === 1 ? 0.4 : i === 2 ? 0.8 : 0, angle = i < 3 ? 0 : (i % 2 ? 1 : -1) * (i < 5 ? 6 : 12) * Math.PI / 180;
    const side = pairSide(cinePos);
    correctionLook.copy(aim);
    if (!i) {
      projectView(cinePos, cineLook, cine, s.fov);
      let worst = 0;
      for (let j = 0; j < memberCount; j++) {
        const p = rows.rows[memberIndex[j]].points;
        point.set(p[9], p[10], p[11]).sub(aim);
        const offset = point.lengthSq();
        if (offset > worst) {
          worst = offset;
          correctionLook.copy(aim).add(point.clampLength(0, 0.08 * frameHeightPersp(cinePos.distanceTo(aim), s.fov)));
        }
      }
    }
    movedEye(correctionEye, angle, up);
    if (measure(correctionEye, correctionLook, s, side) && primary >= baseP) {
      const gain = 0.5 * primary + 0.3 * partner + 0.2 * mean - baseScore;
      if (gain >= 0.06 && gain > bestGain && measure(correctionEye.lerp(cinePos, 0.5), midLook.lerpVectors(correctionLook, cineLook, 0.5), s, side) && primary >= baseP) {
        bestGain = gain; bestAngle = angle; bestLift = up; bestAim.copy(correctionLook).sub(aim);
      }
    }
    if (i === 6) {
      if (bestGain > 0) { angleTo = bestAngle; liftTo = bestLift; shiftAim.copy(bestAim); }
      recovery = -1;
    }
  }
  function updateCinematic(dt: number, elapsed: number, selectedId: number | null) {
    cineSel = field && selectedId != null ? selectedId : -1;
    hasSelPos = cineSel >= 0 && getPosition(cineSel, selPos);
    if (dt > 0 || !shot && attempt < 0) pickShot(elapsed);
    if (!shot) return;
    if (!group(shot, tmp)) { forced = true; return; }
    if (lastPrimary !== members[0] || lastPartner !== members[1]) {
      resetRecovery(); lastPrimary = members[0]; lastPartner = members[1]; nextCheck = elapsed;
    }
    subjectCount = Math.min(4, memberCount);
    for (let i = 0; i < subjectCount; i++) subjectIds[i] = members[i];
    if (snapshot && snapshot.serial !== previousSerial) {
      if (previousSerial >= 0 && elapsed > previousTime) velocity.subVectors(tmp, priorPoint).multiplyScalar(0.25 / (elapsed - previousTime)).clampLength(0, 0.5);
      previousTime = elapsed; previousSerial = snapshot.serial; priorPoint.copy(tmp);
    }
    subject.lerp(tmp, 1 - Math.exp(-dt * 3));
    predicted.copy(tmp).add(velocity);
    shotPosition(shot, elapsed - shot.start, subject, nominal);
    const ease = 1 - Math.exp(-dt / 0.30);
    raised += (liftTo - raised) * ease; turned += (angleTo - turned) * ease;
    movedEye(desired, turned, raised);
    cinePos.lerp(desired, 1 - Math.exp(-dt * 2.2));
    if (trunks.length && pushOutOfTrunks(cinePos.x, cinePos.z, trunks, 0.5, PUSH)) { cinePos.x = PUSH[0]; cinePos.z = PUSH[1]; }
    cinePos.y = Math.max(cinePos.y, height(cinePos.x, cinePos.z) + 0.6);
    if (obstacles.crownDepth(cinePos, 1.1) > 0) {
      cinePos.copy(cine.position); forced = true; recutFloor = -Infinity;
    }
    cine.position.copy(cinePos);
    if (hasLastSubject && dt > 0) { shift.copy(subject).sub(lastSubject).divideScalar(dt); shift.y = 0; if (shift.length() < 30) leadVel.lerp(shift, 1 - Math.exp(-dt * 2)); }
    lastSubject.copy(subject); hasLastSubject = true;
    aim.copy(subject); aim.y += shot.kind === 'establish' ? 0.3 : 1;
    const lead = Math.min(1, leadVel.length() / 2) * shot.size * 0.25;
    if (lead > 1e-3) aim.addScaledVector(shift.copy(leadVel).normalize(), lead);
    cineLook.lerp(tmp.copy(aim).add(shiftAim), ease);
    cine.lookAt(cineLook);
    lastSide = pairSide(cinePos); lastAngle = Math.atan2(cinePos.z - subject.z, cinePos.x - subject.x);
    if (elapsed >= nextCheck) {
      nextCheck = elapsed + 0.5;
      if (hasSelPos && hyp2(subject.x - selPos.x, subject.z - selPos.z) > CINE_NEAR_M * 1.5) forced = true;
      else checkShot(shot, elapsed);
    } else if (attempt < 0 && dt > 0) recover(shot);
    if (!reduceMotion.matches) {
      const t = elapsed;
      handheld.x = (Math.sin(t * 0.61) * 0.6 + Math.sin(t * 1.37 + 1.3) * 0.4) * 0.0035;
      handheld.y = (Math.sin(t * 0.47 + 2.1) * 0.6 + Math.sin(t * 1.13) * 0.4) * 0.0035;
      handheld.z = Math.sin(t * 0.33 + 0.7) * 0.0015;
      cine.rotateX(handheld.x); cine.rotateY(handheld.y); cine.rotateZ(handheld.z);
    }
    hasSubject = true;
  }

  // The close camera keeps trunk radius + 0.6 m from every trunk. Other trunks fade (keep-clear), so only the
  // subject's host tree (climbed, drummed on, perched in) makes it orbit 25° toward the clear side, after 0.25 s.
  function clearAt(ang: number) {
    const tgt = controls.target;
    const dx = close.position.x - tgt.x, dz = close.position.z - tgt.z, c = Math.cos(ang), sn = Math.sin(ang);
    return !trunkBlocks(tgt.x + dx * c - dz * sn, close.position.y, tgt.z + dx * sn + dz * c, subject.x, subject.y + 0.6, subject.z, trunks, subjectHost, 0.1);
  }
  function avoidTrunks(dt: number) {
    if (!trunks.length) return;
    if (pushOutOfTrunks(close.position.x, close.position.z, trunks, 0.6, PUSH)) { close.position.x = PUSH[0]; close.position.z = PUSH[1]; }
    const tgt = controls.target;
    if (orbitLeft !== 0) {
      const step = orbitLeft * (1 - Math.exp(-dt * 4));
      rotateAbout(tgt, step);
      orbitLeft -= step;
      if (Math.abs(orbitLeft) < 0.002) orbitLeft = 0;
      return;
    }
    if (!hasSubject || subjectHost < 0 || !trunkBlocks(close.position.x, close.position.y, close.position.z, subject.x, subject.y + 0.6, subject.z, trunks, subjectHost, 0.1)) { blockedFor = 0; return; }
    blockedFor += dt;
    if (blockedFor < 0.25) return;
    blockedFor = 0;
    const a = THREE.MathUtils.degToRad(25);
    orbitLeft = clearAt(a) ? a : clearAt(-a) ? -a : clearAt(2 * a) ? 2 * a : -2 * a;
    log.reframes++;
  }
  function rotateAbout(c: THREE.Vector3, ang: number) {
    const dx = close.position.x - c.x, dz = close.position.z - c.z, co = Math.cos(ang), sn = Math.sin(ang);
    close.position.x = c.x + dx * co - dz * sn; close.position.z = c.z + dx * sn + dz * co;
  }

  // ---------------------------------------------------------------------
  // View blends (plan §2.6): distance to the focus and frame height interpolate geometrically, the field of view
  // follows, so the orthographic view (treated as a very narrow perspective 260 m back) dolly-zooms into the close
  // view and back. The blend reads the destination camera live, so input during the blend keeps working.
  // ---------------------------------------------------------------------
  interface Pose { focus: THREE.Vector3; quat: THREE.Quaternion; d: number; hf: number; ext: number }
  const from: Pose = { focus: new THREE.Vector3(), quat: new THREE.Quaternion(), d: 1, hf: 1, ext: 42 };
  const to: Pose = { focus: new THREE.Vector3(), quat: new THREE.Quaternion(), d: 1, hf: 1, ext: 42 };
  const blendFocus = new THREE.Vector3(), blendFwd = new THREE.Vector3();
  const BF = [0, 0, 0];
  let blending = false, blendT = 0, blendDur = 0, blendU = 0, blendHf = 1, blendFromRts = false;
  function focusOf(cam: THREE.Camera): THREE.Vector3 {
    if (blending && cam === blendCam) return blendFocus;
    return cam === cine ? cineLook : controls.target;
  }
  function modeExtent(cam: THREE.Camera): number {
    if (cam === rts) return Math.min(170, (rts.right - rts.left) / rts.zoom * 0.62);
    return mode === 'cinematic' && shot?.kind === 'establish' ? 60 : 42;
  }
  function capture(cam: THREE.OrthographicCamera | THREE.PerspectiveCamera, out: Pose) {
    const f = focusOf(cam);
    out.focus.copy(f); out.quat.copy(cam.quaternion);
    if ((cam as THREE.OrthographicCamera).isOrthographicCamera) { out.d = rtsDist(); out.hf = rtsFrame(rts.zoom); }
    else { out.d = Math.max(0.3, cam.position.distanceTo(f)); out.hf = frameHeightPersp(out.d, (cam as THREE.PerspectiveCamera).fov); }
    out.ext = cam === blendCam ? THREE.MathUtils.lerp(from.ext, to.ext, blendU) : modeExtent(cam);
  }
  let wheelBlend = false;
  function beginBlend(wheel = false) {
    wheelBlend = wheel;
    const dur = wheel && !reduceMotion.matches ? WHEEL_BLEND_SECONDS : blendDuration(reduceMotion.matches);
    const current = blending ? blendCam : modeCam;
    if (dur <= 0) { blending = false; return; }
    capture(current, from);
    blendFromRts = current === rts || (blending && blendFromRts && blendU < 0.5);
    // A second shortcut or a trackpad event can interrupt before the next
    // animation frame. Expose the current lens and pose immediately.
    blendCam.position.copy(current.position);
    blendCam.quaternion.copy(from.quat);
    blendCam.fov = fovForFrame(from.hf, from.d);
    blendCam.near = current.near;
    blendCam.far = current.far;
    blendCam.updateProjectionMatrix();
    blendCam.updateMatrixWorld();
    blendFocus.copy(from.focus); blendHf = from.hf;
    blendT = 0; blendDur = dur; blendU = 0; blending = true;
  }
  function updateBlend(dt: number) {
    // The director searches over multiple frames. Do not blend to its stale
    // previous lens and then jump when the first shot finally resolves.
    if (!blending || (mode === 'cinematic' && !shot)) return;
    blendT += dt;
    const t = Math.min(1, blendT / blendDur);
    blendU = wheelBlend ? t * t * (3 - 2 * t) : easeInOut(t);
    capture(modeCam, to);
    if (wheelBlend) wheelBlendFrame(to.hf, fovForFrame(from.hf, from.d), fovForFrame(to.hf, to.d), t, BF);
    else blendFrame(from.d, from.hf, to.d, to.hf, blendU, BF);
    blendFocus.lerpVectors(from.focus, to.focus, blendU);
    blendCam.quaternion.slerpQuaternions(from.quat, to.quat, blendU);
    blendFwd.set(0, 0, -1).applyQuaternion(blendCam.quaternion);
    blendCam.position.copy(blendFocus).addScaledVector(blendFwd, -BF[0]);
    blendCam.fov = BF[2];
    blendCam.far = Math.max(9000, BF[0] + BF[1] * 3);
    blendCam.near = clampN(BF[0] * 0.01, 0.4, 4);
    blendCam.updateProjectionMatrix();
    blendCam.updateMatrixWorld();
    blendHf = BF[1];
    if (blendT >= blendDur) blending = false;
  }

  // ---------------------------------------------------------------------
  // Wheel zoom and the zoom-through (plan §2.1): springs on log zoom (strategy) and log orbit distance (close).
  // ---------------------------------------------------------------------
  function updatePointer(e: MouseEvent) {
    const r = dom.getBoundingClientRect();
    pointer.x = (e.clientX - r.left) / Math.max(1, r.width) * 2 - 1;
    pointer.y = -((e.clientY - r.top) / Math.max(1, r.height)) * 2 + 1;
  }
  const onPointerMove = (e: PointerEvent) => { if (e.buttons) dragPx = Math.max(dragPx, hyp2(e.clientX - downX, e.clientY - downY)); };
  const onPointerDown = (e: PointerEvent) => { anchored = false; downX = e.clientX; downY = e.clientY; dragPx = 0; };
  const onWheel = (e: WheelEvent) => {
    if (mode === 'cinematic') return;
    e.preventDefault();
    closeGrace = 0.4;
    updatePointer(e);
    const unit = e.deltaMode === 1 ? 3 : e.deltaMode === 2 ? 0.1 : 100;   // lines, pages, pixels per notch
    const notches = clampN(-e.deltaY / unit, -3, 3);
    if (!notches) return;
    const cam = blending ? blendCam : modeCam;
    cam.updateMatrixWorld();
    anchored = followId === null && !dragging && groundUnder(pointer.x, pointer.y, cam, gp);
    if (mode === 'rts') {
      const zoom = rtsZoomTarget * RTS_NOTCH ** notches;
      rtsZoomTarget = clampN(zoom, zoomMin(), RTS_ZOOM_MAX);
      if (zoom > RTS_ZOOM_MAX) zoomThroughIn(rtsFrame(zoom));
    } else {
      if (placement !== 'portrait') setPlacement('orbit');
      const distance = orbitTarget * ORBIT_NOTCH ** notches;
      orbitTarget = clampN(distance, placement === 'portrait' ? CLOSE_FOLLOW_MIN : ORBIT_MIN, ORBIT_MAX);
      if (placement === 'portrait' && orbitTarget >= ORBIT_MIN) setPlacement('orbit');
      if (distance > ORBIT_MAX) zoomThroughOut(frameHeightPersp(distance, CLOSE_FOV));
    }
  };
  dom.addEventListener('wheel', onWheel, { passive: false, capture: true });
  dom.addEventListener('pointermove', onPointerMove);
  dom.addEventListener('pointerdown', onPointerDown);

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  /** Ground point under an NDC position of a camera (ray marched against the terrain). */
  function groundUnder(x: number, y: number, cam: THREE.Camera, out: THREE.Vector3): boolean {
    ndc.set(x, y);
    raycaster.setFromCamera(ndc, cam);
    const o = raycaster.ray.origin, d = raycaster.ray.direction;
    if (d.y >= -0.04) return false;
    // A field overview can start over 11 km back. Keep the march bounded at either scale.
    const reach = Math.max(1500, cam.position.distanceTo(focusOf(cam)) + frameHeight() * 5);
    const stride = Math.max(1, reach / 1500);
    let prev = 0;
    for (let t = 0; t <= reach; t += stride) {
      const px = o.x + d.x * t, py = o.y + d.y * t, pz = o.z + d.z * t;
      if (py < height(px, pz)) {
        let a = prev, b = t;
        for (let k = 0; k < 20; k++) { const m = (a + b) / 2; if (o.y + d.y * m < height(o.x + d.x * m, o.z + d.z * m)) b = m; else a = m; }
        out.set(o.x + d.x * b, 0, o.z + d.z * b); out.y = height(out.x, out.z);
        return true;
      }
      prev = t;
    }
    return false;
  }
  const gp = new THREE.Vector3();
  // A single terrain hit per wheel event. Translate along the ground so the new cursor ray still
  // passes through that exact point. The projection already includes sidebar offsets and tilt.
  function anchorZoom(cam: THREE.Camera, focus: THREE.Vector3) {
    cam.updateMatrixWorld();
    ndc.set(pointer.x, pointer.y);
    raycaster.setFromCamera(ndc, cam);
    const { origin, direction } = raycaster.ray;
    if (direction.y >= -0.04) return;
    const t = (gp.y - origin.y) / direction.y;
    if (t <= 0) return;
    const lim = field ? mapSize / 2 - 20 : mapSize / 2;
    const dx = gp.x - origin.x - t * direction.x, dz = gp.z - origin.z - t * direction.z;
    shift.set(clampN(focus.x + dx, -lim, lim) - focus.x, 0, clampN(focus.z + dz, -lim, lim) - focus.z);
    cam.position.add(shift); focus.add(shift);
    cam.updateMatrixWorld();
  }
  function zoomThroughIn(hf: number) {
    const az = azimuthOf(rts, controls.target);
    rtsAzimuth = az; rtsElevation = elevationOf(rts, controls.target);
    const d = distanceForFrame(frameHeight(), CLOSE_FOV);
    beginBlend(true);
    mode = 'close'; modeCam = close; controls.object = close;
    orbitTarget = clampN(distanceForFrame(hf, CLOSE_FOV), ORBIT_MIN, ORBIT_MAX);
    orbit[0] = Math.log(d); orbit[1] = -rtsZoom[1];
    userOffset = 0; setPlacement('orbit'); followReady = false;
    const tg = controls.target;
    if (followId === null) tg.y = height(tg.x, tg.z) + 1;
    lift = terrainLift(tg.x, tg.y, tg.z, d, az, pitchForDistance(d), height);
    placeClose(az, pitchForDistance(d) + lift, d);
    finishHandoff();
  }
  function zoomThroughOut(hf: number) {
    const zoom = rtsFrame(1) / frameHeight();
    const az = azimuthOf(close, controls.target);
    beginBlend(true);
    mode = 'rts'; modeCam = rts; controls.object = rts; glideReady = false;
    rts.zoom = rtsZoomSet = zoom;
    rtsZoom[0] = Math.log(zoom); rtsZoom[1] = -orbit[1];
    rtsZoomTarget = clampN(rtsFrame(1) / hf, zoomMin(), RTS_ZOOM_MAX);
    if (followId === null) controls.target.y = height(controls.target.x, controls.target.z) + 2;
    rtsAzimuth = az;
    placeRts(az, rtsElevation);
    rts.updateProjectionMatrix();
    finishHandoff();
  }
  function finishHandoff() {
    configureControls();
    // Trackpads can deliver another event before the next frame. Give its ray a valid starting pose.
    updateBlend(0);
    if (blending && anchored) anchorZoom(blendCam, blendFocus);
    log.throughs++;
  }

  // ---------------------------------------------------------------------
  // Close view: follow or free look, then distance spring, pitch curve + user offset, terrain lift (plan §2.5).
  // ---------------------------------------------------------------------
  const closeEye = new THREE.Vector3();
  let pitchBias = 0, yawBias = 0, wantPitch = 0, wantYaw = 0, closeGrace = 0, clearTime = 0, closeTick = 0;
  function resetClose() {
    pitchBias = yawBias = wantPitch = wantYaw = closeGrace = clearTime = closeTick = 0;
    blockedFor = orbitLeft = 0;
  }
  function correctClose(dt: number, az: number, base: number, d: number) {
    closeGrace = Math.max(0, closeGrace - dt);
    const r = followId === null ? undefined : rowOf(followId);
    const enabled = r && placement !== 'placed' && !gliding && !dragging && !blending && !closeGrace && !orbitLeft;
    const tg = controls.target;
    closeTick -= dt;
    if (enabled && closeTick <= 0) {
      closeTick = 0.1;
      projectView(close.position, tg, close, close.fov);
      if (grazingEligible(r, view.forward, d, base + lift)) {
        prepare();
        scoreSubject(view, r, rows, true, scratch, sample, true);
        const seen = sample.seen, heads = sample.headSeen;
        const minSeen = placement === 'portrait' ? 14 - sample.outside : 14;
        if (heads < 3 || seen < minSeen) {
          clearTime = 0;
          let best = seen, side = wantYaw < 0 ? -1 : 1;
          const depth = obstacles.crownDepth(close.position);
          for (let i = 0; i < 10; i++) {
            const pitch = (i < 2 ? (i + 1) * 4 : i % 4 < 2 ? 4 : 0) * Math.PI / 180;
            const yaw = i < 2 ? 0 : (i < 6 ? 6 : 12) * (i % 2 ? -side : side) * Math.PI / 180;
            const a = az + yaw, e = clampN(base + pitch + terrainLift(tg.x, tg.y, tg.z, d, a, base + pitch, height), 0.03, 1.5);
            orbitEye(closeEye, tg, a, e, d);
            closeEye.y = Math.max(closeEye.y, height(closeEye.x, closeEye.z) + 0.7);
            if (pushOutOfTrunks(closeEye.x, closeEye.z, trunks, 0.6, PUSH) || obstacles.crownDepth(closeEye) > depth ||
                trunkBlocks(closeEye.x, closeEye.y, closeEye.z, r.points[6], r.points[7], r.points[8], trunks,
                  opts.trunkIndex?.(r.hostTree) ?? subjectHost, 0.1) || obstacles.segment(closeEye, tg, tg, 0).ground) continue;
            projectView(closeEye, tg, close, close.fov);
            scoreSubject(view, r, rows, true, scratch, sample, true);
            const pass = sample.seen >= minSeen && sample.headSeen >= 3;
            if (pass || sample.seen >= seen + 2 && sample.seen > best && sample.headSeen >= heads) {
              wantYaw = yaw; wantPitch = pitch; best = sample.seen;
              if (pass) break;
            }
          }
        } else clearTime += 0.1;
        if (reduceMotion.matches && (wantPitch || wantYaw)) closeTick = Infinity;
      } else clearTime = 0.3;
    }
    if (!enabled || clearTime >= 0.3) { wantPitch = wantYaw = 0; if (!enabled) closeTick = 0; }
    const ease = 1 - Math.exp(-dt / (wantPitch || wantYaw ? 0.18 : 0.35));
    pitchBias += (wantPitch - pitchBias) * ease; yawBias += (wantYaw - yawBias) * ease;
    placeClose(az + yawBias, clampN(base + lift + pitchBias, 0.03, 1.5), d);
  }

  function setPlacement(next: typeof placement) {
    if (next === placement) return;
    if (placement === 'head') {
      orbitTarget = ORBIT_MIN;
      orbit[0] = Math.log(orbitTarget); orbit[1] = 0;
      userOffset = 0; lift = 0; followReady = false;
      if (followId !== null && getPosition(followId, tmp)) {
        tmp.y += 1.1;
        close.position.add(shift.copy(tmp).sub(controls.target));
        controls.target.copy(tmp);
      }
    } else if (placement === 'portrait' && orbitTarget < ORBIT_MIN) {
      orbitTarget = ORBIT_MIN;
      orbit[1] = 0;
      if (reduceMotion.matches) orbit[0] = Math.log(orbitTarget);
    }
    placement = next;
    const near = placement === 'head' ? MACRO_NEAR : CLOSE_NEAR;
    if (close.near !== near) {
      close.near = near;
      close.updateProjectionMatrix();
    }
  }
  function placeHead(id: number, el: number, az: number) {
    const row = rowOf(id);
    if (!row) return false;
    const head = tmp.fromArray(row.points, POINT.head);
    if (!Number.isFinite(head.x) || !Number.isFinite(head.y) || !Number.isFinite(head.z)) return false;
    orbitEye(closeEye, head, az, el, MACRO_DISTANCE);
    if (closeEye.y < height(closeEye.x, closeEye.z) + 0.7 ||
        terrainLift(head.x, head.y, head.z, MACRO_DISTANCE, az, el, height) > 0 ||
        pushOutOfTrunks(closeEye.x, closeEye.z, trunks, 0.6, PUSH) ||
        sightBlocked(closeEye.x, closeEye.y, closeEye.z, head.x, head.y, head.z, trunks, 0.1)) return false;
    controls.target.copy(head);
    placeClose(az, el, MACRO_DISTANCE);
    subject.copy(head); subjectIds[0] = id; subjectCount = 1; hasSubject = true;
    close.focus = MACRO_DISTANCE;
    close.updateMatrixWorld();
    return true;
  }

  function updateClose(dt: number, elapsed: number, selectedId: number | null, simRate: number) {
    if (followId !== null && getPosition(followId, pos)) {
      if (placement === 'head') {
        if (placeHead(followId, eSet, azimuthOf(close, controls.target))) return;
        setPlacement('orbit');
      }
      subject.copy(pos);
      pos.y += 1.1;
      if (placement === 'portrait') {
        const row = rowOf(followId);
        if (row) {
          tmp.fromArray(row.points, POINT.chest).lerp(closeEye.fromArray(row.points, POINT.head), 0.5);
          if (Number.isFinite(tmp.lengthSq())) pos.copy(tmp);
        }
      }
      // A new follow glides in first; the speed-capped tracking spring takes over from where the glide ends.
      if (!gliding) updateFollow(dt, elapsed, pos, simRate);
      else if (chaseFocus(dt, pos.x, pos.y, pos.z, close, frameHeightPersp(close.position.distanceTo(controls.target), close.fov))) { followEvent({ type: 'arrived' }); followReady = false; }
      hasSubject = true;
      subjectIds[0] = followId; subjectCount = 1;
    } else {
      if (placement === 'portrait' || placement === 'head') followEvent({ type: 'lost' });
      if (selectedId !== null && getPosition(selectedId, subject)) { hasSubject = true; subjectIds[0] = selectedId; subjectCount = 1; }
    }
    controls.update(dt);
    const tg = controls.target;
    off.subVectors(close.position, tg);
    const dNow = Math.max(off.length(), 1e-3), eNow = Math.asin(clampN(off.y / dNow, -1, 1)), az = Math.atan2(off.x, off.z) - yawBias;
    if (!Number.isFinite(eSet) || Math.abs(dNow - lastD) > 0.02 * Math.max(1, lastD)) {
      // Moved from outside the rig (a script set position/target): adopt it as the new orbit.
      setPlacement('placed');
      orbit[0] = Math.log(dNow); orbit[1] = 0; orbitTarget = dNow;
      userOffset = eNow - pitchForDistance(dNow); lift = 0;
    } else {
      userOffset += eNow - eSet;
      // A placed or tilted camera may start outside the wheel pitch range.
      // Ease back while preserving the point under the cursor instead of
      // clamping the whole excess angle on the first notch.
      if (placement !== 'placed') {
        const limit = clampN(userOffset, -OFFSET_MAX, OFFSET_MAX);
        userOffset += (limit - userOffset) * (reduceMotion.matches ? 1 : 1 - Math.exp(-dt / 0.22));
      }
    }
    springStep(orbit, Math.log(orbitTarget), ZOOM_TAU, dt);
    const d = Math.exp(orbit[0]);
    const base = pitchForDistance(d) + userOffset;
    if (placement !== 'placed') {
      const want = terrainLift(tg.x, tg.y, tg.z, d, az, base, height);
      lift += (want - lift) * (1 - Math.exp(-dt / (want > lift ? 0.25 : 0.8)));
    } else lift = 0;
    placeClose(az, clampN(base + lift, 0.03, 1.5), d);
    correctClose(dt, az, base, d);
    avoidTrunks(dt);
    const floor = height(close.position.x, close.position.z) + 0.7;
    if (close.position.y < floor) close.position.y = floor;
    close.lookAt(tg);
    lastD = close.position.distanceTo(tg);
    eSet = Math.asin(clampN((close.position.y - tg.y) / Math.max(lastD, 1e-3), -1, 1));
  }

  function updateRts(dt: number) {
    const bx = controls.target.x, bz = controls.target.z;
    controls.update(dt);
    // Only a pan moves the focus inside the controls (rotation turns about it; the wheel is the rig's own): a real drag
    // that moved it is the user taking the camera, so the follow lets go. Otherwise the focus glides to / tracks the animal.
    panGrace = Math.max(0, panGrace - dt);
    if (followId !== null && userPanned(hyp2(controls.target.x - bx, controls.target.z - bz), dragPx, dragging, panGrace)) followEvent({ type: 'user-pan' });
    if (followId !== null) {
      if (!getPosition(followId, pos)) followEvent({ type: 'lost' });
      // The focus sits on the animal's torso, so one up in a crown is centred too (a climb moves the focus straight up:
      // no sideways jump). The lens, keep-clear, map footprint and listener read the ground under the focus, not its height.
      else if (chaseFocus(dt, pos.x, Math.max(pos.y, height(pos.x, pos.z)) + 0.6, pos.z, rts, rtsFrame(rts.zoom))) followEvent({ type: 'arrived' });
    }
    // A script set the zoom directly: adopt it.
    if (Math.abs(rts.zoom - rtsZoomSet) > 1e-4) { rtsZoomTarget = clampN(rts.zoom, zoomMin(), RTS_ZOOM_MAX); rtsZoom[0] = Math.log(rtsZoomTarget); rtsZoom[1] = 0; }
    const goal = Math.log(rtsZoomTarget);
    springStep(rtsZoom, goal, ZOOM_TAU, dt);
    rts.zoom = rtsZoomSet = rtsZoom[0] === goal ? rtsZoomTarget : Math.exp(rtsZoom[0]);
    updateRtsProjection();
  }

  function updateRtsProjection() {
    if (field && mode === 'rts') {
      // Keep the focus on the map, and the camera far enough back that the whole km-scale frame lies in its clip range.
      const lim = mapSize / 2 - 20;
      const cx = clampN(controls.target.x, -lim, lim) - controls.target.x, cz = clampN(controls.target.z, -lim, lim) - controls.target.z;
      if (cx || cz) { controls.target.x += cx; controls.target.z += cz; rts.position.x += cx; rts.position.z += cz; }
      off.subVectors(rts.position, controls.target).setLength(rtsDist());
      rts.position.copy(controls.target).add(off);
      rts.far = Math.max(1400, rtsDist() + rtsFrame(rts.zoom) * 3);
    }
    rts.updateProjectionMatrix();
  }

  // Canopy lens (plan §2.4, stylization): opens around the selected animal (else the view centre) when zoomed in on
  // the strategy view; eased so it glides; fades with the blend into or out of the close view.
  const lensP = new THREE.Vector3();
  let lensReady = false;
  function updateLens(dt: number, selectedId: number | null) {
    const cam = blending ? blendCam : modeCam;
    const rtsInvolved = mode === 'rts' || (blending && blendFromRts);
    const r = rtsInvolved ? lensRadius(blending ? blendHf : rtsFrame(rts.zoom)) : 0;
    const w = !rtsInvolved ? 0 : blending ? (mode === 'rts' ? blendU : 1 - blendU) : 1;
    let tx = 0, ty = 0, fy = height(controls.target.x, controls.target.z);
    lensP.copy(controls.target).project(cam); tx = lensP.x; ty = lensP.y;
    if (selectedId !== null && getPosition(selectedId, lensP)) {
      // The focus height is the ground under the focus, even for an animal up a tree: party members below it must
      // show too (the lens opened only crowns above a tree subject, leaving its party under midstory crowns).
      const gy = height(lensP.x, lensP.z);
      lensP.project(cam);
      if (Math.abs(lensP.x) < 0.95 && Math.abs(lensP.y) < 0.95 && lensP.z < 1) { tx = lensP.x; ty = lensP.y; fy = gy; }
    }
    const k = lensReady ? 1 - Math.exp(-dt / 0.3) : 1;
    lens.x += (tx - lens.x) * k; lens.y += (ty - lens.y) * k; lens.focusY += (fy - lens.focusY) * k;
    lens.r = r; lens.w = r > 0.005 ? w : 0;
    lensReady = true;
  }

  function setView(next: ViewMode, selectedId: number | null) {
    if (next === mode) return;
    if (next === 'cinematic' || !keys.size) stopNavigation();
    else anchored = false;
    resetClose(); subjectHost = -1;
    const current = blending ? blendCam : modeCam;
    const prevFocus = pos.copy(focusOf(current));
    const az = azimuthOf(current, prevFocus);
    if (mode === 'rts') { rtsAzimuth = azimuthOf(rts, controls.target); rtsElevation = elevationOf(rts, controls.target); }
    beginBlend();
    setPlacement('orbit');
    // Consume OrbitControls' residual pan/rotation on the old camera. Carrying
    // an RTS drag measured in metres into a close orbit would throw it off target.
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = !reduceMotion.matches;
    mode = next;
    if (mode === 'close') {
      modeCam = close; controls.object = close;
      const id = selectedId ?? findChimp()?.id ?? -1;
      orbitTarget = CLOSE_DEFAULT; orbit[0] = Math.log(CLOSE_DEFAULT); orbit[1] = 0;
      userOffset = 0; lift = 0;
      controls.target.copy(prevFocus);
      placeClose(az, pitchForDistance(CLOSE_DEFAULT), CLOSE_DEFAULT);
      focusChimp(id, true);
    } else if (mode === 'rts') {
      modeCam = rts; controls.object = rts;
      // The close view's followed animal stays followed (the strategy spring starts from the close focus).
      glideReady = false;
      controls.target.set(prevFocus.x, Math.max(2, prevFocus.y), prevFocus.z);
      placeRts(rtsAzimuth, rtsElevation);
      rts.updateProjectionMatrix();
    } else {
      modeCam = cine;
      shot = null; attempt = -1; retry = 0; resetRecovery(); lastPrimary = lastPartner = -1;
      const source = blending ? blendCam : current;
      cine.position.copy(source.position); cine.quaternion.copy(source.quaternion); cineLook.copy(prevFocus);
      if (source instanceof THREE.PerspectiveCamera) { cine.fov = source.fov; cine.updateProjectionMatrix(); }
      followEvent({ type: 'view', mode: 'cinematic' });
    }
    configureControls();
    controls.update();
  }

  // Track aliases independently so releasing W while Up is still held keeps moving.
  const keys = new Set<string>();
  const keyRoot = dom.ownerDocument;
  const SOUND_TAP_MS = 250;
  let boost = false, vx = 0, vz = 0, sPanAt = 0;
  function stopNavigation() {
    anchored = boost = false;
    keys.clear(); vx = vz = sPanAt = 0;
  }
  function blocksPan(target: EventTarget | null) {
    return (target as Element | null)?.closest?.('input, textarea, select, [contenteditable], dialog, .wild, [role="menu"]');
  }
  function ownsArrows() {
    const focus = keyRoot.activeElement;
    return !focus || focus === keyRoot.body || focus === dom || focus.matches('#viewport, canvas.map');
  }
  function onFocus(e: FocusEvent) {
    if (blocksPan(e.target)) stopNavigation();
    else if (!ownsArrows()) {
      keys.delete('arrowup'); keys.delete('arrowdown'); keys.delete('arrowleft'); keys.delete('arrowright');
    }
  }
  function keyDown(e: KeyboardEvent) {
    if (mode === 'cinematic' || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey ||
        blocksPan(e.target) || keyRoot.querySelector?.('dialog[open], .wild:not([hidden]), .society:not([hidden])')) return;
    const k = e.key.toLowerCase();
    if (k === 'shift') { boost = true; sPanAt = 0; return; }
    if (!/^(?:[wasd]|arrow(?:up|left|right|down))$/.test(k)) return;
    if (k.startsWith('arrow') && !ownsArrows()) return;
    if (e.repeat && !keys.has(k)) return;
    e.preventDefault();
    if (keys.has(k)) return;
    boost = e.shiftKey;
    // A quick, solitary S belongs to the sound shortcut. Chords and Shift+S move immediately.
    sPanAt = k === 's' && !keys.size && !boost ? e.timeStamp + SOUND_TAP_MS : 0;
    keys.add(k);
  }
  function keyUp(e: KeyboardEvent) {
    const k = e.key.toLowerCase();
    if (k === 'shift') boost = e.shiftKey;
    if (k === 's' && keys.has(k)) {
      // A hold may start and end between two renders. Apply its first step before releasing the key.
      if (sPanAt && e.timeStamp > sPanAt) {
        const held = (e.timeStamp - sPanAt) / 1000;
        sPanAt = 0;
        updatePan(held);
      }
      if (!sPanAt) e.preventDefault();
      sPanAt = 0;
    }
    keys.delete(k);
  }
  keyRoot.addEventListener('keydown', keyDown);
  keyRoot.addEventListener('keyup', keyUp);
  keyRoot.addEventListener('focusin', onFocus);
  keyRoot.defaultView?.addEventListener('blur', stopNavigation);
  function updatePan(dt: number) {
    if (!keys.size && !vx && !vz) return;
    dt = Math.min(dt, 0.1);
    if (sPanAt && performance.now() > sPanAt) sPanAt = 0;
    const right = +(keys.has('d') || keys.has('arrowright')) - +(keys.has('a') || keys.has('arrowleft'));
    const back = +((!sPanAt && keys.has('s')) || keys.has('arrowdown')) - +(keys.has('w') || keys.has('arrowup'));
    if (!right && !back && !vx && !vz) return;
    if (followId !== null) followEvent({ type: 'user-pan' });
    anchored = false;
    const az = azimuthOf(modeCam, controls.target), ca = Math.cos(az), sa = Math.sin(az);
    const speed = (boost ? 2.2 : 1) * 0.82 / (right && back ? Math.SQRT2 : 1);
    // Velocities are in frame heights per second. Integrate the exponential exactly across frame rates.
    const tx = (right * ca + back * sa) * speed, tz = (back * ca - right * sa) * speed;
    const tau = reduceMotion.matches ? 0 : right || back ? 0.055 : 0.09;
    const gain = tau ? 1 - Math.exp(-dt / tau) : 1;
    const dx = (tx * dt + (vx - tx) * gain * tau) * frameHeight();
    const dz = (tz * dt + (vz - tz) * gain * tau) * frameHeight();
    vx += (tx - vx) * gain; vz += (tz - vz) * gain;
    if (Math.abs(vx) + Math.abs(vz) < 0.0001) vx = vz = 0;
    const tg = controls.target, lim = field ? mapSize / 2 - 20 : mapSize / 2;
    const x = clampN(tg.x + dx, -lim, lim), z = clampN(tg.z + dz, -lim, lim);
    shift.set(x - tg.x, height(x, z) - height(tg.x, tg.z), z - tg.z);
    tg.add(shift); modeCam.position.add(shift);
    if (blending) from.focus.add(shift);
  }

  // Drag bookkeeping for the follow (updateRts decides whether a drag was a pan).
  const onStart = () => { if (placement === 'head') setPlacement('orbit'); dragging = true; };
  const onEnd = () => { dragging = false; closeGrace = 0.4; panGrace = 0.4; };
  controls.addEventListener('start', onStart);
  controls.addEventListener('end', onEnd);

  configureControls();
  reset();

  const zoomState: { hf: number; band: ZoomBand; view: ViewMode } = { hf: 1, band: 'overview', view: 'rts' };
  function frameHeight(): number {
    if (blending) return blendHf;
    if (modeCam === rts) return rtsFrame(rts.zoom);
    return frameHeightPersp(modeCam.position.distanceTo(focusOf(modeCam)), (modeCam as THREE.PerspectiveCamera).fov);
  }
  function focusDistance(cam: THREE.Camera) {
    return cam.position.distanceTo(placement === 'portrait' ? controls.target : subject);
  }

  return {
    get camera() { return blending ? blendCam : modeCam; },
    get mode() { return mode; },
    get target() { return blending ? blendFocus : mode === 'cinematic' ? cineLook : controls.target; },
    get subject() { return hasSubject ? subject : null; },
    subjectIds,
    get subjectCount() { return subjectCount; },
    get subjectHost() { return subjectHost; },
    set subjectHost(v) { subjectHost = v; hostId = subjectCount ? subjectIds[0] : -1; },
    get cutDip() { return cutDip; },
    get focusDistance() { return hasSubject && mode !== 'rts' ? focusDistance(blending ? blendCam : modeCam) : 0; },
    get lens() { return lens; },
    get blending() { return blending; },
    log,
    controls,
    get followId() { return followId; },
    set followId(v) { if (v !== followId) resetFollow(); followId = v; gliding = false; glideReady = false; configureControls(); },
    get followGliding() { return gliding; },
    get shotSubject() { return mode === 'cinematic' && shot ? shotView : null; },
    setView, focusChimp, follow, followClose, panTo, reset,
    resize(width, h) {
      const fullMap = field && rtsZoomTarget === rtsFrame(1) / mapSize;
      widthPx = width; heightPx = h;
      const aspect = width / h;
      const half = aspect < 0.9 ? 50 : Math.max(47, 82 / aspect);
      rts.left = -half * aspect; rts.right = half * aspect; rts.top = half; rts.bottom = -half;
      if (fullMap) snapRtsZoom(rtsFrame(1) / mapSize);
      close.aspect = cine.aspect = blendCam.aspect = aspect;
      applyInsets();
    },
    setInsets(next) {
      insets.left = Math.max(0, next.left); insets.right = Math.max(0, next.right);
      insets.top = Math.max(0, next.top); insets.bottom = Math.max(0, next.bottom);
      applyInsets();
    },
    update(dt, elapsed, selectedId, simRate = 60) {
      prepared = false; snapshot = currentPoses();
      if (dt > 0.25 || shot && elapsed < shot.start) { resetClose(); resetRecovery(); attempt = -1; retry = 0; forced = true; }
      hasSubject = false;
      subjectCount = 0;
      cutDip = Math.max(0, cutDip - dt / 0.35);
      controls.enableDamping = !reduceMotion.matches;
      controls.dampingFactor = 1 - Math.exp(-Math.min(0.1, dt) / (dragging ? dragTau : coastTau));
      if (mode !== 'cinematic') updatePan(dt);
      if (mode === 'cinematic') updateCinematic(dt, elapsed, selectedId);
      else if (mode === 'close') updateClose(dt, elapsed, selectedId, simRate);
      else updateRts(dt);
      if (anchored) anchorZoom(modeCam, controls.target);
      updateBlend(dt);
      if (anchored) {
        if (blending) anchorZoom(blendCam, blendFocus);
        else {
          const spring = mode === 'rts' ? rtsZoom : orbit;
          const goal = mode === 'rts' ? rtsZoomTarget : orbitTarget;
          const settlingPitch = mode === 'close' && Math.abs(userOffset) > OFFSET_MAX + 1e-5;
          if (!settlingPitch && Math.abs(spring[1]) + Math.abs(spring[0] - Math.log(goal)) < 1e-5) anchored = false;
        }
      }
      const drawn = blending ? blendCam : modeCam;
      if (drawn instanceof THREE.PerspectiveCamera) {
        drawn.focus = hasSubject ? focusDistance(drawn) : drawn.position.distanceTo(focusOf(drawn));
      }
      updateLens(dt, selectedId);
    },
    frameHeight,
    zoom() { zoomState.hf = frameHeight(); zoomState.band = zoomBand(zoomState.hf, modeCam === rts && !blending); zoomState.view = mode; return zoomState; },
    pixelWorld() {
      const cam = blending ? blendCam : modeCam;
      if (cam === rts) return rtsFrame(rts.zoom) / heightPx;
      return 2 * Math.tan(THREE.MathUtils.degToRad((cam as THREE.PerspectiveCamera).fov) / 2) / heightPx;
    },
    shadowExtent() { return blending ? THREE.MathUtils.lerp(from.ext, modeExtent(modeCam), blendU) : modeExtent(modeCam); },
    setOrbit(d, elevation, azimuth, snap = false) {
      if (mode !== 'close' || !Number.isFinite(d) || d <= 0 ||
          elevation !== null && !Number.isFinite(elevation) || azimuth !== null && !Number.isFinite(azimuth)) return;
      setPlacement('orbit'); stopNavigation(); resetClose();
      orbitTarget = Math.min(d, ORBIT_MAX);
      if (snap) { orbit[0] = Math.log(orbitTarget); orbit[1] = 0; }
      const dd = Math.exp(orbit[0]);
      if (elevation !== null) userOffset = elevation - pitchForDistance(orbitTarget);
      const az = azimuth === null ? azimuthOf(close, controls.target) : Math.PI / 2 - azimuth;
      const base = pitchForDistance(dd) + userOffset;
      if (snap) lift = terrainLift(controls.target.x, controls.target.y, controls.target.z, dd, az, base, height);
      placeClose(az, clampN(base + lift, 0.03, 1.5), dd);
      blending = false;
    },
    setHeadOrbit(id, elevation, azimuth) {
      if (mode !== 'close' || !Number.isFinite(azimuth) || !Number.isFinite(elevation) || elevation < 0 || elevation > 1.5) return false;
      snapshot = currentPoses();
      if (!getPosition(id, pos) || !placeHead(id, elevation, Math.PI / 2 - azimuth)) return false;
      stopNavigation(); resetClose(); blending = false;
      if (id !== followId) subjectHost = -1;
      followId = id; gliding = glideReady = false;
      setPlacement('head');
      configureControls();
      return true;
    },
    setZoomNow(z) { if (mode === 'rts') { stopNavigation(); setZoomNow(z); blending = false; } },
    setFrameHeightNow(metres) {
      const limit = field ? mapSize : rtsFrame(RTS_ZOOM_MIN);
      if (mode !== 'rts' || !Number.isFinite(metres) || metres < rtsFrame(RTS_ZOOM_MAX) || metres > limit) return false;
      stopNavigation(); blending = false;
      snapRtsZoom(zoomForSpan(metres, rtsFrame(1)));
      rts.updateMatrixWorld();
      return true;
    },
    place(cx, cy, cz, lx, ly, lz) {
      if (mode !== 'close') return;
      setPlacement('placed'); stopNavigation(); followId = null; gliding = false; configureControls();
      resetClose(); controls.target.set(lx, ly, lz);
      close.position.set(cx, cy, cz);
      const d = Math.max(0.05, close.position.distanceTo(controls.target));
      orbit[0] = Math.log(d); orbit[1] = 0; orbitTarget = d;
      const e = elevationOf(close, controls.target);
      userOffset = e - pitchForDistance(d); lift = 0;
      close.lookAt(controls.target);
      eSet = e; lastD = d;
      blending = false;
      controls.update();
    },
    setObstacles(nextLobes, nextTrunks, ox, oz) {
      obstacles = createObstacles(nextLobes, height, ox, oz);
      trunks = nextTrunks;
      skipSerial = opts.keptProxies?.()?.serial ?? -1;
      subjectHost = hostId = -1; attempt = -1; retry = 0;
      resetClose(); resetRecovery();
    },
    dispose() {
      keyRoot.removeEventListener('keydown', keyDown);
      keyRoot.removeEventListener('keyup', keyUp);
      keyRoot.removeEventListener('focusin', onFocus);
      keyRoot.defaultView?.removeEventListener('blur', stopNavigation);
      controls.removeEventListener('start', onStart);
      controls.removeEventListener('end', onEnd);
      dom.removeEventListener('wheel', onWheel, { capture: true });
      dom.removeEventListener('pointermove', onPointerMove);
      dom.removeEventListener('pointerdown', onPointerDown);
      controls.dispose();
    },
  };
}
