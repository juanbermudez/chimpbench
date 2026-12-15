// Creature layer: procedural, GPU-skinned chimpanzees with crossfaded
// per-action animation, paired social poses, infant carrying, climbing and
// nesting, plus the overlays that make interactions legible (selection,
// perception, social links, labels, vocal and interaction FX, nests, prey).
// Reads World; never writes it.
import * as THREE from 'three';
import type { Action, BodyPercept, Chimp, Quality, World } from '../types';
import { buildChimpGeometry, chimpField } from './creatures/body';
import { heroGeometryFromScene, loadHeroChimpAsset } from './creatures/hero-gltf';
import { LEGACY_HERO_ID, heroV2Entry, requestHero, type ArtAssetManager, type Compression } from './assets';
import { CHIMP_FAMILIES, createC3HeroBinder, selectChimpFamily, type C3HeroBinder } from './creatures/c3-hero-binder';
import type { ChimpFamily } from './creatures/body-hero';
import { FD, createFaceDrive } from './creatures/face';
import type { ChimpV2Bindings } from './webgpu/tsl-chimp';
import { createChimpMaterials, createSilhouetteMaterial } from './creatures/material';
import { PORTRAIT_LAYER, type PortraitSubject } from './creatures/portrait';
import {
  B, LIMB, PI, OFFSET, POSE_SIZE, ROW, ROW_TEXELS, boneWorldAt, computeMorph, copyPose, createFK, createMorph, createPose,
  createBendHint, GRASP_IN, graspSupport, lowestPointTo, solveFK, solveLimbs, solveTrunk, writeSkinAt, type BendHint, type FKState, type Morph, type Pose,
} from './creatures/rig';
import { socialPose, transferLoad, CALL_BASE, CLIPS, GROOMEE, GROOM_LAP, PROP, Pw, callOverAt, cradle, cradleFor, groomeePostureAt, groomerRole, vocalOverlayAt, type Gait, type PoseCtx } from './creatures/poses';
import { callAge, callJoin, callNumber } from './creatures/call';
import { linearRGB, mixRGB, preToneMapped, vividColor } from './creatures/util';
import { LIMB_TIP, createProps } from './creatures/props';
import { createSelection } from './creatures/selection';
import { createCues, collectCuesAt, stepRollAt, createSocial } from './creatures/social';
import { createLabels } from './creatures/labels';
import { nearestOnScreen } from './creatures/pick';
import { createFX } from './creatures/fx';
import { createNests } from './creatures/nests';
import { createRemains } from './creatures/remains';
import { createPrey } from './creatures/prey';
import { perf, perfEnd, perfNow } from '../perf';
import { HIST, TICK_HOURS, createPlayback, createTrack, relocationJump2, type Track } from './creatures/playback';
import { ABOUT_MAX_RATE, ABOUT_TICKS, ARRIVED_M, BODY_SIGN, PATH_MOVING_MPS, SHUFFLE_SHARE, SKIP_TICKS, Way, actChanged, movingMps, createActTrack, pushAct, startUnseen, type ActTrack, type BodyState, type DrawnAct } from './creatures/drawn';
import {
  DEPART_RADIUS_M, DEPART_WINDOW_TICKS, GONE_EPS, Gaze, Phase, THINK_SCAN_S, beatPhase, createBeat, deliberating, departFirst, departFollowers, departNearestFollower, departRank, firstMove,
  LATE_MAX_TICKS, gazeFor, lateTarget, ownsStep, staggerGap,
  realSeconds, restedBefore, runnerUp, startTime, stepLate, type Beat,
} from './creatures/beat';
import { Posture, intention, postureOf } from './creatures/intention';
import { BR, GC, GROOM_CONTACT, SCRATCH_BELLY, SCRATCH_CUT_MOVING_S, SCRATCH_CUT_S, createBreath, createIdleCtx, groomContactPrims, groomPlace, handHolds, idleFace, idleOverlay, mayScratch, scratchWristAt, seatIdles, stepBreath, writeBreathAt } from './creatures/idle';
import { LID_MAX, RIDER_COAT, bodyChannels, createChannels, type BodyChannels } from './creatures/bodystate';
import { bodyStateOf } from '../simulation';
import { paramsOf } from '../sim/params';
import { sampleSmoothAt } from './creatures/motion';
import { GAITS, RELEASE_TAU, Regime, advancePhaseAt, createLock, replanSwingAt, resetLock, solveClimbAt, solveGaitAt, stepAccelPitchAt, stepLockAt, type ContactLock, type GaitSolve } from './creatures/gait';
import { referenceRate, smallMapPace } from './creatures/pace';
import {
  BLINK_SLOW, IDLE, SCRATCH, applyInertiaAt, blinkAtArr, createAttention, createBlink, createEarFlick, createIdle, createInertia, idleBit, idleCancel, idleLeanAt, idleSpend, idleStepAt,
  chestDriver, createHeadLag, stepHeadLagAt, riderEnvelope, constrainRider,
  scanAngles, selectAttentionAt, springStepAt, startInertiaAt, type AttnCand, type Attention, type Blink, type Idle, type Inertia,
} from './creatures/secondary';
import { POINT, type PoseSnapshot } from './env/camera-rules';
import type { KeepCandidate } from './env/occluders';
import type { LimbInfo, SupportLoads } from './env/env-contract';
import { createTreeIndex, type TreeIndex } from './creatures/tree-index';
import { CROWN_JUMP_M, NEST_BUILD_S, PERCH, applyBranchOffset, attachEase, boughStem, branchOffsetScratch, clamberSpeedAt, crownStepAt, nestArrive, nestProgress, nestTurnReset, nestTurnState, nestTurnStep, pairReach, perchBout, perchLies, perchPosture, seatAllowed, seatGroups, slewHeading, stepAttachAt, type BranchOffset, type BranchOffsetScratch, type NestTurnState, type SeatPairs } from './creatures/perch';
import { endHeard, heardTakesHead, listening } from './creatures/heard';
import {
  Listen, PatrolCode, RELEASE_BRISTLE_TAU, RELEASE_DRUM_REACH, RELEASE_WINDOW_H, backSide, createFileCue, createPatrolLook, fileCue, listenVariant,
  patrolClip, patrolLook, patrolTension, phasedParties, stepLeg, type PatrolClip,
} from './creatures/patrol';
import { G, createGirdle, resetGirdle, shoulderRhythmAt, springAt, type GirdleState } from './creatures/girdle';
import {
  CS, CS_STRIDE, FRAME, GIRDLE_OUT, HL_GIRDLE, NORMAL_MAX, PLANE_OUT, PLANT, REACH, applyGirdleSolve, beginContactFrame, clearContacts,
  createContactCache, createContactSurface, liftOff, plantLimb, predictTouchdown, reachCheck, supportPlane, twoGirdle,
  type ContactCache, type ContactSurface, type GroundQueries,
} from './creatures/contact';
import { applyRotInertiaEuler, clearRotInertia, createRotInertia, rotActive, startRotInertiaAt, stepRotInertiaAt, type RotInertia } from './creatures/rotinert';
import { clingRootAt, createCling, furTargetAt, resetCling, stepClingAt } from './creatures/cling';
import { createLand, leapNeeded, leapPoint, startLanding, stepLandingAt } from './creatures/leap';
import { GB, GE, GI, createGaze, resetGaze, stepGazeBody, stepGazeEyes, writeGaze, type Gaze as GazeState } from './creatures/gaze';
import {
  EVENT, NO_LIMB, beginLoads, beginSnapshot, commitSlotWake, createKineticBank, createRowInput, createSnapshotInput, createSupportInput,
  emitEventBursts, emitWakes, emitWater, finishSnapshot, publishRow, publishSupport, type KineticBank,
} from './creatures/kinetic';

const K_PI_ROOT = PI.root, K_PI_IK = PI.ik, K_PI_CONTACT = PI.contact, K_PI_GROUND = PI.ground;
const K_PI_MOUTH = PI.mouth, K_PI_FUNNEL = PI.funnel, K_PI_GRIN = PI.grin, K_PI_COVER = PI.upperTeethCover;
const K_PI_BRISTLE = PI.bristle, K_PI_EYES = PI.eyes, K_PI_LOOK = PI.look, K_PI_BROW = PI.brow, K_PI_PRESS = PI.press;
const K_ROW_TEXELS = ROW_TEXELS, K_POSE_SIZE = POSE_SIZE;
const K_ROW_P0 = ROW.P0, K_ROW_P1 = ROW.P1, K_ROW_P2 = ROW.P2, K_ROW_P3 = ROW.P3, K_ROW_P4 = ROW.P4, K_ROW_P5 = ROW.P5, K_ROW_P6 = ROW.P6;
const K_B_HIPS = B.hips, K_B_SPINE = B.spine, K_B_CHEST = B.chest, K_B_NECK = B.neck, K_B_HEAD = B.head;
const K_B_JAW = B.jaw, K_B_LIPU = B.lipU, K_B_LIPL = B.lipL, K_B_BROW = B.brow;
const K_HIST = HIST, K_TICK_HOURS = TICK_HOURS, K_SKIP_TICKS = SKIP_TICKS, K_SHUFFLE_SHARE = SHUFFLE_SHARE;
const K_ABOUT_MAX_RATE = ABOUT_MAX_RATE, K_ABOUT_TICKS = ABOUT_TICKS, K_ARRIVED_M = ARRIVED_M;
const K_BLINK_SLOW = BLINK_SLOW, K_LID_MAX = LID_MAX, K_RIDER_COAT = RIDER_COAT;
const K_NORMAL_MAX = NORMAL_MAX, K_CS_STRIDE = CS_STRIDE, K_RELEASE_BRISTLE_TAU = RELEASE_BRISTLE_TAU;
const K_LOD_FADE = 0.25, K_HERO_ENTER_PX = 420, K_HERO_EXIT_PX = 380, K_HERO_STEAL = 1.25, K_HERO_STEAL_S = 0.5;

function _clamp(x: number, a: number, b: number): number { return x < a ? a : x > b ? b : x; }
function _smoothstep(a: number, b: number, x: number): number { const t = _clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function _damp(c: number, t: number, r: number, dt: number): number { return c + (t - c) * (1 - Math.exp(-r * dt)); }
function _hash01(id: number, salt = 0): number {
  let h = Math.imul((id | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(salt + 0x632be5ab, 0xc2b2ae35);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
function _hyp2(x: number, y: number): number { return Math.sqrt(x * x + y * y); }
function _hyp3(x: number, y: number, z: number): number { return Math.sqrt(x * x + y * y + z * z); }
const ROT_IN = new Float64Array(3);
function _rotQ(q: Float32Array, out: Float32Array, o: number): void {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3], vx = ROT_IN[0], vy = ROT_IN[1], vz = ROT_IN[2];
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  out[o] = vx + qw * tx + qy * tz - qz * ty;
  out[o + 1] = vy + qw * ty + qz * tx - qx * tz;
  out[o + 2] = vz + qw * tz + qx * ty - qy * tx;
}

export function proxyRow() {
  return { id: -1, hostTree: -1, size: 0, carried: false, low: false, ageS: Infinity, points: new Float64Array(27) };
}

const PAIR_BONES = [B.hips, B.spine, B.chest, B.neck, B.head];
const GROOM_BONES = [...PAIR_BONES, B.uarmL, B.uarmR];
export function groomSnapshot() {
  return { x: -0, y: -0, z: -0, size: -0, joints: new Float32Array(3 * GROOM_BONES.length) };
}
/** Capture only grooming partners, before either side of a mutual pair moves.
 * Store rotated offsets separately from the large world-space origin. */
export function captureGroomPose(out: ReturnType<typeof groomSnapshot>, a: Pick<Anim, 'bx' | 'by' | 'bz' | 'morph' | 'bodyQ' | 'fk' | 'lift'>) {
  out.x = a.bx; out.y = a.by; out.z = a.bz; out.size = a.morph.size;
  for (let i = 0; i < GROOM_BONES.length; i++) {
    const o = 3 * GROOM_BONES[i], p = a.fk.p;
    ROT_IN[0] = p[o]; ROT_IN[1] = p[o + 1] + a.lift; ROT_IN[2] = p[o + 2];
    _rotQ(a.bodyQ, out.joints, i * 3);
  }
}
const proxyBones = [B.hips, B.spine, B.chest, B.head, B.handL, B.handR, B.footL, B.footR];
const proxyP = new Float32Array(3), proxyQ = new Float32Array(4);
// An animal's body origin and ground lift (x, y, z, lift) for the rig's per-frame entry points (boneWorldAt,
// writeSkinAt): numbers handed over in an array, because V8 boxes each loose one it passes to a call it has not inlined.
const AT = new Float64Array(4), LOW = new Float64Array(1);
type BodyAt = { bx: number; by: number; bz: number; lift: number };
function at(a: BodyAt) { AT[0] = a.bx; AT[1] = a.by; AT[2] = a.bz; AT[3] = a.lift; return AT; }
/** The same with the origin at zero: a bone relative to the body's origin, lift included. */
function atLift(a: BodyAt) { AT[0] = 0; AT[1] = 0; AT[2] = 0; AT[3] = a.lift; return AT; }

export function packProxyRow(row: ReturnType<typeof proxyRow>, a: Pick<Anim,
  'id' | 'carry' | 'morph' | 'clip' | 'poseAge' | 'fk' | 'bodyQ' | 'bx' | 'by' | 'bz' | 'lift' | 'head'>, host: number) {
  row.id = a.id; row.hostTree = host; row.size = a.morph.size; row.carried = !!a.carry; row.ageS = a.poseAge;
  row.low = LYING.has(a.clip) || a.head.y - a.by < 0.65 * row.size;
  const p = row.points;
  for (let i = 0; i < proxyBones.length; i++) {
    if (i * 3 === POINT.head) { p[POINT.head] = a.head.x; p[POINT.head + 1] = a.head.y; p[POINT.head + 2] = a.head.z; }
    else {
      boneWorldAt(a.fk, a.bodyQ, atLift(a), proxyBones[i], proxyP, proxyQ);
      p[i * 3] = a.bx + proxyP[0]; p[i * 3 + 1] = a.by + proxyP[1]; p[i * 3 + 2] = a.bz + proxyP[2];
    }
  }
  p[POINT.origin] = a.bx; p[POINT.origin + 1] = a.by; p[POINT.origin + 2] = a.bz;
}

export function clearCover(a: Pick<Anim, 'out' | 'inert' | 'outVel' | 'prevOut'>) {
  const i = K_PI_COVER;
  a.out.v[i] = a.outVel[i] = a.prevOut[i] = 0;
  a.inert.coef.fill(0, 7 * i, 7 * i + 7);
}

export function writeCover(data: Float32Array, slot: number, pose: Pose) {
  data[(slot * K_ROW_TEXELS + K_ROW_P5) * 4 + 3] = pose.v[K_PI_COVER];
}
/**
 * Zero an animal's environment block (ROW.ENV0 to the end of its row). The block is the environment's to fill; this
 * layer only guarantees it is 0 when a slot is handed out, so a new animal never shows the last one's values.
 */
export function clearEnvRow(data: Float32Array, slot: number) {
  data.fill(0, (slot * ROW_TEXELS + ROW.ENV0) * 4, (slot + 1) * ROW_TEXELS * 4);
}

export interface CreatureContext {
  scene: THREE.Scene; world: World; container: HTMLElement;          // container: for the DOM label overlay
  groundHeight(x: number, z: number): number;
  treeAnchor(treeId: number, out: THREE.Vector3): boolean;          // rendered crown point for nests and climbing
  /** Optional: a point on top of a crown branch (seed picks one per animal). Falls back to treeAnchor. */
  branchAnchor?(treeId: number, seed: number, out: THREE.Vector3, outAxisRadius?: THREE.Vector4, outCenter?: THREE.Vector3): boolean;
  /** Optional (E/1 GroundQueries): multi-surface height, normal, kind, object id, waterY and solidY at (x, z). */
  contactSurface?(x: number, z: number, out: ContactSurface): boolean;
  /** Optional (E/1 GroundQueries): standing puddle water depth (m) at (x, z). */
  puddleDepth?(x: number, z: number): number;
  /** Optional (E/1 WoodQueries): limb index and perch parameter u along the selected crown branch. */
  limbInfo?(treeId: number, seed: number, out: LimbInfo): boolean;
  /** Optional (E/1 WoodQueries): branch sway/deflection offset at u along the selected crown branch. */
  branchOffset?: BranchOffset;
  waterLevelAt?(x: number, z: number): number;
  /** Optional: trunk axis (x, z) and bark radius (w) at height y. Falls back to a radius from the tree height. */
  trunkAt?(treeId: number, y: number, out: THREE.Vector4): boolean;
  /** Optional (stage W11): the point on the axis of the tree's drawn crown limbs nearest (x, y, z), with the limb's
   * radius there in out.w, so that a pair's bough can be joined to the tree. False when the tree has no drawn limbs. */
  limbNear?(treeId: number, x: number, y: number, z: number, out: THREE.Vector4): boolean;
  /** Optional (stage W11): the colour the tree's limbs read as, linear RGB, for the bough and the perch stick. */
  barkColor?(treeId: number, out: THREE.Color): boolean;
  /** Optional: nearest waterline point (drinkers lean over the water instead of drinking ~2 m from it); into, when given,
   * receives the unit direction from it into the water (stage W14). */
  waterEdge?(x: number, z: number, out: THREE.Vector3, into?: THREE.Vector3): boolean;
  /** Optional: a ripple source on the water surface (drinking lips, wading limbs); strength 0..1. */
  ripple?(x: number, z: number, strength: number): void;
  /** Filled in by the layer: bucketed nearest-tree lookups (the field profile has ~43,000 trees). */
  trees?: TreeIndex;
  /** Optional: the art asset manager. With it the close-up model comes through the manifest: a version 2 family file
   * when there is one, the version 1 file only otherwise. Without it (a standalone host such as the lookdev harness)
   * the version 1 file is fetched directly. */
  assets?: ArtAssetManager;
  /** Optional: device block-compression capabilities for C3 v2 shared texture array routing (defaults to WebP fallback). */
  compression?: Compression;
}
type SupportQuery = Pick<CreatureContext, 'groundHeight' | 'waterLevelAt'>;
function surface(ctx: SupportQuery, x: number, z: number) {
  const level = ctx.waterLevelAt?.(x, z);
  return level !== undefined && Number.isFinite(level) ? level : ctx.groundHeight(x, z);
}
export function rainEdge(c: ReturnType<typeof createCues>, actor: number, x: number, y: number, z: number, size: number, ctx: SupportQuery, visible: boolean) {
  const level = ctx.waterLevelAt?.(x, z), wet = level !== undefined && Number.isFinite(level);
  const base = wet ? level : ctx.groundHeight(x, z), gap = y - base;
  if (!c.spent && c.released && c.rain.time <= 1 && gap < c.lastGap && Number.isFinite(c.lastGap) && Math.abs(gap) <= 0.05 * size) {
    c.spent = true;
    const e = c.impact;
    e.pending = visible; e.id = c.rain.episode; e.actor = actor; e.x = x; e.y = base; e.z = z; e.wet = wet;
  }
  c.lastGap = gap;
}

export function branchFrame() {
  return { tree: -1, valid: false, axisRadius: new THREE.Vector4(), center: new THREE.Vector3(), top: new THREE.Vector3(),
    axis: new THREE.Vector3(), normal: new THREE.Vector3(), lateral: new THREE.Vector3(), pitch: 0, yaw: 0, u: 0.5, limbIndex: -1 };
}
type BranchFrame = ReturnType<typeof branchFrame>;
const BRANCH_SCRATCH: BranchOffsetScratch = branchOffsetScratch();
const LIMB_INFO_SCRATCH: LimbInfo = { ax: 0, ay: 0, az: 0, radius: 0, bx: 0, by: 0, bz: 0, lobeRadius: 0, u: 0.5, tipRadius: 0, objSlot: -1, limbIndex: -1 };

export function readBranch(ctx: Pick<CreatureContext, 'branchAnchor' | 'limbInfo' | 'branchOffset'>, f: BranchFrame, tree: number, seed: number,
  heading: number, dx: number, dy: number, dz: number, skipOffset = false) {
  const { axisRadius: r, center, top, axis, normal, lateral } = f;
  const prior = f.valid && tree === f.tree ? f.yaw : heading;
  f.tree = tree; f.valid = false; f.pitch = 0; f.yaw = heading; f.u = 0.5; f.limbIndex = -1;
  r.set(0, 0, 0, 0); center.setScalar(NaN); top.setScalar(NaN);
  if (!ctx.branchAnchor?.(tree, seed, top, r, center) || !Number.isFinite(top.lengthSq())) return false;
  axis.set(r.x, r.y, r.z);
  if (!(r.w > 0) || !Number.isFinite(r.lengthSq() + center.lengthSq()) || axis.lengthSq() < 1e-12) return true;
  axis.normalize();
  if (Math.abs(axis.y) > 0.9) return true;
  const motion = axis.x * dx + axis.y * dy + axis.z * dz;
  const sign = Math.abs(motion) > Math.max(0.0001, 0.25 * _hyp3(dx, dy, dz)) ? motion : axis.x * Math.sin(prior) + axis.z * Math.cos(prior);
  if (sign < 0) axis.negate();
  normal.set(0, 1, 0).addScaledVector(axis, -axis.y).normalize();
  lateral.crossVectors(normal, axis).normalize();
  top.copy(center).addScaledVector(normal, r.w + 0.04);
  f.yaw = Math.atan2(axis.x, axis.z); f.pitch = -Math.asin(axis.y); f.valid = true;
  if (ctx.limbInfo?.(tree, seed, LIMB_INFO_SCRATCH)) { f.u = LIMB_INFO_SCRATCH.u; f.limbIndex = LIMB_INFO_SCRATCH.limbIndex; }
  if (!skipOffset && ctx.branchOffset) applyBranchOffset(f, tree, seed, f.u, ctx.branchOffset, BRANCH_SCRATCH);
  return true;
}

export function branchContact(f: BranchFrame, target: THREE.Vector3, pad: number, size: number) {
  if (!f.valid) return false;
  const { axis, center, normal, lateral } = f;
  const x = target.x - center.x, y = target.y - center.y, z = target.z - center.z;
  const u = x * axis.x + y * axis.y + z * axis.z;
  if (Math.abs(u) > 0.25 * size) return false;
  const n = Math.max(0.001, x * normal.x + y * normal.y + z * normal.z);
  const l = _clamp(x * lateral.x + y * lateral.y + z * lateral.z, -n, n);
  const k = (f.axisRadius.w + pad) / _hyp2(n, l);
  target.copy(center).addScaledVector(axis, u).addScaledVector(normal, k * n).addScaledVector(lateral, k * l);
  return true;
}

type Support = 'unknown' | 'ground' | 'trunk' | 'branch';
type TransferPhase = 'idle' | 'reach' | 'load' | 'release';
export function createTransfer() {
  return { support: 'unknown' as Support, from: 'unknown' as Support, to: 'unknown' as Support, phase: 'idle' as TransferPhase,
    tree: -1, elapsed: 0, duration: 0, mask: 0, lead: 0, trail: 0, weight: 0, load: 0, hold: 0,
    outgoing: new Float64Array(12), incoming: new Float64Array(12), save: new Float32Array(20) };
}
type Transfer = ReturnType<typeof createTransfer>;

function _stableSupport(t: Transfer, height: number, bark: boolean, seated: boolean): Support {
  if (height < 0.28) return 'ground';
  if (height <= 0.32 && t.support !== 'unknown') return t.support;
  if (bark) return 'trunk';
  if (seated) return 'branch';
  return t.support;
}
export function stableSupport(t: Transfer, height: number, bark: boolean, seated: boolean): Support {
  return _stableSupport(t, height, bark, seated);
}

function _stepTransfer(t: Transfer, next: Support, tree: number, dt: number, cut: boolean) {
  if (cut || next === 'unknown' || t.support === 'unknown' || tree >= 0 && t.tree >= 0 && tree !== t.tree ||
      next !== t.support && next !== 'trunk' && t.support !== 'trunk') {
    t.support = t.from = t.to = next; t.tree = tree; t.phase = 'idle'; t.mask = t.elapsed = t.load = t.weight = t.hold = 0;
    return false;
  }
  if (dt <= 0) return false;
  if (tree >= 0) t.tree = tree;
  const start = next !== t.support;
  if (start) {
    t.from = t.support; t.support = t.to = next;
    const down = next === 'ground' || t.from === 'branch';
    t.lead = down ? LIMB.legR : LIMB.armR; t.trail = down ? LIMB.armL : LIMB.legL;
    t.mask = (1 << t.lead) | (1 << t.trail);
    t.duration = next === 'ground' ? 0.32 : t.from === 'ground' ? 0.36 : 0.44;
    t.elapsed = 0; t.phase = 'reach';
  } else if (t.phase === 'idle') return false;
  t.elapsed += dt;
  const u = t.elapsed / t.duration;
  t.phase = u >= 1 ? 'idle' : u < 0.30 ? 'reach' : u < 0.70 ? 'load' : 'release';
  t.weight = _smoothstep(0, 0.30, u) * (1 - _smoothstep(0.80, 1, u));
  t.hold = 1 - _smoothstep(0.70, 1, u);
  t.load = _smoothstep(0.30, 0.70, u) * t.hold;
  if (u >= 1) { t.mask = 0; if (next === 'ground') t.tree = -1; }
  return start;
}
export function stepTransfer(t: Transfer, next: Support, tree: number, dt: number, cut: boolean) {
  return _stepTransfer(t, next, tree, dt, cut);
}

export interface CreatureFrame {
  dt: number; elapsed: number; selectedId: number | null; simRate: number; camera: THREE.Camera;
  /** Requested ecological seconds per real second, unchanged by pauses or achieved throughput. */
  playbackRate: number;
  /** Fraction of the next 15 s tick the clock has already accrued (0..1); positions render between tick states. */
  subTick?: number;
  /** Viewport CSS size, filled in by the layer from a ResizeObserver (overlays must not read layout per frame). */
  viewW?: number; viewH?: number;
  daylight: number; rain: number; highlightTroopId: number | null;
  layers: { labels: boolean; social: boolean; perception: boolean };
  closeView: boolean;
  /** Render quality tier; gates contact planting (high: LOD0+1, medium: LOD0, low: off). Default 'high'. */
  quality?: Quality;
  /** False on a held shadow map. Older callers always refresh membership. */
  shadowUpdate?: boolean;
  /** Optional canopy lens (strategy view): centre x, y (NDC), radius z (NDC y units), strength w; aspect = width / height.
   * Animals inside it render without the x-ray fill (outline only where still occluded). */
  lens?: THREE.Vector4; aspect?: number;
  /** Optional: the animal under the cursor (what a click would select), −1 none; its label is highlighted. Absent: the
   * labels guess the hover from the pointer themselves (harness). */
  hoverId?: number;
  /** Optional: the animal the camera follows (its id), absent or -1 for none. It is first in line for the one hero
   * level (pickHero), ahead of the selected animal. */
  heroHint?: number;
  /** Optional (E/1): mounted environment window epoch. A change drops cached contact locks, object ids and normals. */
  epoch?: number;
  /** Optional (E/1): frame serial shared with EnvPasses.begin and EnvPasses.compute. */
  serial?: number;
  /** Optional (E/1): explicit cut (camera teleport or window mount) that resets dynamics, springs and kinetic history. */
  cut?: boolean;
  /** Optional (E/1): world XZ focus for kinetic table priority eviction (defaults to focal animal or camera XZ). */
  focusX?: number; focusZ?: number;
}
export interface CreatureLayer {
  picks: THREE.Object3D[];                                  // raycast targets, userData.chimpId
  /** Phase A (E/1): fill SupportLoads before EnvPasses.begin without running FK. */
  collectSupports(frame: CreatureFrame): SupportLoads;
  update(frame: CreatureFrame): void;
  /** Persistent kinetic publication bank (SupportLoads + KineticSnapshot). */
  readonly kinetic: KineticBank;
  /** Opt in only when the post-DoF target retains the resolved scene depth. */
  setOverlayPass?(postDof: boolean): void;
  renderOverlay?(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void;
  getPosition(id: number, out: THREE.Vector3): boolean;     // rendered position for camera follow
  getScale(id: number): number;
  /** Optional: up to out.length ground animals nearest (x, z) as (x, z, radius, 0), for understory parting. */
  bendSources?(x: number, z: number, out: THREE.Vector4[]): number;
  /** Drawn ground contacts, four floats each (world x, z, radius in metres, weight). Returns the count. */
  getGroundContacts?(out: Float32Array, max: number): number;
  keptProxies?(): PoseSnapshot | undefined;
  /**
   * Optional (keep-clear camera, docs/graphics-camera-plan.md §2.2): every rendered animal as a protected-target
   * candidate: body mid-point, radius 0.55 × body size, on-screen flag and NDC position, and the simulated tree it
   * climbs, drums on or perches in (hostTree, −1 none). Fills out[] (reused objects) and returns the count. Read-only.
   */
  keepClearCandidates?(out: KeepCandidate[], camera: THREE.Camera): number;
  /** Optional (the UI's snapshot, creatures/portrait.ts): point the portrait instance at an animal and report its head,
   * heading and size. False when the animal is not loaded, not posed yet or fading out. */
  portrait?(id: number, out: PortraitSubject): boolean;
  /** Optional: chimp id whose name label (padded hit box) contains (x, y) in viewport CSS px, else −1. */
  labelAt?(x: number, y: number): number;
  /** Optional: chimp id of the visible animal nearest (x, y) in viewport CSS px within max(radius, its on-screen
   * half-size), else −1; preferId (the hovered animal) wins close calls (creatures/pick.ts). */
  nearestAt?(x: number, y: number, camera: THREE.Camera, radius: number, preferId: number): number;
  /** Optional (stage W4, creatures/drawn.ts): the act the drawn body is in, and whether the simulation has begun a
   * newer one the body has not started. Fills out (the caller's object, reused) and returns false when the animal is
   * not drawn. Reads only. */
  drawnAct?(id: number, out: DrawnAct): boolean;
  /** Optional (the WebGPU scene, webgpu/tsl-chimp.ts): the row texture the bodies are skinned from, and the look and
   * x-ray values this layer writes each frame, for a front end that draws the same meshes with its own materials. */
  gpu?: {
    rows: THREE.DataTexture;
    look: ReturnType<typeof createChimpMaterials>['uniforms'];
    xray: { uOpacity: { value: number }; uViewport: { value: THREE.Vector2 }; uBias: { value: number }; uLine: { value: THREE.Color }; uFillK: { value: number }; uLens: { value: THREE.Vector4 }; uLensAspect: { value: number } };
  };
  /** Optional (Wave 3 C3): 4-family v2 hero binder (null when `ctx.assets` is absent). */
  readonly c3Binder?: C3HeroBinder | null;
  /** Optional (Wave 3 C3): committed live `lods[3]` v2 surface's `ChimpFamily`, or null when non-v2/offline/disposed. */
  heroFamily?(): ChimpFamily | null;
  /** Optional (Wave 3 C3): committed live `lods[3]` v2 surface's `ChimpV2Bindings`, or undefined when non-v2/offline/disposed. */
  heroBindings?(): ChimpV2Bindings | undefined;
  /** Optional (Wave 3 C3): outgoing dissolving `lods[3]` v2 surface's `ChimpFamily` during a cross-fade, else null. */
  outgoingHeroFamily?(): ChimpFamily | null;
  /** Optional (Wave 3 C3): outgoing dissolving `lods[3]` v2 surface's `ChimpV2Bindings` during a cross-fade, else undefined. */
  outgoingHeroBindings?(): ChimpV2Bindings | undefined;
  /** Optional (Wave 3 C3): exact `ChimpV2Bindings` for a live/outgoing v2 `lods[3]` mesh, else undefined. */
  bindingsForMesh?(mesh: THREE.Object3D | null | undefined): ChimpV2Bindings | undefined;
  /** Optional (Wave 3 C3): dedicated `<6,000`-vertex portrait bust for living chimp `id` (with standalone fallback), or null. */
  portraitBust?(id: number): THREE.BufferGeometry | null;
  /** Optional (Wave 3 C3): resolved `ChimpFamily` for living chimp `id`, or null when dead/removed/invalid/disposed. */
  portraitFamily?(id: number): ChimpFamily | null;
  dispose(): void;
}

const CAPACITY = 160;
export const LOD_FADE = K_LOD_FADE;           // seconds two LOD meshes overlap after a switch (G5 D7)
/** The hero level is entered above HERO_ENTER_PX and kept down to HERO_EXIT_PX. One animal in the world holds it
 * (pickHero): a rival takes the role from a hero that is neither followed nor selected only after it has been
 * HERO_STEAL times the hero's size for HERO_STEAL_S seconds. */
export const HERO_ENTER_PX = K_HERO_ENTER_PX, HERO_EXIT_PX = K_HERO_EXIT_PX, HERO_STEAL = K_HERO_STEAL, HERO_STEAL_S = K_HERO_STEAL_S;
/** Load priority of the close-up model in the asset manager: ahead of detail (tier 2) art, behind nothing a first look needs. */
export const HERO_ASSET_PRIORITY = 50;
/**
 * GP-5 is two limits on the colour triangles the layer submits (bodies and shell layers; shadows, props and the
 * portrait are not in it).
 *
 * Per focal animal: the one hero mesh, HERO_TRIANGLE_BUDGET. The version 1 model is 100,998; the version 2 model
 * (53,536 with its cards) lowers this in wave C3.
 *
 * Per shot: everything drawn while the hero mesh is on screen, HERO_SHOT_TRIANGLE_BUDGET. That is the hero's budget
 * once more for all that surrounds it: three level-0 neighbours (75,828), or a level-0 partner with its three shell
 * layers (101,104). Bodies are never dropped to meet it. Shell layers are what it is met with: the focal animal is
 * given its layers first, then its partner, as many as fit. The other neighbours share what is left, every one the
 * same number of layers, so theirs are the first to go and no one of them is singled out.
 */
export const HERO_TRIANGLE_BUDGET = 102_000, HERO_SHOT_TRIANGLE_BUDGET = 204_000;
/** allowHero false caps the animal at level 0 (wave C1: one hero in the world, so a close group costs one hero mesh,
 * not one per animal). */
function _selectLod(px: number, previous: number, ready: number, allowHero: boolean): number {
  const fine = previous === 0 || previous === 3;
  if ((ready & 1) && (px > 160 || (fine && px >= 135))) {
    return allowHero && (ready & 8) && (px > K_HERO_ENTER_PX || (previous === 3 && px >= K_HERO_EXIT_PX)) ? 3 : 0;
  }
  return (ready & 2) && (px > 55 || (previous !== 2 && px >= 45)) ? 1 : 2;
}
export function selectLod(px: number, previous: number, ready: number, allowHero = true) {
  return _selectLod(px, previous, ready, allowHero);
}

/** Who holds the one hero level, and the rival waiting to take it. */
export interface HeroPick { id: number; rival: number; rivalT: number }
export function createHeroPick(): HeroPick { return { id: -1, rival: -1, rivalT: 0 }; }

type HeroCandidate = Pick<Anim, 'id' | 'visible' | 'px' | 'lod'>;
/** Large enough to be drawn at the hero level if allowed: selectLod's own test, entry or the holder's hysteresis. */
function wantsHero(a: HeroCandidate, holder: number) {
  return a.px > HERO_ENTER_PX || (a.id === holder && a.lod === 3 && a.px >= HERO_EXIT_PX);
}
function setHero(state: HeroPick, id: number) {
  state.rival = -1; state.rivalT = 0;
  return state.id = id;
}

/**
 * Chooses the one animal allowed the hero level this frame and returns its id (-1 when nothing is visible). Called
 * once per frame after the pixel sizes are known. In order: the followed animal (hint), the selected animal, the
 * largest on screen (the lower id on a tie). The first two take the role only while they are large enough to use it,
 * so a small followed animal does not keep a large neighbour off the hero level. Among the rest a holder that is
 * using the level keeps it unless one rival stays HERO_STEAL times its size for HERO_STEAL_S seconds: two animals
 * of similar size walking past each other do not trade the mesh back and forth.
 */
function _pickHeroAt(state: HeroPick, anims: ArrayLike<HeroCandidate>, hint: number, selected: number, dtArr: Float64Array, dtIdx: number): number {
  let holder: HeroCandidate | null = null, byHint: HeroCandidate | null = null, bySelect: HeroCandidate | null = null, largest: HeroCandidate | null = null;
  for (let i = 0; i < anims.length; i++) {
    const a = anims[i];
    if (!a.visible) continue;
    if (a.id === state.id) holder = a;
    if (a.id === hint) byHint = a;
    if (a.id === selected) bySelect = a;
    if (!largest || a.px > largest.px || (a.px === largest.px && a.id < largest.id)) largest = a;
  }
  if (byHint && wantsHero(byHint, state.id)) return setHero(state, byHint.id);
  if (bySelect && wantsHero(bySelect, state.id)) return setHero(state, bySelect.id);
  if (!largest) return setHero(state, -1);
  if (!holder || !wantsHero(holder, state.id)) return setHero(state, largest.id);
  if (largest === holder || largest.px < K_HERO_STEAL * holder.px) { state.rival = -1; state.rivalT = 0; return state.id; }
  if (state.rival !== largest.id) { state.rival = largest.id; state.rivalT = 0; }
  state.rivalT += dtArr[dtIdx];
  return state.rivalT >= K_HERO_STEAL_S ? setHero(state, largest.id) : state.id;
}
const HERO_DT = new Float64Array(1);
export function pickHero(state: HeroPick, anims: ArrayLike<HeroCandidate>, hint: number, selected: number, dt: number): number {
  HERO_DT[0] = dt;
  return _pickHeroAt(state, anims, hint, selected, HERO_DT, 0);
}

/** True while an animal other than the hero is still drawn with the hero mesh (it holds the level or is fading out
 * of it). The new hero waits for it, so two hero meshes are never drawn together. */
export function heroLevelHeld(anims: ArrayLike<Pick<Anim, 'id' | 'visible' | 'lod' | 'lodFrom' | 'lodT'>>, heroId: number): boolean {
  for (let i = 0; i < anims.length; i++) {
    const a = anims[i];
    if (a.visible && a.id !== heroId && (a.lod === 3 || (a.lodFrom === 3 && a.lodT < LOD_FADE))) return true;
  }
  return false;
}

/** The body level the UI portrait is drawn from: the sculpted hero once it is the drawn hero (stage W6: its lids, nose
 * and ears read even at 176 px), else the finest of the procedural levels 0..2 loaded so far (the procedural hero is
 * finer than the picture needs and adds nothing it does not). */
export function portraitLevel(ready: number, heroAsset: boolean): number {
  return heroAsset && (ready & 8) ? 3 : ready & 1 ? 0 : ready & 2 ? 1 : 2;
}

type LodState = Pick<Anim, 'lod' | 'lodFrom' | 'lodT' | 'hadTips' | 'drainTips'>;

function _advanceLod(a: LodState, next: number, dt: number, fade: boolean): number {
  if (a.lod !== next) {
    const reversing = next === a.lodFrom && a.lodT < K_LOD_FADE;
    if (reversing || a.lodT >= K_LOD_FADE / 2) {
      a.lodFrom = a.lod;
      a.drainTips = a.hadTips;
    }
    a.lod = next;
    a.lodT = reversing ? K_LOD_FADE - a.lodT : 0;
  }
  a.lodT = fade ? (a.lodT + dt < K_LOD_FADE ? a.lodT + dt : K_LOD_FADE) : K_LOD_FADE;
  return a.lodT < K_LOD_FADE ? (1 - a.lodT / K_LOD_FADE > 0.001 ? 1 - a.lodT / K_LOD_FADE : 0.001) : 0;
}
export function advanceLod(a: LodState, next: number, dt: number, fade: boolean) {
  return _advanceLod(a, next, dt, fade);
}

/** Stage W6 (W6.3): the hero surface (procedural or sculpted asset) changes only when no visible animal is part way
 * into or out of the hero level, because a level change draws whatever slot 3 holds: swapping it mid-change would
 * replace the old surface at full weight. */
export function heroLodBusy(anims: ArrayLike<Pick<Anim, 'visible' | 'lod' | 'lodFrom' | 'lodT'>>): boolean {
  for (let i = 0; i < anims.length; i++) {
    const a = anims[i];
    if (a.visible && a.lodT < LOD_FADE && (a.lod === 3 || a.lodFrom === 3)) return true;
  }
  return false;
}

/** Stage W6 (W6.3): while the hero surface dissolves (at most LOD_FADE), no animal starts into or out of the hero
 * level; it keeps its level until the dissolve ends (hysteresis as before after that). */
export function holdHeroLod(current: number, next: number, heroFading: boolean): number {
  return heroFading && next !== current && (next === 3 || current === 3) ? current : next;
}

/** Signed Bayer threshold for the opaque skin. On close shots the meshes
 * can differ by several pixels. Bring the incoming one fully in before
 * dissolving the old one, so a silhouette mismatch never exposes the forest.
 * Shell tips still use the complementary weights for the whole transition. */
function _bodyLodFade(k: number, incoming: boolean, protect: boolean): number {
  if (!protect) return incoming ? -k : k;
  return incoming ? (1 - 2 * k < 0 ? 1 - 2 * k : 0) : (2 * k < 1 ? 2 * k : 1);
}
export function bodyLodFade(k: number, incoming: boolean, protect: boolean) {
  return _bodyLodFade(k, incoming, protect);
}

export function shellBuffer() {
  return { slots: new Float32Array(CAPACITY * 3), depth: new Float32Array(CAPACITY * 3),
    fades: new Float32Array(CAPACITY * 3), count: 0 };
}
type ShellBuffer = ReturnType<typeof shellBuffer>;

function emitShell(b: ShellBuffer, slot: number, n: number, sign: number) {
  for (let j = 1; j <= n; j++) {
    b.slots[b.count] = slot;
    b.depth[b.count] = j / n;
    b.fades[b.count++] = sign;
  }
}

type ShellSubject = LodState & Pick<Anim, 'slot' | 'visible' | 'fade' | 'carry' | 'px'>;
/** Full-body shell layers an animal asks for this frame (`k`: its level change, 0 when settled): none while it fades
 * out, rides or the quality is Low, three on High and one otherwise. heroShells false (the layer's default since wave
 * C1) asks for them at level 0 only: the hero mesh carries its own coat detail, and three more fur passes over an
 * animal that fills the screen were the largest single cost of a close orbit. */
function _shellLayersWanted(a: ShellSubject, k: number, q: Quality, heroShells: boolean): number {
  if (!a.visible || a.fade >= 0.01 || a.carry || q === 'low') return 0;
  const now = a.lod === 0 || (heroShells && a.lod === 3), from = k > 0 && (a.lodFrom === 0 || (heroShells && a.lodFrom === 3));
  return now || from ? (q === 'high' ? 3 : 1) : 0;
}
export function shellLayersWanted(a: ShellSubject, k: number, q: Quality, heroShells = true): number {
  return _shellLayersWanted(a, k, q, heroShells);
}

/**
 * Whose shell layers a shot with a hero keeps first: 0 the focal animal (the hero or the selected animal), 1 an
 * animal paired with it (its partner in a groom, a lap, a play bout: the two are looked at together), 2 anyone else.
 */
export function shellRank(a: Pick<Anim, 'id' | 'partnerId'>, heroId: number, selectedId: number, heroPartner: number, selectedPartner: number): 0 | 1 | 2 {
  if (a.id === heroId || a.id === selectedId) return 0;
  if (a.id === heroPartner || a.id === selectedPartner) return 1;
  return a.partnerId >= 0 && (a.partnerId === heroId || a.partnerId === selectedId) ? 1 : 2;
}

/** `layers` caps the body layers (the shot budget's grant). `cut` thins them out on their way to none or back
 * (0 whole, 1 gone), with the dither a level change gives the mesh that leaves, so a coat never pops. */
function _packShells(a: ShellSubject, fine: ShellBuffer, mid: ShellBuffer, k: number, q: Quality, close: boolean, heroShells: boolean, layers: number, cut: number) {
  a.hadTips = false;
  if (!a.visible || a.fade >= 0.01 || a.carry || q === 'low') { a.drainTips = false; return; }
  const now = a.lod === 0 || (heroShells && a.lod === 3), from = k > 0 && (a.lodFrom === 0 || (heroShells && a.lodFrom === 3));
  const maxL = q === 'high' ? 3 : 1, n = maxL < layers ? maxL : layers;
  if ((now || from) && n > 0 && cut < 1) emitShell(fine, a.slot, n, now && from || !k ? (cut > 0 ? 1 - cut : 0) : now ? -k : k);
  if (!close || q !== 'high') { a.drainTips = false; return; }
  if (a.lod === 1 && a.px > 250) {
    emitShell(mid, a.slot, 3, k ? -k : 0);
    a.hadTips = true;
  } else if (k && a.lodFrom === 1 && a.drainTips) emitShell(mid, a.slot, 3, k);
}
export function packShells(a: ShellSubject, fine: ShellBuffer, mid: ShellBuffer, k: number, q: Quality, close: boolean, heroShells = true, layers = 3, cut = 0) {
  _packShells(a, fine, mid, k, q, close, heroShells, layers, cut);
}

const DEAD_VISIBLE_HOURS = 24;   // carcasses stay about one ecological day, then fade (a stylization with no source; not used for an animal the simulation tracks a body for: Chimp.remains, stage ED)
const PLAYBACK_LAG_TICKS = 2;    // motion.ts needs a known sim sample on both sides of the drawn segment
// Moving-state hysteresis in body lengths per second, and the shortest a clip plays before another replaces it.
const MOVE_ENTER = 0.3, MOVE_EXIT = 0.18, CLIP_DWELL = 0.35;
const URGENT = new Set(['dead', 'carryVentral', 'carryDorsal', 'deadCarried']);
const LOCOMOTION = new Set(['walk', 'gallop', 'sneak', 'swagger', 'bipedWalk', 'clamber']);
const LYING = new Set(['sleep', 'dead', 'rest', 'defend', 'wrestle']);
const LOCOMOTION_FAST = new Set(['gallop', 'swagger']);
// Attention off (eyes shut or no control of the head) or damped (eyes half closed, clinging, building).
const ATTN_OFF = new Set(['sleep', 'dead', 'deadCarried']);
const ATTN_LOW = new Set(['carryVentral', 'nestBuild', 'groomee', 'shelter']);
// Stage W10: the stationary clips a listener holds for a moment when a long call reaches it (creatures/heard.ts).
// Not the contact pairs (wrestling, mating, embraces, fights), whose two bodies must keep time, nor a caller's own clip.
const HEARD_HOLD = new Set(['forage', 'groom', 'groomee', 'sitIdle', 'perch', 'stand', 'drink', 'rest', 'nurse', 'play', 'beg', 'share', 'guard']);
/** Inertialization time for a clip change (s): quick for gait changes and fights, slow into lying down. */
function transitionTime(from: string, to: string): number {
  // Drawing assumption: a full-body call transition gets one second before the amplitude-based extension.
  if (to === 'pantHoot' || from === 'pantHoot') return 1;
  if (LOCOMOTION.has(from) && LOCOMOTION.has(to)) return 0.25;
  if (to === 'attack' || to === 'defend' || to === 'charge' || from === 'attack') return 0.18;
  if (to === 'climb' || to === 'clingTrunk' || from === 'climb' || from === 'clingTrunk') return 0.22;
  if (LYING.has(to) || LYING.has(from)) return 0.55;
  if (to.startsWith('carry') || from.startsWith('carry')) return 0.4;
  return 0.3;
}
// Arm and leg base heights (unit space) of the ground stance: a contact counts as planted only near them.
const CONTACT_BASE = [0.13, 0.13, 0.08, 0.08];
// Actual wrist/ankle heights above the lowest ground probe (knuckle fingL2 = 0.1584, sole toeL = 0.079).
const CONTACT_H = [0.1584, 0.1584, 0.079, 0.079];

/** Read final FK positions from the same immutable rows used by the camera. The
 * vertical gate also rejects a lifted seat during blends and unreachable IK. */
export function writeGroundContacts(list: readonly Pick<Anim, 'id' | 'slot' | 'visible' | 'fade' | 'elevated' | 'carry' | 'posture' | 'out' | 'planted' | 'locks' | 'transfer'>[],
  rows: readonly ReturnType<typeof proxyRow>[], terrain: Pick<CreatureContext, 'groundHeight'>, out: Float32Array, max: number) {
  const limit = Math.min(Math.floor(max), Math.floor(out.length / 4));
  let n = 0;
  for (let i = 0; i < list.length && n < limit; i++) {
    const a = list[i], row = rows[a.slot];
    if (!a.visible || a.fade > 0.5 || a.carry || a.elevated > 0.05 || row.id !== a.id || a.out.v[PI.ground] < 0.5) continue;
    const p = row.points, s = row.size;
    for (let limb = -1; limb < 4 && n < limit; limb++) {
      const seat = limb < 0;
      if (seat ? a.posture !== Posture.seated :
          !a.planted || a.locks[limb].state !== 1 || a.transfer.mask & (1 << limb) || a.out.v[PI.contact + limb] <= 0.5) continue;
      const j = seat ? POINT.hips : POINT.handL + limb * 3;
      const x = p[j], z = p[j + 2];
      const gap = (p[j + 1] - terrain.groundHeight(x, z)) / s - (seat ? 0.13 : CONTACT_BASE[limb]);
      const weight = (1 - a.fade) * (1 - _smoothstep(0.025, 0.09, Math.abs(gap)));
      if (!(weight > 0)) continue;
      const o = n++ * 4;
      out[o] = x; out[o + 1] = z; out[o + 2] = (seat ? 0.19 : limb < 2 ? 0.078 : 0.105) * s; out[o + 3] = weight;
    }
  }
  return n;
}

/** Test the caster in light space, including off-camera bodies that project into
 * the receiver slice at low sun. The slot buffer only changes on membership changes. */
export function packShadowSlots(list: readonly Pick<Anim, 'slot' | 'bx' | 'by' | 'bz' | 'morph' | 'fade' | 'visible' | 'px'>[],
  slots: THREE.InstancedBufferAttribute, bounds: THREE.Frustum | null, _sphere: THREE.Sphere) {
  let count = 0, changed = false;
  const planes = bounds ? bounds.planes : null;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.fade > 0.5) continue; // same threshold as the depth pass
    if (planes) {
      const s = a.morph.size, cx = a.bx, cy = a.by + 0.5 * s, cz = a.bz, nr = -1.35 * s;
      let inside = true;
      for (let p = 0; p < 6; p++) {
        const pl = planes[p], n = pl.normal;
        if (n.x * cx + n.y * cy + n.z * cz + pl.constant < nr) { inside = false; break; }
      }
      if (!inside) continue;
    } else if (!a.visible && a.px <= 4) continue;
    if (slots.array[count] !== a.slot) {
      slots.array[count] = a.slot;
      changed = true;
    }
    count++;
  }
  if (changed) slots.needsUpdate = true;
  return count;
}

/** Per-animal crown, nest, bough, clamber, leap and drink state (kept in a sub-object so Anim stays <= 127 in-object properties in V8; GP-1). */
export interface AnimCrown {
  nestOk: boolean; nestX: number; nestY: number; nestZ: number; nestK: number;
  nestFor: number; nestDoneAt: number; nestRampT: number; nestRampK: number; nestTop: number;
  nt: NestTurnState; nestSlew: boolean; hs: { v: number }; nestWas: boolean;
  onBranch: boolean; up: boolean; seatHost: number; seatX: number; seatY: number; seatZ: number; seatFace: number;
  sx: number; sy: number; sz: number; seated: boolean; glide: number; perchRole: number; lies: boolean;
  gFrame: number; gx: number; gy: number; gz: number; gyaw: number; gt0: number; gt1: number;
  gOn: boolean; wasHost: boolean; g0: number; g1: number; gm: number; gr: number; gJoin: number;
  nursed: boolean; holdsBack: boolean;
  ownFrame: number; ownX: number; ownY: number; ownZ: number; ownYaw: number; ownLimb: boolean; ownTop: number; ownSrc: number; ownCut: number;
  cx: number; cy: number; cz: number; cFrame: number; qx: number; qy: number; qz: number;
  clamber: boolean; clamberK: number; clamberV: number; clamberD: number; clamberYaw: number; clamberPitch: number; crownH: number;
  deadCarried: boolean; deadDrop: boolean; dropX: number; dropZ: number; climbTree: number;
  drinkSimX: number; drinkSimZ: number; drinkOk: boolean; drinkX: number; drinkZ: number; drinkWet: boolean; drinkIx: number; drinkIz: number;
  leapActive: boolean; leapT: number; leapDur: number;
  leapX0: number; leapY0: number; leapZ0: number; leapX1: number; leapY1: number; leapZ1: number;
  landedFrame: number; waterY: number;
}
/** Per-animal appearance, hoot, transition-aux, patrol-aux and C2 biomechanics aux state (sub-object for V8 in-object property limit; GP-1). */
export interface AnimAux {
  fur: Float32Array; skin: Float32Array; gray: number; beard: number; bald: number; tuft: number; mottle: number;
  blinkAt: number; appearanceAt: number; deadAt: number;
  look: Float32Array; hasLook: boolean;
  prevCur: Float32Array; skip: Uint8Array; hold: Float32Array; holdMask: number;
  callBend: BendHint; callBendActive: boolean;
  dbg: { clipSwitches: number; moveToggles: number; replants: number };
  exert: number; riding: number; riderMode: number;
  hootUntil: number; hootT: number; hootN: number; hootArousal: number; hootJoin: number; hootK: number; hootOver: boolean;
  stateAt: number; breathPh: number; breathAmp: number; leanK: number; glanceId: number; bears: number;
  scrSite: number; scrSide: 0 | 1; scrT: number; scrFrom: number; scrCut: number;
  gazeYaw: number; gazeYawInit: boolean;
  earFlick: Float64Array; earOut: Float32Array;
  breath: Float64Array; accelState: Float64Array; prevSpeed: number;
  stanceMask: number; stanceEnded: number; replanMask: number;
  lastDPhase: number; stepDx: number; stepDz: number; prevLp: number; prevFlat: number;
  replanY0: Float64Array; replanY1: Float64Array;
  groomSiteN: number; groomPartner: number; groomValid: boolean;
  groomC0: Float64Array; groomC1: Float64Array;
  supTree: number; supLimb: number; supU: number;
  supTree0: number; supLimb0: number; supU0: number; supW0: number;
  supTree1: number; supLimb1: number; supU1: number; supW1: number;
  transferStepFrame: number; transferStartFrame: number; cutFrame: number;
  dragFrame: number; dragTipX: number; dragTipZ: number;
  relBristle: number; patrolAt: number;
  pIndex: number; pCount: number; pAhead: number; pBehind: number; pVariant: number; pSide: number;
  poseDt: number;
  /** Subframe contact/plane scratch: [0..6] prePlane, [7..10] preLockY, [11] preStance, [12] prevDropGoal, [13] prevPitchGoal, [14] floorY, [15] prePlaneValid. */
  subBuf: Float64Array;
}
/** Per-animal GP-1 static/stationary caches (sub-object for V8 in-object property limit). */
export interface AnimCache {
  h1: number; h2: number; h5: number; h13: number; h17: number; h19: number; h21: number; h29: number; h31: number;
  h41: number; h43: number; h44: number; h45: number; h46: number; h71: number; h87: number;
  reach: Float32Array; pickPrev: Float32Array;
  gCacheX: number; gCacheZ: number; gCacheH: number; gCacheA: number; gCacheSt: number; gCacheEp: number;
  gCacheG: number; gCacheP: number; gCacheR: number; gCacheW: number; gCacheSettled: boolean;
  limbSurfX: Float64Array; limbSurfZ: Float64Array; limbSurfY: Float64Array;
  appAge: number; appInj: number; appFur: number; appFace: number; appStage: string; appSex: string;
  treeVer: number; treeGId: number; treeGY: number; treeTopY: number;
}
/** Per-animal render + animation state. Exposed read-only to overlay modules. Kept <= 127 own properties for V8 in-object fast fields (GP-1). */
export interface Anim {
  id: number; slot: number; chimp: Chimp;
  morph: Morph; fk: FKState; cur: Pose; out: Pose; w: Pw; pick: THREE.Mesh;
  clip: string; clipT: number; role: number; gait: Gait | null; phase: number;
  x: number; y: number; z: number; heading: number; speed: number; vel: number; inited: boolean;
  refSpeed: number; moveSpeed: number; settle: number;
  track: Track; acts: ActTrack;
  act: Action; actTarget: number; way: number; tagWay: number;
  beat: Beat; late: number; intent: number; posture: number;
  trunkK: number; onTrunk: boolean;
  ox: number; oz: number;
  moving: boolean; stillT: number; fastGait: boolean; turnRate: number; climbDy: number; dist: number; strides: number;
  gs: GaitSolve; lapse: number; locks: ContactLock[]; drop: number; planted: boolean; bank: number;
  inert: Inertia; prevOut: Float32Array; outVel: Float32Array;
  attn: Attention; lk: { x: number; v: number }[]; lookW: number; eye: { x: number; v: number }[]; blink: Blink;
  branch: BranchFrame; transfer: Transfer; cues: ReturnType<typeof createCues>;
  headLag: ReturnType<typeof createHeadLag>; poseAge: number; posed: number;
  envelope: ReturnType<typeof riderEnvelope>; rs: { x: number; v: number }[];
  tx: number; tz: number; headingTarget: number;
  bodyQ: Float32Array; bx: number; by: number; bz: number; lift: number; elevated: number;
  carry: 0 | 1 | 2; carryBlend: number; carrierId: number; putDown: boolean; holds: boolean;
  bristle: number; dim: number; fade: number; mouth: number; grin: number;
  px: number; visible: boolean; lod: number; poseAccum: number; lastSkinFrame: number;
  hadTips: boolean; drainTips: boolean; lodFrom: number; lodT: number;
  head: THREE.Vector3; top: number; troopColor: string;
  partnerId: number; shellCut: number; paired: boolean; pairClip: string | null;
  drumTree: number;
  pCode: number; pSince: number; pPub: number; pPubAt: number;
  tg: BodyChannels; ch: { belly: number; flank: number; lid: number; arousal: number; fear: number; breath: number };
  idle: Idle; scratchK: number;
  girdle: GirdleState; cc: ContactCache; rotInert: RotInertia; gaze: GazeState;
  baseBy: number; planeG: number; planePitch: number; planeRoll: number;
  cr: AnimCrown; ap: AnimAux; ca: AnimCache;
}

const PASSIVE = new Set(['rest', 'groom', 'forage', 'travel', 'follow', 'consort', 'guard', 'share', 'beg', 'shelter', 'nurse', 'call', 'play']);
const DEFEND_OK = new Set(['submit', 'flee', 'rest', 'forage', 'groom', 'attack', 'play', 'travel', 'follow', 'beg', 'share', 'display', 'charge', 'pant-grunt', 'alarm', 'guard', 'consort', 'shelter', 'nurse']);

/** Retain the night fill floor. In daylight the sky and the shadowed key carry the coat. */
const CL_ARGS = new Float64Array(4);
export function setChimpLight(u: ReturnType<typeof createChimpMaterials>['uniforms'], day: number, close: number, rain: number, keyHeight = 1) {
  CL_ARGS[0] = day; CL_ARGS[1] = close; CL_ARGS[2] = rain; CL_ARGS[3] = keyHeight;
  setChimpLightAt(u, CL_ARGS);
}
function setChimpLightAt(u: ReturnType<typeof createChimpMaterials>['uniforms'], arg: Float64Array, prev?: Float64Array) {
  const day = arg[0], close = arg[1], rain = arg[2], keyHeight = arg[3];
  if (prev && prev[0] === day && prev[1] === close && prev[2] === rain && prev[3] === keyHeight) return;
  if (prev) { prev[0] = day; prev[1] = close; prev[2] = rain; prev[3] = keyHeight; }
  const rim = (0.02 + 0.05 * day) * (0.6 + 0.4 * close) * 0.5;
  const rc = u.uRim.value; rc.r = 0.95 * rim; rc.g = 0.94 * rim; rc.b = 0.92 * rim;
  const cr0 = 1.25 * rain;
  const clear = 1 - (cr0 < 0 ? 0 : cr0 > 1 ? 1 : cr0);
  let oh = (keyHeight - 0.16) / (0.58 - 0.16); if (oh < 0) oh = 0; else if (oh > 1) oh = 1;
  const overhead = oh * oh * (3 - 2 * oh);
  const fill = (0.175 + 0.21 * overhead * day * clear) * (0.65 + 0.35 * close);
  const skyglow = 0.17 * (1 - day) * close;
  const fc = u.uFill.value; fc.r = fill + 0.65 * skyglow; fc.g = 0.97 * fill + 0.85 * skyglow; fc.b = 0.92 * fill + skyglow;
  let rt = (rain - 0.2) / 0.6; if (rt < 0) rt = 0; else if (rt > 1) rt = 1;
  u.uSkyBounce.value = day * overhead * (0.06 + 2.1 * close * clear) + 0.35 * day * close * (rt * rt * (3 - 2 * rt));
  u.uExposure.value = 1.075 + 0.04 * close * (1 - day * (1 - clear));
}

let kernelsWarmed = false;

export function createCreatures(ctxIn: CreatureContext): CreatureLayer {
  const { scene, world } = ctxIn;
  let disposed = false;
  const treeIndex = createTreeIndex(() => world);
  const ctx: CreatureContext = { ...ctxIn, trees: treeIndex };
  const group = new THREE.Group();
  group.name = 'creatures';
  scene.add(group);

  // --- Body meshes: three LODs sharing one skinning texture and material.
  const mats = createChimpMaterials(CAPACITY);
  // Dedicated Double-only uniform wrappers so per-frame float writes never box on shared { value } Tagged maps (GP-1).
  {
    const mkF = (init: number) => { const u = { _d: 0, value: 0.5 }; u.value = init; return u; };
    mats.uniforms.uWet = mkF(mats.uniforms.uWet.value);
    mats.uniforms.uTime = mkF(mats.uniforms.uTime.value);
    mats.uniforms.uExposure = mkF(mats.uniforms.uExposure.value);
    mats.uniforms.uSkyBounce = mkF(mats.uniforms.uSkyBounce.value);
  }
  // Levels: 0 fine, 1 mid, 2 coarse, 3 hero (G5 D6: a finer surface for an animal filling much of the frame).
  const counts = new Int32Array(4);
  let ready = 0;
  const lods: THREE.InstancedMesh[] = [];
  type LodMesh = { mesh: THREE.InstancedMesh; slots: THREE.InstancedBufferAttribute; fades: THREE.InstancedBufferAttribute };
  const slotAttrs: THREE.InstancedBufferAttribute[] = [];
  const fadeAttrs: THREE.InstancedBufferAttribute[] = [];
  function makeLod(geometry: THREE.BufferGeometry, level: number) {
    if (level === 3) { offerHero('procedural', geometry); return; }
    const { mesh, slots, fades } = lodMesh(geometry, level);
    fadeAttrs[level] = fades;
    lods[level] = mesh; slotAttrs[level] = slots;
    group.add(mesh);
    ready |= 1 << level;
    if (level < 2) bindShell(shells[level].mesh.geometry, geometry);
  }
  function lodMesh(geometry: THREE.BufferGeometry, level: number): LodMesh {
    const slots = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY), 1);
    slots.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aSlot', slots);
    // Cross-fade weight per instance (0 = solid; ±k complementary dithers while two levels overlap).
    const fades = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY), 1).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aLodFade', fades);
    const mesh = new THREE.InstancedMesh(geometry, mats.material, CAPACITY);
    mesh.castShadow = false; mesh.receiveShadow = true;
    mesh.frustumCulled = false; // skinned in the vertex shader; bounds are per-animal
    mesh.count = 0;
    mesh.name = `chimps-lod${level}`;
    return { mesh, slots, fades };
  }
  // --- Stage W6 (O): the hero level (3) from two sources. The procedural hero comes from the worker (or the main-thread
  // fallback) as before; the sculpted asset (creatures/hero-gltf.ts, public/models/chimp-hero-adult.glb) is fetched
  // alongside it and, once it has passed its checks, takes the slot. Either may arrive first; without the asset (Node,
  // offline, a 404, a stale file) the procedural hero is drawn exactly as before. Both share the body material and
  // its program, and the asset's channels are the procedural ones, so every individual difference (age, sex, pigment,
  // swelling, tuft, graying, balding, blink, mouth, coat, grooming, wetness) draws on it unchanged and nothing compiles
  // when it arrives. The switch: one frame drawn with no instances uploads the new buffers, then every animal at the
  // hero level dissolves from the old surface into the new over LOD_FADE seconds (bodyLodFade, as at a level change;
  // at once with lodFade off). The old surface's GPU buffers are then freed; its arrays stay for debug.hero.prefer.
  const SC_ANIM_CLOCK = 0, SC_PB_RATE = 1, SC_LAST_RENDER_T = 2, SC_CUR_DT = 3, SC_CUR_SIM_RATE = 4,
    SC_CUR_SET_RATE = 5, SC_ANIM_RATE_NOW = 6, SC_CLOSE_K = 7, SC_XRAY_STRENGTH = 8, SC_LAST_ELAPSED = 9,
    SC_STATE_CLOCK = 10, SC_LAST_WORLD = 11, SC_CUR_DAYLIGHT = 12, SC_PERCH_YAW = 13, SC_HERO_FADE_T = 14,
    SC_SUB_TICK = 15, SC_DT = 16, SC_POSE_DT_ANIM = 17, SC_POSE_DT_REAL = 18, SC_NOW = 19, SC_ATTN_W = 20, SC_DT_ANIM = 21, SC_FAST = 22;
  const SC = new Float64Array(24);
  SC[SC_LAST_RENDER_T] = NaN; SC[SC_CUR_DT] = 1 / 60; SC[SC_CUR_SIM_RATE] = 60; SC[SC_CUR_SET_RATE] = 60;
  SC[SC_ANIM_RATE_NOW] = 1; SC[SC_CUR_DAYLIGHT] = 1; SC[SC_HERO_FADE_T] = K_LOD_FADE; SC[SC_LAST_WORLD] = world.time;
  const G_ARGS = new Float64Array(14), INV_IN = new Float64Array(3), BF_IN = new Float64Array(4);
  const CAM_PREV = new Float64Array(14);
  CAM_PREV[0] = NaN;

  const heroGeo: { procedural: THREE.BufferGeometry | null; asset: THREE.BufferGeometry | null } = { procedural: null, asset: null };
  const heroMeshes = new Map<THREE.BufferGeometry, LodMesh>();
  // Geometries owned by c3Binder (disposed solely by c3Binder.dispose()) vs committed v2 surface family & slot ownership.
  const c3Geos = new WeakSet<THREE.BufferGeometry>();
  const c3GeoFamily = new WeakMap<THREE.BufferGeometry, ChimpFamily>();
  const c3GeoSlot = new WeakMap<THREE.BufferGeometry, ChimpFamily>();
  let heroOut: LodMesh | null = null, heroNext: LodMesh | null = null;
  const heroPick = createHeroPick();
  const c3Binder: C3HeroBinder | null = ctx.assets
    ? createC3HeroBinder({
      assets: ctx.assets,
      compression: ctx.compression ?? { bc: false, etc2: false, astc: false },
      priority: HERO_ASSET_PRIORITY,
    })
    : null;
  const c3ExtraDrive = createFaceDrive();
  const c3WriteFace = c3Binder ? c3Binder.writeFaceFromPose : null;
  const C3_FAM_BIT: Record<ChimpFamily, number> = { 'adult-male': 1, 'adult-female': 2, juvenile: 4, infant: 8 };
  // Manifest routing state: defer C3 family requests until manifest confirms v2 entries exist; legacy-only
  // manifests stay on the single legacy `requestHero` owner with zero C3 family requests and zero F0..F6 writes.
  let c3ManifestMode: 'pending' | 'v2' | 'legacy' = ctx.assets ? 'pending' : 'legacy';
  let c3DeferredMask = 0;
  let c3RequestedMask = 0;
  let c3FacsActive = false;
  let desiredHeroFamily: ChimpFamily | null = null;
  let lastDesiredHeroId = -1;
  let lastDesiredHeroAnim: Anim | undefined = undefined;
  let legacyHeroRequested = false;

  function familyOfChimp(c: Chimp): ChimpFamily {
    const age = c.age ?? 20;
    return age < 4 ? 'infant' : age < 11 ? 'juvenile' : c.sex === 'female' ? 'adult-female' : 'adult-male';
  }
  function hasPromotedV2(): boolean {
    if (!c3Binder || c3ManifestMode !== 'v2') return false;
    for (let i = 0; i < CHIMP_FAMILIES.length; i++) {
      const a = c3Binder.active(CHIMP_FAMILIES[i]);
      if (a && a.kind === 'v2') return true;
    }
    return false;
  }
  function requestC3Family(fam: ChimpFamily): boolean {
    if (!c3Binder || disposed || c3ManifestMode === 'legacy') return false;
    const bit = C3_FAM_BIT[fam];
    if (c3ManifestMode === 'pending') {
      c3DeferredMask |= bit;
      return false;
    }
    if ((c3RequestedMask & bit) !== 0) return false;
    c3RequestedMask |= bit;
    c3Binder.requestFamily(fam);
    return true;
  }
  function cancelHeroNext(): void {
    if (!heroNext) return;
    const staged = heroNext;
    heroNext = null;
    if (staged === heroOut || staged.mesh === lods[3]) return;
    staged.mesh.count = 0;
    staged.mesh.visible = false;
    if (staged.mesh.parent === group) group.remove(staged.mesh);
  }
  function retireHeroMesh(lod: LodMesh): void {
    lod.mesh.count = 0;
    lod.mesh.visible = false;
    if (!c3Geos.has(lod.mesh.geometry)) group.remove(lod.mesh);
  }
  function offerHero(kind: 'procedural' | 'asset', geometry: THREE.BufferGeometry) {
    if (disposed) { geometry.dispose(); return; }
    const prev = heroGeo[kind];
    if (prev && prev !== geometry) {
      const prevLod = heroMeshes.get(prev);
      if (prevLod) {
        if (heroNext === prevLod) cancelHeroNext();
        if (heroOut === prevLod) { retireHeroMesh(prevLod); heroOut = null; }
        group.remove(prevLod.mesh);
        prevLod.mesh.dispose();
        heroMeshes.delete(prev);
      }
      prev.dispose();
    }
    heroGeo[kind] = geometry;
    if (kind === 'procedural') pendingLods = pendingLods.filter(l => l !== 3);
    if (!lods[3]) syncHero(true);   // the first hero is drawn at once, as before
  }
  /** Once a frame (and on the first arrival): moves the hero slot to the preferred surface. */
  function syncHero(now = false) {
    let c3Want: THREE.BufferGeometry | null = null;
    if (c3Binder && c3ManifestMode === 'v2' && debug.hero.prefer !== 'procedural') {
      const fam = desiredHeroFamily ?? 'adult-male';
      const active = c3Binder.active(fam);
      if (active) {
        c3Want = active.geometry;
        if (!c3Geos.has(c3Want)) c3Geos.add(c3Want);
        if (active.kind === 'v2') {
          if (c3GeoFamily.get(c3Want) !== active.family) c3GeoFamily.set(c3Want, active.family);
          const ownSlot = c3Binder.active(active.family)?.geometry === c3Want ? active.family : fam;
          if (c3GeoSlot.get(c3Want) !== ownSlot) c3GeoSlot.set(c3Want, ownSlot);
        } else {
          c3GeoFamily.delete(c3Want);
          c3GeoSlot.delete(c3Want);
        }
        if (debug.hero.asset === 'loading') debug.hero.asset = 'loaded';
      }
    }
    const assetWant = c3Want ?? heroGeo.asset;
    const want = debug.hero.prefer === 'procedural' ? heroGeo.procedural ?? assetWant : assetWant ?? heroGeo.procedural;
    if (!want || lods[3]?.geometry === want) { cancelHeroNext(); return; }
    let next = heroMeshes.get(want);
    if (!next) {
      next = lodMesh(want, 3);
      next.mesh.name = want === heroGeo.procedural ? 'chimps-lod3' : 'chimps-lod3-asset';
      heroMeshes.set(want, next);
    }
    if (!now && heroNext !== next) {
      // Upload frame: in the scene with no instances, so its buffers reach the GPU before any animal depends on them.
      cancelHeroNext();
      heroNext = next; next.mesh.count = 0; next.mesh.visible = true;
      if (next.mesh.parent !== group) group.add(next.mesh);
      return;
    }
    // W6.3: wait (still uploaded, still empty) while an animal is part way into or out of the hero level.
    if (!now && heroLodBusy(animList)) return;
    heroNext = null;
    if (heroOut) retireHeroMesh(heroOut);
    heroOut = lods[3] ? (heroMeshes.get(lods[3].geometry) ?? { mesh: lods[3], slots: slotAttrs[3], fades: fadeAttrs[3] }) : null;
    SC[SC_HERO_FADE_T] = heroOut ? 0 : K_LOD_FADE;
    lods[3] = next.mesh; slotAttrs[3] = next.slots; fadeAttrs[3] = next.fades;
    next.mesh.count = 0; next.mesh.visible = true;
    if (next.mesh.parent !== group) group.add(next.mesh);
    ready |= 8;
    debug.hero.drawn = want === heroGeo.procedural ? 'procedural' : 'asset';
    debug.hero.vertices = want.getAttribute('position').count;
    debug.hero.swaps++;
  }
  const heroUnavailable = (reason: string) => { debug.hero.asset = `unavailable: ${reason}`; };
  let stopHero: (() => void) | null = null;
  let stopManifest: (() => void) | null = null;
  if (ctx.assets) {
    // When the manifest provides C3 v2 family entries, C3HeroBinder owns all 4 families, standalone bust, and 5/5
    // shared detail maps; legacy-only manifests stay on the single legacy requestHero owner with zero C3 requests.
    const assets = ctx.assets;
    stopManifest = assets.onManifest(() => {
      if (disposed) return;
      if (heroV2Entry(assets)) {
        c3ManifestMode = 'v2';
        c3Binder!.requestPortraitBust();
        if (c3DeferredMask !== 0) {
          const mask = c3DeferredMask;
          c3DeferredMask = 0;
          for (let i = 0; i < CHIMP_FAMILIES.length; i++) {
            const fam = CHIMP_FAMILIES[i];
            if ((mask & C3_FAM_BIT[fam]) !== 0) requestC3Family(fam);
          }
        }
      } else {
        c3ManifestMode = 'legacy';
        c3DeferredMask = 0;
        legacyHeroRequested = true;
        stopHero = requestHero(assets, HERO_ASSET_PRIORITY, value => {
          const model = value as { scene: THREE.Object3D; byteLength?: number };
          try {
            const g = heroGeometryFromScene(model.scene, model.byteLength);
            debug.hero.asset = 'loaded';
            offerHero('asset', g);
            return true;
          } catch (error) {
            heroUnavailable(error instanceof Error ? error.message : String(error));
            return false;
          }
        }, heroUnavailable);
      }
    });
  } else if (typeof window !== 'undefined' && typeof fetch === 'function') {
    void loadHeroChimpAsset({ onFail: heroUnavailable }).then(g => {
      if (!g) return;
      debug.hero.asset = 'loaded';
      offerHero('asset', g);
    });
  }
  const borrowed = ['position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC'];
  function bindShell(g: THREE.BufferGeometry, source: THREE.BufferGeometry) {
    for (const name of borrowed) g.setAttribute(name, source.getAttribute(name));
    g.setIndex(source.index);
    g.boundingBox = source.boundingBox;
    g.boundingSphere = source.boundingSphere;
  }
  const loGeometry = buildChimpGeometry(0.045, true).geometry;
  const shells = ['chimps-shells', 'chimps-shells-lod1'].map(name => {
    const g = new THREE.BufferGeometry(), buffer = shellBuffer();
    bindShell(g, loGeometry);
    const attributes = [buffer.slots, buffer.depth, buffer.fades].map(a =>
      new THREE.InstancedBufferAttribute(a, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSlot', attributes[0]); g.setAttribute('aShell', attributes[1]); g.setAttribute('aLodFade', attributes[2]);
    const mesh = new THREE.InstancedMesh(g, mats.shell, CAPACITY * 3);
    mesh.receiveShadow = true; mesh.frustumCulled = false; mesh.count = 0; mesh.name = name;
    group.add(mesh);
    return { mesh, buffer, attributes };
  });
  // GP-5 scratch, by slot: each animal's level change this frame, its rank in the shot (shellRank) and the shell layers
  // the shot budget grants the focal animal and its partner.
  const shellK = new Float32Array(CAPACITY), shellGrant = new Uint8Array(CAPACITY), shellRanks = new Uint8Array(CAPACITY);
  /** Triangles of one instance of a mesh; 0 for a level that has not arrived. */
  const trianglesOf = (mesh: THREE.InstancedMesh | undefined) => mesh ? (mesh.geometry.index ? mesh.geometry.index.count : mesh.geometry.attributes.position.count) / 3 : 0;
  makeLod(buildChimpGeometry(0.033, true).geometry, 2);
  // Shadows come from a low-LOD proxy of every visible animal: its colour pass is clipped away in
  // the vertex shader, so only the shadow map pays for it and fine LODs skip the shadow pass.
  // The cell culler places this camera before creatures.update. Standalone
  // harnesses without the forest key retain the conservative screen-size fallback.
  const key = scene.getObjectByName('key-light');
  const lightCamera = key instanceof THREE.DirectionalLight ? key.shadow.camera : null;
  const lightBounds = new THREE.Frustum(), lightMatrix = new THREE.Matrix4();
  const shadowGeo = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC']) shadowGeo.setAttribute(name, loGeometry.getAttribute(name));
  shadowGeo.setIndex(loGeometry.getIndex());
  const shadowSlots = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY), 1);
  shadowSlots.setUsage(THREE.DynamicDrawUsage);
  shadowGeo.setAttribute('aSlot', shadowSlots);
  const clipMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, fog: false });
  clipMat.onBeforeCompile = sh => { sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>', 'vec4 mvPosition = vec4(0.0, 0.0, -1.0, 1.0); gl_Position = vec4(0.0, 0.0, -2.0, 1.0);'); };
  clipMat.customProgramCacheKey = () => 'mgogo-clip';
  const shadowProxy = new THREE.InstancedMesh(shadowGeo, clipMat, CAPACITY);
  shadowProxy.customDepthMaterial = mats.depth;
  shadowProxy.castShadow = true; shadowProxy.receiveShadow = false; shadowProxy.frustumCulled = false; shadowProxy.count = 0;
  shadowProxy.name = 'chimps-shadow';
  group.add(shadowProxy);
  // X-ray silhouettes for animals hidden under the canopy in the RTS view.
  const xrayGeo = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC']) xrayGeo.setAttribute(name, loGeometry.getAttribute(name));
  xrayGeo.setIndex(loGeometry.getIndex());
  const xraySlots = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY), 1).setUsage(THREE.DynamicDrawUsage);
  const xrayTint = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY * 3), 3).setUsage(THREE.DynamicDrawUsage);
  xrayGeo.setAttribute('aSlot', xraySlots); xrayGeo.setAttribute('aTint', xrayTint);
  const mkXF = (init: number) => { const u = { _d: 0, value: 0.5 }; u.value = init; return u; };
  const xray = { uniforms: { uOpacity: mkXF(0), uViewport: { value: new THREE.Vector2(1440, 900) }, uBias: mkXF(0.9), uLine: { value: new THREE.Color(0.015, 0.02, 0.018) }, uFillK: mkXF(1), uLens: { value: new THREE.Vector4() }, uLensAspect: mkXF(1.6) } };
  const xrayFill = createSilhouetteMaterial(mats.texture, false, xray.uniforms);
  const xrayLine = createSilhouetteMaterial(mats.texture, true, xray.uniforms);
  const xrayMesh = new THREE.InstancedMesh(xrayGeo, xrayFill, CAPACITY);
  const xrayOutline = new THREE.InstancedMesh(xrayGeo, xrayLine, CAPACITY);
  xrayMesh.frustumCulled = xrayOutline.frustumCulled = false; xrayMesh.count = xrayOutline.count = 0;
  xrayOutline.renderOrder = 6; xrayMesh.renderOrder = 7; xrayMesh.name = 'chimps-xray'; xrayOutline.name = 'chimps-xray-outline';
  group.add(xrayOutline, xrayMesh);
  const tintColor = new THREE.Color();
  const GOLD_LINE = preToneMapped('#e2bf79', new THREE.Color()); // focal outline in the UI accent gold
  // Finer LODs are polygonized in a worker (~100–200 ms each), so neither startup nor the first seconds of play
  // block on them; without workers they are built after the first frames on the main thread.
  let pendingLods: number[] = [1, 0, 3];
  let lodTimer = 0;
  const LOD_RES = [0.0125, 0.019, 0.033, 0.009];
  const scheduleLod = () => {
    lodTimer = window.setTimeout(() => {
      const level = pendingLods.shift();
      if (level === undefined || disposed) return;
      makeLod(buildChimpGeometry(LOD_RES[level], level !== 0 && level !== 3).geometry, level);
      if (pendingLods.length) scheduleLod();
    }, 60);
  };
  let lodWorker: Worker | null = null;
  try {
    lodWorker = new Worker(new URL('./creatures/body.worker.ts', import.meta.url), { type: 'module' });
    lodWorker.onmessage = (event: MessageEvent<{ level: number; attributes: Record<string, { array: Float32Array; itemSize: number }>; index: Uint16Array | Uint32Array }>) => {
      const { level, attributes, index } = event.data;
      if (disposed || (level === 3 ? heroGeo.procedural : lods[level])) return;
      pendingLods = pendingLods.filter(l => l !== level);
      const geometry = new THREE.BufferGeometry();
      for (const [name, a] of Object.entries(attributes)) geometry.setAttribute(name, new THREE.BufferAttribute(a.array, a.itemSize));
      geometry.setIndex(new THREE.BufferAttribute(index, 1));
      geometry.computeBoundingSphere();
      makeLod(geometry, level);
      if (!pendingLods.length) { lodWorker?.terminate(); lodWorker = null; }
    };
    lodWorker.onerror = () => { lodWorker?.terminate(); lodWorker = null; if (!disposed && pendingLods.length) scheduleLod(); };
    for (const level of pendingLods) lodWorker.postMessage({ level, h: LOD_RES[level], lo: level !== 0 && level !== 3 });
  } catch { lodWorker = null; scheduleLod(); }

  // Viewport size from a ResizeObserver: reading clientWidth/Height inside the frame forces a synchronous style
  // recalc whenever CSS animations or UI writes have dirtied the page since the last render (~0.6 ms a frame).
  const view = { w: ctx.container.clientWidth || 1440, h: ctx.container.clientHeight || 800 };
  const viewObserver = new ResizeObserver(entries => { const box = entries[0]?.contentRect; if (box) { view.w = box.width || view.w; view.h = box.height || view.h; } });
  viewObserver.observe(ctx.container);
  const props = createProps(group);
  const social = createSocial(group, ctx);
  const fx = createFX(group, ctx);
  const selection = createSelection(group, ctx);
  const labels = createLabels(ctx.container);
  const nests = createNests(group, ctx);
  const remains = createRemains(group, ctx); // stage ED (deadBody 1): bones; draws nothing with the switch off
  const prey = createPrey(group, ctx);

  const pickGeometry = new THREE.SphereGeometry(1, 10, 8);
  const pickMaterial = new THREE.MeshBasicMaterial({ visible: false });
  const picks: THREE.Object3D[] = [];
  const anims = new Map<number, Anim>();
  const animList: Anim[] = [];
  const freeSlots: number[] = [];
  for (let i = CAPACITY - 1; i >= 0; i--) freeSlots.push(i);
  const proxies = Array.from({ length: CAPACITY }, proxyRow);
  const snapshot = { serial: 0, count: 0, rows: proxies.slice() };
  const driver = new Float32Array(4);
  let frameCut = false;
  const treeById = new Map<number, World['trees'][number]>();
  const treeGroundY = new Map<number, number>();
  let treesRef: World['trees'] | null = null, treesVer = 0;
  const waterById = new Map<number, World['water'][number]>();   // stage W6: where an animal going to drink looks
  let waterRef: World['water'] | null = null;
  const troopColor = new Map<number, string>();
  let frameNo = 0;
  /** Harness-only overrides (not part of the scene contract). */
  // lodFade false: a mesh-level change is drawn at once. The harness tile sheets update the layer once per tile with
  // dt 0, so a cross-fade never advanced and each tile showed the level chosen for the tile before it (W3).
  // blink false: eyes stay open (the face sheet is a check of the eyes; a blink lasts 0.13 s and hides them).
  // Stage W8. idle false: no idle life and no breathing (a stance can then be compared frame for frame). w8 false: none
  // of the stage's channels either (the coat is the clip's value, belly, flanks, lid and breath are 0, blinks are
  // short): the picture of the build before, but for the taller coat of a clip that raises it. channels: drawn values
  // forced for every animal, or for the animal `only` (proof pictures: a full coat, a full belly). idleForce: an idle
  // event held on every stationary animal that permits it, started again when it ends. body: stands in for the
  // simulation's bodyStateOf (a harness world keeps no Track E state).
  const debug: {
    clip: string | null; attention: boolean; lodFade: boolean; blink: boolean; idle: boolean; w8: boolean; girdle: boolean;
    channels?: { coat?: number; belly?: number; flank?: number; lid?: number; only?: number }; idleForce?: { kind: number; site?: number; side?: 0 | 1 };
    body?: (c: Chimp) => BodyPercept | null;
    /** Harness: forces the groomee posture (GROOMEE). */ groomee?: number; /** Harness: forces the resting posture in a crown (PERCH). */ perch?: number; anim?: (id: number) => Anim | undefined; feet?: (id: number) => unknown;
    /** Probe (stage W9): an animal's seat in its crown and how far its drawn body is from the bark. */ crown?: (id: number) => unknown; lodSwitches: number; lodBlends: number;
    /** Stage W6 (O): which surface the hero level draws ('none' until one has arrived), the asset's load state, its
     * vertex count and how often the slot changed; prefer 'procedural' to compare the two (an A/B for captures). */
    hero: { drawn: 'none' | 'procedural' | 'asset'; asset: string; vertices: number; swaps: number; prefer: 'asset' | 'procedural';
      /** Wave C1: the animal holding the one hero level (-1 none). */ id: number };
    /** Wave C1 A/B: true draws the full-body shell layers over the hero again and budgets nothing, as before the wave. */ heroShells: boolean;
    /** GP-5: the whole-shot budget in force while a hero mesh is drawn (Infinity: none, for an A/B). */ shotBudget: number;
    /** GP-5: colour triangles submitted this frame. body is every level's mesh (hero is the hero meshes' share of it),
     * shell the layers drawn, withheld the layers the shot budget keeps back once their fade has ended. */
    triangles: { body: number; shell: number; hero: number; withheld: number };
  } = { clip: null, attention: true, lodFade: true, blink: true, idle: true, w8: true, girdle: true, anim: id => anims.get(id), lodSwitches: 0, lodBlends: 0,
    hero: { drawn: 'none', asset: 'pending', vertices: 0, swaps: 0, prefer: 'asset', id: -1 }, heroShells: false,
    shotBudget: HERO_SHOT_TRIANGLE_BUDGET, triangles: { body: 0, shell: 0, hero: 0, withheld: 0 } };
  // Harness probe (?debug=feet): ankle and wrist world points, stance flags, lock states and counters.
  const FEET = [B.handL, B.handR, B.footL, B.footR];
  // Limb sets for rig.ts solveLimbs, one bit per LIMB.
  const ARMS = 1 << LIMB.armL | 1 << LIMB.armR, ALL_LIMBS = 15;
  debug.feet = (id: number) => {
    const a = anims.get(id);
    if (!a) return null;
    const contacts = FEET.map((bone, l) => {
      boneWorldAt(a.fk, a.bodyQ, at(a), bone, TP, TQ4);
      const k = a.locks[l];
      return { x: TP[0], y: TP[1], z: TP[2], ground: ctx.groundHeight(TP[0], TP[2]), stance: a.out.v[PI.contact + l] > 0.5 && a.out.v[PI.ik + l * 5 + 3] > 0.5, lock: k.state, lx: k.lx, ly: k.ly, lz: k.lz, cause: k.cause, causeDrift: k.causeDrift, replants: k.replants };
    });
    return { contacts, clip: a.clip, gait: a.gait, regime: a.gs.regime, stride: a.gs.stride, f: a.gs.f, speed: a.speed / a.morph.size, moving: a.moving, planted: a.planted, size: a.morph.size, heading: a.heading, ...a.ap.dbg };
  };
  const groomTargets = Array.from({ length: CAPACITY }, groomSnapshot);
  // Flat per-slot [x, y, z, size] for groomTargets so per-frame captures never box on object fields (GP-1).
  const groomMeta = new Float64Array(CAPACITY * 4);
  let hasActiveNests = false, hasActiveRemains = false, hasActivePrey = false;
  const pctx: PoseCtx = {
    t: 0, time: 0, phase: 0, speedU: 0, freq: 0, seed: 0, stage: 'adult', male: true, age: 20, injury: 0, mood: 'calm', energy: 1,
    vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.6, lapse: 0,
    pb: new Float32Array(GROOM_BONES.length * 3), hasBones: false, pairT: 0, side: 1, settle: 0, gaitV2: true, cues: undefined,
  };
  // Monomorphic GroundQueries shape for both groundFullQ and groundPlaneQ so contact.ts probe inlines ctx.groundHeight.
  const zeroPuddle = () => 0;
  const gh = ctx.groundHeight;
  const lightPrev = new Float64Array([NaN, NaN, NaN, NaN]);
  const groundFullQ: GroundQueries = ctx.contactSurface
    ? {
      contactSurface: ctx.contactSurface,
      contactSurfaceAt(pt: Float64Array, o: number, out: ContactSurface): boolean { return ctx.contactSurface!(pt[o], pt[o + 2], out); },
      puddleDepth: ctx.puddleDepth ?? zeroPuddle,
    }
    : {
      contactSurface(x: number, z: number, out: ContactSurface): boolean {
        const y = gh(x, z);
        if (y - y !== 0) return false;
        const gx = (gh(x + 0.05, z) - gh(x - 0.05, z)) * 10, gz = (gh(x, z + 0.05) - gh(x, z - 0.05)) * 10;
        const n = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
        out.y = y; out.nx = -gx * n; out.ny = n; out.nz = -gz * n; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y;
        return true;
      },
      contactSurfaceAt(pt: Float64Array, o: number, out: ContactSurface): boolean {
        const x = pt[o], z = pt[o + 2], y = gh(x, z);
        if (y - y !== 0) return false;
        const gx = (gh(x + 0.05, z) - gh(x - 0.05, z)) * 10, gz = (gh(x, z + 0.05) - gh(x, z - 0.05)) * 10;
        const n = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
        out.y = y; out.nx = -gx * n; out.ny = n; out.nz = -gz * n; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y;
        return true;
      },
      puddleDepth: zeroPuddle,
    };
  const groundPlaneQ: GroundQueries = ctx.contactSurface
    ? groundFullQ
    : {
      contactSurface(x: number, z: number, out: ContactSurface): boolean {
        const y = gh(x, z);
        if (y - y !== 0) return false;
        out.y = y; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y;
        return true;
      },
      contactSurfaceAt(pt: Float64Array, o: number, out: ContactSurface): boolean {
        const y = gh(pt[o], pt[o + 2]);
        if (y - y !== 0) return false;
        out.y = y; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y;
        return true;
      },
      puddleDepth: zeroPuddle,
    };
  const SURF = createContactSurface();
  const PLANE_RES = new Float64Array(6), GIRDLE_RES = new Float64Array(5);
  const END_WORLD = new Float32Array(3), WORLD_TGT = new Float64Array(12);
  const LAND_OUT = new Float64Array(1), LEAP_OUT = new Float64Array(3), CLING_OUT = new Float64Array(3), FUR_OUT = new Float64Array(3);
  const G_PT = new Float64Array(3), SCRATCH_T = new Float64Array(1);
  const G_P1 = new Float32Array(3), G_P2 = new Float32Array(3), G_Q1 = new Float32Array(4), G_M0 = new Float32Array(3), G_M1 = new Float32Array(3);
  const cling = createCling(CAPACITY);
  const land = createLand(CAPACITY);
  const attachW = new Float32Array(CAPACITY);
  const groomPrims = chimpField(0.0125, false).prims;
  const BH_TBL = new Float64Array(4);
  // One-time per-process JIT warmup of rare-event zero-alloc biomechanics kernels (groom SDF, scratch, groomee postures,
  // idle transitions, touchdown replan, rotation-vector inertialization) on throwaway scratch so first-hit gameplay
  // events never trigger Sparkplug GC spikes or cold-branch eager deopts (GP-1). Runs once in ~6 ms; touches no World.
  if (!kernelsWarmed) {
    kernelsWarmed = true;
    const wFk = createFK(), wM = createMorph(), wP = createPose(), wP2 = createPose(), wW = new Pw().bind(wP);
    solveFK(wP, wM, wFk);
    const wPt = new Float64Array(3), wGc32 = new Float32Array(GROOM_CONTACT), wGc64 = new Float64Array(GROOM_CONTACT), wSw = new Float32Array(3), wT = new Float64Array(6);
    for (let i = 0; i < groomPrims.length; i++) {
      const p = groomPrims[i];
      wPt[0] = (p.min[0] + p.max[0]) * 0.5; wPt[1] = (p.min[1] + p.max[1]) * 0.5; wPt[2] = (p.min[2] + p.max[2]) * 0.5;
      groomContactPrims(wFk, wM, groomPrims, wPt, 0, (i & 7) === 0 ? wGc64 : wGc32);
    }
    wPt[0] = 1.5; wPt[1] = 0.5; wPt[2] = 1.5;
    for (let i = 0; i < 4; i++) groomContactPrims(wFk, wM, groomPrims, wPt, 0, wGc32);
    for (let i = 0; i < 2000; i++) {
      wT[0] = (i & 31) * 0.08;
      scratchWristAt(wFk, wM, i & 3, (i & 1) as 0 | 1, wT, 0, wSw);
      handHolds(wP.v, (i & 1) as 0 | 1);
    }
    const wCues = createCues();
    const wCtx: PoseCtx = {
      t: 0.5, time: 1.5, phase: 0.25, speedU: 0, freq: 0, seed: 0.37, stage: 'adult', male: true, age: 20, injury: 0, mood: 'calm', energy: 1,
      vocal: null, hasTarget: true, tx: 0, ty: 0, tz: 0.4, tdist: 0.4, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.55, lapse: 0,
      pb: new Float32Array(GROOM_BONES.length * 3), hasBones: false, pairT: 1.2, side: 1, settle: 0, gaitV2: true, cues: undefined,
    };
    for (let i = 0; i < 1500; i++) {
      wCtx.cues = (i & 1) ? wCues : undefined;
      wCtx.role = i & 3; wCtx.seed = (i & 1) ? 0.73 : 0.27; wCtx.t = 0.2 + (i & 15) * 0.1; wCtx.time = 1 + (i & 31) * 0.1;
      CLIPS.groomee(wW.reset(), wCtx);
      wT[0] = (i % 97) / 97; groomeePostureAt(wT, 0, (i & 1) === 0, (i & 2) !== 0, (i & 4) !== 0, undefined);
      wCtx.cues = wCues; wCtx.role = i & 1; wCues.roll.partner = (i & 2) ? 2 : -1; wCues.roll.side = (i & 4) ? 1 : -1;
      wCues.roll.brace = 0.5; wCues.roll.arc = 0.5; wCues.roll.r = 0.5; wCues.roll.grip = 0.5;
      CLIPS.play(wW.reset(), wCtx);
    }
    const wIdle = createIdle(1);
    for (let i = 0; i < 2000; i++) {
      wT[0] = 0.35; wT[1] = 2; wT[2] = 1.5; wT[3] = 1.5; wT[4] = (i & 3) === 0 ? 0 : 1.5;
      const al = (i % 19 === 0) ? 0 : (i % 17 === 0) ? (1 << 1) : 0x3e;
      if (i % 23 === 0) wIdle.lean = (i & 1) ? 1 : -1;
      idleStepAt(wIdle, (i & 7) + 1, al, wT);
    }
    const wCc = createContactCache(), wSurf = createContactSurface();
    for (let i = 0; i < 1500; i++) {
      wCc.tgt[0] = (i & 1) ? 2.5 : -2.5; wCc.tgt[1] = (i & 2) ? 0.45 : -0.15; wCc.tgt[2] = (i & 4) ? 2.5 : -2.5;
      predictTouchdown(wCc, i & 3, groundFullQ, wSurf);
      wT[0] = (i & 15) / 15; wT[1] = 0.05; wT[2] = (i & 1) ? 0.18 : -0.05; wT[3] = 0.12;
      replanSwingAt(wT);
    }
    const wRi = createRotInertia(), wVel = new Float32Array(POSE_SIZE), wSkip = new Uint8Array(POSE_SIZE);
    wP2.v[B.hips * 3] = 1.2; wP2.v[B.uarmL * 3] = -1.5;
    for (let i = 0; i < 1200; i++) {
      wT[0] = 0.3; startRotInertiaAt(wRi, wP.v, wVel, wP2.v, wT, 0, wSkip);
      wT[0] = 0.05; stepRotInertiaAt(wRi, wT, 0);
      applyRotInertiaEuler(wRi, wP2.v);
    }
  }
  const kinetic = createKineticBank();
  const supIn = createSupportInput(), rowIn = createRowInput(), snapIn = createSnapshotInput();
  const riderKgArr = new Float64Array(CAPACITY);
  let curEpoch = 0, supportsSerial = -1, phaseAPrepared = false, phaseAFrame = -1;
  const TAU = Math.PI * 2;
  const V = new THREE.Vector3(), V2 = new THREE.Vector3(), Q = new THREE.Quaternion(), Q3 = new THREE.Quaternion();
  const TP = new Float32Array(3), TQ4 = new Float32Array(4);
  const frustum = new THREE.Frustum(), projView = new THREE.Matrix4(), sphere = new THREE.Sphere();
  const anchor = new THREE.Vector3();

  function addAnim(chimp: Chimp): Anim | null {
    const slot = freeSlots.pop();
    if (slot === undefined) return null;
    clearEnvRow(mats.data, slot);
    const pick = new THREE.Mesh(pickGeometry, pickMaterial);
    pick.userData.chimpId = chimp.id;
    pick.matrixAutoUpdate = false;
    group.add(pick);
    picks.push(pick);
    const cr: AnimCrown = {
      nestOk: false, nestX: 0, nestY: 0, nestZ: 0, nestK: 1, nestFor: NaN, nestDoneAt: Infinity, nestRampT: 0, nestRampK: 0, nestTop: 0, nt: nestTurnState(), nestSlew: false, hs: { v: 0 }, nestWas: false,
      onBranch: false, up: false, seatHost: -1, seatX: 0, seatY: 0, seatZ: 0, seatFace: NaN, sx: 0, sy: 0, sz: 0, seated: false, glide: 0, perchRole: 0, lies: false,
      gFrame: -1, gx: 0, gy: 0, gz: 0, gyaw: 0, gt0: 0, gt1: 0, gOn: false, wasHost: false, g0: 0, g1: 0, gm: 0, gr: 0.1, gJoin: -1, nursed: false, holdsBack: false,
      ownFrame: -1, ownX: 0, ownY: 0, ownZ: 0, ownYaw: 0, ownLimb: false, ownTop: Infinity, ownSrc: -1, ownCut: -1,
      cx: 0, cy: 0, cz: 0, cFrame: -9, qx: 0, qy: 0, qz: 0, clamber: false, clamberK: 0, clamberV: 0, clamberD: 0, clamberYaw: 0, clamberPitch: 0, crownH: 0,
      deadCarried: false, deadDrop: false, dropX: 0, dropZ: 0, climbTree: -1,
      drinkSimX: NaN, drinkSimZ: NaN, drinkOk: false, drinkX: 0, drinkZ: 0, drinkWet: false, drinkIx: 0, drinkIz: 0,
      leapActive: false, leapT: 0, leapDur: 0,
      leapX0: 0, leapY0: 0, leapZ0: 0, leapX1: 0, leapY1: 0, leapZ1: 0,
      landedFrame: -1, waterY: -Infinity,
    };
    const ap: AnimAux = {
      fur: new Float32Array(3), skin: new Float32Array(3), gray: -0, beard: -0, bald: -0, tuft: -0, mottle: -0,
      blinkAt: _hash01(chimp.id, 9) * 4, appearanceAt: -1, deadAt: NaN,
      look: new Float32Array(3), hasLook: false,
      prevCur: new Float32Array(POSE_SIZE), skip: new Uint8Array(POSE_SIZE), hold: new Float32Array(12), holdMask: 0,
      callBend: createBendHint(), callBendActive: false,
      dbg: { clipSwitches: 0, moveToggles: 0, replants: 0 },
      exert: 0, riding: -1, riderMode: 0,
      hootUntil: NaN, hootT: 1e6, hootN: 0, hootArousal: 0.3, hootJoin: 0, hootK: 0, hootOver: true,
      stateAt: -1, breathPh: _hash01(chimp.id, 53), breathAmp: 1, leanK: 0, glanceId: -1, bears: 0,
      scrSite: 0, scrSide: 0, scrT: 0, scrFrom: 0, scrCut: -1,
      gazeYaw: 0, gazeYawInit: false,
      earFlick: createEarFlick(chimp.id), earOut: new Float32Array(2),
      breath: createBreath(_hash01(chimp.id, 53), _hash01(chimp.id, 51)), accelState: new Float64Array(1), prevSpeed: 0,
      stanceMask: 0, stanceEnded: 0, replanMask: 0,
      lastDPhase: 0, stepDx: 0, stepDz: 0, prevLp: 0.55, prevFlat: 0,
      replanY0: new Float64Array(4), replanY1: new Float64Array(4),
      groomSiteN: -1, groomPartner: -1, groomValid: false,
      groomC0: new Float64Array(GROOM_CONTACT), groomC1: new Float64Array(GROOM_CONTACT),
      supTree: -1, supLimb: -1, supU: 0.5,
      supTree0: -1, supLimb0: -1, supU0: 0.5, supW0: 1,
      supTree1: -1, supLimb1: -1, supU1: 0.5, supW1: 0,
      transferStepFrame: -1, transferStartFrame: -1, cutFrame: -1,
      dragFrame: -1, dragTipX: 0, dragTipZ: 0,
      relBristle: 0, patrolAt: -1e9,
      pIndex: 0, pCount: 0, pAhead: -1, pBehind: -1, pVariant: Listen.wait, pSide: 1,
      poseDt: 0,
      subBuf: new Float64Array(24),
    };
    const ca: AnimCache = {
      h1: _hash01(chimp.id, 1), h2: _hash01(chimp.id, 2), h5: _hash01(chimp.id, 5),
      h13: _hash01(chimp.id, 13) * 100, h17: _hash01(chimp.id, 17), h19: _hash01(chimp.id, 19),
      h21: _hash01(chimp.id, 21), h29: _hash01(chimp.id, 29), h31: _hash01(chimp.id, 31),
      h41: _hash01(chimp.id, 41), h43: _hash01(chimp.id, 43), h44: _hash01(chimp.id, 44),
      h45: _hash01(chimp.id, 45), h46: _hash01(chimp.id, 46), h71: _hash01(chimp.id, 71),
      h87: 0.88 + 0.24 * _hash01(chimp.id, 87),
      reach: new Float32Array(4), pickPrev: new Float32Array([NaN, NaN, NaN, NaN, NaN, NaN]),
      gCacheX: NaN, gCacheZ: NaN, gCacheH: NaN, gCacheA: NaN, gCacheSt: -1, gCacheEp: -1,
      gCacheG: 0, gCacheP: 0, gCacheR: 0, gCacheW: -Infinity, gCacheSettled: false,
      limbSurfX: new Float64Array([NaN, NaN, NaN, NaN]), limbSurfZ: new Float64Array([NaN, NaN, NaN, NaN]), limbSurfY: new Float64Array(4),
      appAge: NaN, appInj: NaN, appFur: NaN, appFace: NaN, appStage: '', appSex: '',
      treeVer: -1, treeGId: -1, treeGY: 0, treeTopY: Infinity,
    };
    const a: Anim = {
      id: chimp.id, slot, chimp, morph: createMorph(), fk: createFK(), cur: createPose(), out: createPose(), w: new Pw(), pick,
      clip: '', clipT: 0, role: 0, gait: null, phase: _hash01(chimp.id, 3),
      x: chimp.position[0], y: 0, z: chimp.position[2], heading: chimp.heading ?? 0, speed: 0, vel: 0, inited: false,
      refSpeed: 0, moveSpeed: 0, settle: 0,
      track: createTrack(chimp.position[0], Math.max(0, chimp.position[1] ?? 0), chimp.position[2]), acts: createActTrack(),
      act: chimp.action, actTarget: chimp.targetId, way: Way.none, tagWay: Way.none,
      beat: createBeat(), late: 0, intent: 0, posture: Posture.other,
      trunkK: 0, onTrunk: false, ox: 0, oz: 0,
      moving: false, stillT: 0, fastGait: false, turnRate: 0, climbDy: 0, dist: 0, strides: 0,
      gs: { f: 0, stride: 0, regime: Regime.natural }, lapse: 0, locks: [createLock(RELEASE_TAU), createLock(RELEASE_TAU), createLock(RELEASE_TAU), createLock(RELEASE_TAU)], drop: 0, planted: false, bank: 0,
      inert: createInertia(POSE_SIZE), prevOut: new Float32Array(POSE_SIZE), outVel: new Float32Array(POSE_SIZE),
      attn: createAttention(), lk: [{ x: -0, v: -0 }, { x: -0, v: -0 }, { x: -0, v: -0 }], lookW: -0, eye: [{ x: -0, v: -0 }, { x: -0, v: -0 }], blink: createBlink(chimp.id),
      branch: branchFrame(), transfer: createTransfer(), cues: createCues(),
      headLag: createHeadLag(), poseAge: 0, posed: -1,
      envelope: riderEnvelope(), rs: [{ x: 0, v: 0 }, { x: 0, v: 0 }, { x: 0, v: 0 }],
      tx: chimp.position[0], tz: chimp.position[2], headingTarget: NaN,
      bodyQ: new Float32Array([0, 0, 0, 1]), bx: 0, by: 0, bz: 0, lift: 0, elevated: 0,
      carry: 0, carryBlend: 0, carrierId: -1, putDown: false, holds: false,
      bristle: 0, dim: 0, fade: 0, mouth: 0, grin: 0,
      px: 0, visible: true, lod: 2, poseAccum: 99, lastSkinFrame: -1,
      hadTips: false, drainTips: false, lodFrom: 2, lodT: 99,
      head: new THREE.Vector3(), top: 1, troopColor: '#cccccc',
      partnerId: -1, shellCut: 0, paired: false, pairClip: null,
      drumTree: -1,
      pCode: 0, pSince: 0, pPub: 0, pPubAt: 0,
      tg: createChannels(), ch: { belly: 0, flank: 0, lid: 0, arousal: 0, fear: 0, breath: 0 },
      idle: createIdle(chimp.id), scratchK: 0,
      girdle: createGirdle(), cc: createContactCache(), rotInert: createRotInertia(), gaze: createGaze(),
      baseBy: 0, planeG: 0, planePitch: 0, planeRoll: 0,
      cr, ap, ca,
    };
    pairPool[a.slot] = { a, b: a, kind: '', sep: 0, bHeading: 0, clipA: null, clipB: null, roleA: 0, roleB: 0, tree: false, placeB: false };
    anims.set(chimp.id, a);
    animList.push(a);
    return a;
  }
  function removeAnim(a: Anim) {
    anims.delete(a.id);
    animList.splice(animList.indexOf(a), 1);
    group.remove(a.pick);
    picks.splice(picks.indexOf(a.pick), 1);
    mats.data.fill(0, a.slot * ROW_TEXELS * 4, (a.slot + 1) * ROW_TEXELS * 4);
    resetCling(cling, a.slot); land.depth[a.slot] = 0; land.t[a.slot] = 0; attachW[a.slot] = 0;
    freeSlots.push(a.slot);
  }

  // --- Appearance: age- and seed-dependent colours (infant pale faces, darkening with age, graying, balding).
  const FUR_BLACK = [0, 0, 0], FUR_BROWN = [0, 0, 0], FACE_INFANT = [0, 0, 0], FACE_JUV = [0, 0, 0], FACE_ADULT = [0, 0, 0], FACE_LIGHT = [0, 0, 0];
  // Near-black to dark brown (B1); the sheen comes from the hair highlight, not a warm albedo.
  linearRGB('#121110', FUR_BLACK); linearRGB('#2b221c', FUR_BROWN);
  // Eastern chimpanzees: infants pale pink, faces freckle and darken through juvenility, adults brown to near-black.
  linearRGB('#dca697', FACE_INFANT); linearRGB('#86644f', FACE_JUV); linearRGB('#241a17', FACE_ADULT); linearRGB('#4f3a2f', FACE_LIGHT);
  const tmpA = [0, 0, 0], tmpB = [0, 0, 0];
  function updateAppearance(a: Anim) {
    const c = a.chimp, ca = a.ca;
    const fur = c.appearance?.fur ?? ca.h1;
    const light = c.appearance?.face ?? ca.h2;
    const age = c.age ?? 20, inj = c.injury ?? 0;
    if (ca.appAge === age && ca.appInj === inj && ca.appFur === fur && ca.appFace === light && ca.appStage === c.stage && ca.appSex === c.sex) return;
    ca.appAge = age; ca.appInj = inj; ca.appFur = fur; ca.appFace = light; ca.appStage = c.stage; ca.appSex = c.sex;
    computeMorph(c, a.morph);
    for (let l = 0; l < 4; l++) ca.reach[l] = reachOf(a, l);
    ca.gCacheEp = -1;
    // Fur: black to dark brown; elders brown and grizzled.
    mixRGB(FUR_BLACK, FUR_BROWN, _clamp(fur * 0.85 + _smoothstep(30, 45, age) * 0.3, 0, 1), a.ap.fur);
    // Face: infants pale pink, freckling through juvenility, darkening with age; seeds keep some adults light-faced.
    if (age < 5) mixRGB(FACE_INFANT, FACE_JUV, _smoothstep(0.5, 5, age), a.ap.skin);
    else {
      mixRGB(FACE_JUV, FACE_ADULT, _smoothstep(5, 16, age) * (0.85 + 0.15 * (1 - light)), tmpA);
      mixRGB(tmpA, FACE_LIGHT, light * light * 0.35, tmpB);
      a.ap.skin.set(tmpB);
    }
    a.ap.mottle = _clamp((_smoothstep(3, 12, age) * 0.6 + _smoothstep(20, 40, age) * 0.4) * (0.35 + 0.65 * _hash01(c.id, 7)), 0, 1);
    a.ap.gray = _smoothstep(24, 42, age) * (0.55 + 0.45 * _hash01(c.id, 8));
    a.ap.beard = _smoothstep(10, 22, age) * (0.4 + 0.5 * _hash01(c.id, 11));
    a.ap.bald = _smoothstep(16, 32, age) * (c.sex === 'female' ? 1 : 0.65) * (_hash01(c.id, 12) > 0.25 ? 1 : 0.3);
    a.ap.tuft = 1 - _smoothstep(3, 5.5, age);
  }

  function missingAnim(c: Chimp) { return !anims.has(c.id); }
  function syncRoster() {
    for (let i = 0; i < world.chimps.length; i++) {
      const c = world.chimps[i], a = anims.get(c.id);
      if (a) a.chimp = c;
    }
    if (world.chimps.length !== animList.length || world.chimps.some(missingAnim)) {
      for (let i = animList.length - 1; i >= 0; i--) {
        const a = animList[i];
        if (!world.chimps.includes(a.chimp)) removeAnim(a);
      }
      for (const c of world.chimps) if (!anims.has(c.id)) addAnim(c);
    }
    if (treesRef !== world.trees || treeById.size !== world.trees.length) {
      treesRef = world.trees; treesVer++; treeById.clear(); treeGroundY.clear();
      for (const t of world.trees) { treeById.set(t.id, t); treeGroundY.set(t.id, ctx.groundHeight(t.position[0], t.position[2])); }
    }
    if (waterRef !== world.water || waterById.size !== world.water.length) {
      waterRef = world.water; waterById.clear();
      for (const x of world.water) waterById.set(x.id, x);
    }
    for (let i = 0; i < world.troops.length; i++) {
      const t = world.troops[i];
      troopColor.set(t.id, t.color);
    }
  }

  // --- Pairing: legible two-body interactions (groom, play, fight, mate, embrace, beg).
  interface Pairing { a: Anim; b: Anim; kind: string; sep: number; bHeading: number; clipA: string | null; clipB: string | null; roleA: number; roleB: number; /** Stage W9: laid out on one bough off the ground this frame, and whether this pairing also turns b. */ tree: boolean; placeB: boolean; }
  const pairings = new Array<Pairing>(CAPACITY);
  let pairCount = 0;
  const receiver = new Uint8Array(CAPACITY);
  const pairPool = new Array<Pairing>(CAPACITY);
  /** True when the animal is itself grooming a third animal it can be paired with (the reach and partner tests of pairingFor). */
  function groomsThird(b: Anim, a: Anim): boolean {
    if (b.act !== 'groom' || b.actTarget < 0 || b.actTarget === a.id) return false;
    const t = anims.get(b.actTarget);
    if (!t || t === b || !t.chimp.alive || !PASSIVE.has(t.act)) return false;
    return pairReach(b.track.x, b.track.y, b.track.z, t.track.x, t.track.y, t.track.z);
  }
  // Stage W6: pairings follow the act each drawn body is in (a.act, a.actTarget: drawn.ts), not the simulation's: a
  // groomer still walking up is not paired until its body is there, and its partner keeps its own pose until then.
  function pairingFor(a: Anim): void {
    const c = a.chimp, act = a.act;
    if (!c.alive || a.actTarget < 0) return;
    const b = anims.get(a.actTarget);
    if (!b || b === a || !b.chimp.alive) return;
    const bc = b.chimp;
    // Stage W11: within reach by the two DRAWN paths (perch.ts pairReach), as the acts are the drawn bodies' (W6). The
    // simulated positions run two ticks ahead: read from them, a pair stopped being drawn as a pair a tick or two
    // before the leaving partner's body moved. And a body that has left is not paired: one going up or down its trunk,
    // or one that has set off on a trip (its partner would be laid out against a walking animal and reach after it).
    if (!pairReach(a.track.x, a.track.y, a.track.z, b.track.x, b.track.y, b.track.z)) return;
    // (Set off: its drawn path moves over the ground or up and down, the test that turned its drawn act into the trip.)
    if (a.onTrunk || b.onTrunk || (BODY_SIGN[b.act] === 'go' && (b.moving || Math.sqrt(b.track.vx * b.track.vx + b.track.vz * b.track.vz) > MOVE_MPS * 3600 || Math.abs(b.track.vy) > MOVE_MPS * 3600))) return;
    let kind = '', sep = 0, bHeading = 0, clipA: string | null = null, clipB: string | null = null, roleA = 0, roleB = 0;
    const mutual = b.actTarget === c.id && b.act === act;
    if (act === 'groom') {
      // Mother-and-infant grooming (stage W5; stylization, no source): an animal grooming the infant it holds works on it
      // where it clings (carryMode keeps it on the belly, poses.ts GROOM_LAP). The infant keeps its carry clip and nobody
      // is laid out: before this the groomer's hands chased a partner drawn on its own body.
      if (b.carry !== 0 && b.carrierId === a.id) {
        const p = pairPool[a.slot];
        p.a = a; p.b = b; p.kind = 'lap'; p.sep = 0; p.bHeading = 0; p.clipA = null; p.clipB = null; p.roleA = GROOM_LAP; p.roleB = 0; p.tree = false; p.placeB = false;
        pairings[pairCount++] = p;
        return;
      }
      // The held infant grooming its carrier back: her lap pairing above draws the pair.
      if (mutual && a.carry !== 0 && a.carrierId === b.id) return;
    }
    // Mutual pairs are laid out once; a mating pair always from the male (he mounts from behind).
    if (mutual) {
      if (act === 'mate' && c.sex !== bc.sex) { if (c.sex !== 'male') return; }
      else if (b.id < a.id) return;
    }
    switch (act) {
      case 'groom':
        // Keep the surface within bent-arm reach. Face-to-face pairs need more room for their knees.
        kind = 'groom'; sep = mutual ? 0.39 : 0.36;
        // Stage W9 (stylization; poses.ts groomerRole): a partner with an infant on its body is groomed where the infant
        // is not. Face to face the hands stay on the shoulders and head of one holding an infant on the belly.
        if (mutual) { clipB = 'groom'; roleA = groomerRole(true, b.cr.holdsBack, b.holds && !b.cr.holdsBack); roleB = groomerRole(true, a.cr.holdsBack, a.holds && !a.cr.holdsBack); bHeading = Math.PI; }
        // A receiver that is itself grooming a third animal keeps its own grooming clip and place (stage W5; a drawing
        // rule, not a source): no receiver clip or posture for it; this groomer works on it where it sits.
        else if (groomsThird(b, a)) clipB = null;
        else if (PASSIVE.has(b.act)) {
          const bh5 = b.ca.h5;
          const bSign = bh5 > 0.5 ? 1 : -1;
          clipB = 'groomee';
          const hBase = a.ca.h21 > 0.35 ? 0 : 0.6 * bSign;
          BH_TBL[0] = hBase; BH_TBL[1] = hBase; BH_TBL[2] = bSign * (Math.PI * 0.5); BH_TBL[3] = 0;
          // Groomee posture (grooming v2; stylization, no source): one per pair and bout of 40–70 s. Lying postures
          // only on the ground; a prone receiver lies across the groomer's front, one on its side turns its back.
          const period = 40 + 30 * b.ca.h29;
          let h31 = Math.imul(((a.id * 13 + b.id) | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(31 + 0x632be5ab, 0xc2b2ae35);
          h31 ^= h31 >>> 15; h31 = Math.imul(h31, 0x2c1b3c6d); h31 ^= h31 >>> 12; h31 = Math.imul(h31, 0x297a2d39); h31 ^= h31 >>> 15;
          const bout = Math.floor((SC[SC_ANIM_CLOCK] + ((h31 >>> 0) / 4294967296) * period) / period);
          let h37 = Math.imul(((b.id * 7 + bout) | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(37 + 0x632be5ab, 0xc2b2ae35);
          h37 ^= h37 >>> 15; h37 = Math.imul(h37, 0x2c1b3c6d); h37 ^= h37 >>> 12; h37 = Math.imul(h37, 0x297a2d39); h37 ^= h37 >>> 15;
          const pick = (h37 >>> 0) / 4294967296, ground = (bc.position[1] ?? 0) < 0.5 && b.elevated < 0.5 && b.carry === 0;
          // Stage W5: an animal with an infant on its body never lies down under the groomer (the infant would be
          // pressed into the ground), and one cradling a dead infant, or groomed by the infant it holds, stays seated
          // (the cradling arm is the left one: no raised arm either). The harness override passes the same tests.
          const dead = (bc.carryingDeadId ?? -1) >= 0;
          G_ARGS[0] = pick;
          roleB = groomeePostureAt(G_ARGS, 0, ground, dead || b.holds, dead || (a.carry !== 0 && a.carrierId === b.id), debug.groomee);
          // Stage W9: with an infant riding on its back the receiver turns to the groomer, who works on its front
          // (before this the hands combed through the infant). Not one cradling a dead infant: it keeps its seat.
          roleA = groomerRole(false, b.cr.holdsBack && !dead, false);
          bHeading = roleA === 1 ? Math.PI : BH_TBL[roleB & 3];
        }
        else return;
        break;
      case 'play':
        if (b.act !== 'play') return;
        kind = 'play'; sep = 0.22;
        // (Stage W12: the two swap roles every 2.4 to 4.2 s by pair; it was every 3 s for every pair.)
        let h2p = Math.imul(((a.id * 7 + b.id) | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(2 + 0x632be5ab, 0xc2b2ae35);
        h2p ^= h2p >>> 15; h2p = Math.imul(h2p, 0x2c1b3c6d); h2p ^= h2p >>> 12; h2p = Math.imul(h2p, 0x297a2d39); h2p ^= h2p >>> 15;
        if ((h2p >>> 0) / 4294967296 > 0.7) {
          clipA = 'tickle'; clipB = 'play'; roleB = 1; kind = 'tickle'; sep = 0.3; bHeading = Math.PI;
        } else {
          if (!mutual || a.carry || b.carry || a.holds || b.holds || a.track.y > 0.3 || b.track.y > 0.3 || SC[SC_CUR_SIM_RATE] > K_ABOUT_MAX_RATE) return;
          const r = a.cues.roll;
          stepRollAt(r, a.id, b.id, a.cues.play.next, frameNo, SC, SC_CUR_DT, frameCut || a.track.jumped || b.track.jumped);
          const other = b.cues.roll;
          other.stamp = frameNo; other.partner = a.id; other.time = r.time; other.episode = r.episode; other.top = r.top;
          other.arc = r.arc; other.side = -r.side; other.grip = r.grip; other.brace = r.brace; other.r = r.r;
          clipA = clipB = 'wrestle'; roleA = r.top === a.id ? 0 : 1; roleB = 1 - roleA; bHeading = Math.PI / 2;
        }
        break;
      case 'attack':
        if (!DEFEND_OK.has(b.act)) return;
        kind = 'attack'; sep = 0.2; clipB = b.act === 'attack' ? 'attack' : 'defend'; bHeading = Math.PI / 2;
        break;
      case 'mate':
        kind = 'mate'; sep = 0.26; clipB = 'mate'; roleA = c.sex === 'male' ? 0 : 1; roleB = 1 - roleA; bHeading = 0;
        break;
      case 'reconcile': case 'console':
        if (!PASSIVE.has(b.act) && b.act !== 'submit' && b.act !== 'reconcile' && b.act !== 'console') return;
        kind = 'embrace'; sep = 0.26; clipB = 'embrace'; roleA = act === 'console' ? 1 : 0; roleB = 0; bHeading = Math.PI;
        break;
      case 'beg':
        kind = 'beg'; sep = 0.42; clipB = (bc.carryingMeat ?? 0) > 0 || b.act === 'share' ? 'share' : null; bHeading = Math.PI;
        break;
      case 'share':
        kind = 'share'; sep = 0.45; clipB = b.act === 'beg' ? 'beg' : null; bHeading = Math.PI;
        break;
      case 'pant-grunt':
        kind = 'pant-grunt'; sep = 0.55; clipB = null; bHeading = Math.PI;
        break;
      case 'submit':
        kind = 'submit'; sep = 0.6; clipB = null; bHeading = Math.PI;
        break;
      default: return;
    }
    const p = pairPool[a.slot];
    p.a = a; p.b = b; p.kind = kind; p.sep = sep; p.bHeading = bHeading; p.clipA = clipA; p.clipB = clipB; p.roleA = roleA; p.roleB = roleB; p.tree = false; p.placeB = false;
    pairings[pairCount++] = p;
    if (clipB) receiver[kind === 'play' && roleA === 1 ? a.slot : b.slot] = a.slot + 1;
  }

  // --- Keep bodies from interpenetrating: relax target positions of nearby ground animals apart,
  // except designed contact pairs (fights, wrestling, mating, embraces).
  const contactPairs = new Uint8Array(CAPACITY * CAPACITY);
  function separate() {
    for (let it = 0; it < 2; it++) {
      for (let i = 0; i < animList.length; i++) {
        const a = animList[i];
        if (a.carry !== 0 || !a.chimp.alive || (a.chimp.position[1] ?? 0) > 0.3) continue;
        for (let j = i + 1; j < animList.length; j++) {
          const b = animList[j];
          if (b.carry !== 0 || !b.chimp.alive || (b.chimp.position[1] ?? 0) > 0.3) continue;
          const dx = b.tx - a.tx, dz = b.tz - a.tz;
          const min = 0.36 * (a.morph.size + b.morph.size);
          if (Math.abs(dx) > min || Math.abs(dz) > min) continue;
          const d = Math.sqrt(dx * dx + dz * dz);
          if (d >= min) continue;
          if (contactPairs[a.slot * CAPACITY + b.slot]) continue;
          const ux = d > 1e-4 ? dx / d : Math.sin(a.id * 1.7), uz = d > 1e-4 ? dz / d : Math.cos(a.id * 1.7);
          const push = (min - d) * 0.5;
          a.tx -= ux * push; a.tz -= uz * push; b.tx += ux * push; b.tz += uz * push;
        }
      }
    }
  }

  // --- Trees: placement for climbers, perched and nesting animals.
  const trunkRadius = (t: World['trees'][number]) => 0.28 + (t.height ?? 20) * 0.017;
  function nearestTree(x: number, z: number, maxD: number) { return treeIndex.nearest(x, z, maxD); }
  const treeCache = new Map<number, number>(); // chimp id → tree id for elevated animals
  /** A tree or nest place kept from an act the simulation has left is used only within this distance (m) of the drawn
   * body (a design assumption: wider than a crown). A safety net: a body that has set off is read as on the move
   * (update) and uses no remembered tree at all, so this only bounds what a wrong note in the record could do. */
  const REMEMBERED_TREE_M = 30;
  function treeFor(a: Anim): World['trees'][number] | null {
    const c = a.chimp;
    // (W6: the tree the drawn body is in. The simulation's position is two ticks ahead: an animal still coming down
    // its trunk on screen is already walking away there, out of reach of the tree, and lost its trunk half way down.)
    const px = a.track.n > 0 ? a.track.x : c.position[0], pz = a.track.n > 0 ? a.track.z : c.position[2];
    // Stage W6: by the act the drawn body is in. An animal on its way to a nest tree is still in the crown it is leaving.
    // The tree of an act the simulation has already left (the drawn act is a remembered one) counts only while the
    // drawn body is near it (REMEMBERED_TREE_M): a remembered target must never carry a body across the map.
    if (a.act === 'climb' || a.act === 'nest') {
      const t = treeById.get(a.act === 'nest' && c.nest && c.action === 'nest' ? c.nest.treeId : a.actTarget);
      if (t) {
        const tdx = t.position[0] - px, tdz = t.position[2] - pz;
        if (a.act === c.action || tdx * tdx + tdz * tdz < REMEMBERED_TREE_M * REMEMBERED_TREE_M) return t;
      }
    }
    const cached = treeCache.get(a.id);
    if (cached !== undefined) {
      const t = treeById.get(cached);
      if (t) { const tdx = t.position[0] - px, tdz = t.position[2] - pz; if (tdx * tdx + tdz * tdz < 36) return t; }
    }
    const t = nearestTree(px, pz, 6);
    if (t) treeCache.set(a.id, t.id);
    return t;
  }

  // --- Seats in crowns (stage W9; creatures/perch.ts, docs/staging/w9b-tree-pairs.md). Render-only: simulated positions
  // are never changed. Everything below is a stylization (no source for how chimpanzees arrange themselves on a branch).
  /**
   * The animal's own place in a crown, into its own* fields (once a frame): a point on a limb the environment draws
   * (ownLimb), else out along a stable direction from the crown anchor so it sits on a branch, never in the trunk.
   * ownYaw: the bearing of that place from the trunk; ownTop: the height nothing in this crown is drawn above.
   * (px, pz): the animal's drawn ground point; y0: its simulated height above sea level. (The placement stage W6 had
   * inline in placeGrounded, moved here unchanged so that the pair layout can ask for a partner's place.)
   */
  function ownSeat(a: Anim, tree: World['trees'][number], px: number, pz: number, y0: number) {
    const r0 = trunkRadius(tree);
    let dx = px - tree.position[0], dz = pz - tree.position[2];
    let dl = Math.sqrt(dx * dx + dz * dz);
    if (dl < 0.05) { const ang = a.ca.h41 * Math.PI * 2; dx = Math.sin(ang); dz = Math.cos(ang); dl = 1; }
    let crownTop = Infinity, x: number, y = y0, z: number;
    if (ctx.treeAnchor(tree.id, anchor)) crownTop = anchor.y + 1.5;
    const f = a.branch, was = f.valid, prior = f.tree;
    if (readBranch(ctx, f, tree.id, a.id, a.heading, a.track.x - a.cr.qx, a.track.y - a.cr.qy, a.track.z - a.cr.qz, true)) {
      a.cr.ownLimb = true; x = f.top.x; z = f.top.z; y = f.top.y;
      if (f.valid && a.cr.cFrame === frameNo - 1 && !a.track.jumped && a.cr.seatHost < 0 && !a.paired && !a.cr.lies && a.act !== 'nest') {
        const u = f.axis, cdx = a.cr.cx - x, cdy = a.cr.cy - y, cdz = a.cr.cz - z;
        const prev = cdx * u.x + cdy * u.y + cdz * u.z;
        const maxS = 0.25 * a.morph.size;
        if (cdx * cdx + cdy * cdy + cdz * cdz <= maxS * maxS) {
          const step = (a.track.x - a.cr.qx) * u.x + (a.track.y - a.cr.qy) * u.y + (a.track.z - a.cr.qz) * u.z;
          const ps = prev + step;
          const shift = ps < -maxS ? -maxS : ps > maxS ? maxS : ps;
          x += u.x * shift; y += u.y * shift; z += u.z * shift;
        }
      }
    } else {
      // Out along a stable direction from the crown anchor so the animal sits on a branch, never in the trunk.
      a.cr.ownLimb = false;
      const hasAnchor = crownTop < Infinity;
      const ox = hasAnchor ? anchor.x : tree.position[0], oz = hasAnchor ? anchor.z : tree.position[2];
      const out = 1.0 + a.ca.h43 * 1.6;
      const jit = (a.ca.h46 - 0.5) * 1.8; // animals in one tree spread onto different branches
      const ux = dx / dl * Math.cos(jit) + dz / dl * Math.sin(jit), uz = -dx / dl * Math.sin(jit) + dz / dl * Math.cos(jit);
      x = ox + ux * out; z = oz + uz * out;
      // Keep clear of the trunk axis.
      const tx0 = x - tree.position[0], tz0 = z - tree.position[2], td = Math.sqrt(tx0 * tx0 + tz0 * tz0);
      if (td < r0 + 0.8) { x = tree.position[0] + tx0 / (td || 1) * (r0 + 0.8); z = tree.position[2] + tz0 / (td || 1) * (r0 + 0.8); }
      if (hasAnchor) {
        const lo = anchor.y - 2.5, hi = anchor.y + 0.4;
        y = (y < lo ? lo : y > hi ? hi : y) + (a.ca.h44 - 0.5) * 0.6;
      }
    }
    a.cr.ownX = x; a.cr.ownY = Math.min(y, crownTop); a.cr.ownZ = z; a.cr.ownYaw = Math.atan2(x - tree.position[0], z - tree.position[2]); a.cr.ownTop = crownTop; a.cr.ownFrame = frameNo;
    // What the environment answered. The field map draws its forest in a window round the camera: when the camera
    // arrives at a far tree the limbs appear (and a place found without them is 3 to 17 m from the limb), and they go
    // when it leaves. placeGrounded draws that change at once.
    const src = a.cr.ownLimb ? 2 : crownTop < Infinity ? 1 : 0;
    if (src !== a.cr.ownSrc || was !== f.valid || prior !== tree.id) { a.cr.ownSrc = src; a.cr.ownCut = frameNo; }
  }
  /** The animal's own place in its crown as it stands before this frame's motion (the pair layout runs first). False
   * when it is in no tree. */
  function ownOf(a: Anim): boolean {
    const tree = treeFor(a);
    if (!tree) return false;
    if (a.cr.ownFrame === frameNo && a.branch.tree === tree.id) return true;
    const tg = treeGroundY.get(tree.id) ?? ctx.groundHeight(tree.position[0], tree.position[2]);
    ownSeat(a, tree, a.track.x + a.ox, a.track.z + a.oz, tg + a.track.y);
    return true;
  }
  // A level bough: the support a pair, a chain or a lying animal is drawn on. The environment's crown limbs are few,
  // steep (they kink upward toward the leaves) and a metre or two long, so two animals at grooming distance do not fit
  // on one at one height, and a body cannot lie along one. The bough is a prop (the stick the harness has always drawn
  // under perched animals): it crosses the host's own limb at the host's seat, set a little toward the trunk so that
  // bodies on it clear the rising limb, and runs across the limb's direction, where there is room both ways.
  // Sizes in body lengths of the host (design assumptions): inset 0.22, end margin 0.45, radius 0.065 (0.095 under a
  // lying body, about 28 cm thick for an adult), half the length under a lying body 0.62.
  // A bough is never drawn thicker than half the trunk beside it (BOUGH_TRUNK), and its line keeps BOUGH_CLEAR body
  // lengths from the bark, so that nobody on it sits in the trunk (in small trees the limbs start at the bole).
  const BOUGH_INSET = 0.22, BOUGH_MARGIN = 0.45, BOUGH_R = 0.065, BOUGH_R_LIE = 0.095, LIE_HALF = 0.62, BOUGH_TRUNK = 0.5, BOUGH_CLEAR = 0.45;
  /** What a tree offers to lie on, by its height in metres (design assumptions; perch.ts perchPosture): from 18 m a limb
   * a body can lie prone on (the environment draws limbs about a fifth as thick as the trunk, which thickens with
   * height: about 25 cm at 18 m); from 10 m a bough to recline along; under that, seated postures only. */
  const LARGE_LIMB_TREE_M = 18, RECLINE_TREE_M = 10;
  /** Two seats nearer than this share of the two body sizes are in each other's bodies, and the gap a neighbour joining
   * a bough is given (design assumptions; the ground's separation uses 0.36). */
  const CROWD = 0.42, NEIGHBOUR_GAP = 0.44;
  /** (Stage W11: the rule that a seat more than 6 m away is drawn at once is gone; the fastest a body moves to its
   * seat is perch.ts clamberSpeed, 2.5 m a second of real time up to Watch 4x, and a long move is drawn clambering.) */
  /** Lays host h's bough for this frame (once): origin, axis and an empty extent. False when it is in no tree. */
  function boughOf(h: Anim): boolean {
    if (h.cr.gFrame === frameNo) return true;
    if (!ownOf(h)) return false;
    const k = h.cr.ownLimb ? BOUGH_INSET * h.morph.size : 0, tree = treeFor(h)!;
    h.cr.gx = h.cr.ownX - Math.sin(h.cr.ownYaw) * k; h.cr.gy = h.cr.ownY; h.cr.gz = h.cr.ownZ - Math.cos(h.cr.ownYaw) * k;
    // Clear of the bark, and across the direction out from the trunk as it stands at this height (it leans).
    trunkPoint(tree, h.cr.gy + 0.4 * h.morph.size, T4b);
    let rx = h.cr.gx - T4b.x, rz = h.cr.gz - T4b.z, rd = Math.sqrt(rx * rx + rz * rz);
    if (rd < 1e-3) { rx = Math.sin(h.cr.ownYaw); rz = Math.cos(h.cr.ownYaw); rd = 1; }
    const need = T4b.w + BOUGH_CLEAR * h.morph.size;
    if (rd < need) { h.cr.gx = T4b.x + rx / rd * need; h.cr.gz = T4b.z + rz / rd * need; }
    h.cr.gr = Math.max(0.03 * h.morph.size, Math.min(BOUGH_R_LIE * h.morph.size, BOUGH_TRUNK * T4b.w));
    // The axis: place s along the bough is the point (gx + cos(gyaw) s, gz − sin(gyaw) s); one of the two ways by individual.
    h.cr.gyaw = Math.atan2(rx, rz) + (h.ca.h71 > 0.5 ? 0 : Math.PI);
    h.cr.gt0 = 0; h.cr.gt1 = 0; h.cr.gFrame = frameNo;
    return true;
  }
  /** Seats animal a at place `at` of host h's bough (h's bough is laid). */
  function seatOn(a: Anim, h: Anim, at: number) {
    a.cr.seatHost = h.id; a.cr.seatX = h.cr.gx + Math.cos(h.cr.gyaw) * at; a.cr.seatY = h.cr.gy; a.cr.seatZ = h.cr.gz - Math.sin(h.cr.gyaw) * at;
    if (at < h.cr.gt0) h.cr.gt0 = at;
    if (at > h.cr.gt1) h.cr.gt1 = at;
  }
  // Probe (capture scripts): where an animal sits in its crown and how far its drawn body is from its tree's trunk.
  debug.crown = (id: number) => {
    const a = anims.get(id);
    if (!a) return null;
    const tree = treeFor(a), c = a.chimp;
    let clear = NaN, tx = NaN, tz = NaN;
    if (tree) { trunkPoint(tree, a.by + 0.4 * a.morph.size, T4b); clear = _hyp2(a.bx - T4b.x, a.bz - T4b.z) - T4b.w; tx = T4b.x; tz = T4b.z; }
    return { up: a.cr.up, trunk: [tx, tz], nestK: a.cr.nestK, tree: tree?.id ?? -1, treeHeight: tree?.height ?? 0, seatHost: a.cr.seatHost, lies: a.cr.lies, perchRole: a.cr.perchRole, onLimb: a.cr.ownLimb, own: [a.cr.ownX, a.cr.ownY, a.cr.ownZ], seat: [a.cr.sx, a.cr.sy, a.cr.sz],
      offsetM: _hyp2(a.bx - c.position[0], a.bz - c.position[2]), ownOffsetM: _hyp2(a.cr.ownX - c.position[0], a.cr.ownZ - c.position[2]), trunkClearM: clear, bough: a.cr.gm > 0.02 ? [a.cr.g0 - a.cr.gm, a.cr.g1 + a.cr.gm] : null, join: a.cr.gm > 0.02 ? a.cr.gJoin : null };
  };
  const SP: SeatPairs = { a: new Int32Array(64), b: new Int32Array(64), sep: new Float32Array(64), n: 0 };
  const seatHostOf = new Int32Array(CAPACITY), seatAt = new Float32Array(CAPACITY), seatDone = new Uint8Array(CAPACITY), seatId = new Int32Array(CAPACITY), seatRank = new Float64Array(CAPACITY);
  const slotAnim: (Anim | undefined)[] = new Array<Anim | undefined>(CAPACITY).fill(undefined);
  // Seats taken in crowns this frame: the animals that host a bough or sit alone at their own place.
  const taken: (Anim | undefined)[] = new Array<Anim | undefined>(CAPACITY).fill(undefined);
  /**
   * Who sits where off the ground this frame (perch.ts holds the rules): everyone joined by pairings shares one bough
   * at the ground layout's distances, each actor at its partner; an animal resting alone takes its posture of the
   * bout, and a bough when that posture lies down; and an animal whose own place is inside another's body, or on an
   * occupied bough, sits beside it on that bough (the environment has a handful of limbs per crown and a limb is chosen
   * by the animal's id: two animals often drew the same spot, and the ground's separation does not reach a crown).
   * Sets seat places and headings; placeGrounded draws them. Runs once a frame, before motion. Nothing here allocates.
   */
  function layoutCrowns() {
    const dt = SC[SC_DT];
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      a.cr.wasHost = a.cr.gOn;
      a.cr.seatHost = -1;
      a.cr.seatFace = NaN;
      a.cr.gOn = false;
      a.cr.nestWas = a.cr.nestSlew;
      a.cr.nestSlew = false;
    }
    if (SP.n) {
      for (let i = 0; i < SP.n; i++) for (let k = 0; k < 2; k++) {
        // The bough stays with the animal that hosted it in the frame before, else it is that of an animal that is only
        // worked on (the others come to it), else the lowest id's.
        const x = slotAnim[k ? SP.b[i] : SP.a[i]]!;
        seatHostOf[x.slot] = -1; seatId[x.slot] = x.id; seatRank[x.slot] = (x.cr.wasHost ? 0 : actorIds[x.slot] ? 2 : 1) * 1e6 + x.id;
      }
      seatGroups(SP, seatId, seatRank, seatHostOf, seatAt, seatDone);
      for (let i = 0; i < SP.n; i++) for (let k = 0; k < 2; k++) { const h = slotAnim[k ? SP.b[i] : SP.a[i]]!; if (seatHostOf[h.slot] === h.slot && h.cr.seatHost < 0 && boughOf(h)) seatOn(h, h, 0); }
      for (let i = 0; i < SP.n; i++) for (let k = 0; k < 2; k++) {
        const a = slotAnim[k ? SP.b[i] : SP.a[i]]!, h = slotAnim[seatHostOf[a.slot]];
        if (!h || h === a || a.cr.seatHost >= 0 || h.cr.seatHost !== h.id) continue;
        // No further from its own simulated position than it could already be drawn (perch.ts seatAllowed); one that
        // would be stays on its own branch, as before this stage.
        const at = seatAt[a.slot], own = ownOf(a) ? _hyp2(a.cr.ownX - a.track.x, a.cr.ownZ - a.track.z) : 0;
        if (!seatAllowed(_hyp2(h.cr.gx + Math.cos(h.cr.gyaw) * at - a.track.x, h.cr.gz - Math.sin(h.cr.gyaw) * at - a.track.z), own)) continue;
        seatOn(a, h, at); h.cr.gOn = true;
      }
      // A host nobody could join keeps its own place.
      for (let i = 0; i < SP.n; i++) for (let k = 0; k < 2; k++) { const h = slotAnim[k ? SP.b[i] : SP.a[i]]!; if (h.cr.seatHost === h.id && !h.cr.gOn) h.cr.seatHost = -1; }
      // Each actor faces its partner along the bough; a receiver this pairing places is turned as on the ground.
      for (let i = 0; i < pairCount; i++) {
        const p = pairings[i];
        if (!p.tree) continue;
        const a = p.a, b = p.b;
        if (a.cr.seatHost < 0 || a.cr.seatHost !== b.cr.seatHost) continue;
        const face = Math.atan2(b.cr.seatX - a.cr.seatX, b.cr.seatZ - a.cr.seatZ);
        a.cr.seatFace = face; a.headingTarget = face;
        if (p.placeB) { b.cr.seatFace = face + p.bHeading; b.headingTarget = b.cr.seatFace; }
      }
    }
    let nTaken = 0;
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.cr.gOn) taken[nTaken++] = a;
    }
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      if (!a.cr.up) {
        a.cr.lies = false;
        // Stage W11: an animal in its nest (building or asleep; `up` leaves the nest act out) is turned by ONE heading
        // too: the bearing of its place from the trunk with its own offset, and while it builds the turn of the moment
        // (perch.ts nestTurn). The motion step's target and the placement's are this same value, as for an animal on
        // its limb below. Before, the motion step pulled it toward the simulated heading (at a rate that follows the
        // frame time) and the placement pulled it back (at a fixed rate): with every third frame 35 ms longer a
        // builder's heading travelled 98 rad in 80 s, a sleeper's 9 rad in 10 s, and the builder's four turns came out
        // at 1.0 rad instead of 1.9. Not while its decision beat turns it to what it chose (as below).
        if (a.act === 'nest' && a.carry === 0 && a.chimp.alive && a.track.y > 0.3 && !a.onTrunk && a.chimp.action !== 'climb' && !(a.way === Way.soon && a.beat.phase >= Phase.look) && ownOf(a)) {
          // (W12: the turns are the animal's own. Stage W13: they are made only as far as a watcher has the time for
          // them at the speed being played, no faster than a turn is read, and what was turned stays when the nest is
          // done: perch.ts nestTurnStep. The heading itself goes to this facing under the same limit, updateMotion.)
          // (Second reading: it sits down facing as it came, perch.ts nestArrive. Until it has, and for a body first
          // drawn in its nest, the facing is the seat's own: out from the trunk with its own offset.)
          nestArrive(a.cr.nt, a.cr.nestWas, a.cr.clamber, a.heading, a.cr.ownYaw);
          nestTurnStep(a.cr.nt, a.id, a.cr.nestK, dt, SC[SC_CUR_SET_RATE]);
          a.cr.seatFace = (a.cr.nt.arr === 2 ? a.cr.nt.f : a.cr.ownYaw + (_hash01(a.id, 45) - 0.5) * 1.2) + a.cr.nt.h; a.headingTarget = a.cr.seatFace; a.cr.nestSlew = true;
        }
        continue;
      }
      // Its resting posture of this bout (perch.ts), from those its tree offers.
      const tree = treeFor(a), th = tree ? tree.height ?? 0 : 0;
      // (Never prone for an infant, nor for an animal with an infant on its body: it would lie on it.)
      a.cr.perchRole = perchPosture(a.id, perchBout(a.id, SC[SC_ANIM_CLOCK]), th >= LARGE_LIMB_TREE_M && a.chimp.age >= 4 && !a.holds ? 2 : th >= RECLINE_TREE_M ? 1 : 0, debug.perch);
      if (a.cr.seatHost >= 0) { a.cr.lies = false; continue; }
      if (!ownOf(a)) { a.cr.lies = false; continue; }
      // Its own place, unless that is inside a body already seated: then beside it, on that animal's bough. An animal
      // that lies, or would in this bout, needs room for its length as well (`near`): with a neighbour inside that it
      // stays seated. (Looked for before the lying seat is given: a body lying down was laid through its neighbour;
      // filmed, a three-year-old reclining inside a feeding adult 0.27 m away.)
      const long = perchLies(a.cr.perchRole) || (a.clip === 'perch' && perchLies(a.role)) ? LIE_HALF * a.morph.size : 0;
      let h: Anim | undefined, near = false;
      for (let i = 0; i < nTaken && !h; i++) {
        const o = taken[i]!, reach = CROWD * (a.morph.size + o.morph.size), laid = o.cr.gFrame === frameNo;
        if (Math.abs(a.cr.ownY - (laid ? o.cr.gy : o.cr.ownY)) > reach * 2) continue;
        let d: number;
        if (laid) {
          // A bough: the distance from the place to the stretch its members sit on.
          const ex = a.cr.ownX - o.cr.gx, ez = a.cr.ownZ - o.cr.gz, cx = Math.cos(o.cr.gyaw), cz = -Math.sin(o.cr.gyaw);
          const proj = ex * cx + ez * cz;
          const tc = proj < o.cr.gt0 ? o.cr.gt0 : proj > o.cr.gt1 ? o.cr.gt1 : proj;
          const qx = ex - cx * tc, qz = ez - cz * tc;
          d = Math.sqrt(qx * qx + qz * qz);
        } else { const qx = a.cr.ownX - o.cr.ownX, qz = a.cr.ownZ - o.cr.ownZ; d = Math.sqrt(qx * qx + qz * qz); }
        if (d < reach) h = o;
        else if (d < reach + long) near = true;
      }
      if (h || near) { if (perchLies(a.cr.perchRole)) a.cr.perchRole = PERCH.hold; a.cr.lies = false; }
      // A lying posture (as drawn: the clip and role of the last pose) takes a bough through its own seat and lies along it.
      // (Never the actor of a pairing: its role is its pairing's this frame, not the posture it was drawn in.)
      // (Stage W11: and it still lies while it clambers the way to the bough it was given for lying, or its place would
      // go back to its limb the moment the clambering clip replaced the lying one, and it would go to and fro.)
      else a.cr.lies = !a.paired && ((a.clip === 'perch' && perchLies(a.role)) || (a.clip === 'clamber' && a.cr.lies && perchLies(a.cr.perchRole)));
      if (a.cr.lies && boughOf(a)) {
        const half = LIE_HALF * a.morph.size;
        a.cr.seatHost = a.id; a.cr.seatX = a.cr.gx; a.cr.seatY = a.cr.gy; a.cr.seatZ = a.cr.gz; a.cr.gt0 = -half; a.cr.gt1 = half; a.cr.gOn = true;
        a.cr.seatFace = a.cr.gyaw + Math.PI / 2; a.headingTarget = a.cr.seatFace;
        taken[nTaken++] = a;
        continue;
      }
      if (h && boughOf(h)) {
        if (h.cr.seatHost < 0) seatOn(h, h, 0);
        const t = (a.cr.ownX - h.cr.gx) * Math.cos(h.cr.gyaw) - (a.cr.ownZ - h.cr.gz) * Math.sin(h.cr.gyaw), gap = NEIGHBOUR_GAP * (a.morph.size + h.morph.size);
        const at = t < (h.cr.gt0 + h.cr.gt1) * 0.5 ? h.cr.gt0 - gap : h.cr.gt1 + gap;
        seatOn(a, h, at); h.cr.gOn = true;
        // It sits along the bough, turned the way that is nearer to how it faced on its own limb.
        const along = h.cr.gyaw + Math.PI / 2, own = a.cr.ownYaw + (a.ca.h45 - 0.5) * 1.2;
        a.cr.seatFace = Math.cos(own - along) >= 0 ? along : along + Math.PI; a.headingTarget = a.cr.seatFace;
      } else {
        taken[nTaken++] = a;
        // On its own limb it faces roughly outward along it, as before this stage, but by ONE damped turn: the heading
        // target of the motion step is that facing too. Before, the motion step pulled the heading to the simulated
        // heading at a rate that follows the frame time and the placement pulled it back to the limb at a fixed rate,
        // so the balance between the two moved with every change of frame time and a perched animal rocked on its seat
        // (wrists 1 to 2.4 m of path in 12 s on a busy machine). Not while its decision beat turns it to what it chose
        // (placeGrounded, stage W6): then it keeps the heading it has.
        if (!(a.way === Way.soon && a.beat.phase >= Phase.look)) { a.cr.seatFace = a.branch.valid && !a.cr.lies && !a.paired ? a.branch.yaw : a.cr.ownYaw + (a.ca.h45 - 0.5) * 1.2; a.headingTarget = a.cr.seatFace; }
      }
    }
    // Stage W11: a body clambering to its place faces along its line of travel (placeGrounded), by the same single turn.
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.cr.clamber) { a.cr.seatFace = a.cr.clamberYaw; a.headingTarget = a.cr.clamberYaw; }
    }
    // The drawn boughs ease out to their members and back in when they leave.
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (!a.cr.gOn && a.cr.gm <= 0) continue;
      a.cr.g0 = _damp(a.cr.g0, a.cr.gOn ? a.cr.gt0 : 0, 6, dt); a.cr.g1 = _damp(a.cr.g1, a.cr.gOn ? a.cr.gt1 : 0, 6, dt);
      a.cr.gm = _damp(a.cr.gm, a.cr.gOn ? BOUGH_MARGIN * a.morph.size : 0, 6, dt);
      if (!a.cr.gOn && a.cr.gm < 0.01) { a.cr.gm = 0; a.cr.g0 = 0; a.cr.g1 = 0; }
    }
  }

  // --- Border patrols (creatures/patrol.ts): each animal's leg and file position, from parties with a published
  // Party.patrolPhase. Animals whose party has none keep today's patrol clips.
  const patrolParties = new Map<number, World['parties'][number]>();
  const PCLIP: PatrolClip = { clip: '', role: 0, gait: null };
  const PLOOK = createPatrolLook(), CUE = createFileCue();
  function resolvePatrol(a: Anim) {
    const cue = fileCue(a.chimp, patrolParties, CUE);
    stepLeg(a, a.carry === 0 ? cue.code : PatrolCode.none, world.time, playback.renderT, SC[SC_ANIM_CLOCK]);
    a.ap.pIndex = cue.index; a.ap.pCount = cue.count; a.ap.pAhead = cue.ahead; a.ap.pBehind = cue.behind;
    if (a.pCode === PatrolCode.none) return;
    a.ap.patrolAt = world.time;
    // Back-look side: toward the animal behind (its side in this animal's body frame), else a stable side per animal.
    const b = a.ap.pBehind >= 0 ? anims.get(a.ap.pBehind) : undefined;
    a.ap.pSide = backSide(a.id);
    if (b) { const lx = (b.x - a.x) * Math.cos(a.heading) - (b.z - a.z) * Math.sin(a.heading); if (Math.abs(lx) > 0.05 * a.morph.size) a.ap.pSide = lx > 0 ? 1 : -1; }
  }
  /** A display or call by an animal whose patrol leg ended less than RELEASE_WINDOW_H ago: the patrol's release. */
  function releasing(a: Anim): boolean {
    const since = world.time - a.ap.patrolAt;
    if (!(since >= 0 && since < RELEASE_WINDOW_H)) return false;
    const c = a.chimp, act = c.action;
    return act === 'display' || act === 'charge' || (act === 'call' && (c.vocal === 'drum' || c.vocal === 'pant-hoot'));
  }

  // --- Clip choice from action, motion, pairing, carrying and height.
  // Stage W6: the act is the one the drawn body is in (a.act, drawn.ts): while its tag still reads "about to" or
  // "walking to", the body keeps the pose of the act before, sits up or rises in the last moments (the decision beat,
  // creatures/beat.ts), walks or climbs when its path does, and stands neutral when it pauses on the way; the pose of
  // the new act comes at the moment the tag turns plain. The timings and substitutions are stylizations.
  const NEUTRAL: [string, number, Gait | null] = ['stand', 0, null], CLAMBER: [string, number, Gait | null] = ['clamber', 0, 'walk'];
  // (The length of the building, four minutes since stage W6, is perch.ts NEST_BUILD_S since stage W12: the simulation builds
  // for 3 to 5 [H, nestBuildMinS and nestBuildSpanS], and the drawn building now ends when the simulation's does.
  // Stage W9: the nest grows over it, and the builder faces five ways in turn, perch.ts nestTurn; stylization.)
  const chosen: [string, number, Gait | null] = ['', 0, null];
  function choice(clip: string, role: number, gait: Gait | null) {
    chosen[0] = clip; chosen[1] = role; chosen[2] = gait;
    return chosen;
  }
  function chooseClip(a: Anim, moving: boolean): [string, number, Gait | null] {
    const fast = SC[SC_FAST];
    const c = a.chimp;
    if (debug.clip) return choice(debug.clip, 0, null);
    if (a.carry === 1) return choice(c.alive ? 'carryVentral' : 'deadCarried', 0, null);
    if (a.carry === 2) return choice('carryDorsal', 0, null);
    if (!c.alive || c.action === 'dead') return choice('dead', 0, null);
    // Stage W11: more than a metre from its place in a tree (a pair's bough, its own limb, the bark), it clambers there
    // on all fours, whatever its act (placeGrounded sets it; perch.ts clambering). Before, it slid there seated, or
    // was put there in one frame.
    // (Not here for an animal in its nest act: the nest's progress is worked out below first, or a builder that clambered
    // the last metre to its nest place lost it, was sent back to its limb, and went to and fro for the whole build.)
    const act = a.act;
    const high = a.elevated > 0.5;
    // (Second reading: a paired actor keeps the role its pairing writes every frame. Returned with role 0 the clip was
    // dropped and started again three times a second, and its fresh clock held the animal on all fours for up to a
    // third of a second after it had reached its partner: the fault stage W5 found on receivers.)
    if (a.cr.clamber && !(act === 'nest' && (high || c.nest))) return a.paired ? choice('clamber', a.role, 'walk') : CLAMBER;
    const about = a.way !== Way.none, onWay = a.way >= Way.going;
    // Stage W6: on its tree's trunk, going up or down, whatever its act (placeGrounded): the climb cycle. The creature
    // layer drives its phase by height, so going down runs it backwards (feet first: the project's drawing rule).
    if (a.trunkK > 0.5 && a.y > 0.25 && act !== 'climb') return choice(Math.abs(a.track.vy) * SC[SC_PB_RATE] > 0.02 || a.vel > 0.02 ? 'climb' : 'clingTrunk', 0, 'climb');
    // W1: an animal above 0.3 m is drawn at its place on a branch whatever its sim position does there (placeGrounded
    // uses the same height), so sideways movement at height takes no locomotion clip: it would walk or gallop on the
    // spot (players at 12 m were drawn galloping). It keeps the clip of what it is doing; climbing keeps its own. A
    // clamber clip that moves through the crown is a later stage.
    const still = !moving || (a.y > 0.3 && act !== 'climb');
    if (a.cues.roll.stamp === frameNo) return choice('wrestle', 0, null);
    if (a.cues.directed && !a.paired && !high) return choice('pantGrunt', 0, null);
    if (a.cues.takeover.active && moving && !a.paired && !high) return choice('bipedWalk', 0, 'biped');
    const recv = receiver[a.slot] ? pairPool[receiver[a.slot] - 1] : undefined;
    if (recv && recv.clipB && still) return choice(recv.clipB, recv.roleB, null);
    if (a.pairClip && still) return choice(a.pairClip, a.role, null);
    const pairA = a.paired;
    if (act === 'climb' && (c.position[1] ?? 0) > 0.25) return choice(moving || a.vel > 0.02 ? 'climb' : 'clingTrunk', 0, 'climb');
    if (act === 'nest' && (high || c.nest)) {
      // The first minutes in the nest tree are construction: four simulated minutes from the moment the drawn body
      // arrived there (stage W6: the act's own clock also counts the walk and the climb to the tree, so a long way
      // left no building to see), or of the act when the arrival was not seen. An animal about to leave its nest
      // (the drawn act is still the night's) sleeps on, then sits up.
      // (Not after skipped states: the moment the body was first seen in the nest is then not its arrival, and every
      // sleeper would build for four minutes after a fast-forward.)
      const seen = a.acts.shown === a.acts.since && Number.isFinite(a.acts.shownAt) && !startUnseen(a.acts);
      // Stage W12: building or asleep is the simulation's own word (perch.ts nestProgress). It publishes Chimp.nest when
      // the building ends. A nest that is there in the first frame the body is drawn in this nest act was never seen
      // being built, and the animal is drawn in it: before, the test was the clock alone ("fewer than 240 s in the
      // act"), and a new world, which opens with every animal in a finished nest and that clock at 0, showed a whole
      // community building for four minutes, in step. A nest that appears while the body builds ends the building when
      // the body's own drawn time reaches it. Read only: nothing here writes the World.
      const drawnT = playback.renderT - a.late, has = c.action === 'nest' && c.nest !== null;
      if (a.cr.nestFor !== a.acts.since) { a.cr.nestFor = a.acts.since; a.cr.nestDoneAt = has ? -Infinity : Infinity; a.cr.nestTop = 0; nestTurnReset(a.cr.nt); }
      else if (a.cr.nestDoneAt === Infinity && has) { a.cr.nestDoneAt = world.time; a.cr.nestRampT = drawnT; a.cr.nestRampK = a.cr.nestK < 1 ? a.cr.nestK : 0; }
      const built = seen ? (drawnT - a.acts.shownAt) * 3600 : c.actionTime ?? 9999;
      // Stage W9: how far the building has come, for the nest that grows under it and the builder's turns (placeGrounded).
      // (Second reading: the building of one nest act never goes back, nestTop. `built` starts again when the renderer
      // changes clocks, as in the frame a time-lapse stops; the builder then turned back through headings it had faced.)
      const k = about ? 1 : nestProgress(a.cr.nestDoneAt, drawnT, built, a.cr.nestRampT, a.cr.nestRampK, a.cr.nestTop), building = k < 1;
      if (building) a.cr.nestTop = k;
      a.cr.nestK = k;
      if (a.cr.clamber) return CLAMBER;
      if (about && still && (a.beat.up || a.beat.phase !== Phase.none)) { a.beat.up = true; return choice('perch', 0, null); }
      return choice(building ? 'nestBuild' : 'sleep', 0, null);
    }
    if (a.pCode !== PatrolCode.none && !high) {
      // Border patrol with a published leg (creatures/patrol.ts); without one the ordinary patrol clips below apply.
      if (a.pCode === PatrolCode.listen && !moving) a.ap.pVariant = listenVariant(a.id, a.ap.pIndex, a.ap.pCount, SC[SC_ANIM_CLOCK], a.pSince);
      const pc = patrolClip(a.pCode, moving, a.ap.pVariant, PCLIP);
      if (pc) {
        if (!moving) { a.fastGait = false; a.ap.pVariant = pc.role; }
        else if (a.pCode === PatrolCode.return && (a.fastGait = fast > (a.fastGait ? 3.2 * 0.8 : 3.2))) return choice('gallop', 0, 'gallop');
        return choice(pc.clip, pc.role, pc.gait);
      }
    }
    if (!still) {
      // Walk ↔ gallop with hysteresis (exit 20% below entry) so speed noise cannot flicker the gait.
      // (W6: a body still finishing the act before moves in that act's gait; one on its way to the new act in the new one's.)
      switch (about && !onWay ? act : c.action) {
        case 'charge': return choice('gallop', 1, 'gallop');
        case 'flee': case 'hunt': return choice('gallop', 0, 'gallop');
        case 'play': a.fastGait = fast > (a.fastGait ? 1.2 * 0.8 : 1.2); return a.fastGait ? choice('gallop', 0, 'gallop') : choice('walk', 0, 'walk');
        case 'display': a.fastGait = fast > (a.fastGait ? 2.2 * 0.8 : 2.2); return a.fastGait ? choice('gallop', 2, 'gallop') : choice('swagger', 0, 'biped');
        case 'transfer': case 'patrol': return choice('sneak', 0, 'sneak');
        default: a.fastGait = fast > (a.fastGait ? 3.2 * 0.8 : 3.2); return a.fastGait ? choice('gallop', 0, 'gallop') : choice('walk', 0, 'walk');
      }
    }
    a.fastGait = false;
    if (about) {
      // Paused on the way to the act (a ford, the foot of the tree): a neutral pose, never the pose of the act it has
      // not reached and not the one it left.
      if (onWay) return high ? choice('perch', 0, null) : NEUTRAL;
      // Not set off yet. On the ground a lying animal sits up as its beat begins (lying, its eyes are half shut and its
      // head barely turns: the glance and the look would not show), and stays up (beat.up); once
      // the body's own time has reached a trip the simulation has not started moving, it stands and waits for company.
      if (!high) {
        if (a.beat.waiting) return NEUTRAL;
        if (a.beat.up || (a.beat.phase !== Phase.none && a.posture === Posture.lying)) { a.beat.up = true; return choice('sitIdle', 0, null); }
      }
    }
    if (high) {
      // Stage W9: resting in a crown takes the individual's posture of the bout (creatures/perch.ts); sheltering and
      // alarm keep their own clips (their crown variants, poses.ts), and a mother whose infant is suckling on her sits
      // in the nursing posture. All of them used to be the one seated 'perch'. An animal lying along a bough sits up
      // as its decision beat begins and stays up, as one lying on the ground does (the glance and the look of the beat
      // do not show on a lying body; stage W6's rule).
      const rest = about && (a.beat.up || (a.beat.phase !== Phase.none && a.posture === Posture.lying)) ? (a.beat.up = true, PERCH.hold) : a.cr.perchRole;
      switch (act) {
        case 'forage': return choice('forage', 0, null);
        case 'groom': if (pairA) return choice('groom', a.role, null); break;
        case 'call': return choice('pantHoot', 0, null);   // (in a crown the clip seats it on its limb: PoseCtx.inTree)
        case 'play': return choice('play', 0, null);
        case 'shelter': return choice('shelter', 0, null);
        case 'alarm': return choice('alarm', 0, null);
        // The actor of a pair laid out in the crown plays its part of the pair, as on the ground (its partner already did).
        case 'mate': if (pairA) return choice('mate', a.role, null); break;
        case 'reconcile': if (pairA) return choice('embrace', 0, null); break;
        case 'console': if (pairA) return choice('embrace', 1, null); break;
        case 'beg': if (pairA) return choice('beg', 0, null); break;
        case 'share': if (pairA) return choice('share', 0, null); break;
        default: break;
      }
      if (a.cr.nursed) return choice('nurse', 0, null);
      // The actor of a pairing with no clip of its own at height (a pant-grunt, a submission, an attack) keeps the seat
      // its pairing names: update() rewrites a paired actor's role every frame, so any other posture was dropped and
      // started again about three times a second (the fault stage W5 found on receivers; measured here before the fix:
      // 11 clip changes in 4 s). The pairing's role is 0 in all three, the plain seat.
      if (pairA) return choice('perch', perchLies(a.role) ? PERCH.hold : a.role, null);
      // Only an animal that rests, or keeps a resting companion company (follow), lies down along a bough; in any other
      // act (guarding a mate, a pause in a trip, a partner out of reach) it keeps to the seated postures.
      return choice('perch', act !== 'rest' && act !== 'follow' && perchLies(rest) ? PERCH.hold : rest, null);
    }
    switch (act) {
      // While the body waits for its next act the resting posture it is in stays (the decision that ends the rest also
      // re-rolls the hash the posture is drawn from: without this it would lie down or sit up at that moment).
      // An animal that comes out of another pose (it was being groomed) while it waits does not lie down for a moment: it sits.
      case 'rest': {
        if (about) return a.clip === 'rest' ? choice('rest', a.role, null) : choice('sitIdle', 0, null);
        let h = Math.imul((a.id | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((c.decisionVersion ?? 0) + 0x632be5ab, 0xc2b2ae35);
        h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
        return choice('rest', Math.floor(((h >>> 0) / 4294967296) * 3), null);
      }
      case 'forage': return choice('forage', 0, null);
      case 'drink': return choice('drink', 0, null);
      case 'travel': case 'follow': case 'consort': return choice('stand', 0, null);
      case 'transfer': return choice('stand', 0, null);
      case 'groom': return pairA ? choice('groom', a.role, null) : choice('sitIdle', 0, null);
      case 'play': return choice('play', 0, null);
      case 'climb': return choice('stand', 0, null);
      case 'patrol': return choice('patrol', 0, null);
      case 'display': return a.drumTree >= 0 ? choice('drum', 0, null) : choice('display', 0, null); // drumTree: patrol release only
      case 'flee': return choice('cower', 0, null);
      case 'hunt': return choice('hunt', 0, null);
      case 'mate': return choice('mate', a.role, null);
      case 'nurse': return choice('nurse', 0, null);
      case 'nest': return choice('sleep', 0, null);
      case 'pant-grunt': return choice('pantGrunt', 0, null);
      case 'charge': return choice('charge', 0, null);
      case 'attack': return choice('attack', 0, null);
      case 'submit': return choice('submit', a.ca.h31 > 0.7 ? 1 : 0, null);
      case 'reconcile': return choice('embrace', 0, null);
      case 'console': return choice('embrace', 1, null);
      case 'share': return choice('share', 0, null);
      case 'beg': return choice('beg', 0, null);
      case 'guard': return choice('guard', 0, null);
      case 'shelter': return choice('shelter', 0, null);
      // Stage W13: a caller keeps the posture it was in (poses.ts CALL_BASE): seated if it sat or lay, on all fours if it
      // stood or walked. Read once, when the clip begins, from the pose it was last drawn in.
      case 'call': return c.vocal === 'drum' ? choice('drum', 0, null) : choice('pantHoot', a.clip === 'pantHoot' ? a.role : a.posture === Posture.seated || a.posture === Posture.lying ? CALL_BASE.seat : CALL_BASE.quad, null);
      case 'alarm': return choice('alarm', 0, null);
      default: return choice('stand', 0, null);
    }
  }

  // --- Infant carrying, mirroring the sim (sim/candidates isCarried): ventral before ~0.45 y, otherwise
  // carried below ~1.2 y and while the mother travels or nests. Ventral also while climbing or nursing.
  const TRAVELING = new Set(['travel', 'patrol', 'flee', 'consort', 'transfer', 'hunt', 'charge', 'follow']);
  function carrierOf(a: Anim): Anim | undefined {
    const c = a.chimp;
    const m = c.motherId >= 0 ? anims.get(c.motherId) : undefined;
    if (m && m.chimp.alive) return m;
    // Orphans may be carried by a caretaker: accept any adult the sim has stacked the infant onto.
    if ((c.position[1] ?? 0) < 0.15) return undefined;
    for (let i = 0; i < animList.length; i++) { const o = animList[i]; if (o !== a && o.chimp.alive && o.chimp.age > 8 && _hyp2(o.chimp.position[0] - c.position[0], o.chimp.position[2] - c.position[2]) < 0.4) return o; }
    return undefined;
  }
  function carryMode(a: Anim): 0 | 1 | 2 {
    const c = a.chimp;
    if (!c.alive) {
      // A dead infant its mother still carries (sim contract Chimp.carryingDeadId): held ventrally on her.
      let m = c.motherId >= 0 ? anims.get(c.motherId) : undefined;
      // Stage ED (deadBody 1): the simulation says where the body is (Chimp.remains). Its holder may be an adopter, and a
      // body put down lies at the simulation's position, where it may be taken up again: no render-only drop, no fade.
      const tracked = c.remains !== undefined;
      if (tracked && c.remains === 'body' && !(m && m.chimp.alive && m.chimp.carryingDeadId === c.id)) { m = undefined; for (let i = 0; i < animList.length; i++) { const o = animList[i]; if (o.chimp.alive && o.chimp.carryingDeadId === c.id) { m = o; break; } } }
      if (m && m.chimp.alive && m.chimp.carryingDeadId === c.id) { a.carrierId = m.id; a.cr.deadCarried = true; return 1; }
      if (tracked) return 0;
      if (a.cr.deadCarried && a.carry !== 0 && !a.cr.deadDrop) {
        // She has left the body: it lies where she put it down (render-only) and fades out.
        a.cr.deadDrop = true; a.cr.dropX = a.bx; a.cr.dropZ = a.bz; a.inited = false;
      }
      return 0;
    }
    if (c.age >= 4) return 0;
    const m = carrierOf(a);
    if (!m) return 0;
    const mc = m.chimp;
    const dx = mc.position[0] - c.position[0], dz = mc.position[2] - c.position[2];
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > 2.5) return 0;
    const riding = (c.position[1] ?? 0) > 0.15 && d < 0.6 && (mc.position[1] ?? 0) < (c.position[1] ?? 0);
    const carried = riding || c.age < 1.2 || TRAVELING.has(mc.action) || mc.action === 'nest' || c.action === 'nurse';
    if (!carried) return 0;
    a.carrierId = m.id;
    const up = (mc.position[1] ?? 0) > 0.3 || mc.action === 'climb';
    // Held on the belly too while its carrier grooms it (stage W5; stylization): she cannot reach an infant riding on her own back.
    if (c.age < 0.45 || c.action === 'nurse' || mc.action === 'nurse' || up || (mc.action === 'nest' && c.age < 2) || (mc.action === 'groom' && mc.targetId === c.id)) return 1;
    return 2;
  }

  // --- Fixed-step playback (creatures/playback.ts): animals render between tick states, never chasing them.
  // The drawn path is the monotone cubic through the sim samples (creatures/motion.ts): exact at every sample,
  // with continuous velocity, so heading and gait speed are smooth at every sim speed.
  const playback = createPlayback();
  // Relocation threshold from this world's speeds (read once: the layer is rebuilt when a simulation is swapped in).
  const jump2 = relocationJump2(paramsOf(world));
  // Stage W13: how long the simulation's pant-hoot voice lasts (h), to tell how far into a call the layer comes to it.
  const hootVoiceH = paramsOf(world).callPantHootMin / 60;
  // Stage W1 (creatures/pace.ts): the moving thresholds and gallop entries below were tuned where the 160 m map's walk
  // plays at 1 min/s. A world that walks at another speed (the field map) reads them at its reference rate instead,
  // whatever the playback speed, so a walker is a walker at Real time and at 1 min/s alike. refMode is false on the
  // 160 m map, which keeps its original expressions bit for bit. refK: ecological hours per second at that rate.
  const refMode = !smallMapPace(paramsOf(world)), refK = referenceRate(paramsOf(world)) / 3600;
  // --- Stage W6: the decision beat (creatures/beat.ts). When an animal's act changes, the renderer notes where the
  // chosen target and a close runner-up are; while the drawn body has not begun the act it plays glance, look and
  // intention movement in the real seconds before the body starts; animals leaving together are drawn setting off in
  // the order they chose. Reads the World (act, target, candidates, positions); writes only renderer state.
  const GP = new Float64Array(3);
  const MOVE_MPS = movingMps(paramsOf(world).walkMps);   // a step faster than this (m per ecological second) is the animal setting off (drawn.ts: by this world's walking speed)
  const KEY_ANIMAL = 500000;          // departure keys: a tree's id, or this plus the id of the animal followed
  /** Where an option's target is: 0 not found, 1 a place (written to out), 2 an animal that is drawn (its head is read each frame). */
  function placeKind(id: number, self: Anim, out: Float64Array): number {
    if (id < 0) return 0;
    if (id < 100000) return id !== self.id && anims.has(id) ? 2 : 0;
    const t = treeById.get(id);
    if (t) { out[0] = t.position[0]; out[2] = t.position[2]; out[1] = ctx.groundHeight(out[0], out[2]) + (t.height ?? 20) * 0.7; return 1; }
    const wt = waterById.get(id);
    if (wt) { out[0] = wt.position[0]; out[2] = wt.position[2]; out[1] = ctx.groundHeight(out[0], out[2]); return 1; }
    for (let i = 0; i < world.calls.length; i++) { const call = world.calls[i]; if (call.id === id) { out[0] = call.position[0]; out[2] = call.position[2]; out[1] = ctx.groundHeight(out[0], out[2]) + 0.8; return 1; } }
    return 0;
  }
  let beatSelf: Anim | null = null;
  const placed = (id: number) => beatSelf !== null && placeKind(id, beatSelf, GP) !== 0;
  /** A new act: where its target and the runner-up are, and what departure it may be part of. */
  function startBeat(a: Anim) {
    const c = a.chimp, b = a.beat, sign = BODY_SIGN[c.action];
    b.since = a.acts.since; b.phase = Phase.none; b.gaze = Gaze.none; b.moveT = Infinity; b.own = ownsStep(c.actionTime, a.track, b.since, MOVE_MPS); b.fromRest = true; b.up = false; b.looked = false;
    b.key = -1; b.rank = 0; b.first = -1; b.followers = 0; b.backId = -1; b.goneFor = NaN; b.waiting = false; b.goalKind = 0; b.altKind = 0;
    // Urgent and pose-only acts (a charge, a call) are never waited for: no beat. Nor is an act whose start was not
    // seen (states were skipped, drawn.ts SKIP_TICKS): the animal decided at some time before, and is already in it.
    if (!(b.since > -Infinity) || sign === 'any' || !c.alive || startUnseen(a.acts)) { b.since = -Infinity; return; }
    b.goalId = c.targetId; b.goalKind = placeKind(c.targetId, a, GP);
    if (b.goalKind === 1) { b.gx = GP[0]; b.gy = GP[1]; b.gz = GP[2]; }
    beatSelf = a;
    const r = runnerUp(c.candidates, c.action, c.targetId, placed);
    beatSelf = null;
    if (r >= 0) { b.altId = c.candidates[r].targetId; b.altKind = placeKind(b.altId, a, GP); if (b.altKind === 1) { b.ax = GP[0]; b.ay = GP[1]; b.az = GP[2]; } }
    if (sign === 'go' && a.carry === 0) {
      const L = c.action === 'follow' && c.targetId >= 0 && c.targetId < 100000 ? anims.get(c.targetId) : undefined;
      b.key = c.action === 'travel' && treeById.has(c.targetId) ? c.targetId : L ? (L.beat.since > -Infinity && L.beat.key >= 0 ? L.beat.key : KEY_ANIMAL + L.id) : KEY_ANIMAL + a.id;
    }
  }
  const DKEY = new Int32Array(CAPACITY), DSINCE = new Float64Array(CAPACITY), DX = new Float32Array(CAPACITY), DZ = new Float32Array(CAPACITY);
  /** How long a beat is kept after its act was first seen, in drawn ticks (the wait of a trip, the look back). */
  const BEAT_KEEP_TICKS = 8;
  function interpolateAll() {
    const subTick = SC[SC_SUB_TICK], dt = SC[SC_DT], wt = world.time;
    const stC = subTick < 0 ? 0 : subTick > 1 ? 1 : subTick;
    const pbNow = wt + stC * K_TICK_HOURS;
    if (pbNow < playback.lastNow - 1) playback.renderT = -Infinity;
    playback.lastNow = pbNow;
    const pbT = pbNow - K_TICK_HOURS * PLAYBACK_LAG_TICKS;
    if (pbT > playback.renderT) playback.renderT = pbT;
    const fresh = wt !== playback.lastSampleT;
    playback.lastSampleT = wt;
    const rt = playback.renderT;
    const prevRT = SC[SC_LAST_RENDER_T];
    const step = Number.isFinite(prevRT) && Number.isFinite(rt) ? Math.max(0, rt - prevRT) : 0;
    SC[SC_LAST_RENDER_T] = rt;
    if (dt > 0) SC[SC_PB_RATE] = step > 0.5 ? 0 : SC[SC_PB_RATE] + (step / dt - SC[SC_PB_RATE]) * (1 - Math.exp(-10 * dt)); // a rewind or long gap resets
    // The beat runs on real seconds: the rate is that of the drawn time itself (smoothed; the clock's own figure
    // saw-tooths with the ticks). Off above the rate at which tags stop announcing (drawn.ts), and for carried animals.
    const rate = SC[SC_PB_RATE] * 3600, live = rate > 0 && SC[SC_CUR_SIM_RATE] <= K_ABOUT_MAX_RATE && step < 0.5;
    let departures = false;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      const c = a.chimp;
      if (fresh || a.track.n === 0) {
        const tr = a.track, h = tr.hist;
        if (!(tr.n > 0 && h[tr.head * 4] === wt)) {
          tr.head = (tr.head + 1) % K_HIST;
          const o = tr.head * 4, cy = c.position[1] ?? 0;
          h[o] = wt; h[o + 1] = c.position[0]; h[o + 2] = cy > 0 ? cy : 0; h[o + 3] = c.position[2];
          if (tr.n < K_HIST) tr.n++;
        }
      }
      // The act of each tick state (drawn.ts), and at once when a decision applied between ticks changes it.
      const actTr = a.acts;
      const changed = actChanged(actTr, c.action, c.targetId);
      if (changed || actTr.n === 0 || wt < actTr.t[actTr.head]) {
        if (fresh || changed) pushAct(actTr, wt, c.action, c.targetId);
      } else if (fresh && actTr.t[actTr.head] !== wt) {
        const len = actTr.t.length;
        actTr.head = (actTr.head + 1) % len;
        actTr.t[actTr.head] = wt; actTr.action[actTr.head] = c.action; actTr.target[actTr.head] = c.targetId;
        if (actTr.n < len) actTr.n++;
      }
      if (changed) startBeat(a);
      const b = a.beat;
      if (!(b.since > -Infinity)) continue;
      if (!live || !c.alive || a.carry !== 0 || rt - a.late > b.since + BEAT_KEEP_TICKS * K_TICK_HOURS) { b.since = -Infinity; b.key = -1; continue; }
      if (!(b.moveT < Infinity)) {
        b.moveT = firstMove(a.track, b.since, MOVE_MPS, b.own);
        if (b.moveT < Infinity) {
          b.fromRest = restedBefore(a.track, b.moveT, MOVE_MPS);
          // No target to look at (a trip home, a rest somewhere else): it looks where its first step goes.
          if (b.goalKind === 0) { const h = a.track.hist, o = a.track.head * 4; if (_hyp2(h[o + 1] - a.track.x, h[o + 3] - a.track.z) > 1) { b.goalKind = 1; b.gx = h[o + 1]; b.gz = h[o + 3]; b.gy = ctx.groundHeight(b.gx, b.gz) + h[o + 2] + 0.6 * a.morph.size; } }
        }
      }
      if (b.key >= 0) departures = true;
    }
    // Leaving together: place in the departure, the first mover, and whom it looks back at.
    if (departures) {
      const n = Math.min(animList.length, CAPACITY), win = DEPART_WINDOW_TICKS * K_TICK_HOURS;
      for (let i = 0; i < n; i++) { const a = animList[i], b = a.beat; DKEY[i] = b.since > -Infinity ? b.key : -1; DSINCE[i] = b.since; DX[i] = a.track.x; DZ[i] = a.track.z; }
      for (let i = 0; i < n; i++) {
        if (DKEY[i] < 0) continue;
        const b = animList[i].beat;
        b.rank = departRank(i, n, DKEY, DSINCE, DX, DZ, win, DEPART_RADIUS_M);
        b.followers = departFollowers(i, n, DKEY, DSINCE, DX, DZ, win, DEPART_RADIUS_M);
        b.first = b.rank > 0 ? animList[departFirst(i, n, DKEY, DSINCE, DX, DZ, win, DEPART_RADIUS_M)].id : -1;
        const f = b.followers > 0 ? departNearestFollower(i, n, DKEY, DSINCE, DX, DZ, win, DEPART_RADIUS_M) : -1;
        b.backId = f >= 0 ? animList[f].id : -1;
      }
    }
    G_ARGS[1] = jump2;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      const b = a.beat;
      // A follower is drawn a little behind its own path so that the first mover is seen to go first (beat.ts lateTarget).
      let target = 0;
      if (b.since > -Infinity && b.rank > 0 && b.first >= 0) { const f = anims.get(b.first); if (f && f.beat.since > -Infinity) target = lateTarget(b.rank, b.moveT, f.beat.moveT, rt, rate, b.fromRest); }
      // (Set off: by its own drawn time of the frame before. A follower held at its own start is caught in the frame
      // its time first passes that start, a fraction of a frame late, and must not count as gone.)
      if (step >= 0.5 || (a.late === 0 && target === 0)) a.late = 0;
      else a.late = stepLate(a.late, target, step, b.since > -Infinity && b.moveT < Infinity && rt - step - a.late > b.moveT + GONE_EPS);
      G_ARGS[0] = rt - a.late;
      sampleSmoothAt(a.track, G_ARGS);
      if (b.since > -Infinity) updateBeat(a, rt, rt - a.late, rate, dt); else { b.phase = Phase.none; b.gaze = Gaze.none; b.waiting = false; }
    }
  }
  /** The part of the beat playing now and where the gaze goes for it (stylizations: beat.ts). */
  function updateBeat(a: Anim, rt: number, rtA: number, rate: number, dt: number) {
    const b = a.beat, c = a.chimp, go = BODY_SIGN[c.action] === 'go';
    // The countdown runs to the moment the body starts. For a follower of a departure that is its place in the order
    // after the first mover's start (at the latest when its lateness runs out), on the common drawn time: its own
    // time stands still while it is held, and a countdown on that would hold it in its intention movement for as long.
    let start = startTime(b.since, b.moveT, b.fromRest), clock = rtA;
    if (b.rank > 0 && b.first >= 0 && b.moveT < Infinity && b.fromRest) {   // (one already on the move is not held: lateTarget)
      const f = anims.get(b.first);
      if (f && f.beat.since > -Infinity) { const turn = Math.min(f.beat.moveT + b.rank * staggerGap(rate), b.moveT + LATE_MAX_TICKS * TICK_HOURS); if (turn > start) { start = turn; clock = rt; } }
    }
    // The runner-up is glanced at once per act: an animal that then waits and counts down again goes straight to its goal.
    b.phase = beatPhase(realSeconds(start - clock, rate), b.altKind !== 0 && !b.looked);
    if (b.phase >= Phase.look) b.looked = true;
    // A trip the simulation has not started moving, once the body's own time has reached it: it stands and waits
    // (the simulation's initiator waits up to a minute for company before it goes or gives up).
    const waiting = go && !(b.moveT < Infinity) && rtA >= b.since, gone = b.moveT < Infinity && rtA >= b.moveT;
    if (waiting !== b.waiting) b.goneFor = NaN;
    b.waiting = waiting;
    b.goneFor = waiting || gone ? (Number.isNaN(b.goneFor) ? 0 : b.goneFor + dt) : NaN;
    // Waiting, it looks back at the nearest companion of its party; gone first, at the nearest of those who follow.
    if (waiting && (b.backId < 0 || !anims.has(b.backId))) b.backId = nearestMate(a);
    b.gaze = gazeFor(b.phase, b.goalKind !== 0, waiting, gone, go && b.rank === 0 && b.followers > 0, b.backId >= 0, b.goneFor);
    // A follower held back for the order watches the first mover until that one has set off, then turns to the goal.
    if (b.rank > 0 && a.late > 1e-5 && !gone && b.first >= 0 && b.phase === Phase.none) { const f = anims.get(b.first); if (f && !(f.beat.moveT < Infinity && rt >= f.beat.moveT)) { b.backId = b.first; b.gaze = Gaze.back; } }
  }
  /** The nearest animal of its own party within 25 m (a waiting initiator's companions), or -1. */
  function nearestMate(a: Anim): number {
    const c = a.chimp;
    let best = -1, bestD = 625;
    if (c.partyId < 0) return best;
    for (let index = 0; index < animList.length; index++) {
      const o = animList[index];
      if (o === a || !o.chimp.alive || o.carry !== 0 || o.chimp.troopId !== c.troopId || o.chimp.partyId !== c.partyId) continue;
      const d = (o.track.x - a.track.x) ** 2 + (o.track.z - a.track.z) ** 2;
      if (d < bestD) { bestD = d; best = o.id; }
    }
    return best;
  }

  // --- Main per-animal update (ground animals first, carried infants after their mothers).
  function updateMotion(a: Anim) {
    const dt = SC[SC_DT], pbRate = SC[SC_PB_RATE], curSimRate = SC[SC_CUR_SIM_RATE];
    const tr = a.track;
    const cut = !a.inited || tr.jumped;
    // Layout offsets (pairing, separation) ease in and out so partners slide into place instead of popping.
    const offX = a.tx - tr.x, offZ = a.tz - tr.z;
    const ox0 = a.ox, oz0 = a.oz;
    if (cut) { a.ox = offX; a.oz = offZ; }
    else { const k = 1 - Math.exp(-3 * dt); a.ox += (offX - a.ox) * k; a.oz += (offZ - a.oz) * k; }
    const nx = tr.x + a.ox, nz = tr.z + a.oz;
    const mdx = nx - a.x, mdz = nz - a.z;
    const moved = cut ? 0 : Math.sqrt(mdx * mdx + mdz * mdz);
    a.ap.stepDx = cut ? 0 : mdx; a.ap.stepDz = cut ? 0 : mdz;
    if (!cut) a.climbDy += tr.y - a.y;
    a.x = nx; a.z = nz; a.y = tr.y; a.inited = true;
    if (cut) a.dist = 0; else a.dist += moved;
    // Rendered velocity: the path's analytic velocity × playback rate, plus the easing of layout offsets.
    const ex = dt > 0 && !cut ? (a.ox - ox0) / dt : 0, ez = dt > 0 && !cut ? (a.oz - oz0) / dt : 0;
    const vx = tr.vx * pbRate + ex, vz = tr.vz * pbRate + ez;
    const flat = Math.sqrt(vx * vx + vz * vz);
    const flatMid = cut ? 0 : 0.5 * (a.ap.prevFlat + flat);
    a.ap.prevFlat = flat;
    const k14 = dt > 0 ? 1 - Math.exp(-14 * dt) : 0, k8 = dt > 0 ? 1 - Math.exp(-8 * dt) : 0;
    const vyPb = tr.vy * pbRate;
    a.speed = cut ? 0 : dt > 0 ? a.speed + (flatMid - a.speed) * k14 : a.speed;
    a.vel = cut ? 0 : dt > 0 ? a.vel + (Math.sqrt(flat * flat + vyPb * vyPb) - a.vel) * k8 : a.vel;
    const km = pbRate > refK ? pbRate : refK;
    const mvx = tr.vx * km + ex, mvz = tr.vz * km + ez;
    a.moveSpeed = cut ? 0 : dt > 0 ? a.moveSpeed + (Math.sqrt(mvx * mvx + mvz * mvz) - a.moveSpeed) * k14 : a.moveSpeed;
    const turnSpeed = a.moveSpeed, pathSpeed = Math.sqrt(tr.vx * tr.vx + tr.vz * tr.vz) * km;
    if (refMode) { const rvx = tr.vx * refK + ex, rvz = tr.vz * refK + ez; a.refSpeed = cut ? 0 : dt > 0 ? a.refSpeed + (Math.sqrt(rvx * rvx + rvz * rvz) - a.refSpeed) * k14 : a.refSpeed; }
    // Heading: travel direction when moving (from the C1 path, so it turns smoothly), else the pairing/sim heading.
    const c = a.chimp;
    const noHT = Number.isNaN(a.headingTarget);
    let target = noHT ? (c.heading ?? a.heading) : a.headingTarget;
    // Stage W6: the simulation turns an animal to its new goal in the tick it decides. The drawn body, which has not
    // set off, keeps facing as it did and turns in its intention movement (or once it stands waiting), not two ticks early.
    if (a.way === Way.soon && noHT && !(a.beat.phase === Phase.intent || a.beat.waiting)) target = a.heading;
    // An initiator standing and waiting for company faces where it means to go (the simulation turns it only with its first step).
    else if (a.beat.waiting && noHT && a.elevated < 0.5 && beatGoal(a, Gaze.goal)) target = Math.atan2(GOAL[0] - a.x, GOAL[2] - a.z);
    // (Second reading of stage W11: not a body that clambers. It moves by the placement, and the way it goes is its
    // heading target (layoutCrowns). Turned along its simulated path as well, which drifts sideways on its way up or
    // down a trunk, a body clambering to the bark stood a radian off its own way and trembled between the two.)
    // Stage W13: a caller calls from where it is, facing as it faced. The simulation does not turn it for a call; the
    // body did turn, because the facing the renderer had given it for the act before (to its food, the water, a
    // partner) was let go in the frame the call began and it fell back to the simulation's heading: 2.6 rad in the
    // first second of one filmed call, with a step of 21 cm at the lips as the chest led the turn.
    else if (a.act === 'call' && noHT && a.chimp.action === 'call') target = a.heading;
    if (!a.cr.clamber && turnSpeed > 0.25 * a.morph.size && pathSpeed > 0.05 * a.morph.size) target = Math.atan2(tr.vx, tr.vz);
    const before = a.heading;
    // The path is C1, so a moving animal can follow its direction closely (less body-vs-path lag in curves).
    // (Stage W13: an animal in its nest turns to its facing no faster than a turn is read, perch.ts slewHeading: the
    // two dampers that used to pull it there covered a builder's turn in a third of a second.)
    if (cut) { a.heading = target; a.cr.hs.v = 0; }
    // A nest approach turns once per frame: here while seated, in placement while clambering.
    else if (a.cr.nestSlew) { if (!a.cr.clamber) a.heading = slewHeading(a.cr.hs, a.heading, target, dt); }
    else if (a.cr.ownFrame === frameNo && a.branch.valid && a.headingTarget === a.branch.yaw) a.cr.hs.v = 0;
    else {
      const dh0 = Math.atan2(Math.sin(target - a.heading), Math.cos(target - a.heading));
      a.heading += dh0 * (1 - Math.exp(-(a.moving ? 10 : 4.5) * dt));
      a.cr.hs.v = 0;
    }
    const dh = Math.atan2(Math.sin(a.heading - before), Math.cos(a.heading - before));
    const tv = dt > 0 && !cut ? dh / dt : 0;
    a.turnRate += (tv - a.turnRate) * (1 - Math.exp(-10 * dt));
    // Bank into turns (GK-10): half the centripetal lean, clamped to ±0.18 rad, plus forward acceleration pitch.
    const vEco = a.speed / (curSimRate > 60 ? curSimRate / 60 : 1);
    const tbRaw = 0.5 * Math.atan(vEco * a.turnRate / 9.81);
    const tb = tbRaw < -0.18 ? -0.18 : tbRaw > 0.18 ? 0.18 : tbRaw;
    a.bank = cut ? 0 : a.bank + ((a.elevated < 0.5 ? tb : 0) - a.bank) * (1 - Math.exp(-6 * dt));
    const accel = !cut && dt > 1e-4 && a.elevated < 0.5 ? (vEco - a.ap.prevSpeed) / dt : 0;
    a.ap.prevSpeed = vEco;
    if (cut) a.ap.accelState[0] = 0; else { G_ARGS[0] = accel; G_ARGS[1] = dt; stepAccelPitchAt(a.ap.accelState, 0, G_ARGS); }
  }

  const lookTmp = new Float32Array(3), IKSAVE = new Float32Array(5), SW = new Float32Array(3);
  const W = new Float64Array(3), OUT = new Float64Array(3);
  function evaluatePose(a: Anim, cam: THREE.Camera, plant: boolean) {
    const dtAnim = SC[SC_POSE_DT_ANIM], dtReal = SC[SC_POSE_DT_REAL], animClock = SC[SC_ANIM_CLOCK];
    const curSimRate = SC[SC_CUR_SIM_RATE], curSetRate = SC[SC_CUR_SET_RATE], animRateNow = SC[SC_ANIM_RATE_NOW];
    const c = a.chimp, s = a.morph.size;
    // (Stage W11: a body clambering through a crown moves by the placement, not by its path: its gait reads that speed.)
    const u = (a.cr.clamber ? a.cr.clamberV : a.speed) / s;
    const wasMoving = a.moving;
    // Moving state with hysteresis; use analytic pathSpeed on startup so 30/60/144 Hz enter walk at the same instant (GK-17).
    const pbRateM = SC[SC_PB_RATE], kmM = pbRateM > refK ? pbRateM : refK;
    const pathSpdM = Math.sqrt(a.track.vx * a.track.vx + a.track.vz * a.track.vz) * kmM;
    const um = refMode || !a.cr.clamber ? (pathSpdM > a.moveSpeed ? pathSpdM : a.moveSpeed) / s : u;
    if (a.carry !== 0) a.moving = false;
    else if (a.moving) { a.stillT = um > MOVE_EXIT ? 0 : a.stillT + dtReal; a.moving = a.stillT < 0.8; }
    else { a.moving = um > MOVE_ENTER; a.stillT = 0; }
    if (a.moving !== wasMoving) a.ap.dbg.moveToggles++;
    // W1: during those 0.8 s the stopped walker's swinging hand or foot comes down (it held it in the air, mid-stride,
    // until the clip changed); it lifts again if the walk resumes. Exactly 0 on a walker that has not stopped. The rate
    // (12 per second: down in about 0.2 s) is a stylization.
    const halted = a.moving && a.stillT > 0;
    a.settle = halted || a.settle > 1e-3 ? a.settle + ((halted ? 1 : 0) - a.settle) * (1 - Math.exp(-12 * dtReal)) : 0;
    // In time-lapse the rendered speed is inflated; pick gaits from the ecological-equivalent speed (W1: from the speed
    // at the world's reference rate where that is not the 160 m map's 1 min/s, so a field walker is not read as a runner).
    const timeScale = curSimRate / 60 > 1 ? curSimRate / 60 : 1;
    SC[SC_FAST] = refMode ? a.refSpeed / s : u / timeScale;
    const result = chooseClip(a, a.moving);
    let clip = result[0], role = result[1], gait = result[2];
    // A stationary quadruped turning more than ~50°/s steps around instead of spinning on planted feet.
    const turning = !a.moving && a.carry === 0 && a.elevated < 0.5 && c.alive && (clip === 'stand' || clip === 'listen') && Math.abs(a.turnRate) > 0.9;
    if (turning) { clip = 'walk'; gait = 'walk'; role = 0; }
    const changed = clip !== a.clip || role !== a.role;
    // (Stage W14, second reader, pace.ts clipHeld: the dwell holds no body in a clip that does not move it once it has set
    // off across the ground; a body landing from its trunk at 1 min/s was held seated while it ran off at 20 m/s.)
    if (changed && a.clip && !URGENT.has(clip) && a.clipT < CLIP_DWELL && !(a.moving && a.y <= 0.3 && a.gait === null && gait !== null && gait !== 'climb')) { clip = a.clip; role = a.role; gait = a.gait; }
    const start = (clip !== a.clip || role !== a.role) && a.clip !== '';
    const prevClip = a.clip;
    if (clip !== a.clip || role !== a.role) { if (a.clip) a.ap.dbg.clipSwitches++; a.clip = clip; a.role = role; a.clipT = 0; }
    a.gait = gait;
    a.clipT += dtAnim;
    // Gait: phase advances by distance ÷ stride (natural and warped), or cadence × time in time-lapse.
    let freq = 0;
    a.ap.lastDPhase = 0;
    if (gait === 'climb') {
      const dist = (a.cr.clamber ? a.cr.clamberD : a.dist) / s; a.dist = 0; a.cr.clamberD = 0;
      void dist;
      G_ARGS[0] = a.vel / s;
      solveClimbAt(GAITS.climb, G_ARGS, a.gs.regime, a.gs);
      const dy = a.climbDy / s; a.climbDy = 0;
      const p = a.phase + (a.gs.regime === Regime.timelapse ? Math.sign(dy) * a.gs.f * dtReal : Math.abs(dy) < 1 ? dy / a.gs.stride : 0);
      a.phase = p - Math.floor(p);
      freq = a.gs.f;
    } else if (gait) {
      const dist = (a.cr.clamber ? a.cr.clamberD : a.dist) / s; a.dist = 0; a.cr.clamberD = 0;
      const before = a.phase;
      if (turning) { a.gs.f = 1.4; a.gs.stride = 0.22; a.gs.regime = Regime.natural; a.phase = (a.phase + dtReal * 1.4) % 1; a.ap.lastDPhase = dtReal * 1.4; }
      else {
        // Use frame-rate-independent analytic spline speed for stride when walking along the path so 30/60/144 Hz stay phase-locked (GK-17).
        const pbRate = SC[SC_PB_RATE];
        const pathSpd = Math.sqrt(a.track.vx * a.track.vx + a.track.vz * a.track.vz) * pbRate / s;
        const gaitU = !a.cr.clamber && pathSpd > 0.05 ? pathSpd : u;
        // Shorter-legged juveniles (morph len < 1) take proportionally shorter strides at the same cadence.
        G_ARGS[0] = gaitU; G_ARGS[1] = a.morph.len[B.thighL];
        solveGaitAt(GAITS[gait], G_ARGS, a.gs.regime, a.gs);
        G_ARGS[0] = before; G_ARGS[1] = dist; G_ARGS[2] = dtReal;
        advancePhaseAt(G_ARGS, a.gs);
        a.phase = G_ARGS[0];
        a.ap.lastDPhase = a.phase >= before ? a.phase - before : a.phase + 1 - before;
        if (a.phase < before) a.strides++;
      }
      freq = a.gs.f;
    } else {
      a.gs.regime = Regime.natural; a.gs.stride = 0;
      // Preserve travel distance while moving ramps up from a tick boundary so fast/slow frame rates don't discard different startup distances; clear only when truly stationary.
      const pbRate = SC[SC_PB_RATE];
      if (!a.cr.clamber && (a.track.vx * a.track.vx + a.track.vz * a.track.vz) * pbRate * pbRate < 1e-4) a.dist = 0;
      a.cr.clamberD = 0;
    }
    a.lapse += ((a.gs.regime === Regime.timelapse ? 1 : 0) - a.lapse) * (1 - Math.exp(-6 * dtReal));
    // Context.
    pctx.t = a.clipT; pctx.time = animClock + a.ca.h13; pctx.phase = a.phase; pctx.speedU = gait === 'climb' ? a.vel / s : u; pctx.freq = freq;
    pctx.stride = gait ? a.gs.stride : 0; pctx.lapse = a.lapse; pctx.settle = a.settle;
    pctx.lp = 0.45 + 0.25 * a.ca.h19 + 0.05 * Math.sin((a.strides + a.phase) * 0.37 + a.ca.h19 * 40);
    a.ap.prevLp = pctx.lp;
    pctx.seed = a.ca.h17; pctx.stage = c.stage; pctx.male = c.sex === 'male'; pctx.age = c.age;
    pctx.injury = c.injury ?? 0; pctx.mood = c.mood ?? 'calm'; pctx.energy = c.energy ?? 1; pctx.vocal = c.vocal && (c.vocalUntil ?? 0) >= world.time ? c.vocal : null;
    pctx.cues = a.cues;
    pctx.gaitV2 = true; pctx.id = a.id; pctx.ear = a.ap.earFlick; pctx.earOut = a.ap.earOut; pctx.earTime = animClock;
    pctx.role = clip === 'wrestle' && a.cues.roll.stamp === frameNo ? Number(a.id !== a.cues.roll.top) : role; pctx.inTree = a.elevated > 0.5; pctx.wet = 0; pctx.side = a.ap.pSide; pctx.bears = a.ap.bears;
    // Stage W13, the pant-hoot (creatures/call.ts, poses.ts callStyle). One call of the simulation is one drawn
    // pant-hoot: its clock starts when the layer first sees the voice (Chimp.vocalUntil changes), whatever clip the
    // body is in, and what the caller is like is fixed for the call then (its arousal, whether it joins or answers).
    if (pctx.vocal === 'pant-hoot' && c.vocalUntil !== a.ap.hootUntil) {
      a.ap.hootUntil = c.vocalUntil; a.ap.hootT = callAge(c.vocalUntil, hootVoiceH, world.time, curSimRate) * animRateNow; a.ap.hootN = callNumber(c.vocalUntil);
      a.ap.hootArousal = Math.max(0.3, a.tg.arousal); a.ap.hootJoin = callJoin(world.calls, c.id);
    } else a.ap.hootT += dtAnim;
    // (Its face over another act's clip comes in and goes out over a moment; over its own clip the clip draws it.)
    a.ap.hootK = clip === 'pantHoot' ? 0 : a.ap.hootK + ((pctx.vocal === 'pant-hoot' ? 1 : 0) - a.ap.hootK) * (1 - Math.exp(-6 * dtReal));
    pctx.rank = c.rank ?? 0; pctx.arousal = a.ap.hootArousal; pctx.callN = a.ap.hootN; pctx.join = a.ap.hootJoin; pctx.enter = a.ap.hootT - a.clipT;
    // (Second reading: the simulation's voice lasts 45 simulated seconds and its call act up to 60; the drawn pant-hoot
    // is over in 6 to 16. For the rest the caller listens, and its idle life goes on: stepIdle. Filmed without it, a
    // caller stood or sat with no joint moving for 25 to 45 s at Real time.)
    if (pctx.vocal !== 'pant-hoot') a.ap.hootOver = true;
    else { G_ARGS[0] = a.ap.hootT; a.ap.hootOver = callOverAt(pctx, G_ARGS, 0); }
    // Lay out brief building gestures using the requested clock speed. Achieved throughput fluctuates per frame
    // and ramps after a pause; using it here re-planned a reach while the arm was already moving.
    pctx.span = NEST_BUILD_S / curSetRate;
    const partner = a.partnerId >= 0 ? anims.get(a.partnerId) : undefined;
    if (partner && clip === 'groom') {
      const last = groomTargets[a.slot], gm = a.slot * 4, gSize = groomMeta[gm + 3];
      pctx.hasTarget = pctx.hasBones = gSize > 0;
      pctx.tsize = gSize > 0 ? gSize / s : 1;
      pctx.tx = pctx.ty = pctx.tz = 0; pctx.tdist = 99;
      if (pctx.hasBones) {
        const lx = groomMeta[gm], ly = groomMeta[gm + 1], lz = groomMeta[gm + 2];
        INV_IN[0] = lx; INV_IN[1] = ly; INV_IN[2] = lz; inverseBodyAt(a);
        pctx.tx = TVW[0]; pctx.ty = TVW[1]; pctx.tz = TVW[2]; pctx.tdist = Math.sqrt(TVW[0] * TVW[0] + TVW[2] * TVW[2]);
        const pb = pctx.pb, joints = last.joints;
        for (let j = 0; j < joints.length; j += 3) {
          INV_IN[0] = lx + joints[j]; INV_IN[1] = ly + joints[j + 1]; INV_IN[2] = lz + joints[j + 2]; inverseBodyAt(a);
          pb[j] = TVW[0]; pb[j + 1] = TVW[1]; pb[j + 2] = TVW[2];
        }
      }
    } else if (partner) {
      // Partner root in this animal's body space (unit scale). Stage W9: an animal on a branch is drawn at its seat, not
      // at its simulated ground point (a.x, a.z), so its origin and its partner's are the drawn ones there: before, a
      // groomer in a crown aimed at the partner as if both sat at their simulated points. On the ground the two are
      // the same point.
      const ax = a.cr.seated ? a.bx : a.x, az = a.cr.seated ? a.bz : a.z;
      const dx = (partner.cr.seated ? partner.bx : partner.x) - ax, dz = (partner.cr.seated ? partner.bz : partner.z) - az, dy = (partner.by - a.by);
      const ch = Math.cos(-a.heading), sh = Math.sin(-a.heading);
      const lx = dx * ch + dz * sh, lz = -dx * sh + dz * ch;
      pctx.hasTarget = true; pctx.tx = lx / s; pctx.tz = lz / s; pctx.ty = dy / s;
      pctx.tdist = Math.sqrt(lx * lx + lz * lz) / s; pctx.tsize = partner.morph.size / s;
      // Partner's posed spine chain in our unit body space (it was evaluated earlier this frame when it receives).
      pctx.hasBones = (clip !== 'wrestle' || pctx.role === 0 && partner.posed === frameNo) && partner.lastSkinFrame >= 0 && partner.carry === 0;
      if (pctx.hasBones) for (let k = 0; k < 5; k++) {
        boneWorldAt(partner.fk, partner.bodyQ, at(partner), PAIR_BONES[k], TP, TQ4);
        if (clip === 'wrestle') {
          INV_IN[0] = TP[0]; INV_IN[1] = TP[1]; INV_IN[2] = TP[2]; inverseBodyAt(a);
          pctx.pb.set(TVW, k * 3);
          continue;
        }
        const bx = TP[0] - ax, bz = TP[2] - az;
        pctx.pb[k * 3] = (bx * ch + bz * sh) / s; pctx.pb[k * 3 + 1] = (TP[1] - a.by) / s; pctx.pb[k * 3 + 2] = (-bx * sh + bz * ch) / s;
      }
    }
    if (partner) {
      const lo = a.id < partner.id ? a.id : partner.id, hi = a.id < partner.id ? partner.id : a.id;
      let hp = Math.imul(((lo * 7 + hi) | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(5 + 0x632be5ab, 0xc2b2ae35);
      hp ^= hp >>> 15; hp = Math.imul(hp, 0x2c1b3c6d); hp ^= hp >>> 12; hp = Math.imul(hp, 0x297a2d39); hp ^= hp >>> 15;
      pctx.pairSeed = (hp >>> 0) / 4294967296; pctx.pairT = animClock + pctx.pairSeed * 40;
    } else { pctx.hasTarget = false; pctx.hasBones = false; pctx.tdist = 99; pctx.tsize = 1; pctx.tx = pctx.ty = pctx.tz = 0; pctx.pairT = pctx.time; pctx.pairSeed = pctx.seed; }
    if (clip === 'wrestle') pctx.pairT = a.cues.roll.time;
    const pw = a.w.bind(a.cur).reset();
    (CLIPS[clip] ?? CLIPS.stand)(pw, pctx);
    // Stage W6: the intention movement of the decision beat (creatures/intention.ts; stylization), laid over the clip
    // in the last second before the body starts the act: a half rise before walking off, a sit-up or a weight shift.
    const sc = a.cues;
    if (!a.carry && !a.onTrunk && a.pCode === PatrolCode.none && c.alive && (sc.takeover.active || sc.coalition.active || sc.witness !== 0 || sc.fleeing || sc.rain.active)) {
      const gaze = sc.gaze >= 0 ? anims.get(sc.gaze) : undefined;
      const angle = gaze ? Math.atan2(gaze.track.x - a.x, gaze.track.z - a.z) - a.heading : 0;
      socialPose(pw, pctx, clip, a.moving, Math.atan2(Math.sin(angle), Math.cos(angle)));
    }
    if (a.transfer.mask) transferLoad(pw, a.transfer.load, a.transfer.lead >= 2);
    a.posture = postureOf(a.cur.v);
    {
      // Once in, it holds until the body sets off (the drawn path leaves a rest with zero velocity: without the hold the
      // body sank back into its old pose for the instant between the end of the countdown and its first step).
      const bt = a.beat, on = (bt.phase === Phase.intent || (a.intent > 0.5 && bt.since > -Infinity && !bt.waiting)) && a.way === Way.soon && !a.moving && a.carry === 0 && c.alive;
      a.intent = on || a.intent > 1e-3 ? a.intent + ((on ? 1 : 0) - a.intent) * (1 - Math.exp(-(on ? 5 : 9) * dtReal)) : 0;
      if (a.intent > 0.01 && !LOCOMOTION.has(clip) && gait !== 'climb') {
        let yaw = 0;
        if (beatGoal(a, Gaze.goal)) { const dx = GOAL[0] - a.x, dz = GOAL[2] - a.z, ch = Math.cos(-a.heading), sh = Math.sin(-a.heading); yaw = Math.atan2(dx * ch + dz * sh, -dx * sh + dz * ch); }
        const leaves = a.elevated < 0.5 && (BODY_SIGN[c.action] === 'go' || bt.moveT < Infinity);
        intention(pw, a.posture, _smoothstep(0, 1, a.intent), yaw, leaves);
      }
    }
    if ((c.carryingDeadId ?? -1) >= 0 && anims.get(c.carryingDeadId!)?.carry) { const k = cradleFor(clip); if (k) cradle(pw, k === 1); }
    // (Stage W12: the jaw of a call at the animal's own tempo, 0.88 to 1.12 of the call's; it was one tempo for all.)
    // (Stage W13: a pant-hoot follows its own parts: drawn by the clip itself, or laid over another act's clip.)
    {
      const voc = !pctx.vocal && a.ap.hootK > 0.01 && clip !== 'pantHoot' ? 'pant-hoot' : pctx.vocal;
      if (voc || pctx.mood !== 'calm') {
        G_ARGS[0] = animClock * a.ca.h87 + pctx.seed * 10;
        G_ARGS[1] = clip === 'pantHoot' ? -1 : a.ap.hootT;
        G_ARGS[2] = a.ap.hootK;
        vocalOverlayAt(pw, voc, pctx.mood, pctx, G_ARGS);
      }
    }
    if (a.pCode !== PatrolCode.none) {
      // Silent patrol legs: lips pressed under a lowered brow, some piloerection; tensest in neighbour range.
      const tn = patrolTension(a.pCode), v = a.cur.v;
      v[K_PI_BRISTLE] = Math.max(v[K_PI_BRISTLE], tn.bristle); v[K_PI_PRESS] = Math.max(v[K_PI_PRESS], tn.press);
      if (Math.abs(tn.brow) > Math.abs(v[K_PI_BROW])) v[K_PI_BROW] = tn.brow;
    }
    // ---- Stage W8 (the state on the body, idle life; creatures/bodystate.ts, idle.ts): the drawn channels ease toward
    // what was last read (readState), then breathing and the idle layer go over the clip, before the face rig turns
    // the mouth opening into a jaw angle. Stylizations. ----
    stepState(a, clip);
    {
      // Face rig: the jaw drops with mouth opening; a fear grin retracts both lips off the teeth.
      const v = a.cur.v;
      const m0 = v[K_PI_MOUTH], m = m0 < 0 ? 0 : m0 > 1 ? 1 : m0;
      const g0 = v[K_PI_GRIN], g = g0 < 0 ? 0 : g0 > 1 ? 1 : g0;
      const f0 = v[K_PI_FUNNEL], f = f0 < 0 ? 0 : f0 > 1 ? 1 : f0;
      // Brow (A9): raised in fear, play and distress, lowered in a threat stare; pressed lips pull both lips in.
      const br0 = v[K_PI_BROW], br = br0 < -1 ? -1 : br0 > 1 ? 1 : br0;
      const pr0 = v[K_PI_PRESS], pr = pr0 < 0 ? 0 : pr0 > 1 ? 1 : pr0;
      v[K_B_JAW * 3] += m * 0.3 + g * 0.05 - pr * 0.04;
      v[K_B_LIPU * 3] += -g * 0.32 + f * 0.12 + pr * 0.1;
      v[K_B_LIPL * 3] += g * 0.22 - f * 0.1 - pr * 0.12;
      v[K_B_BROW * 3] += -br * 0.16;
      // Turning: the chest leads the hips and the head leads the chest.
      if (a.elevated < 0.5 && a.carry === 0 && c.alive) {
        const l0 = a.turnRate * 0.12, lead = l0 < -0.3 ? -0.3 : l0 > 0.3 ? 0.3 : l0;
        v[K_B_CHEST * 3 + 1] += lead; v[K_B_NECK * 3 + 1] += lead * 0.8; v[K_B_HIPS * 3 + 1] -= lead * 0.3;
      }
      // Wave C2-A: shoulder girdle rhythm on cur before inertialization so clavicle/scapula channels blend smoothly.
      if (debug.girdle) {
        G_ARGS[0] = v[K_PI_CONTACT]; G_ARGS[1] = v[K_PI_CONTACT + 1]; G_ARGS[2] = v[K_PI_GROUND]; G_ARGS[3] = dtReal;
        let f0 = -1, f1 = -1;
        const dPh = a.ap.lastDPhase;
        if (gait && gait !== 'biped' && gait !== 'climb' && dPh > 1e-6 && dtReal > 0) {
          const duty = gait === 'gallop' ? 0.38 : gait === 'sneak' ? 0.66 : 0.62;
          const off0 = gait === 'gallop' ? 0 : a.ap.prevLp;
          const off1 = gait === 'gallop' ? 0.22 : (a.ap.prevLp + 0.5) % 1;
          const p0In = ((a.phase - off0) % 1 + 1) % 1, p0Out = ((a.phase - off0 - duty) % 1 + 1) % 1;
          if (p0In > 0 && p0In < dPh) f0 = 1 - p0In / dPh;
          else if (p0Out > 0 && p0Out < dPh) f0 = 1 - p0Out / dPh;
          const p1In = ((a.phase - off1) % 1 + 1) % 1, p1Out = ((a.phase - off1 - duty) % 1 + 1) % 1;
          if (p1In > 0 && p1In < dPh) f1 = 1 - p1In / dPh;
          else if (p1Out > 0 && p1Out < dPh) f1 = 1 - p1Out / dPh;
        }
        G_ARGS[4] = f0; G_ARGS[5] = f1;
        shoulderRhythmAt(v, a.girdle, G_ARGS);
      }
    }
    // ---- Stage W10 (calls you can see; creatures/heard.ts): a stationary listener holds its clip for a moment once a
    // long call's arc has reached it, and is released through the pop guard's blend below. A stylization. ----
    // (W8: not on the frame an idle yawn or nod is cut short. The hold copies last frame's pose, the open jaw with it;
    // the blend below closes it first and the hold starts a frame later, on the clip's own pose.)
    const overrideFace = a.cur.v[K_PI_COVER] === 0;
    const heardRelease = heardHold(a, clip, start || idleCut || pctx.vocal != null || pctx.mood === 'fearful');
    // Inertialized transition (secondary.ts + rotinert.ts): the new clip plays at once; small offsets decay per Euler
    // channel, bones with > 0.5 rad offset decay along the shortest rotation vector, and contact flags never blend.
    const cv = a.cur.v, ov = a.out.v;
    // Pop guard: a clip that jumps between its own segments (sit → stand in a pant-hoot, a side switch) gets
    // the same inertial blend as a clip change, restarted from the current output even mid-transition.
    let pop = false;
    if (!start && a.clip && a.lastSkinFrame >= 0) {
      let jump = 0;
      const pc = a.ap.prevCur;
      for (let i = 3; i < K_PI_ROOT; i++) { const d = Math.abs(cv[i] - pc[i]); if (d > jump) jump = d; }
      for (let l = 0; l < 4; l++) {
        const o = K_PI_IK + l * 5;
        if (cv[o + 3] > 0.01 && pc[o + 3] > 0.01) {
          const d0 = 3 * Math.abs(cv[o] - pc[o]), d1 = 3 * Math.abs(cv[o + 1] - pc[o + 1]), d2 = 3 * Math.abs(cv[o + 2] - pc[o + 2]);
          if (d0 > jump) jump = d0; if (d1 > jump) jump = d1; if (d2 > jump) jump = d2;
        }
      }
      // W10: a held clip resumes through the same blend. W8: so does a pose whose idle yawn or nod was cut short (a
      // decision beat began, a call arrived): the jaw, the lids and the head would otherwise jump in one frame, under
      // the threshold above (seen: 0.3 rad of jaw, the mouth and the eyes from open to shut in 16 ms).
      pop = jump > Math.max(0.45, 6 * dtAnim) || heardRelease || idleCut;
    }
    a.ap.prevCur.set(cv);
    if (start) {
      a.ap.holdMask = 0;
      a.ap.skip.fill(0);
      a.ap.skip[K_PI_CONTACT] = a.ap.skip[K_PI_CONTACT + 1] = a.ap.skip[K_PI_CONTACT + 2] = a.ap.skip[K_PI_CONTACT + 3] = 1;
      for (let l = 0; l < 4; l++) {
        const o = K_PI_IK + l * 5;
        const wPrev = ov[o + 3], wNew = cv[o + 3];
        // A limb newly under IK takes its new target as is; a limb leaving IK keeps its last target while its
        // weight fades, so the hand never swings through the body toward a stale target.
        if (wPrev < 0.01) { a.ap.skip[o] = a.ap.skip[o + 1] = a.ap.skip[o + 2] = 1; }
        else if (wNew < 0.01) { a.ap.skip[o] = a.ap.skip[o + 1] = a.ap.skip[o + 2] = 1; a.ap.holdMask |= 1 << l; a.ap.hold[l * 3] = ov[o]; a.ap.hold[l * 3 + 1] = ov[o + 1]; a.ap.hold[l * 3 + 2] = ov[o + 2]; }
      }
      // Larger pose changes take longer: base time × (0.6 + 0.5 × largest joint change in radians), capped below at 0.7 s or 1.1 s for calls and perch shifts.
      let big = 0;
      for (let i = 3; i < K_PI_ROOT; i++) { const d = Math.abs(cv[i] - ov[i]); if (d > big) big = d; }
      // A receiver changing posture (same clip, another role) may be lying down or sitting up: the lying-down time.
      // Stage W9: a change of resting posture in a crown (same clip, another role) is slow: sitting up, lying down along
      // the bough or taking another hold, eased over up to 1.1 s (design assumption).
      const perchShift = clip === 'perch' && prevClip === 'perch';
      const dur = Math.min(perchShift || clip === 'pantHoot' || prevClip === 'pantHoot' ? 1.1 : 0.7, (perchShift ? 0.8 : clip === 'groomee' && prevClip === 'groomee' ? 0.55 : transitionTime(prevClip, clip)) * Math.max(1, 0.6 + 0.5 * big));
      G_ARGS[0] = dur;
      startRotInertiaAt(a.rotInert, ov, a.outVel, cv, G_ARGS, 0, a.ap.skip);
      startInertiaAt(a.inert, ov, a.outVel, cv, G_ARGS, 0, a.ap.skip);
    }
    else if (pop) {
      a.ap.skip.fill(0); a.ap.holdMask = 0;
      a.ap.skip[K_PI_CONTACT] = a.ap.skip[K_PI_CONTACT + 1] = a.ap.skip[K_PI_CONTACT + 2] = a.ap.skip[K_PI_CONTACT + 3] = 1;
      G_ARGS[0] = 0.25;
      startRotInertiaAt(a.rotInert, ov, a.outVel, cv, G_ARGS, 0, a.ap.skip); a.rotInert.t = -dtAnim;
      startInertiaAt(a.inert, ov, a.outVel, cv, G_ARGS, 0, a.ap.skip); a.inert.t = -dtAnim;
    }
    const eulerBlend = a.inert.t < a.inert.end, rotBlend = rotActive(a.rotInert), blending = eulerBlend || rotBlend;
    if (blending && a.ap.holdMask) for (let l = 0; l < 4; l++) if (a.ap.holdMask & (1 << l)) { const o = K_PI_IK + l * 5; cv[o] = a.ap.hold[l * 3]; cv[o + 1] = a.ap.hold[l * 3 + 1]; cv[o + 2] = a.ap.hold[l * 3 + 2]; }
    a.prevOut.set(ov);
    copyPose(a.out, a.cur);
    if (eulerBlend) { G_ARGS[0] = start ? 0 : dtAnim; applyInertiaAt(a.inert, ov, G_ARGS, 0); }
    if (rotBlend) { if (!start) { G_ARGS[0] = dtAnim; stepRotInertiaAt(a.rotInert, G_ARGS, 0); } applyRotInertiaEuler(a.rotInert, ov); }
    if (overrideFace || frameCut || a.track.jumped) clearCover(a);
    else { const c0 = ov[K_PI_COVER]; ov[K_PI_COVER] = c0 < 0 ? 0 : c0 > 1 ? 1 : c0; }
    if (overrideFace && cv[K_PI_GRIN] >= 0.42 - 1e-5) ov[K_PI_GRIN] = Math.max(ov[K_PI_GRIN], cv[K_PI_GRIN]);
    if (pctx.vocal === 'alarm-hoo') { ov[K_PI_FUNNEL] = 0.9; ov[K_PI_GRIN] = 0; ov[K_PI_MOUTH] = 0.15; }
    if (dtAnim > 1e-4) for (let i = 0; i < K_POSE_SIZE; i++) a.outVel[i] = (ov[i] - a.prevOut[i]) / dtAnim;
    // Look-at (A8 + C2-D gaze): the attention target replaces the old partner-only look and the idle head sines.
    // Past 1 rad yaw the torso joins (stepGazeBody: spine 0.15, chest 0.35); aimHead in solveFK finishes neck+head.
    let look: Float32Array | null = null;
    const allow = ATTN_OFF.has(clip) ? 0 : ATTN_LOW.has(clip) || ov[K_PI_EYES] > 0.6 ? 0.25 : 1;
    // (W8: a yawn tips the head back and a nod lets it sink; the look-at would hold it level.)
    let want = 0;
    if (debug.attention) { updateAttention(a, partner); want = SC[SC_ATTN_W] * allow * (a.idle.kind === IDLE.yawn || a.idle.kind === IDLE.nod ? 0.25 : 1); }
    a.lookW += (want - a.lookW) * (1 - Math.exp(-(a.cues.fleeing ? 24 : 5) * dtReal));
    // (Stage W11: a clip can hold the head against the look system, secondary.ts headLook: crown feeding does while a hand is at the mouth.)
    const authoredLook = ov[K_PI_LOOK];
    const lw = authoredLook < 0 ? a.lookW * (1 + (authoredLook < -1 ? -1 : authoredLook)) : authoredLook > a.lookW ? authoredLook : a.lookW;
    const gi = a.gaze.in;
    gi[GI.dt] = dtReal;
    if (lw > 0.01) {
      const dx = a.lk[0].x - a.bx, dy = a.lk[1].x - a.by, dz = a.lk[2].x - a.bz;
      const ch = Math.cos(-a.heading), sh = Math.sin(-a.heading);
      const ltx = dx * ch + dz * sh, ltz = -dx * sh + dz * ch;
      lookTmp[0] = ltx; lookTmp[2] = ltz;
      // Gaze pitch stays within about −27°..+14° of level from the head: a partner high in a tree is looked up at
      // with the eyes and chin, not by craning the neck backwards.
      const hd = Math.sqrt(ltx * ltx + ltz * ltz), headY = a.head.y - a.by;
      const loY = headY - hd * 0.5, hiY = headY + hd * 0.25;
      lookTmp[1] = (dy < loY ? loY : dy > hiY ? hiY : dy) - a.lift;
      look = lookTmp; ov[K_PI_LOOK] = lw;
      if (a.carry === 0 && !LYING.has(clip)) {
        gi[GI.yaw] = Math.atan2(ltx, ltz) * lw;
        gi[GI.pitch] = -Math.atan2(lookTmp[1] - (headY - a.lift), hd > 0.05 ? hd : 0.05) * lw;
      } else { gi[GI.yaw] = 0; gi[GI.pitch] = 0; }
    } else { gi[GI.yaw] = 0; gi[GI.pitch] = 0; }
    stepGazeBody(a.gaze);
    if (a.carry === 0 && !LYING.has(clip)) {
      ov[K_B_SPINE * 3 + 1] += a.gaze.body[GB.spineY];
      ov[K_B_CHEST * 3 + 1] += a.gaze.body[GB.chestY];
    }
    // Breathing follows exertion: charges, flights and displays raise it for about a minute.
    a.ap.exert = LOCOMOTION_FAST.has(clip) || clip === 'display' || clip === 'attack' || clip === 'charge' ? a.ap.exert + (1 - a.ap.exert) * (1 - Math.exp(-0.5 * dtReal)) : a.ap.exert * Math.exp(-dtReal / 60);
    if (a.ap.exert > 0.02 && ov[K_PI_GROUND] > 0.5) ov[K_B_CHEST * 3] += Math.sin(animClock * (1.7 + 2.8 * a.ap.exert) + pctx.seed * 9) * 0.02 * a.ap.exert;
    a.ap.callBendActive ||= clip === 'pantHoot' || prevClip === 'pantHoot';
    const bend = a.ap.callBendActive && a.lastSkinFrame >= 0 && !a.track.jumped && dtReal <= 0.5 ? a.ap.callBend : undefined;
    // Snapshot the visible skeleton once. Every contact solve below uses this same prior plane.
    chestDriver(driver, a.bodyQ, ov);
    const al0 = 1 + authoredLook, alC = al0 < 0 ? 0 : al0 > 1 ? 1 : al0;
    const gain = ATTN_OFF.has(clip) ? 0 : (1 - 0.85 * a.lapse) * (clip === 'wrestle' || clip === 'tickle' ? 0.2 : 1) * alC;
    G_ARGS[0] = dtReal; G_ARGS[1] = gain;
    stepHeadLagAt(a.headLag, driver, G_ARGS, frameCut || a.track.jumped || a.cr.ownCut === frameNo);
    if (bend) {
      bend.dt = dtReal > 0 ? dtReal : 0; bend.limited = false; bend.limbs = 0;
      const bp = a.fk.p;
      for (let li = 0; li < 4; li++) {
        const u = upper[li] * 3, k = lower[li] * 3, e = FEET[li] * 3, o = li * 3;
        const ax = bp[k] - bp[u], ay = bp[k + 1] - bp[u + 1], az = bp[k + 2] - bp[u + 2];
        const bx = bp[e] - bp[u], by = bp[e + 1] - bp[u + 1], bz = bp[e + 2] - bp[u + 2];
        const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
        const n = Math.sqrt(cx * cx + cy * cy + cz * cz);
        if (n > 1e-6) { bend.axes[o] = cx / n; bend.axes[o + 1] = cy / n; bend.axes[o + 2] = cz / n; }
        else { bend.axes[o] = 0; bend.axes[o + 1] = 0; bend.axes[o + 2] = 0; }
      }
    }
    // Wave C2 locomotion kernel steps 4-7: solveTrunk -> pre-FK contact pass -> same-frame twoGirdle -> applyGirdleSolve
    // + root shift -> re-express locked targets in body space, all BEFORE the single full solveFK (step 8).
    const ground = ov[K_PI_GROUND];
    const grooming = clip === 'groom' && pctx.hasBones && pctx.tdist < 2.4 && !a.cues.rain.active;
    a.planted = plant && ground > 0.5 && a.lapse < 0.5;
    const doPlant = plant && ground > 0 && a.lapse < 0.5;
    const hasGait = !!a.gait && a.gait !== 'climb';
    const useGirdle = doPlant && (hasGait || ov[K_PI_CONTACT] > 0.5 || ov[K_PI_CONTACT + 1] > 0.5 || ov[K_PI_CONTACT + 2] > 0.5 || ov[K_PI_CONTACT + 3] > 0.5);
    if (useGirdle) {
      a.lift = 0;
      a.by = a.baseBy;
      solveTrunk(a.out, a.morph, a.fk);
      plantContactsPre(a, grooming, hasGait);
    } else {
      if (a.locks[0].state || a.locks[1].state || a.locks[2].state || a.locks[3].state) for (let l = 0; l < 4; l++) resetLock(a.locks[l]);
      clearContacts(a.cc);
      a.ap.stanceMask = 0; a.ap.stanceEnded = 0; a.ap.replanMask = 0;
    }
    // Step 8: single full solveFK.
    solveFK(a.out, a.morph, a.fk, look, bend, a.headLag.lag);
    // Step 9: post-FK reach check on locked stance limbs (never drags a lock: moving ends stance, standing forces replant).
    if (useGirdle) postFkReachCheck(a);
    // Step 10: lowestPoint lift for unplanted/lying animals (planted animals are positioned by supportPlane + twoGirdle).
    if (!useGirdle) {
      let low = 0;
      if (ground > 0) { lowestPointTo(a.fk, a.morph, LOW, 0); low = LOW[0]; }
      const priorLift = a.lift;
      a.lift = -low * ground;
      if (grooming && !blending && Math.abs(priorLift - a.lift) > 1e-4) {
        const dy = (priorLift - a.lift) / s;
        ov[K_PI_IK + 1] += dy; ov[K_PI_IK + 6] += dy;
        solveLimbs(a.out, a.morph, a.fk, ARMS, bend);
      }
    }
    // Step 11: dirty-limb solveLimbs passes (grooming SDF contact, trunk attach, infant cling fur, scratch, supports).
    if (grooming && !blending && partner && partner.lastSkinFrame >= 0 && a.role !== GROOM_LAP) {
      groomSurfaceContacts(a, partner, bend);
    } else if (!grooming) {
      a.ap.groomValid = false; a.ap.groomSiteN = -1; a.ap.groomPartner = -1;
    }
    // Climbing and drumming: hands (and climbing feet) go onto the bark of the rendered trunk with 0.5 s attach ramp.
    const climbing = clip === 'climb' || clip === 'clingTrunk';
    const bark = climbing ? a.cr.climbTree : clip === 'drum' ? a.drumTree : -1;
    stepAttachAt(attachW, a.slot, climbing && bark >= 0, SC, SC_POSE_DT_REAL);
    trunkGrip = 0;
    const barkLimbs = clip === 'drum' ? ARMS : ALL_LIMBS;
    if (bark >= 0 && a.px > 25 && trunkContacts(a, bark, barkLimbs, climbing)) solveLimbs(a.out, a.morph, a.fk, barkLimbs, bend);
    // Infant cling (GK-12): living carried infant's hands rest on mother's fur cylinder.
    if (a.carry !== 0 && a.carryBlend > 0.5 && c.alive) clingFurHands(a, bend);
    // Stage W8: the scratching hand goes to a place on the animal's own posed body (zero-alloc scratchWristAt).
    let staleLimbs = 0;
    if (a.scratchK > 0.01 && !a.cues.pointing && !a.cues.rain.active && !a.transfer.mask) {
      const arm = a.ap.scrSide ? LIMB.armR : LIMB.armL, o = K_PI_IK + arm * 5, k = a.scratchK, w0 = ov[o + 3];
      for (let j = 0; j < 5; j++) IKSAVE[j] = ov[o + j];
      SCRATCH_T[0] = a.ap.scrT;
      scratchWristAt(a.fk, a.morph, a.ap.scrSite, a.ap.scrSide, SCRATCH_T, 0, SW);
      const lock = a.ap.scrSite === SCRATCH.head ? k : 0;
      if (w0 > 0.01) { ov[o] += (SW[0] - ov[o]) * k; ov[o + 1] += (SW[1] - ov[o + 1]) * k; ov[o + 2] += (SW[2] - ov[o + 2]) * k; ov[o + 3] = Math.max(w0, k); ov[o + 4] = ov[o + 4] * (1 - k) + lock; }
      else { ov[o] = SW[0]; ov[o + 1] = SW[1]; ov[o + 2] = SW[2]; ov[o + 3] = k; ov[o + 4] = lock; }
      solveLimbs(a.out, a.morph, a.fk, 1 << arm, bend);
      for (let j = 0; j < 5; j++) ov[o + j] = IKSAVE[j];
      staleLimbs = 1 << arm;
    }
    gripMask = 0;
    solveSupports(a, staleLimbs, bend);
    // Step 12: grasp wrap, gaze/VOR eyes + saccade blink, coat and mouth smoothing.
    graspSupports(a, climbing ? bark : -1);
    aimEyes(a);
    if (clip !== 'pantHoot' && !blending && (!bend || !bend.limited)) a.ap.callBendActive = false;
    // Smoothed piloerection and mouth for the shader. After a patrol's release display the coat settles slowly
    // (RELEASE_BRISTLE_TAU) instead of at once; every other animal is unchanged (relBristle stays 0).
    if (releasing(a)) a.ap.relBristle = Math.max(a.ap.relBristle, ov[K_PI_BRISTLE]);
    else if (a.ap.relBristle > 0) { a.ap.relBristle *= Math.exp(-dtReal / K_RELEASE_BRISTLE_TAU); if (a.ap.relBristle < 0.01) a.ap.relBristle = 0; }
    // Stage W8: the coat is the larger of what the clip holds and the continuous arousal, sleeked by fear
    // (bodystate.ts coatValue; −1 .. 1). With arousal and fear at 0 it is the clip's value, as before.
    const clipCoat = ov[K_PI_BRISTLE] > a.ap.relBristle ? ov[K_PI_BRISTLE] : a.ap.relBristle;
    // (Under an infant riding on the back the coat stands no higher than RIDER_COAT: bodystate.ts coatUnder.)
    let targetCoat = clipCoat;
    if (debug.w8) {
      const f0 = a.ch.fear, f = f0 < 0 ? 0 : f0 > 1 ? 1 : f0;
      const bc = clipCoat < 0 ? 0 : clipCoat > 1 ? 1 : clipCoat;
      const ba0 = a.ch.arousal, ba = ba0 < 0 ? 0 : ba0 > 1 ? 1 : ba0;
      const tc0 = (1 - f) * (bc > ba ? bc : ba) - f;
      targetCoat = tc0 < -1 ? -1 : tc0 > 1 ? 1 : tc0;
      if ((a.ap.bears & 2) !== 0 && targetCoat > K_RIDER_COAT) targetCoat = K_RIDER_COAT;
    }
    a.bristle += (targetCoat - a.bristle) * (1 - Math.exp(-3 * dtAnim));
    const m0 = ov[K_PI_MOUTH] > ov[K_PI_GRIN] * 0.55 ? ov[K_PI_MOUTH] : ov[K_PI_GRIN] * 0.55;
    a.mouth = m0 < 0 ? 0 : m0 > 1 ? 1 : m0;
    const gr0 = ov[K_PI_GRIN];
    a.grin = gr0 < 0 ? 0 : gr0 > 1 ? 1 : gr0;
    void cam;
  }

  // --- Attention: candidates by priority (partner 4, heard call 3, snake model 5, alpha within 6 m 1), then the
  // hold-and-shift selector; idle scans look 6 m out at hash-seeded angles.
  const cands: AttnCand[] = [0, 1, 2, 3, 4, 5].map(() => ({ pri: 0, key: 0 }));
  let candN = 0;
  function addCand(pri: number, key: number) { if (candN < cands.length) { cands[candN].pri = pri; cands[candN].key = key; candN++; } }
  const SCAN = { yaw: 0, pitch: 0 };
  const GOAL = new Float64Array(3);
  function goalOf(a: Anim, key: number, out: Float64Array): boolean {
    if (key >= 0 && key < 900000) { const b = anims.get(key); if (!b || b === a) return false; out[0] = b.head.x; out[1] = b.head.y; out[2] = b.head.z; return true; }
    if (key >= 900000) {
      if (a.cues.snake < 0 || key !== 900000 + a.cues.snake) return false;
      out.set(a.cues.point); return true;
    }
    scanAngles(a.id, a.attn.n, SCAN);
    const yaw = a.heading + SCAN.yaw, d = 6 * a.morph.size;
    out[0] = a.head.x + Math.sin(yaw) * d; out[1] = a.head.y + Math.tan(SCAN.pitch) * d; out[2] = a.head.z + Math.cos(yaw) * d;
    return true;
  }
  function dirGoal(a: Anim, yaw: number, pitch: number, d: number) {
    GOAL[0] = a.head.x + Math.sin(yaw) * d; GOAL[1] = a.head.y + Math.tan(pitch) * d; GOAL[2] = a.head.z + Math.cos(yaw) * d;
  }
  /** Patrol look (creatures/patrol.ts), or a stranger's call heard during the patrol; writes look weight into SC[SC_ATTN_W]. */
  function patrolAttention(a: Anim): void {
    const dt = SC[SC_POSE_DT_REAL], c = a.chimp, D = 8 * a.morph.size;
    let hl = 0.12, w = 0.95, heard = false;
    // A stranger's pant-hoot or drumming heard during the patrol turns every head toward it.
    for (let i = world.calls.length - 1; i >= 0 && !heard; i--) {
      const call = world.calls[i];
      if (call.troopId === c.troopId || world.time - call.time > 3 / 60) continue;
      const dx = call.position[0] - a.x, dz = call.position[2] - a.z;
      if (dx * dx + dz * dz <= call.radius * call.radius) { dirGoal(a, Math.atan2(dx, dz), 0.1, D); heard = true; }
    }
    if (!heard) {
      const L = patrolLook(a.pCode, a.ap.pVariant, a.id, a.ap.pAhead, a.ap.pBehind, a.moving, SC[SC_ANIM_CLOCK], PLOOK);
      if (L.mode === 0 || L.weight <= 0) { dirGoal(a, a.heading, -0.4, D); SC[SC_ATTN_W] = 0; return; } // sniffing: eyes down, head free
      hl = L.halflife; w = L.weight;
      const b = L.mode === 2 ? anims.get(L.memberId) : undefined;
      if (b && (b.head.x - a.head.x) ** 2 + (b.head.z - a.head.z) ** 2 < 625) { GOAL[0] = b.head.x; GOAL[1] = b.head.y; GOAL[2] = b.head.z; }
      else if (L.mode === 2) dirGoal(a, a.heading + (L.memberId === a.ap.pBehind ? Math.PI * 0.8 * a.ap.pSide : 0), 0.03, D);
      else dirGoal(a, a.heading + L.yaw, L.pitch, D);
    }
    if (a.lastSkinFrame < 0 || !Number.isFinite(a.lk[0].x) || Math.abs(a.lk[0].x - GOAL[0]) > 40) for (let k = 0; k < 3; k++) { a.lk[k].x = GOAL[k]; a.lk[k].v = 0; }
    G_ARGS[1] = hl; G_ARGS[2] = dt;
    for (let k = 0; k < 3; k++) { G_ARGS[0] = GOAL[k]; springStepAt(a.lk[k], G_ARGS); }
    SC[SC_ATTN_W] = w;
  }
  /**
   * Stage W6: where the decision beat has the animal look (GOAL): the runner-up option, the chosen target, or back at a
   * companion. A place more than 12 m away is looked at as a direction, 8 m out at about eye level (the look point
   * springs: a point hundreds of metres off would make it jump). False when there is nothing to look at.
   */
  function beatGoal(a: Anim, gaze: number): boolean {
    const b = a.beat;
    if (!(b.since > -Infinity) || gaze === Gaze.none) return false;
    const kind = gaze === Gaze.alt ? b.altKind : gaze === Gaze.goal ? b.goalKind : 2, id = gaze === Gaze.alt ? b.altId : gaze === Gaze.goal ? b.goalId : b.backId;
    if (kind === 0) return false;
    if (kind === 2) { const o = anims.get(id); if (!o || o === a) return false; GOAL[0] = o.head.x; GOAL[1] = o.head.y; GOAL[2] = o.head.z; }
    else if (gaze === Gaze.alt) { GOAL[0] = b.ax; GOAL[1] = b.ay; GOAL[2] = b.az; }
    else { GOAL[0] = b.gx; GOAL[1] = b.gy; GOAL[2] = b.gz; }
    const dx = GOAL[0] - a.head.x, dz = GOAL[2] - a.head.z, d = _hyp2(dx, dz);
    if (d > 12) { GOAL[0] = a.head.x + dx / d * 8; GOAL[2] = a.head.z + dz / d * 8; GOAL[1] = a.head.y + 0.4; }
    return true;
  }
  // ---- Stage W10 (calls you can see; creatures/heard.ts, fx.ts noteListeners): a separate block. An animal a long
  // call has just reached looks toward where it came from, whatever the distance (the candidate below turns heads only
  // for a caller within 20 m), and a stationary one holds its clip for a moment. Stylizations; field map only. ----
  // (Merge of W6 and W10. The order in which the beat and a heard call take the head is in updateAttention below.)
  /** True while the body is committing to its own act: the last part of the decision beat (stage W6), in which the
   * head is on the goal (the beat has a gaze) or the intention movement plays (a body that has yet to start, Way.soon:
   * the test the movement itself makes), and while that movement is held in until the first step. A body already on
   * the move when its act changed has neither, and commits nothing. A call heard while this is true does not take
   * the head and does not hold the clip. */
  function committing(a: Anim): boolean {
    const b = a.beat;
    if (!(b.since > -Infinity)) return false;
    return (b.phase === Phase.intent && (b.gaze !== Gaze.none || a.way === Way.soon)) || (a.intent > 0.5 && !b.waiting);
  }
  function heardAttention(a: Anim): boolean {
    const H = fx.heard;
    if (!listening(H, a.slot, a.id, SC[SC_LAST_ELAPSED])) return false;
    const dx = H.x[a.slot] - a.x, dz = H.z[a.slot] - a.z;
    if (dx * dx + dz * dz < 0.25) return false;
    dirGoal(a, Math.atan2(dx, dz), 0.05, 8 * a.morph.size);
    if (a.lastSkinFrame < 0 || !Number.isFinite(a.lk[0].x) || Math.abs(a.lk[0].x - GOAL[0]) > 40) for (let k = 0; k < 3; k++) { a.lk[k].x = GOAL[k]; a.lk[k].v = 0; }
    G_ARGS[1] = 0.12; G_ARGS[2] = SC[SC_POSE_DT_REAL];
    for (let k = 0; k < 3; k++) { G_ARGS[0] = GOAL[k]; springStepAt(a.lk[k], G_ARGS); }
    SC[SC_ATTN_W] = 0.9;
    return true;
  }
  /** Holds the clip's pose while a stationary listener listens; true on the frame the hold ends (the caller blends out of it). */
  function heardHold(a: Anim, clip: string, start: boolean): boolean {
    const H = fx.heard, was = H.held[a.slot] === 1;
    // (Merge with W6: not while the intention movement of a decision beat plays or eases out. The hold copies last
    // frame's pose over this frame's, which would freeze the half rise in mid-air or keep it from starting.)
    const le = SC[SC_LAST_ELAPSED];
    const isHolding = H.id[a.slot] === a.id && H.over[a.slot] === 0 && le >= H.at[a.slot] && le < H.at[a.slot] + 1.5;
    const hold = !start && a.lastSkinFrame >= 0 && a.carry === 0 && !a.moving && a.chimp.alive && HEARD_HOLD.has(clip) && isHolding
      && !committing(a) && !(a.intent > 0.01);
    if (hold) a.cur.v.set(a.ap.prevCur);
    H.held[a.slot] = hold ? 1 : 0;
    return was && !hold;
  }
  function updateAttention(a: Anim, partner: Anim | undefined): void {
    const dt = SC[SC_POSE_DT_REAL], animClock = SC[SC_ANIM_CLOCK], lastElapsed = SC[SC_LAST_ELAPSED];
    const c = a.chimp;
    const cue = a.cues;
    if (cue.snake < 0 && a.attn.key >= 900000) { a.attn.key = -1; a.attn.pri = 0; a.attn.until = -1; }
    if (!cue.caller && a.pCode !== PatrolCode.none && a.pCode !== PatrolCode.return) { patrolAttention(a); return; }
    if (cue.fleeing) {
      if (partner?.id === cue.chase.other) partner = undefined;
      if (a.attn.key === cue.chase.other) { a.attn.key = -1; a.attn.until = -1; }
    }
    if (cue.caller || cue.glance > 0 || cue.gaze >= 0) {
      if (cue.caller) GOAL.set(cue.point);
      else if (cue.glance > 0) dirGoal(a, a.heading + cue.sign * 1.75, 0, 4);
      else if (!goalOf(a, cue.gaze, GOAL)) { SC[SC_ATTN_W] = 0; return; }
      G_ARGS[1] = cue.glance ? 0.03 : 0.09; G_ARGS[2] = dt;
      for (let k = 0; k < 3; k++) {
        if (a.lastSkinFrame < 0 || !Number.isFinite(a.lk[k].x)) { a.lk[k].x = GOAL[k]; a.lk[k].v = 0; }
        G_ARGS[0] = GOAL[k]; springStepAt(a.lk[k], G_ARGS);
      }
      SC[SC_ATTN_W] = cue.glance || cue.witness || 1; return;
    }
    // Merge of stages W6 and W10: who takes the head, the first that applies.
    const H = fx.heard;
    const beatGaze = a.beat.gaze !== Gaze.none;
    const heardNow = H.id[a.slot] === a.id && H.over[a.slot] === 0 && lastElapsed >= H.at[a.slot] && lastElapsed < H.at[a.slot] + 2.4;
    if (beatGaze || heardNow) {
      const alarmed = cue.snake >= 0;
      if (!alarmed) {
        const commit = heardNow && committing(a);
        if (commit) endHeard(fx.heard, a.slot, a.id);
        if (heardNow && heardTakesHead(commit, !!partner, a.act === 'follow') && heardAttention(a)) return;
        if (beatGaze && beatGoal(a, a.beat.gaze)) {
          if (a.lastSkinFrame < 0 || !Number.isFinite(a.lk[0].x) || Math.abs(a.lk[0].x - GOAL[0]) > 40) for (let k = 0; k < 3; k++) { a.lk[k].x = GOAL[k]; a.lk[k].v = 0; }
          G_ARGS[1] = 0.14; G_ARGS[2] = dt;
          for (let k = 0; k < 3; k++) { G_ARGS[0] = GOAL[k]; springStepAt(a.lk[k], G_ARGS); }
          SC[SC_ATTN_W] = 0.95; return;
        }
      }
    }
    candN = 0;
    if (partner) addCand(4, partner.id);
    for (let entryIndex = 0; entryIndex < world.calls.length; entryIndex++) {
      const call = world.calls[entryIndex];
      if (call.callerId === a.id || world.time - call.time > 3 / 60) continue;
      if ((call.position[0] - a.x) ** 2 + (call.position[2] - a.z) ** 2 < 400 && anims.has(call.callerId)) { addCand(3, call.callerId); break; }
    }
    if (cue.snake >= 0) addCand(5, 900000 + cue.snake);
    for (let i = 0; i < world.troops.length; i++) {
      const t = world.troops[i];
      if (t.id !== c.troopId || t.alphaId < 0 || t.alphaId === a.id) continue;
      const al = anims.get(t.alphaId);
      if (al && (al.x - a.x) ** 2 + (al.z - a.z) ** 2 < 36) addCand(1, al.id);
    }
    selectAttentionAt(a.attn, cands, candN, SC, SC_ANIM_CLOCK, a.id);
    // Stage W6: while a model's answer is in flight for this animal (beat.ts deliberating; a stylization, not seen with
    // a model) an idle scan is not held for its usual 1.5 to 6 s: it moves on after THINK_SCAN_S, so an animal with
    // nothing to look at keeps looking about.
    const thinking = a.attn.pri === 0 && deliberating(c.controller, c.awaitingDecisionSince, world.modelPolicy.mode);
    if (thinking && a.attn.until > animClock + THINK_SCAN_S) a.attn.until = animClock + THINK_SCAN_S;
    if (a.ap.glanceId >= 0 && a.attn.pri === 0 && !thinking) {
      const o = anims.get(a.ap.glanceId);
      if (o && o !== a && o.lastSkinFrame >= 0) {
        GOAL[0] = o.head.x; GOAL[1] = o.head.y; GOAL[2] = o.head.z;
        if (a.lastSkinFrame < 0 || !Number.isFinite(a.lk[0].x) || Math.abs(a.lk[0].x - GOAL[0]) > 40) for (let k = 0; k < 3; k++) { a.lk[k].x = GOAL[k]; a.lk[k].v = 0; }
        G_ARGS[1] = 0.11; G_ARGS[2] = dt;
        for (let k = 0; k < 3; k++) { G_ARGS[0] = GOAL[k]; springStepAt(a.lk[k], G_ARGS); }
        SC[SC_ATTN_W] = 0.6; return;
      }
    }
    if (!goalOf(a, a.attn.key, GOAL)) { a.attn.until = -1; SC[SC_ATTN_W] = 0; return; }
    if (a.lastSkinFrame < 0 || !Number.isFinite(a.lk[0].x) || Math.abs(a.lk[0].x - GOAL[0]) > 40) for (let k = 0; k < 3; k++) { a.lk[k].x = GOAL[k]; a.lk[k].v = 0; }
    G_ARGS[1] = 0.09; G_ARGS[2] = dt;
    for (let k = 0; k < 3; k++) { G_ARGS[0] = GOAL[k]; springStepAt(a.lk[k], G_ARGS); }
    SC[SC_ATTN_W] = thinking ? 0.7 : a.attn.pri >= 3 ? 0.9 : a.attn.pri >= 1 ? 0.7 : 0.5;
  }
  const HQ = new Float32Array(4), HV = new Float32Array(3);
  function aimEyes(a: Anim) {
    boneWorldAt(a.fk, a.bodyQ, at(a), K_B_HEAD, TP, HQ);
    ROT_IN[0] = 0; ROT_IN[1] = 0; ROT_IN[2] = 1;
    _rotQ(HQ, HV, 0);
    const rawHYaw = Math.atan2(HV[0], HV[2]);
    if (!a.ap.gazeYawInit) { a.ap.gazeYaw = rawHYaw; a.ap.gazeYawInit = true; }
    else { const dy = rawHYaw - a.ap.gazeYaw; a.ap.gazeYaw += dy - TAU * Math.round(dy / TAU); }
    const hYaw = a.ap.gazeYaw;
    const hPitch = -Math.asin(_clamp(HV[1], -1, 1));
    const s = a.morph.size;
    let tYaw = hYaw, tPitch = hPitch, dist = 4 * s;
    if (a.px > 40 && a.lookW > 0.05 && debug.attention) {
      const dx = GOAL[0] - TP[0], dy = GOAL[1] - (TP[1] + 0.05 * s), dz = GOAL[2] - TP[2];
      dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const rawTYaw = Math.atan2(dx, dz), dtY = rawTYaw - hYaw;
      tYaw = hYaw + dtY - TAU * Math.round(dtY / TAU);
      tPitch = -Math.asin(_clamp(dy / Math.max(0.05, dist), -1, 1));
    }
    const gi = a.gaze.in;
    gi[GI.dt] = SC[SC_POSE_DT_REAL];
    gi[GI.tYaw] = tYaw; gi[GI.tPitch] = tPitch;
    gi[GI.hYaw] = hYaw; gi[GI.hPitch] = hPitch;
    gi[GI.dist] = dist > 0.05 ? dist : 0.05;
    gi[GI.size] = s;
    gi[GI.light] = SC[SC_CUR_DAYLIGHT];
    gi[GI.arousal] = a.ch.arousal;
    const eyes = stepGazeEyes(a.gaze, a.id);
    if (a.px > 40) { a.eye[0].x = eyes[GE.meanY]; a.eye[1].x = -eyes[GE.meanX]; }
    else { a.eye[0].x = 0; a.eye[1].x = 0; }
  }

  // --- Trunk contact (A11): IK targets are projected onto the trunk cylinder at their own height, one hand's
  // thickness out from the bark. mask: bit per limb (armL 1, armR 2, legL 4, legR 8).
  const T4 = new THREE.Vector4(), T4b = new THREE.Vector4();
  function trunkPointAt(tree: World['trees'][number], yArr: Float64Array, yIdx: number, out: THREE.Vector4): boolean {
    const y = yArr[yIdx];
    if (ctx.trunkAt && ctx.trunkAt(tree.id, y, out) && out.w > 0 && Number.isFinite(out.x + out.z + out.w)) return true;
    out.x = tree.position[0]; out.y = y; out.z = tree.position[2]; out.w = trunkRadius(tree);
    return false;
  }
  function trunkPoint(tree: World['trees'][number], y: number, out: THREE.Vector4): boolean {
    G_ARGS[6] = y;
    return trunkPointAt(tree, G_ARGS, 6, out);
  }
  function inverseBodyAt(a: Anim) {
    const q = a.bodyQ, s = a.morph.size;
    QI[0] = -q[0]; QI[1] = -q[1]; QI[2] = -q[2]; QI[3] = q[3];
    ROT_IN[0] = INV_IN[0] - a.bx; ROT_IN[1] = INV_IN[1] - a.by; ROT_IN[2] = INV_IN[2] - a.bz;
    _rotQ(QI, TVW, 0);
    TVW[0] /= s; TVW[1] = (TVW[1] - a.lift) / s; TVW[2] /= s;
  }
  const upper = [B.uarmL, B.uarmR, B.thighL, B.thighR], lower = [B.farmL, B.farmR, B.shinL, B.shinR];
  function lengthOf(bone: number) {
    const j = bone * 3;
    return _hyp3(OFFSET[j], OFFSET[j + 1], OFFSET[j + 2]);
  }
  function reachOf(a: Anim, l: number) {
    return (lengthOf(lower[l]) * a.morph.len[upper[l]] + lengthOf(FEET[l]) * a.morph.len[lower[l]]) * a.morph.size;
  }
  const contact = new THREE.Vector3();
  // The support line under the last projected contact (world space): a point on its axis, the unit axis and the bark
  // radius there, for the grasp (graspSupports).
  // Layout as one GRIP slot: axis point xyz, unit axis xyz, radius. Typed, and filled with plain arithmetic: a double
  // written to a reassigned closure `let`, or passed to a Vector3 method V8 does not inline, is boxed every frame.
  const GN = new Float64Array(7);
  function projectBranch(a: Anim, l: number) {
    const s = a.morph.size, pad = (l < 2 ? 0.05 : 0.06) * s;
    const h = anims.get(a.cr.seatHost);
    if (!h || h.cr.gm <= 0.02) {
      if (!branchContact(a.branch, contact, pad, s)) return false;
      const bc = a.branch.center, ba = a.branch.axis;
      GN[0] = bc.x; GN[1] = bc.y; GN[2] = bc.z; GN[3] = ba.x; GN[4] = ba.y; GN[5] = ba.z; GN[6] = a.branch.axisRadius.w;
      return true;
    }
    const x = Math.cos(h.cr.gyaw), z = -Math.sin(h.cr.gyaw), u = (contact.x - h.cr.gx) * x + (contact.z - h.cr.gz) * z;
    const end = u < 0 ? h.cr.g0 - h.cr.gm : h.cr.g1 + h.cr.gm;
    if (Math.abs(u) > Math.abs(end)) return false;
    const r = Math.min(h.cr.gr, (h.cr.lies ? BOUGH_R_LIE : BOUGH_R) * h.morph.size);
    const lift = (1 - LIMB_TIP) * r * u / end;
    contact.set(h.cr.gx + x * u, h.cr.gy - 0.8 * r + lift + (r - lift) + pad, h.cr.gz + z * u);
    // (Each half of the bough rises toward its tip as it thins, so its top stays level: props.ts limb.)
    const ay = (1 - LIMB_TIP) * r / end, al = Math.sqrt(x * x + ay * ay + z * z);
    GN[0] = h.cr.gx + x * u; GN[1] = h.cr.gy - 0.8 * r + lift; GN[2] = h.cr.gz + z * u; GN[3] = x / al; GN[4] = ay / al; GN[5] = z / al; GN[6] = r - lift;
    return true;
  }
  // Grasp (Stage AAA G-grasp): per limb, the support each planted hand or foot was put on this frame (world space:
  // axis point xyz, unit axis xyz, radius), and a bit per limb that has one.
  const GRIP = new Float64Array(4 * 7);
  let gripMask = 0;
  // The same for climbing hands and feet put on the bark by trunkContacts this frame, with a bit per limb.
  const TGRIP = new Float64Array(4 * 7);
  let trunkGrip = 0;
  function keepGrip(l: number) {
    const o = l * 7;
    for (let i = 0; i < 7; i++) GRIP[o + i] = GN[i];
    gripMask |= 1 << l;
  }
  const GIN = new Float64Array(GRASP_IN.size);
  /**
   * Turn each planted hand or foot onto the support it was put on and close its digits round the bark (rig.ts
   * graspSupport), after the last IK solve: branch seats (solveSupports) and climbing hands and feet on the trunk. Only
   * rotations of the wrist, ankle and digits change, so reach rejection, seat heights, transfers and contact locks are
   * as they were. Feeding hands are never in the mask (solveSupports skips them), nor a limb in a transfer.
   */
  function graspSupports(a: Anim, climbTree: number) {
    const v = a.out.v;
    if (a.px <= 25 || a.fade > 0.5) { gripMask = 0; return; }
    if (climbTree >= 0) {
      for (let l = 0; l < 4; l++) {
        if (!(trunkGrip & (1 << l)) || gripMask & (1 << l) || a.transfer.mask & (1 << l) || v[PI.contact + l] <= 0.5 || v[PI.ik + l * 5 + 3] <= 0.5) continue;
        for (let i = 0; i < 7; i++) GRIP[l * 7 + i] = TGRIP[l * 7 + i];
        gripMask |= 1 << l;
      }
    }
    trunkGrip = 0;
    if (!gripMask) return;
    // World to body space by the inverse body rotation, written out (q* v q) so no double crosses a call.
    const q = a.bodyQ, qx = -q[0], qy = -q[1], qz = -q[2], qw = q[3];
    for (let l = 0; l < 4; l++) {
      if (!(gripMask & (1 << l))) continue;
      const o = l * 7;
      for (let k = 0; k < 2; k++) {
        const x = k ? GRIP[o + 3] : GRIP[o] - a.bx, y = k ? GRIP[o + 4] : GRIP[o + 1] - a.by, z = k ? GRIP[o + 5] : GRIP[o + 2] - a.bz;
        const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x), g = k ? 0 : 3;
        GIN[g] = x + qw * tx + qy * tz - qz * ty; GIN[g + 1] = y + qw * ty + qz * tx - qx * tz; GIN[g + 2] = z + qw * tz + qx * ty - qy * tx;
      }
      GIN[4] -= a.lift; // the FK frame sits a.lift below the body origin
      // Climbing limbs press harder than a seated hand resting on its bough.
      GIN[6] = GRIP[o + 6]; GIN[7] = Math.min(1, v[PI.ik + l * 5 + 3]) * (climbTree >= 0 ? 0.9 : 0.8); GIN[8] = 1.1;
      graspSupport(a.fk, a.morph, l, GIN);
    }
    gripMask = 0;
  }
  function stepTransferStateAt(a: Anim, cut: boolean, bark: boolean, seated: boolean, tree: number): boolean {
    const y = G_ARGS[0];
    const t = a.transfer;
    const next: Support = y < 0.28 ? 'ground' : y <= 0.32 && t.support !== 'unknown' ? t.support : bark ? 'trunk' : seated ? 'branch' : t.support;
    const dt = SC[SC_CUR_DT];
    const bad = cut || a.carry !== 0 || !a.chimp.alive || a.act === 'nest' || a.cr.clamber ||
      SC[SC_CUR_SIM_RATE] > K_ABOUT_MAX_RATE || (a.cr.ownCut === frameNo && t.support === 'branch') || (next !== 'ground' && !treeById.has(tree));
    if (bad || next === 'unknown' || t.support === 'unknown' || (tree >= 0 && t.tree >= 0 && tree !== t.tree) ||
        (next !== t.support && next !== 'trunk' && t.support !== 'trunk')) {
      t.support = t.from = t.to = next; t.tree = tree; t.phase = 'idle'; t.mask = t.elapsed = t.load = t.weight = t.hold = 0;
      return false;
    }
    if (dt <= 0) return false;
    if (tree >= 0) t.tree = tree;
    const start = next !== t.support;
    if (start) {
      t.from = t.support; t.support = t.to = next;
      const down = next === 'ground' || t.from === 'branch';
      t.lead = down ? LIMB.legR : LIMB.armR; t.trail = down ? LIMB.armL : LIMB.legL;
      t.mask = (1 << t.lead) | (1 << t.trail);
      t.duration = next === 'ground' ? 0.32 : t.from === 'ground' ? 0.36 : 0.44;
      t.elapsed = 0; t.phase = 'reach';
    } else if (t.phase === 'idle') return false;
    t.elapsed += dt;
    const u = t.elapsed / t.duration;
    t.phase = u >= 1 ? 'idle' : u < 0.30 ? 'reach' : u < 0.70 ? 'load' : 'release';
    let s0 = u / 0.30; if (s0 < 0) s0 = 0; else if (s0 > 1) s0 = 1;
    let s1 = (u - 0.80) / 0.20; if (s1 < 0) s1 = 0; else if (s1 > 1) s1 = 1;
    let s2 = (u - 0.70) / 0.30; if (s2 < 0) s2 = 0; else if (s2 > 1) s2 = 1;
    let s3 = (u - 0.30) / 0.40; if (s3 < 0) s3 = 0; else if (s3 > 1) s3 = 1;
    t.weight = s0 * s0 * (3 - 2 * s0) * (1 - s1 * s1 * (3 - 2 * s1));
    t.hold = 1 - s2 * s2 * (3 - 2 * s2);
    t.load = s3 * s3 * (3 - 2 * s3) * t.hold;
    if (u >= 1) { t.mask = 0; if (next === 'ground') t.tree = -1; }
    return start;
  }
  function initTransferTargets(a: Anim) {
    const t = a.transfer, row = proxies[a.slot], s = a.morph.size, next = t.to, tree = t.tree;
    if (row.id !== a.id || row.ageS > 0.3 || a.fade > 0.5) { t.mask = 0; return; }
    for (let j = 0; j < 12; j++) t.outgoing[j] = row.points[POINT.handL + j];
    const l = t.lead, i = l * 3;
    contact.fromArray(t.outgoing, i);
    if (next === 'ground') contact.y = ctx.groundHeight(contact.x, contact.z) + CONTACT_BASE[l] * s;
    else if (next === 'branch') {
      contact.copy(a.branch.top);
      if (!projectBranch(a, l)) { t.mask = 0; return; }
    } else {
      const trunk = treeById.get(tree);
      if (!trunk) { t.mask = 0; return; }
      contact.y = a.by + (l < 2 ? 0.95 : 0.12) * s;
      trunkPoint(trunk, contact.y, T4);
      const dx = a.bx - T4.x, dz = a.bz - T4.z, k = (T4.w + (l < 2 ? 0.05 : 0.06) * s) / Math.max(0.001, Math.sqrt(dx * dx + dz * dz));
      contact.x = T4.x + dx * k; contact.z = T4.z + dz * k;
    }
    contact.toArray(t.incoming, i);
  }
  function prepareTransfer(a: Anim, cut: boolean) {
    if (a.ap.transferStepFrame === frameNo) return;
    const bark = a.cr.climbTree >= 0, seated = a.cr.seated && a.cr.glide < 0.30 && a.trunkK < 0.5 && !a.cr.clamber;
    const tree = bark ? a.cr.climbTree : seated ? a.branch.tree : a.transfer.tree;
    G_ARGS[0] = a.y;
    const started = stepTransferStateAt(a, cut, bark, seated, tree);
    a.ap.transferStepFrame = frameNo;
    if (started) a.ap.transferStartFrame = frameNo;
  }
  /**
   * `stale`: limbs whose skeleton was solved from pose values that have since been put back (the scratching arm). When
   * a support moves any limb they are solved again with it, from the pose, as the whole solve this replaced did. (So a
   * scratch gives way on a frame where a branch seat re-places a hand or foot; kept as it was.)
   */
  function solveSupports(a: Anim, stale: number, bend: BendHint | undefined) {
    const t = a.transfer, v = a.out.v, s = a.morph.size;
    const point = a.cues.pointing > 0 && a.clip === 'alarm';
    const branch = a.cr.seated && !a.cr.clamber && a.cr.glide <= 0.25 * s && a.trunkK < 0.5 && a.act !== 'nest' && !a.cr.lies;
    const slap = a.cues.rain.active && a.cues.released && a.cues.rain.time < 1 &&
      a.clip !== 'drum' && !a.holds && !a.carry && !a.onTrunk && a.cues.phase !== 'done' &&
      v[PI.ik + 5 * LIMB.armR + 3] > 0.5;
    if (!point && !t.mask && !branch && !slap) return;
    for (let i = 0; i < 20; i++) t.save[i] = v[PI.ik + i];
    let changed = 0;
    for (let l = 0; l < 4; l++) {
      const o = PI.ik + 5 * l, j = 3 * upper[l], p = a.fk.p;
      let k = 1, seat = false;
      if (slap && l === LIMB.armR) {
        // Grounding can lift the torso after the clip has placed its wrist.
        boneWorldAt(a.fk, a.bodyQ, at(a), B.handR, TP, TQ4);
        const y = surface(ctx, TP[0], TP[2]) + 0.055 * s;
        INV_IN[0] = TP[0]; INV_IN[1] = y; INV_IN[2] = TP[2]; inverseBodyAt(a);
        const time = a.cues.rain.time;
        k = _smoothstep(0.67, 0.85, time) * (1 - _smoothstep(0.85, 1, time));
      } else if (point && l === LIMB.armR) {
        const goal = a.cues.point;
        INV_IN[0] = goal[0]; INV_IN[1] = goal[1]; INV_IN[2] = goal[2]; inverseBodyAt(a);
        const dx = TVW[0] * s - p[j], dy = TVW[1] * s - p[j + 1], dz = TVW[2] * s - p[j + 2];
        const scale = Math.min(1, 0.95 * a.ca.reach[l] / Math.max(1e-6, _hyp3(dx, dy, dz)));
        TVW[0] = (p[j] + dx * scale) / s; TVW[1] = (p[j + 1] + dy * scale) / s; TVW[2] = (p[j + 2] + dz * scale) / s;
        k = a.cues.pointing;
      } else {
        if (t.mask & (1 << l)) {
          contact.fromArray(l === t.lead ? t.incoming : t.outgoing, l * 3);
          k = l === t.lead ? t.weight : t.hold;
        } else if (branch && (l >= 2 || v[K_PI_CONTACT + l] > 0.5 && a.act !== 'forage') && v[o + 3] > 0.5) {
          boneWorldAt(a.fk, a.bodyQ, at(a), FEET[l], TP, TQ4);
          contact.fromArray(TP);
          if (!projectBranch(a, l)) continue;
          seat = true;
        } else continue;
        INV_IN[0] = contact.x; INV_IN[1] = contact.y; INV_IN[2] = contact.z; inverseBodyAt(a);
        const rx = TVW[0] * s - p[j], ry = TVW[1] * s - p[j + 1], rz = TVW[2] * s - p[j + 2];
        const rMax = a.ca.reach[l] * 0.999;
        if (rx * rx + ry * ry + rz * rz > rMax * rMax) {
          if (l === t.lead) t.mask = 0;
          else t.mask &= ~(1 << l);
          continue;
        }
        if (seat) keepGrip(l);
      }
      const old = v[o + 3];
      for (let i = 0; i < 3; i++) v[o + i] += (TVW[i] - v[o + i]) * (old > 0.01 ? k : 1);
      v[o + 3] = old + (1 - old) * k; changed |= 1 << l;
    }
    if (changed) solveLimbs(a.out, a.morph, a.fk, changed | stale, bend);
    v.set(t.save, PI.ik);
  }

  function trunkContacts(a: Anim, treeId: number, mask: number, useAttach = false): boolean {
    const tree = treeById.get(treeId);
    if (!tree) return false;
    const attachRaw = useAttach ? attachW[a.slot] : 1;
    const v = a.out.v, s = a.morph.size, q = a.bodyQ;
    const aw = attachRaw >= 1 ? 1 : attachEase(attachRaw);
    QI[0] = -q[0]; QI[1] = -q[1]; QI[2] = -q[2]; QI[3] = q[3];
    let any = false;
    for (let l = 0; l < 4; l++) {
      if (!(mask & (1 << l)) || a.transfer.mask & (1 << l)) continue;
      const o = PI.ik + l * 5;
      if (v[o + 3] < 0.5) continue;
      ROT_IN[0] = v[o] * s; ROT_IN[1] = v[o + 1] * s + a.lift; ROT_IN[2] = v[o + 2] * s;
      _rotQ(q, TVW, 0);
      const wx = TVW[0] + a.bx, wy = TVW[1] + a.by, wz = TVW[2] + a.bz;
      if (!(ctx.trunkAt && ctx.trunkAt(tree.id, wy, T4b) && T4b.w > 0 && Number.isFinite(T4b.x + T4b.z + T4b.w))) {
        T4b.x = tree.position[0]; T4b.y = wy; T4b.z = tree.position[2]; T4b.w = trunkRadius(tree);
      }
      let dx = wx - T4b.x, dz = wz - T4b.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > T4b.w + 0.7 * s) continue; // out of reach of this trunk
      if (d < 1e-4) { dx = Math.sin(a.heading + Math.PI); dz = Math.cos(a.heading + Math.PI); } else { dx /= d; dz /= d; }
      // The swing offset in the pose (hand leaving the bark) is kept: only stance limbs sit on the surface.
      const lift = Math.max(0, d - (T4b.w + (l < 2 ? 0.05 : 0.06) * s)) * (v[K_PI_CONTACT + l] > 0.5 ? 0 : 1);
      const rr = T4b.w + (l < 2 ? 0.05 : 0.06) * s + Math.min(lift, 0.08 * s);
      ROT_IN[0] = T4b.x + dx * rr - a.bx; ROT_IN[1] = wy - a.by; ROT_IN[2] = T4b.z + dz * rr - a.bz;
      _rotQ(QI, TVW, 0);
      const nx = TVW[0] / s, ny = (TVW[1] - a.lift) / s, nz = TVW[2] / s;
      v[o] += (nx - v[o]) * aw; v[o + 1] += (ny - v[o + 1]) * aw; v[o + 2] += (nz - v[o + 2]) * aw;
      if (attachRaw < 1) v[o + 3] *= attachRaw;
      any = true;
      // A stance hand or foot on the bark: the trunk line at its height, for the grasp (graspSupports).
      if (v[PI.contact + l] > 0.5 && attachRaw > 0.5) {
        const g = l * 7;
        TGRIP[g] = T4b.x; TGRIP[g + 1] = wy; TGRIP[g + 2] = T4b.z; TGRIP[g + 3] = 0; TGRIP[g + 4] = 1; TGRIP[g + 5] = 0; TGRIP[g + 6] = T4b.w;
        trunkGrip |= 1 << l;
      }
    }
    return any;
  }
  /**
   * Drinkers (render-only layout): the sim's water sites sit ~2 m back on the bank, so the rendered animal moves
   * to the waterline (at most 3 m) and faces the water with its lips at the surface. Cached per sim position.
   */
  const EDGE = new THREE.Vector3(), INTO = new THREE.Vector3();
  function drinkSpot(a: Anim) {
    if (!ctx.waterEdge) return;
    // (W6: from where the drawn body is. A drinker whose next act has begun in the simulation stays at the waterline
    // until its body leaves; the simulation's position is by then metres away.)
    const px = a.track.x, pz = a.track.z;
    // (Stage W14: written so the first call fills the cache. The cache starts at NaN, and `NaN > 0.3` is false: the
    // waterline was never looked up, and no drinker was ever moved to it. And a lookup that found no water is not kept:
    // a body already at its site when the forest window around it is still being built found none there, and kept that
    // for as long as it drank.)
    if (!a.cr.drinkOk || !(_hyp2(px - a.cr.drinkSimX, pz - a.cr.drinkSimZ) <= 0.3)) {
      a.cr.drinkSimX = px; a.cr.drinkSimZ = pz;
      a.cr.drinkOk = ctx.waterEdge(px, pz, EDGE, INTO) && _hyp2(EDGE.x - px, EDGE.z - pz) < 3.2;
      // Stage W14: where the drawn path stands in the water (a pool's site is at its middle), the drinker goes to the
      // rim and faces in, along the way into the water; from the bank it faces the waterline from where it is, as before.
      a.cr.drinkWet = a.cr.drinkOk && ctx.groundHeight(px, pz) < EDGE.y - 0.02;
      if (a.cr.drinkOk) { a.cr.drinkX = EDGE.x; a.cr.drinkZ = EDGE.z; a.cr.drinkIx = INTO.x; a.cr.drinkIz = INTO.z; }
    }
    if (!a.cr.drinkOk) return;
    let dx = a.cr.drinkX - a.track.x, dz = a.cr.drinkZ - a.track.z, d = _hyp2(dx, dz);
    if (a.cr.drinkWet) { dx = a.cr.drinkIx; dz = a.cr.drinkIz; d = _hyp2(dx, dz); }
    if (d < 1e-3) return;
    const back = 0.36 * a.morph.size; // body origin behind the waterline; the drinking lean puts the lips over it
    a.tx = a.cr.drinkX - dx / d * back; a.tz = a.cr.drinkZ - dz / d * back;
    a.headingTarget = Math.atan2(dx, dz);
    // (Stage W12: each drinker's rings at its own moments and rate. The offset used to be the animal's id, a whole
    // number, so every drinker's ring came in the same frame.)
    const rr = 1.1 + 0.4 * _hash01(a.id, 88), ro = _hash01(a.id, 89), clk = SC[SC_ANIM_CLOCK];
    if (a.visible && ctx.ripple && Math.floor(clk * rr + ro) !== Math.floor((clk - SC[SC_CUR_DT]) * rr + ro)) ctx.ripple(a.cr.drinkX + dx / d * 0.1, a.cr.drinkZ + dz / d * 0.1, 0.5);
  }
  /**
   * A drummer within reach of a trunk or buttress faces it and slaps it (vocal 'drum'). Runs before motion. A patrol's
   * release drummer (reach > 0) also takes a trunk up to `reach` further away: it is walked there (render-only
   * layout from its sim position, as drinkers are to the waterline), so the display ends drumming on the buttress.
   */
  function drumTree(a: Anim, reach = 0): number {
    const x = reach > 0 ? a.track.x : a.x, z = reach > 0 ? a.track.z : a.z, s = a.morph.size;
    const t = nearestTree(x, z, 2.5 + reach);
    if (!t) return -1;
    trunkPoint(t, ctx.groundHeight(x, z) + 0.5 * s, T4b);
    const dx = T4b.x - x, dz = T4b.z - z, d = _hyp2(dx, dz), gap = d - T4b.w;
    if (gap > 0.75 * s + reach) return -1;
    a.headingTarget = Math.atan2(dx, dz);
    if (reach > 0 && gap > 0.6 * s && d > 1e-3) { const move = gap - 0.55 * s; a.tx += dx / d * move; a.tz += dz / d * move; }
    return t.id;
  }

  // Wave C2 pre-FK contact pass, same-frame two-girdle solve, post-FK reach check, grooming SDF contact and infant fur IK.
  const QI = new Float32Array(4), Q_TMP = new Float32Array(4), TVW = new Float32Array(3);
  const SUB_PF = new Float64Array(4), SUB_LF = new Float64Array(4), SUB_T = new Float64Array(12);
  const SUB_NEWY = new Float64Array(4), SUB_NEWL = new Uint8Array(4), SUB_SPK = new Float64Array(3), END_W4 = new Float64Array(12);
  function plantContactsPre(a: Anim, grooming: boolean, hasGait: boolean) {
    const dt = SC[SC_POSE_DT_REAL];
    const v = a.out.v, s = a.morph.size, q = a.bodyQ, cc = a.cc, ground = v[K_PI_GROUND];
    const sb = a.ap.subBuf, prevStance = sb[11] | 0;
    QI[0] = -q[0]; QI[1] = -q[1]; QI[2] = -q[2]; QI[3] = q[3];
    const staticGround = !ctx.contactSurface;
    let plantedLimbs = 0, stance = 0, legLandAlpha = -1, legLandDrop = 0;
    const lp = a.ap.prevLp, dPh = a.ap.lastDPhase;
    const duty = a.gait === 'gallop' ? 0.38 : a.gait === 'sneak' ? 0.66 : 0.62;
    SUB_PF[0] = SUB_PF[1] = SUB_PF[2] = SUB_PF[3] = -1;
    SUB_LF[0] = SUB_LF[1] = SUB_LF[2] = SUB_LF[3] = -1;
    for (let l = 0; l < 4; l++) {
      const bit = 1 << l, invBit = ~bit;
      const u = upper[l] * 3;
      ROT_IN[0] = a.fk.p[u]; ROT_IN[1] = a.fk.p[u + 1]; ROT_IN[2] = a.fk.p[u + 2];
      _rotQ(q, TVW, 0);
      cc.joint[l * 3] = TVW[0] + a.bx;
      cc.joint[l * 3 + 1] = TVW[1] + a.baseBy - CONTACT_H[l] * s;
      cc.joint[l * 3 + 2] = TVW[2] + a.bz;
      cc.len[l] = a.ca.reach[l];
      END_W4[l * 3] = END_W4[l * 3 + 1] = END_W4[l * 3 + 2] = 0;
      if ((grooming && l < 2) || (a.transfer.mask & bit) || (l === 1 && (a.cues.pointing > 0 || a.cues.rain.active))) {
        resetLock(a.locks[l]); liftOff(cc, l); a.ap.stanceEnded &= invBit; a.ap.replanMask &= invBit; continue;
      }
      const o = K_PI_IK + l * 5;
      if (v[o + 3] < 0.5) {
        resetLock(a.locks[l]); liftOff(cc, l); a.ap.stanceEnded &= invBit; a.ap.replanMask &= invBit; continue;
      }
      const ty = v[o + 1], ey = a.w.endOff[l * 3 + 1], ez = a.w.endOff[l * 3 + 2];
      const tyBase = ty - ey;
      const limbGait = hasGait && (a.gait !== 'biped' || l >= 2);
      const nearGround = tyBase < CONTACT_BASE[l] + 0.16;
      if (!nearGround && !limbGait) {
        resetLock(a.locks[l]); liftOff(cc, l); a.ap.stanceEnded &= invBit; a.ap.replanMask &= invBit; continue;
      }
      // World-space stanceEnd wrist/ankle offset about the contact pivot (knuckle roll / heel-off).
      ROT_IN[0] = 0; ROT_IN[1] = ey * s; ROT_IN[2] = ez * s;
      _rotQ(q, END_WORLD, 0);
      END_W4[l * 3] = END_WORLD[0]; END_W4[l * 3 + 1] = END_WORLD[1]; END_W4[l * 3 + 2] = END_WORLD[2];
      // Shift girdle joint by full 3D rolled wrist/ankle offset so twoGirdle constrains the actual 3D target OUT.
      cc.joint[l * 3] -= END_WORLD[0];
      cc.joint[l * 3 + 1] -= END_WORLD[1];
      cc.joint[l * 3 + 2] -= END_WORLD[2];
      let groundK = 1;
      if (!limbGait) {
        let gt = (tyBase - (CONTACT_BASE[l] + 0.03)) / 0.13;
        if (gt < 0) gt = 0; else if (gt > 1) gt = 1;
        groundK = 1 - gt * gt * (3 - 2 * gt);
      }
      const hShift = (CONTACT_H[l] - CONTACT_BASE[l]) * s * groundK;
      const contactH = CONTACT_H[l] * s;
      // Rotate the ground-contact pivot (body y ≈ 0 at touchdown) by bodyQ so planeRoll/planePitch do not introduce
      // a height-dependent horizontal shift at touchdown (GK-17).
      ROT_IN[0] = v[o] * s; ROT_IN[1] = ty * s + hShift - contactH - ey * s; ROT_IN[2] = (v[o + 2] - ez) * s;
      _rotQ(q, TVW, 0);
      const cX = TVW[0] + a.bx, cY = TVW[1] + a.baseBy, cZ = TVW[2] + a.bz;
      W[0] = cX + END_WORLD[0]; W[1] = cY + contactH + END_WORLD[1]; W[2] = cZ + END_WORLD[2];
      const poseContact = a.planted && v[K_PI_CONTACT + l] > 0.5 && tyBase < CONTACT_BASE[l] + 0.03;
      if (!poseContact) a.ap.stanceEnded &= invBit;
      let wantContact = poseContact && !(a.ap.stanceEnded & bit);
      const lock = a.locks[l], csO = l * K_CS_STRIDE;
      const offL = a.gait === 'gallop' ? (l === 0 ? 0 : l === 1 ? 0.22 : l === 2 ? 0.5 : 0.72)
        : (l === 0 ? lp : l === 1 ? (lp + 0.5) % 1 : l === 2 ? 0 : 0.5);
      let lockDt = dt;
      if (wantContact) {
        if (lock.state === 2 && lock.t + dt / 0.22 >= 1) liftOff(cc, l);
        if (cc.s[csO + CS.locked] === 0) {
          // Subframe touchdown crossing (GK-17): decay swing residual over the pre-crossing fraction of dt and back-project to crossing instant.
          let plantX = cX, plantZ = cZ, landAlpha = -1;
          if (limbGait && lock.state === 0 && dPh > 1e-6 && dt > 0) {
            const pInto = ((a.phase - offL) % 1 + 1) % 1;
            if (pInto > 0 && pInto <= dPh + 1e-5) {
              const alpha = pInto < dPh ? pInto / dPh : 1;
              landAlpha = alpha;
              const fCross = 1 - alpha;
              SUB_PF[l] = fCross;
              const dtSwing = dt * fCross;
              if (dtSwing > 0) {
                const kSw = Math.exp(-dtSwing / lock.tau);
                lock.ox *= kSw; lock.oy *= kSw; lock.oz *= kSw;
              }
              if (sb[15] > 0 && alpha > 0 && alpha < 1) {
                // Re-project touchdown pivot with crossing-instant planePitch/planeRoll so pitched terrain (log/ford)
                // lands at the same world XZ at 30 Hz and 144 Hz (GK-17).
                const pP0 = sb[2] + (a.planePitch - sb[2]) * fCross + a.ap.accelState[0];
                const pR0 = sb[4] + (a.planeRoll - sb[4]) * fCross - a.bank;
                const cp1 = Math.cos(pP0 * 0.5), sp1 = Math.sin(pP0 * 0.5);
                const cp2 = Math.cos(a.heading * 0.5), sp2 = Math.sin(a.heading * 0.5);
                const cp3 = Math.cos(pR0 * 0.5), sp3 = Math.sin(pR0 * 0.5);
                Q_TMP[0] = sp1 * cp2 * cp3 + cp1 * sp2 * sp3;
                Q_TMP[1] = cp1 * sp2 * cp3 - sp1 * cp2 * sp3;
                Q_TMP[2] = cp1 * cp2 * sp3 - sp1 * sp2 * cp3;
                Q_TMP[3] = cp1 * cp2 * cp3 + sp1 * sp2 * sp3;
                ROT_IN[0] = v[o] * s; ROT_IN[1] = ty * s + hShift - contactH - ey * s; ROT_IN[2] = (v[o + 2] - ez) * s;
                _rotQ(Q_TMP, TVW, 0);
                plantX = TVW[0] + a.bx - a.ap.stepDx * alpha * (1 - Math.cos(pP0));
                plantZ = TVW[2] + a.bz - a.ap.stepDz * alpha * (1 - Math.cos(pP0));
              }
              if (l >= 2 && a.gs.stride > 0) {
                const corr = 0.05 * a.gs.stride * s * pInto;
                plantX -= Math.sin(a.heading) * corr;
                plantZ -= Math.cos(a.heading) * corr;
              }
            }
          }
          cc.tgt[l * 3] = lock.state === 0 ? plantX + lock.ox : plantX;
          cc.tgt[l * 3 + 1] = cY;
          cc.tgt[l * 3 + 2] = lock.state === 0 ? plantZ + lock.oz : plantZ;
          const code = plantLimb(cc, l, groundFullQ, SURF);
          if (code === PLANT.reject) {
            wantContact = false;
            SUB_PF[l] = -1;
          } else {
            a.ca.gCacheEp = -1;
            a.ap.replanMask &= invBit;
            if (lock.state === 0) {
              lock.oy = 0; W[0] = plantX + END_WORLD[0]; W[2] = plantZ + END_WORLD[2];
              // Capture the deeper touchdown-instant girdle drop for a leg planting mid-frame so 30 Hz does not skip the dip (GK-17).
              if (l >= 2 && landAlpha > 0 && landAlpha < 1) {
                const jx0 = cc.joint[l * 3] - a.ap.stepDx * landAlpha;
                const jz0 = cc.joint[l * 3 + 2] - a.ap.stepDz * landAlpha;
                const ddx = cc.s[csO + CS.x] - jx0, ddz = cc.s[csO + CS.z] - jz0;
                const rl = 0.97 * cc.len[l], hh = ddx * ddx + ddz * ddz;
                const dmax0 = (cc.s[csO + CS.y] - cc.joint[l * 3 + 1]) + Math.sqrt(rl * rl > hh ? rl * rl - hh : 0);
                const dClamp = dmax0 >= 0 ? 0 : dmax0 > -0.18 * s ? dmax0 : -0.18 * s;
                if (dClamp < legLandDrop) { legLandDrop = dClamp; legLandAlpha = landAlpha; }
              }
            }
            W[1] = cc.s[csO + CS.y] + CONTACT_H[l] * s + END_WORLD[1];
          }
        } else {
          W[1] = cc.s[csO + CS.y] + CONTACT_H[l] * s + END_WORLD[1];
        }
      } else {
        if (cc.s[csO + CS.locked] !== 0) {
          a.ap.replanY0[l] = cc.s[csO + CS.y];
          a.ca.gCacheEp = -1;
          liftOff(cc, l);
          // Subframe lift-off crossing (GK-17): decay swing offset and track exact lift fraction for plane & girdle springs.
          if (limbGait && dPh > 1e-6 && dt > 0) {
            const pOut = ((a.phase - offL - duty) % 1 + 1) % 1;
            if (pOut > 0 && pOut <= dPh + 1e-5) {
              const alphaOut = pOut < dPh ? pOut / dPh : 1;
              lockDt = dt * alphaOut;
              SUB_LF[l] = 1 - alphaOut;
            }
          }
        }
        const swS = a.w.swingS[l], dLim = 0.2 * s, negDLim = -dLim;
        if (limbGait && swS >= 0) {
          cc.tgt[l * 3] = cX; cc.tgt[l * 3 + 1] = cY; cc.tgt[l * 3 + 2] = cZ;
          const code = predictTouchdown(cc, l, groundPlaneQ, SURF);
          if (code === PLANT.replan) { a.ap.replanMask |= bit; a.ap.replanY1[l] = SURF.y; }
          if (a.ap.replanMask & bit) {
            G_ARGS[0] = swS; G_ARGS[1] = a.ap.replanY0[l]; G_ARGS[2] = a.ap.replanY1[l]; G_ARGS[3] = 0.08 * s;
            replanSwingAt(G_ARGS);
            W[1] = G_ARGS[4] + CONTACT_H[l] * s + END_WORLD[1];
          } else if (code === PLANT.locked) {
            const raw = SURF.y - cY;
            W[1] += (raw < negDLim ? negDLim : raw > dLim ? dLim : raw) * groundK * ground;
          }
        } else if (staticGround && Math.abs(cX - a.ca.limbSurfX[l]) < 1e-4 && Math.abs(cZ - a.ca.limbSurfZ[l]) < 1e-4) {
          const raw = a.ca.limbSurfY[l] - cY;
          W[1] += (raw < negDLim ? negDLim : raw > dLim ? dLim : raw) * groundK * ground;
        } else if ((SURF_PT[0] = cX, SURF_PT[2] = cZ, groundPlaneQ.contactSurfaceAt!(SURF_PT, 0, SURF)) && SURF.y - SURF.y === 0) {
          if (staticGround) { a.ca.limbSurfX[l] = cX; a.ca.limbSurfZ[l] = cZ; a.ca.limbSurfY[l] = SURF.y; }
          const raw = SURF.y - cY;
          W[1] += (raw < negDLim ? negDLim : raw > dLim ? dLim : raw) * groundK * ground;
        }
      }
      const before = lock.replants;
      G_ARGS[0] = W[0]; G_ARGS[1] = W[1]; G_ARGS[2] = W[2]; G_ARGS[3] = lockDt;
      G_ARGS[4] = (a.moving ? 0.14 : 0.055) * s; G_ARGS[5] = 0.05 * s;
      stepLockAt(lock, wantContact, G_ARGS, OUT, END_WORLD, 0);
      a.ap.dbg.replants += lock.replants - before;
      if (lock.state === 2) { a.ca.gCacheEp = -1; liftOff(cc, l); }
      if (lock.state === 1 && cc.s[csO + CS.locked] !== 0) {
        cc.s[csO + CS.x] = lock.lx; cc.s[csO + CS.z] = lock.lz;
        stance |= 1 << l;
        // Cached touchdown normal end-lock alignment (limited to NORMAL_MAX = 0.35 rad, near ground and not gripping).
        if (v[o + 4] > 0.5) {
          ROT_IN[0] = cc.s[csO + CS.nx]; ROT_IN[1] = cc.s[csO + CS.ny]; ROT_IN[2] = cc.s[csO + CS.nz];
          _rotQ(QI, TVW, 0);
          const ny = TVW[1] > 0.1 ? TVW[1] : 0.1;
          const np = Math.atan2(TVW[2], ny), nr = -Math.atan2(TVW[0], ny);
          const nLen = Math.sqrt(np * np + nr * nr);
          const sc = nLen > K_NORMAL_MAX ? K_NORMAL_MAX / nLen : 1;
          const fb = FEET[l] * 3;
          v[fb] += np * sc; v[fb + 2] += nr * sc;
        }
      }
      WORLD_TGT[l * 3] = OUT[0]; WORLD_TGT[l * 3 + 1] = OUT[1]; WORLD_TGT[l * 3 + 2] = OUT[2];
      plantedLimbs |= 1 << l;
    }
    a.ap.stanceMask = stance;
    // Subframe support-plane re-integration (GK-17): on frames where contacts change (or discontinuous surfaces at low Hz),
    // integrate supportPlane across sorted crossing breakpoints so 30 Hz and 144 Hz share the exact same stance-active
    // heights and body pitch/roll before twoGirdle and solveFK.
    if (sb[15] > 0 && dt > 0 && !cc.cut && (stance !== prevStance || (ctx.contactSurface && dt > 0.01))) {
      const ss = a.girdle.s, io = cc.io;
      for (let l = 0; l < 4; l++) { SUB_NEWY[l] = cc.s[l * K_CS_STRIDE + CS.y]; SUB_NEWL[l] = cc.s[l * K_CS_STRIDE + CS.locked] ? 1 : 0; }
      for (let k = 0; k < 7; k++) ss[8 + k] = sb[k];
      const nUni = Math.min(6, Math.max(1, Math.ceil(dt / (1 / 144))));
      let nt = 0;
      for (let k = 1; k <= nUni; k++) SUB_T[nt++] = k / nUni;
      for (let l = 0; l < 4; l++) {
        if (SUB_PF[l] > 1e-4 && SUB_PF[l] < 1 - 1e-4) SUB_T[nt++] = SUB_PF[l];
        if (SUB_LF[l] > 1e-4 && SUB_LF[l] < 1 - 1e-4) SUB_T[nt++] = SUB_LF[l];
      }
      for (let i = 1; i < nt; i++) {
        const cur = SUB_T[i];
        let j = i - 1;
        while (j >= 0 && SUB_T[j] > cur) { SUB_T[j + 1] = SUB_T[j]; j--; }
        SUB_T[j + 1] = cur;
      }
      const x1 = a.bx, z1 = a.bz, x0 = x1 - a.ap.stepDx, z0 = z1 - a.ap.stepDz, floor1 = sb[14];
      const landOff = a.baseBy - a.planeG;
      let tPrev = 0;
      for (let i = 0; i < nt; i++) {
        const tCur = SUB_T[i], subDt = (tCur - tPrev) * dt;
        if (subDt < 1e-6) continue;
        const sx = x0 + a.ap.stepDx * tCur, sz = z0 + a.ap.stepDz * tCur;
        let subSt = 0;
        for (let l = 0; l < 4; l++) {
          const bit = 1 << l, csO = l * K_CS_STRIDE;
          const wasOn = (prevStance & bit) !== 0 && !(SUB_LF[l] >= 0 && tCur > SUB_LF[l] + 1e-6);
          const nowOn = (stance & bit) !== 0 && (SUB_PF[l] < 0 || tCur > SUB_PF[l] + 1e-6);
          if (wasOn && !nowOn) {
            subSt |= bit; cc.s[csO + CS.locked] = 1; cc.s[csO + CS.y] = sb[7 + l];
          } else if (nowOn) {
            subSt |= bit; cc.s[csO + CS.locked] = 1; cc.s[csO + CS.y] = (prevStance & bit) && SUB_PF[l] < 0 ? sb[7 + l] : SUB_NEWY[l];
          } else {
            cc.s[csO + CS.locked] = 0;
          }
        }
        io[FRAME.dt] = subDt; io[FRAME.bx] = sx; io[FRAME.bz] = sz;
        if (tCur < 1 - 1e-6) {
          SURF_PT[0] = sx; SURF_PT[2] = sz;
          io[FRAME.floor] = groundPlaneQ.contactSurfaceAt!(SURF_PT, 0, SURF) && SURF.y - SURF.y === 0 ? SURF.y : floor1;
        } else io[FRAME.floor] = floor1;
        supportPlane(a.girdle, cc, groundPlaneQ, SURF, subSt, PLANE_RES);
        // Capture exact touchdown-instant leg drop using the support-plane height and orientation AT the crossing instant.
        for (let l = 2; l < 4; l++) {
          if (SUB_PF[l] > 1e-4 && SUB_PF[l] < 1 - 1e-4 && Math.abs(tCur - SUB_PF[l]) < 1e-5) {
            const pGAt = PLANE_RES[PLANE_OUT.g] + landOff;
            const pPAt = PLANE_RES[PLANE_OUT.pitch] + a.ap.accelState[0];
            const pRAt = PLANE_RES[PLANE_OUT.roll] - a.bank;
            const cp1 = Math.cos(pPAt * 0.5), sp1 = Math.sin(pPAt * 0.5);
            const cp2 = Math.cos(a.heading * 0.5), sp2 = Math.sin(a.heading * 0.5);
            const cp3 = Math.cos(pRAt * 0.5), sp3 = Math.sin(pRAt * 0.5);
            Q_TMP[0] = sp1 * cp2 * cp3 + cp1 * sp2 * sp3;
            Q_TMP[1] = cp1 * sp2 * cp3 - sp1 * cp2 * sp3;
            Q_TMP[2] = cp1 * cp2 * sp3 - sp1 * sp2 * cp3;
            Q_TMP[3] = cp1 * cp2 * cp3 + sp1 * sp2 * sp3;
            const u = upper[l] * 3, e3 = l * 3, csO = l * K_CS_STRIDE;
            ROT_IN[0] = a.fk.p[u]; ROT_IN[1] = a.fk.p[u + 1]; ROT_IN[2] = a.fk.p[u + 2];
            _rotQ(Q_TMP, TVW, 0);
            const jx0 = TVW[0] + sx - END_W4[e3];
            const jy0 = TVW[1] + pGAt - CONTACT_H[l] * s - END_W4[e3 + 1];
            const jz0 = TVW[2] + sz - END_W4[e3 + 2];
            const ddx = cc.s[csO + CS.x] - jx0, ddz = cc.s[csO + CS.z] - jz0;
            const rl = 0.97 * cc.len[l], hh = ddx * ddx + ddz * ddz;
            const dmax0 = (SUB_NEWY[l] - jy0) + Math.sqrt(rl * rl > hh ? rl * rl - hh : 0);
            const dClamp = dmax0 >= 0 ? 0 : dmax0 > -0.18 * s ? dmax0 : -0.18 * s;
            if (dClamp < legLandDrop) { legLandDrop = dClamp; legLandAlpha = 1 - tCur; }
          }
        }
        tPrev = tCur;
      }
      for (let l = 0; l < 4; l++) { const csO = l * K_CS_STRIDE; cc.s[csO + CS.y] = SUB_NEWY[l]; cc.s[csO + CS.locked] = SUB_NEWL[l]; }
      a.planeG = PLANE_RES[PLANE_OUT.g]; a.planePitch = PLANE_RES[PLANE_OUT.pitch]; a.planeRoll = PLANE_RES[PLANE_OUT.roll];
      a.baseBy = a.planeG + landOff;
      BF_IN[0] = a.bx; BF_IN[1] = a.bz; BF_IN[2] = a.baseBy; BF_IN[3] = io[FRAME.align];
      bodyFrameAt(a);
      QI[0] = -q[0]; QI[1] = -q[1]; QI[2] = -q[2]; QI[3] = q[3];
      for (let l = 0; l < 4; l++) {
        const u = upper[l] * 3, e3 = l * 3;
        ROT_IN[0] = a.fk.p[u]; ROT_IN[1] = a.fk.p[u + 1]; ROT_IN[2] = a.fk.p[u + 2];
        _rotQ(q, TVW, 0);
        cc.joint[e3] = TVW[0] + a.bx - END_W4[e3];
        cc.joint[e3 + 1] = TVW[1] + a.baseBy - CONTACT_H[l] * s - END_W4[e3 + 1];
        cc.joint[e3 + 2] = TVW[2] + a.bz - END_W4[e3 + 2];
      }
    }
    // Pre-girdle moving horizontal reach check (GK-17): twoGirdle can lower the torso for vertical reach, but cannot
    // fix horizontal over-extension. If a stance limb crosses 0.97 * L horizontally mid-frame while moving, end its
    // stance before twoGirdle at the interpolated crossing fraction so low frame rates do not over-clamp trunk pitch/drop.
    if (a.moving && stance) {
      for (let l = 0; l < 4; l++) {
        const bit = 1 << l;
        if (!(stance & bit)) continue;
        const e3 = l * 3, csO = l * K_CS_STRIDE;
        const dx1 = cc.s[csO + CS.x] - cc.joint[e3], dz1 = cc.s[csO + CS.z] - cc.joint[e3 + 2];
        const hLim = 0.97 * cc.len[l], h1Sq = dx1 * dx1 + dz1 * dz1;
        if (h1Sq >= hLim * hLim) {
          const dx0 = dx1 + a.ap.stepDx, dz0 = dz1 + a.ap.stepDz;
          const h0 = Math.sqrt(dx0 * dx0 + dz0 * dz0), h1 = Math.sqrt(h1Sq);
          let fReach = -1;
          if (h1 > h0 + 1e-6 && h0 < hLim) fReach = (hLim - h0) / (h1 - h0);
          liftOff(cc, l);
          a.locks[l].state = 0;
          a.ap.stanceEnded |= bit;
          stance &= ~bit;
          if (fReach > 1e-4 && fReach < 1 - 1e-4) SUB_LF[l] = fReach;
        }
      }
      a.ap.stanceMask = stance;
    }
    // Subframe two-girdle integration (GK-17): split both leg drop and arm/trunk pitch springs at exact crossing
    // fractions so 30 Hz and 144 Hz integrate pre-crossing and post-crossing goals over identical durations.
    const ss = a.girdle.s;
    const preDropX = ss[G.drop], preDropV = ss[G.drop + 1], prePitchX = ss[G.pitch], prePitchV = ss[G.pitch + 1], gInit = ss[G.girdleInit];
    sb[16] = preDropX; sb[17] = preDropV; sb[18] = prePitchX; sb[19] = prePitchV; sb[20] = sb[12]; sb[21] = sb[13];
    let fLeg = -1, fArm = -1;
    for (let l = 0; l < 4; l++) {
      const cf = SUB_PF[l] > 0 && SUB_PF[l] < 1 ? SUB_PF[l] : (SUB_LF[l] > 0 && SUB_LF[l] < 1 ? SUB_LF[l] : -1);
      if (cf > 0) {
        if (l < 2) { if (fArm < 0 || cf < fArm) fArm = cf; }
        else { if (fLeg < 0 || cf < fLeg) fLeg = cf; }
      }
    }
    const fPitch = fArm > 0 ? fArm : fLeg;
    cc.io[FRAME.dt] = dt;
    twoGirdle(a.girdle, cc, stance, GIRDLE_RES);
    const dropGoal = GIRDLE_RES[GIRDLE_OUT.dropGoal], pitchGoal = GIRDLE_RES[GIRDLE_OUT.pitchGoal];
    if (!cc.cut && gInit > 0 && dt > 0) {
      SUB_SPK[1] = HL_GIRDLE;
      const pg = sb[12], pp = sb[13];
      if (fLeg > 0) {
        ss[G.drop] = preDropX; ss[G.drop + 1] = preDropV;
        if (legLandAlpha > 0 && legLandDrop < preDropX) {
          ss[G.drop] = legLandDrop; ss[G.drop + 1] = 0;
        } else {
          SUB_SPK[0] = pg; SUB_SPK[2] = dt * fLeg;
          springAt(ss, G.drop, SUB_SPK);
          if (ss[G.drop] > pg) { ss[G.drop] = pg; ss[G.drop + 1] = 0; }
        }
        const dtPost = dt * (1 - fLeg);
        const startDrop = legLandAlpha > 0 && legLandDrop < dropGoal ? legLandDrop : pg;
        if (dtPost > 0.01 && Math.abs(dropGoal - startDrop) > 1e-4) {
          SUB_SPK[0] = 0.5 * (startDrop + dropGoal); SUB_SPK[2] = 0.5 * dtPost;
          springAt(ss, G.drop, SUB_SPK);
          SUB_SPK[0] = dropGoal; SUB_SPK[2] = 0.5 * dtPost;
          springAt(ss, G.drop, SUB_SPK);
        } else {
          SUB_SPK[0] = dropGoal; SUB_SPK[2] = dtPost;
          springAt(ss, G.drop, SUB_SPK);
        }
        if (ss[G.drop] > dropGoal) { ss[G.drop] = dropGoal; ss[G.drop + 1] = 0; }
        GIRDLE_RES[GIRDLE_OUT.drop] = ss[G.drop];
      } else if (dt > 0.01 && Math.abs(dropGoal - pg) > 1e-4) {
        // Midpoint-split ramp integration prevents O(dt) spring lead when dropGoal moves rapidly across a 30 Hz step.
        ss[G.drop] = preDropX; ss[G.drop + 1] = preDropV;
        const mid = 0.5 * (pg + dropGoal);
        SUB_SPK[0] = mid; SUB_SPK[2] = 0.5 * dt;
        springAt(ss, G.drop, SUB_SPK);
        if (ss[G.drop] > mid) { ss[G.drop] = mid; ss[G.drop + 1] = 0; }
        SUB_SPK[0] = dropGoal; SUB_SPK[2] = 0.5 * dt;
        springAt(ss, G.drop, SUB_SPK);
        if (ss[G.drop] > dropGoal) { ss[G.drop] = dropGoal; ss[G.drop + 1] = 0; }
        GIRDLE_RES[GIRDLE_OUT.drop] = ss[G.drop];
      }
      if (fPitch > 0) {
        ss[G.pitch] = prePitchX; ss[G.pitch + 1] = prePitchV;
        SUB_SPK[0] = pp; SUB_SPK[2] = dt * fPitch;
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > pp) { ss[G.pitch] = pp; ss[G.pitch + 1] = 0; }
        SUB_SPK[0] = pitchGoal; SUB_SPK[2] = dt * (1 - fPitch);
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > pitchGoal) { ss[G.pitch] = pitchGoal; ss[G.pitch + 1] = 0; }
        GIRDLE_RES[GIRDLE_OUT.pitch] = ss[G.pitch];
      } else if (dt > 0.01 && Math.abs(pitchGoal - pp) > 1e-4) {
        ss[G.pitch] = prePitchX; ss[G.pitch + 1] = prePitchV;
        const mid = 0.5 * (pp + pitchGoal);
        SUB_SPK[0] = mid; SUB_SPK[2] = 0.5 * dt;
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > mid) { ss[G.pitch] = mid; ss[G.pitch + 1] = 0; }
        SUB_SPK[0] = pitchGoal; SUB_SPK[2] = 0.5 * dt;
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > pitchGoal) { ss[G.pitch] = pitchGoal; ss[G.pitch + 1] = 0; }
        GIRDLE_RES[GIRDLE_OUT.pitch] = ss[G.pitch];
      }
    }
    sb[12] = dropGoal; sb[13] = pitchGoal;
    a.drop = GIRDLE_RES[GIRDLE_OUT.drop];
    applyGirdleSolve(v, GIRDLE_RES);
    // Same-frame root shift before the single solveFK (GK-18).
    a.by = a.baseBy + a.drop;
    for (let l = 0; l < 4; l++) {
      if (!(plantedLimbs & (1 << l))) continue;
      const o = K_PI_IK + l * 5;
      ROT_IN[0] = WORLD_TGT[l * 3] - a.bx; ROT_IN[1] = WORLD_TGT[l * 3 + 1] - a.by; ROT_IN[2] = WORLD_TGT[l * 3 + 2] - a.bz;
      _rotQ(QI, TVW, 0);
      v[o] = TVW[0] / s; v[o + 1] = TVW[1] / s; v[o + 2] = TVW[2] / s;
    }
  }
  function postFkReachCheck(a: Anim) {
    const cc = a.cc, q = a.bodyQ, stance = a.ap.stanceMask;
    if (!stance) return;
    const maxRes2 = 0.001 * 0.001;
    let endedMask = 0, fEndArm = -1, fEndLeg = -1;
    const sb = a.ap.subBuf, dBy = a.by - sb[22];
    for (let l = 0; l < 4; l++) {
      if (!(stance & (1 << l))) continue;
      const u = upper[l] * 3;
      ROT_IN[0] = a.fk.p[u]; ROT_IN[1] = a.fk.p[u + 1]; ROT_IN[2] = a.fk.p[u + 2];
      _rotQ(q, TVW, 0);
      const jx = TVW[0] + a.bx, jy = TVW[1] + a.by, jz = TVW[2] + a.bz;
      const o3 = l * 3;
      const tx = WORLD_TGT[o3], ty = WORLD_TGT[o3 + 1], tz = WORLD_TGT[o3 + 2];
      // Horizontal check against rolled target via reachCheck + exact 3D distance & solved 3D IK residual check.
      const cjx = cc.joint[o3], cjy = cc.joint[o3 + 1], cjz = cc.joint[o3 + 2];
      cc.joint[o3] = jx - (tx - cc.s[l * K_CS_STRIDE + CS.x]);
      cc.joint[o3 + 1] = jy;
      cc.joint[o3 + 2] = jz - (tz - cc.s[l * K_CS_STRIDE + CS.z]);
      let rc = reachCheck(cc, l, a.moving, a.locks[l]);
      cc.joint[o3] = cjx; cc.joint[o3 + 1] = cjy; cc.joint[o3 + 2] = cjz;
      let fReach = -1;
      if (rc === REACH.ok) {
        const dx3 = tx - jx, dy3 = ty - jy, dz3 = tz - jz;
        const maxReach = 0.995 * cc.len[l];
        const d1Sq = dx3 * dx3 + dy3 * dy3 + dz3 * dz3;
        let fail = d1Sq >= maxReach * maxReach;
        if (fail && a.moving) {
          const dx0 = dx3 + a.ap.stepDx, dy0 = dy3 + dBy, dz0 = dz3 + a.ap.stepDz;
          const d0 = Math.sqrt(dx0 * dx0 + dy0 * dy0 + dz0 * dz0), d1 = Math.sqrt(d1Sq);
          if (d1 > d0 + 1e-6 && d0 < maxReach) fReach = (maxReach - d0) / (d1 - d0);
        }
        if (!fail) {
          boneWorldAt(a.fk, q, at(a), FEET[l], TP, TQ4);
          const rx = TP[0] - tx, ry = TP[1] - ty, rz = TP[2] - tz;
          if (rx * rx + ry * ry + rz * rz > maxRes2) fail = true;
        }
        if (fail) {
          if (a.moving) { liftOff(cc, l); rc = REACH.ended; }
          else { a.locks[l].force = true; rc = REACH.force; }
        }
      }
      if (rc === REACH.ended) {
        a.locks[l].state = 0;
        a.ap.stanceEnded |= 1 << l;
        a.ap.stanceMask &= ~(1 << l);
        endedMask |= 1 << l;
        if (fReach > 1e-4 && fReach < 1 - 1e-4) {
          if (l < 2) { if (fEndArm < 0 || fReach < fEndArm) fEndArm = fReach; }
          else { if (fEndLeg < 0 || fReach < fEndLeg) fEndLeg = fReach; }
        }
      }
    }
    // Re-sync twoGirdle springs when a moving limb ends mid-frame at 3D reach limit so low frame rates do not carry
    // an over-clamped pre-release pitch/drop into the following frames (GK-17).
    const dt = SC[SC_POSE_DT_REAL];
    if (endedMask && a.moving && dt > 0 && !cc.cut) {
      const ss = a.girdle.s;
      const oldDropGoal = sb[12], oldPitchGoal = sb[13];
      const pg = sb[20], pp = sb[21];
      ss[G.drop] = sb[16]; ss[G.drop + 1] = sb[17];
      ss[G.pitch] = sb[18]; ss[G.pitch + 1] = sb[19];
      cc.io[FRAME.dt] = dt;
      twoGirdle(a.girdle, cc, a.ap.stanceMask, GIRDLE_RES);
      const newDropGoal = GIRDLE_RES[GIRDLE_OUT.dropGoal], newPitchGoal = GIRDLE_RES[GIRDLE_OUT.pitchGoal];
      SUB_SPK[1] = HL_GIRDLE;
      if (endedMask & 12) {
        const fL = fEndLeg > 0 ? fEndLeg : 0.5;
        const dAt = pg + (oldDropGoal - pg) * fL;
        ss[G.drop] = sb[16]; ss[G.drop + 1] = sb[17];
        SUB_SPK[0] = dAt; SUB_SPK[2] = dt * fL;
        springAt(ss, G.drop, SUB_SPK);
        if (ss[G.drop] > dAt) { ss[G.drop] = dAt; ss[G.drop + 1] = 0; }
        SUB_SPK[0] = newDropGoal; SUB_SPK[2] = dt * (1 - fL);
        springAt(ss, G.drop, SUB_SPK);
        if (ss[G.drop] > newDropGoal) { ss[G.drop] = newDropGoal; ss[G.drop + 1] = 0; }
        sb[12] = newDropGoal;
      } else {
        ss[G.drop] = sb[16]; ss[G.drop + 1] = sb[17];
        SUB_SPK[0] = oldDropGoal; SUB_SPK[2] = dt;
        springAt(ss, G.drop, SUB_SPK);
        if (ss[G.drop] > oldDropGoal) { ss[G.drop] = oldDropGoal; ss[G.drop + 1] = 0; }
      }
      if (endedMask & 3) {
        const fA = fEndArm > 0 ? fEndArm : 0.5;
        const pAt = pp + (oldPitchGoal - pp) * fA;
        ss[G.pitch] = sb[18]; ss[G.pitch + 1] = sb[19];
        SUB_SPK[0] = pAt; SUB_SPK[2] = dt * fA;
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > pAt) { ss[G.pitch] = pAt; ss[G.pitch + 1] = 0; }
        SUB_SPK[0] = newPitchGoal; SUB_SPK[2] = dt * (1 - fA);
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > newPitchGoal) { ss[G.pitch] = newPitchGoal; ss[G.pitch + 1] = 0; }
        sb[13] = newPitchGoal;
      } else {
        ss[G.pitch] = sb[18]; ss[G.pitch + 1] = sb[19];
        SUB_SPK[0] = oldPitchGoal; SUB_SPK[2] = dt;
        springAt(ss, G.pitch, SUB_SPK);
        if (ss[G.pitch] > oldPitchGoal) { ss[G.pitch] = oldPitchGoal; ss[G.pitch + 1] = 0; }
      }
    }
  }
  function groomSurfaceContacts(a: Anim, partner: Anim, bend: BendHint | undefined) {
    if (a.w.groomSite < 0) return;
    const v = a.out.v, s = a.morph.size, pq = partner.bodyQ;
    const siteChanged = a.ap.groomPartner !== partner.id || a.ap.groomSiteN !== a.w.groomSite || !a.ap.groomValid;
    QI[0] = -pq[0]; QI[1] = -pq[1]; QI[2] = -pq[2]; QI[3] = pq[3];
    let changed = 0;
    for (let side = 0; side < 2; side++) {
      const o = K_PI_IK + side * 5;
      if (v[o + 3] < 0.5) continue;
      const c = side === 0 ? a.ap.groomC0 : a.ap.groomC1;
      boneWorldAt(a.fk, a.bodyQ, at(a), side ? B.fingR2 : B.fingL2, G_P1, G_Q1);
      boneWorldAt(a.fk, a.bodyQ, at(a), side ? B.handR : B.handL, G_P2, G_Q1);
      if (siteChanged) {
        ROT_IN[0] = G_P1[0] - partner.bx; ROT_IN[1] = G_P1[1] - partner.by; ROT_IN[2] = G_P1[2] - partner.bz;
        _rotQ(QI, TVW, 0);
        G_PT[0] = TVW[0]; G_PT[1] = TVW[1] - partner.lift; G_PT[2] = TVW[2];
        groomContactPrims(partner.fk, partner.morph, groomPrims, G_PT, 0, c);
      } else {
        groomPlace(partner.fk, partner.morph, c);
      }
      if (Math.abs(c[GC.residual]) > 0.02) continue;
      const hop = a.w.groomHop * s;
      ROT_IN[0] = c[GC.px] + c[GC.nx] * hop; ROT_IN[1] = c[GC.py] + c[GC.ny] * hop + partner.lift; ROT_IN[2] = c[GC.pz] + c[GC.nz] * hop;
      _rotQ(pq, TVW, 0);
      INV_IN[0] = partner.bx + TVW[0] + (G_P2[0] - G_P1[0]);
      INV_IN[1] = partner.by + TVW[1] + (G_P2[1] - G_P1[1]);
      INV_IN[2] = partner.bz + TVW[2] + (G_P2[2] - G_P1[2]);
      inverseBodyAt(a);
      const j = 3 * upper[side], p = a.fk.p, rdx = TVW[0] * s - p[j], rdy = TVW[1] * s - p[j + 1], rdz = TVW[2] * s - p[j + 2];
      const maxR = a.ca.reach[side] * 0.999;
      if (rdx * rdx + rdy * rdy + rdz * rdz > maxR * maxR) continue;
      v[o] = TVW[0]; v[o + 1] = TVW[1]; v[o + 2] = TVW[2];
      changed |= 1 << side;
    }
    if (siteChanged) { a.ap.groomPartner = partner.id; a.ap.groomSiteN = a.w.groomSite; a.ap.groomValid = true; }
    if (changed) solveLimbs(a.out, a.morph, a.fk, changed, bend);
  }
  const CLING_SAVE = new Float32Array(10);
  function clingFurHands(a: Anim, bend: BendHint | undefined) {
    const m = anims.get(a.carrierId);
    if (!m || m.lastSkinFrame < 0) return;
    const v = a.out.v, s = a.morph.size, k = a.carryBlend;
    boneWorldAt(m.fk, m.bodyQ, at(m), K_B_HIPS, G_M0, G_Q1);
    boneWorldAt(m.fk, m.bodyQ, at(m), K_B_CHEST, G_M1, G_Q1);
    for (let i = 0; i < 10; i++) CLING_SAVE[i] = v[K_PI_IK + i];
    let changed = 0;
    const sx0 = Math.cos(a.heading), sz0 = -Math.sin(a.heading);
    G_ARGS[3] = G_M0[0]; G_ARGS[4] = G_M0[1]; G_ARGS[5] = G_M0[2];
    G_ARGS[6] = G_M1[0]; G_ARGS[7] = G_M1[1]; G_ARGS[8] = G_M1[2];
    G_ARGS[9] = m.morph.size;
    for (let side = 0; side < 2; side++) {
      boneWorldAt(a.fk, a.bodyQ, at(a), FEET[side], G_P1, G_Q1);
      const sign = side ? -1 : 1;
      G_ARGS[0] = G_P1[0]; G_ARGS[1] = G_P1[1]; G_ARGS[2] = G_P1[2];
      G_ARGS[10] = sx0 * sign; G_ARGS[11] = sz0 * sign;
      furTargetAt(G_ARGS, FUR_OUT, 0);
      INV_IN[0] = FUR_OUT[0]; INV_IN[1] = FUR_OUT[1]; INV_IN[2] = FUR_OUT[2];
      inverseBodyAt(a);
      const j = 3 * upper[side], p = a.fk.p;
      if (_hyp3(TVW[0] * s - p[j], TVW[1] * s - p[j + 1], TVW[2] * s - p[j + 2]) > a.ca.reach[side] * 0.999) continue;
      const o = K_PI_IK + side * 5;
      v[o] = TVW[0]; v[o + 1] = TVW[1]; v[o + 2] = TVW[2]; v[o + 3] = k; v[o + 4] = 0;
      changed |= 1 << side;
    }
    if (changed) solveLimbs(a.out, a.morph, a.fk, changed, bend);
    for (let i = 0; i < 10; i++) v[K_PI_IK + i] = CLING_SAVE[i];
  }

  // --- Stage W8: the body's state and idle life (creatures/bodystate.ts, secondary.ts, creatures/idle.ts) -----------
  // Whether a Track E mechanism keeps body state the simulation can give (read once: the layer is rebuilt with the world).
  const trackE = (() => { const P = paramsOf(world); return P.energyLedger === 1 || P.rhythmSleep === 1 || P.endoStates === 1; })();
  // Which idle events a stationary clip permits (a drawing rule; stylization). Everything: standing, sitting, resting
  // and perching. Feeding keeps its arm and mouth: a shift of weight or a glance. Nursing: the face and a shift. Being
  // groomed and sitting out rain: a yawn. Clinging to a trunk: a glance. A caller, once its pant-hoot is over and it
  // listens (second reading of stage W13; `still` below keeps everything off while it calls): a shift of weight, a
  // glance, a scratch. Nothing: asleep, dead, carried, drinking,
  // grooming, displaying, greeting, fighting, mating, playing, building a nest, hunting, every pause of a
  // patrol (tense and silent), and every moving clip. A clip this table does not know gets the face only, unless its
  // name says it is a rest, a sit or a perch.
  const I_ALL = idleBit(IDLE.scratch) | idleBit(IDLE.yawn) | idleBit(IDLE.shift) | idleBit(IDLE.glance) | idleBit(IDLE.nod);
  const I_FACE = idleBit(IDLE.yawn) | idleBit(IDLE.glance);
  // (Stage W14, second reader: shelter glances and shifts its weight too. With yawns alone a party sat out a storm as
  // statues; the hands hold the knees, so no scratch.)
  const IDLE_ALLOW = new Map<string, number>([
    ['stand', I_ALL], ['sitIdle', I_ALL], ['rest', I_ALL], ['perch', I_ALL], ['guard', I_ALL & ~idleBit(IDLE.nod)],
    ['forage', idleBit(IDLE.shift) | idleBit(IDLE.glance)], ['nurse', I_FACE | idleBit(IDLE.shift)], ['groomee', idleBit(IDLE.yawn)], ['shelter', idleBit(IDLE.yawn) | idleBit(IDLE.glance) | idleBit(IDLE.shift)], ['clingTrunk', idleBit(IDLE.glance)],
    ['pantHoot', idleBit(IDLE.shift) | idleBit(IDLE.glance) | idleBit(IDLE.scratch)],
    ...['sleep', 'dead', 'deadCarried', 'carryVentral', 'carryDorsal', 'drink', 'groom', 'play', 'wrestle', 'tickle', 'display', 'charge', 'attack', 'defend', 'submit', 'pantGrunt', 'embrace', 'mate', 'share', 'beg',
      'drum', 'alarm', 'patrol', 'listen', 'hunt', 'cower', 'nestBuild', 'walk', 'gallop', 'sneak', 'swagger', 'bipedWalk', 'climb', 'clamber', 'bind', 'portrait'].map(k => [k, 0] as [string, number]),
  ]);
  const SEATED_NAME = /^(rest|sit|perch)/;
  function idleAllow(clip: string): number { const k = IDLE_ALLOW.get(clip); return k !== undefined ? k : SEATED_NAME.test(clip) ? I_ALL : I_FACE; }
  const ICTX = createIdleCtx();
  /** Set by stepState for the animal being posed: an idle yawn or nod was cut short on this evaluation (evaluatePose blends out of it). */
  let idleCut = false;
  /** A raised coat is drawn up to this much higher again on an animal that is small on screen (fully under 40 px of
   * body, not at all over 140 px), so that an aroused male still has another outline from the strategy camera: a
   * readability gain on the same footing as rig.ts RENDER_SCALE. A stylization. */
  const COAT_FAR_GAIN = 1;
  /** An arm that holds on (overhead, or with its hand closed round a limb or a bough: idle.ts handHolds; the second
   * from the merge of W8 and W9, for the resting postures in a crown), or holds something, does not scratch. Read on
   * the pose as the clip wrote it. */
  function armBusy(pose: Pose, side: number): boolean {
    return handHolds(pose.v, side) || (side ? pose.propR : pose.propL) !== 0;
  }
  /** A body further than this from its seat in a crown is still sliding there (m; placeGrounded eases it: 5 cm is the
   * last half second of a slide, under 13 cm a second). Merge of W8 and W9; a drawing rule. */
  const SEAT_SETTLED_M = 0.05;
  /** A neighbour to glance at: the nearest drawn animal within 9 m, sometimes the second nearest. Runs when a glance starts, not per frame. */
  function neighbourOf(a: Anim, n: number): number {
    let b0 = -1, b1 = -1, d0 = 81, d1 = 81;
    for (let index = 0; index < animList.length; index++) {
      const o = animList[index];
      if (o === a || !o.chimp.alive || o.lastSkinFrame < 0 || (o.carry !== 0 && o.carrierId === a.id)) continue;
      const d = (o.bx - a.bx) ** 2 + (o.by - a.by) ** 2 + (o.bz - a.bz) ** 2;
      if (d < d0) { b1 = b0; d1 = d0; b0 = o.id; d0 = d; } else if (d < d1) { b1 = o.id; d1 = d; }
    }
    return b1 >= 0 && _hash01(a.id, 700 + n) > 0.6 ? b1 : b0;
  }
  /** The drawn channels ease toward the state last read; then breathing and idle life, unless switched off or dead. */
  function stepState(a: Anim, clip: string) {
    const dt = SC[SC_POSE_DT_REAL];
    const ch = a.ch, tg = a.tg;
    // (A belly with an infant on it is drawn no rounder than built, and gives way about as fast as the infant settles
    // on it: bodystate.ts bellyUnder.)
    const onBelly = (a.ap.bears & 1) !== 0;
    const targetBelly = onBelly && tg.belly > 0 ? 0 : tg.belly;
    const k06 = 1 - Math.exp(-0.6 * dt);
    ch.belly += (targetBelly - ch.belly) * (onBelly && ch.belly > 0 ? 1 - Math.exp(-3 * dt) : k06);
    ch.flank += (tg.flank - ch.flank) * k06;
    ch.lid += (tg.lid - ch.lid) * (1 - Math.exp(-0.8 * dt));
    ch.arousal += (tg.arousal - ch.arousal) * (1 - Math.exp(-1.5 * dt));
    ch.fear += (tg.fear - ch.fear) * (1 - Math.exp(-2.5 * dt));
    const idle = a.idle, was = idle.kind;
    let face = 0;
    if (was === IDLE.yawn) {
      let y0 = idle.t / 0.9; if (y0 < 0) y0 = 0; else if (y0 > 1) y0 = 1;
      let y1 = (idle.t - (idle.dur - 0.8)) / 0.8; if (y1 < 0) y1 = 0; else if (y1 > 1) y1 = 1;
      face = y0 * y0 * (3 - 2 * y0) * (1 - y1 * y1 * (3 - 2 * y1));
    } else if (was === IDLE.nod) {
      face = idleFace(was, idle.t, idle.dur);
    }
    if (debug.idle && debug.w8 && a.chimp.alive) stepIdle(a, clip);
    else { ch.breath = 0; a.scratchK = 0; a.ap.scrCut = -1; a.ap.leanK = 0; a.ap.glanceId = -1; if (idle.kind !== IDLE.none) idleCancel(idle); }
    idleCut = face > 0.05 && idle.kind !== was;
  }
  /** Breathing, the idle schedule and the idle layer over the clip just written to a.cur (bound to pw). */
  function stepIdle(a: Anim, clip: string) {
    const c = a.chimp, ch = a.ch, tg = a.tg, idle = a.idle, v = a.cur.v;
    const dtIn = SC[SC_POSE_DT_REAL], curSimRate = SC[SC_CUR_SIM_RATE];
    const dt = dtIn < 0.25 ? dtIn : 0.25; // an animal's first evaluation, or one long out of view, carries a long step
    const lying = a.posture === Posture.lying;
    const hp = v[K_B_HIPS * 3], hr = v[K_B_HIPS * 3 + 2];
    const lie = lying ? ((hr < 0 ? -hr : hr) > 1 ? 1 : hp < -1.1 ? 2 : 3) : 0;
    // Breathing (wave C2-D idle.ts stepBreath): integrates rate from exertion, arousal, sleep and calling into P6.z.
    const br = a.ap.breath;
    br[BR.dt] = dt;
    br[BR.exert] = a.ap.exert;
    br[BR.arousal] = ch.arousal;
    br[BR.sleepy] = tg.sleepy;
    br[BR.lying] = lying && !a.moving ? 1 : 0;
    br[BR.asleep] = v[K_PI_EYES] > 0.9 ? 1 : 0;
    const calling = pctx.vocal === 'pant-hoot' && !a.ap.hootOver;
    br[BR.call] = calling ? 1 : 0;
    br[BR.callHz] = calling ? 2.5 : 0;
    stepBreath(br);
    a.ap.breathPh = br[BR.phase];
    a.ap.breathAmp = br[BR.depth];
    ICTX.breath = Math.sin(a.ap.breathPh * TAU); ICTX.breathAmp = a.ap.breathAmp;
    ch.breath = br[BR.out];
    const b = a.beat, inBeat = (b.since > -Infinity && (b.phase !== Phase.none || b.waiting)) || a.intent > 0.01;
    const H = fx.heard, le = SC[SC_LAST_ELAPSED];
    const isHeard = H.id[a.slot] === a.id && H.over[a.slot] === 0 && le >= H.at[a.slot] && le < H.at[a.slot] + 2.4;
    const still = !a.moving && a.carry === 0 && a.pCode === PatrolCode.none && !inBeat && (!pctx.vocal || (pctx.vocal === 'pant-hoot' && a.ap.hootOver)) && curSimRate <= K_ABOUT_MAX_RATE
      && !isHeard;
    let allow = still ? idleAllow(clip) : 0;
    if (allow && clip === 'perch' && !seatIdles(a.act)) allow = 0;
    const shifts = (allow & (1 << 3)) !== 0 && !lying && !a.holds;
    if (allow) {
      if (v[K_PI_EYES] > 0.9) allow = 0; // asleep: it only breathes (a dozing rester, eyes half shut, still scratches and yawns)
      else {
        if (!shifts) allow &= ~(1 << 3);
        if (a.posture !== Posture.seated) allow &= ~(1 << 5);
        if (!mayScratch(a.posture, lie, a.elevated > 0.5) || a.holds || a.paired || (c.carryingDeadId ?? -1) >= 0 || c.carryingMeat > 0.05) allow &= ~(1 << 1);
        else if (idle.kind === 1 && armBusy(a.cur, idle.side)) allow &= ~(1 << 1);
      }
      if (a.cr.glide > SEAT_SETTLED_M && idle.kind === 0) allow = 0;
    }
    const forced = debug.idleForce;
    const rRaw = Math.sqrt((curSimRate > 0 ? curSimRate : 0) / 4);
    const rate = rRaw < 1 ? 1 : rRaw > 3 ? 3 : rRaw;
    let started = false;
    if (forced && idle.kind === 0 && (allow & (1 << forced.kind))) {
      idle.kind = forced.kind; idle.t = 0; idle.dur = forced.kind === 3 ? 1.4 : 3; idle.site = forced.site ?? 0; idle.side = forced.side ?? 0; idle.n++;
      if (forced.kind === 3) { idle.leanFrom = idle.lean; idle.lean = idle.lean > 0 ? -1 : 1; }
      started = true;
    } else {
      G_ARGS[0] = dt; G_ARGS[1] = rate; G_ARGS[2] = tg.scratch; G_ARGS[3] = tg.yawn; G_ARGS[4] = tg.lid > 0.2 ? 1 : 0;
      started = idleStepAt(idle, a.id, allow, G_ARGS);
    }
    if (started && idle.kind === 4) { a.ap.glanceId = neighbourOf(a, idle.n); if (a.ap.glanceId < 0) idleSpend(idle, a.id, rate, tg.scratch, tg.yawn, tg.lid > 0.2 ? 1 : 0); }
    if (started && idle.kind === 1) {
      if (lie === 1) idle.side = v[K_B_HIPS * 3 + 2] > 0 ? 0 : 1;
      else if (lie === 2) idle.side = 1;
      else if (armBusy(a.cur, idle.side)) idle.side = idle.side ? 0 : 1;
      if (armBusy(a.cur, idle.side)) idleCancel(idle);
      else if (lie === 2) idle.site = SCRATCH_BELLY;
      else if (lie === 1 && idle.site === 2) idle.site = 0;
    }
    if (idle.kind !== 4) a.ap.glanceId = -1;
    if (idle.kind === 1) {
      a.ap.scrSite = idle.site; a.ap.scrSide = idle.side; a.ap.scrT = idle.t; a.ap.scrCut = -1;
      let u0 = idle.t / 0.45; if (u0 < 0) u0 = 0; else if (u0 > 1) u0 = 1;
      let u1 = (idle.t - (idle.dur - 0.5)) / 0.5; if (u1 < 0) u1 = 0; else if (u1 > 1) u1 = 1;
      const goal = u0 * u0 * (3 - 2 * u0) * (1 - u1 * u1 * (3 - 2 * u1));
      a.scratchK += (goal - a.scratchK) * (1 - Math.exp(-14 * dt));
    } else if (a.scratchK > 0) {
      if (a.ap.scrCut < 0) { a.ap.scrCut = 0; a.ap.scrFrom = a.scratchK; }
      a.ap.scrCut += dt; a.ap.scrT += dt;
      const over = a.moving ? SCRATCH_CUT_MOVING_S : SCRATCH_CUT_S;
      let u0 = a.ap.scrCut / over; if (u0 < 0) u0 = 0; else if (u0 > 1) u0 = 1;
      a.scratchK = a.ap.scrFrom * (1 - u0 * u0 * (3 - 2 * u0));
      if (a.scratchK < 1e-3) { a.scratchK = 0; a.ap.scrCut = -1; }
    }
    let leanGoal = 0;
    if (shifts || idle.kind === 3) { idleLeanAt(idle, G_ARGS, 0); leanGoal = G_ARGS[0]; }
    a.ap.leanK += (leanGoal - a.ap.leanK) * (1 - Math.exp(-6 * dt));
    if (a.ap.leanK > -1e-4 && a.ap.leanK < 1e-4) a.ap.leanK = 0;
    ICTX.kind = idle.kind; ICTX.t = idle.t; ICTX.dur = idle.dur; ICTX.lean = a.ap.leanK;
    const letting = idle.kind !== 1 && a.scratchK > 0;
    ICTX.site = letting ? a.ap.scrSite : idle.site; ICTX.side = letting ? a.ap.scrSide : idle.side; ICTX.letGo = letting ? a.scratchK : 0; ICTX.letT = a.ap.scrT;
    idleOverlay(a.w, a.posture, ICTX);
  }

  /** The coat value as it is drawn close up: without the gain an animal small on screen gets (writeParams). */
  function coatNear(a: Anim): number {
    const dc = debug.w8 ? debug.channels : undefined;
    return (dc !== undefined && (dc.only === undefined || dc.only === a.id) ? dc.coat : undefined) ?? a.bristle;
  }
  function writeParams(a: Anim) {
    const d = mats.data, row = a.slot * K_ROW_TEXELS;
    const p0 = (row + K_ROW_P0) * 4, p1 = (row + K_ROW_P1) * 4, p2 = (row + K_ROW_P2) * 4, p3 = (row + K_ROW_P3) * 4, p4 = (row + K_ROW_P4) * 4, p5 = (row + K_ROW_P5) * 4, p6 = (row + K_ROW_P6) * 4;
    const c = a.chimp;
    d[p0] = a.ap.fur[0]; d[p0 + 1] = a.ap.fur[1]; d[p0 + 2] = a.ap.fur[2]; d[p0 + 3] = a.ap.gray;
    // P1.a packs mottle (fraction, <1) and the grin (integer steps of 1/15).
    d[p1] = a.ap.skin[0]; d[p1 + 1] = a.ap.skin[1]; d[p1 + 2] = a.ap.skin[2]; d[p1 + 3] = Math.min(0.99, a.ap.mottle) + Math.round(a.grin * 15);
    const sw0 = c.sex === 'female' ? (c.swelling ?? 0) : 0;
    const swell = sw0 < 0 ? 0 : sw0 > 1 ? 1 : sw0;
    // Stage W8. P2.x: the coat, −1 sleek .. 0 as built .. 1 on end, and up to COAT_FAR_GAIN times more on an animal
    // that is small on screen (material.ts). The harness can hold the drawn values (debug.channels).
    const w8 = debug.w8, dc = w8 ? debug.channels : undefined, held = dc !== undefined && (dc.only === undefined || dc.only === a.id) ? dc : undefined, ch = a.ch;
    const coat = (held !== undefined && held.coat !== undefined ? held.coat : a.bristle), lid = w8 ? (held !== undefined && held.lid !== undefined ? held.lid : ch.lid) : 0;
    if (w8 && coat > 0) {
      let pt = (a.px - 40) / 100; if (pt < 0) pt = 0; else if (pt > 1) pt = 1;
      d[p2] = coat * (1 + COAT_FAR_GAIN * (1 - pt * pt * (3 - 2 * pt)));
    } else d[p2] = coat;
    d[p2 + 1] = swell > 0.01 ? swell : -a.ap.tuft; d[p2 + 2] = a.ap.beard; d[p2 + 3] = a.ap.bald;
    // A sleepy animal blinks slowly (W8); large gaze saccades trigger a blink (C2-D, GK-15).
    let schedBlink = 0;
    if (debug.blink) {
      G_ARGS[0] = SC[SC_NOW];
      const lr = lid / K_LID_MAX;
      G_ARGS[1] = 0.13 + (K_BLINK_SLOW - 0.13) * (lr < 1 ? lr : 1);
      blinkAtArr(a.blink, a.id, G_ARGS);
      schedBlink = G_ARGS[2];
    }
    const sacBlink = debug.blink ? a.gaze.eyes[GE.blink] : 0;
    const blink = schedBlink > sacBlink ? schedBlink : sacBlink;
    d[p3] = a.dim; d[p3 + 1] = a.mouth; d[p3 + 2] = a.out.v[K_PI_EYES] > blink ? a.out.v[K_PI_EYES] : blink; d[p3 + 3] = a.fade;
    // P4: iris offset (yaw, pitch in radians, head frame), brow raise (−1 lowered .. 1 raised), lip press.
    d[p4] = a.eye[0].x; d[p4 + 1] = a.eye[1].x; d[p4 + 2] = a.out.v[K_PI_BROW]; d[p4 + 3] = a.out.v[K_PI_PRESS];
    // P5.x: palms and soles darken from juvenility to adulthood (pale in infants).
    const age = c.age ?? 20;
    let a0 = (age - 4) / 10; if (a0 < 0) a0 = 0; else if (a0 > 1) a0 = 1;
    d[p5] = a0 * a0 * (3 - 2 * a0);
    // P5.y: the iris of the young is drawn up to 22% wider and a third darker, easing out between 3 and 11 years, so
    // an infant's eye reads large and dark in its pale face (stylization: no measured ratio; W3).
    let a1 = (age - 3) / 8; if (a1 < 0) a1 = 0; else if (a1 > 1) a1 = 1;
    d[p5 + 1] = 0.22 * (1 - a1 * a1 * (3 - 2 * a1));
    // Stage W8. P5.z: the upper lid's droop (sleepiness). P6: belly, flank and the signed breath. P6.w links the coat
    // to a groomer's palms after all poses finish.
    d[p5 + 2] = lid;
    d[p5 + 3] = a.out.v[K_PI_COVER];
    d[p6] = w8 ? (held !== undefined && held.belly !== undefined ? held.belly : ch.belly) : 0;
    d[p6 + 1] = w8 ? (held !== undefined && held.flank !== undefined ? held.flank : ch.flank) : 0;
    writeBreathAt(d, a.slot, a.ap.breath, w8);
    d[p6 + 3] = 0;
    // Wave C2-D: per-eye gaze (P11) and pupils (P12.xy).
    writeGaze(d, a.slot, a.gaze.eyes);
    // Wave 3 C3: zero-allocation F0..F6 ChimpFACS row write when promoted v2 hero data is active (AU26 0.335/0.70 parity).
    if (c3FacsActive) {
      c3ExtraDrive[FD.blink] = schedBlink;
      c3ExtraDrive[FD.lid] = lid;
      c3ExtraDrive[FD.playK] = a.clip === 'play' || a.clip === 'wrestle' ? 1 : 0;
      c3ExtraDrive[FD.sleep] = a.clip === 'sleep' ? 1 : 0;
      c3ExtraDrive[FD.saccadeBlink] = sacBlink;
      c3ExtraDrive[FD.earL] = a.ap.earOut[0];
      c3ExtraDrive[FD.earR] = a.ap.earOut[1];
      c3WriteFace!(a.out.v, d, a.slot, c3ExtraDrive);
    }
  }

  function linkPalms(a: Anim, partner: Anim) {
    if (a.clip !== 'groom' || a.partnerId !== partner.id || !groomMeta[a.slot * 4 + 3] || a.cues.rain.active || a.fade > 0.5) return;
    const i = (partner.slot * K_ROW_TEXELS + K_ROW_P6) * 4 + 3, p7 = (partner.slot * K_ROW_TEXELS + ROW.P7) * 4;
    // When two groomers share a receiver, one pair of hands drives its sheen.
    const slot = mats.data[i] - 1;
    if (slot >= 0 && a.id >= proxies[slot].id) return;
    mats.data[i] = a.slot + 1;
    // P7 follows the last evaluated pose, including when a small animal skips FK.
    ROT_IN[0] = a.w.combX; ROT_IN[1] = a.w.combY; ROT_IN[2] = 0;
    _rotQ(a.bodyQ, mats.data, p7);
    mats.data[p7 + 3] = a.w.hold;
  }

  // Body frame from heading and support plane (or flat heading when align === 0, e.g. in a tree).
  function bodyFrameAt(a: Anim) {
    let pitch = 0, roll = 0;
    if (BF_IN[3] > 0) {
      pitch = a.planePitch + a.ap.accelState[0];
      roll = a.planeRoll - a.bank;
    }
    // Positive Z tilts the back toward −X (the animal's right): toward the lower side when the left is higher,
    // and toward the inside of a turn for bank (> 0 turning left). Direct YXZ Euler→quat avoids Three.js float boxing (GP-1).
    const c1 = Math.cos(pitch * 0.5), s1 = Math.sin(pitch * 0.5);
    const c2 = Math.cos(a.heading * 0.5), s2 = Math.sin(a.heading * 0.5);
    const c3 = Math.cos(roll * 0.5), s3 = Math.sin(roll * 0.5);
    a.bodyQ[0] = s1 * c2 * c3 + c1 * s2 * s3;
    a.bodyQ[1] = c1 * s2 * c3 - s1 * c2 * s3;
    a.bodyQ[2] = c1 * c2 * s3 - s1 * s2 * c3;
    a.bodyQ[3] = c1 * c2 * c3 + s1 * s2 * s3;
    a.bx = BF_IN[0]; a.by = BF_IN[2]; a.bz = BF_IN[1];
  }

  const ELEV_EASE = 1 - Math.exp(-4 / 30);
  const SURF_PT = new Float64Array(3);
  function placeElevated(a: Anim) {
    const h = a.y;
    const curDt = SC[SC_CUR_DT], curSimRate = SC[SC_CUR_SIM_RATE];
    const c = a.chimp;
    let x = a.x, z = a.z;
    const wasUp = a.elevated > 0.5;
    a.elevated += (1 - a.elevated) * ELEV_EASE;
    a.cr.waterY = -Infinity;
    const tree = treeFor(a);
    let g = 0, cachedTop = Infinity;
    if (tree) {
      const ca = a.ca;
      if (ca.treeGId !== tree.id || ca.treeVer !== treesVer) {
        const gy0 = treeGroundY.get(tree.id);
        ca.treeGY = gy0 !== undefined ? gy0 : ctx.groundHeight(tree.position[0], tree.position[2]);
        ca.treeTopY = ctx.treeAnchor(tree.id, anchor) ? anchor.y + 1.5 : Infinity;
        ca.treeGId = tree.id; ca.treeVer = treesVer;
      }
      g = ca.treeGY; cachedTop = ca.treeTopY;
    } else {
      g = ctx.groundHeight(x, z);
    }
    let y = g + h, fx = NaN, fy = 0, fz = 0;
    const climbAct = c.action === 'climb', vy = Math.abs(a.track.vy) / 3600;
    a.onTrunk = !!tree && !climbAct && a.carry === 0 && vy > (a.onTrunk ? 0.4 : 1) * PATH_MOVING_MPS;
    a.trunkK = a.onTrunk && !wasUp && a.trunkK < 0.5 ? 1 : a.trunkK + ((a.onTrunk ? 1 : 0) - a.trunkK) * (1 - Math.exp(-5 * curDt));
    let inNest = false;
    if (a.act === 'nest') {
      if (c.action === 'nest') {
        const site = c.nest ? c.nest.treeId : a.cr.nestK < 1 && treeById.has(c.targetId) ? c.targetId : -1;
        const spot = site >= 0 ? nests.spotFor(site, c.nest ? c.nest.position : c.position, a.id, V2) : false;
        a.cr.nestOk = spot; if (spot) { a.cr.nestX = V2.x; a.cr.nestY = V2.y + 0.12 * a.morph.size; a.cr.nestZ = V2.z; }
        if (spot && (a.cr.nestK < 1 || a.clip === 'sleep')) { hasActiveNests = true; nests.build(a.id, site, c.nest ? c.nest.position : c.position, a.cr.nestK, world.time); }
      }
      const ndx = a.cr.nestX - a.x, ndz = a.cr.nestZ - a.z;
      inNest = a.cr.nestOk && (c.action === 'nest' || ndx * ndx + ndz * ndz < REMEMBERED_TREE_M * REMEMBERED_TREE_M);
    } else { a.cr.nestOk = false; a.cr.nestK = 1; }
    if (tree) {
      const r0 = trunkRadius(tree);
      let dx = x - tree.position[0], dz = z - tree.position[2];
      let dl = Math.sqrt(dx * dx + dz * dz);
      if (dl < 0.05) { const ang = a.ca.h41 * Math.PI * 2; dx = Math.sin(ang); dz = Math.cos(ang); dl = 1; }
      let crownTop = Infinity;
      if (climbAct) {
        crownTop = cachedTop;
        if (crownTop < y) y = crownTop;
        const ty = y + 0.8 * a.morph.size;
        const hasTrunk = !!ctx.trunkAt && ctx.trunkAt(tree.id, ty, T4) && T4.w > 0 && Number.isFinite(T4.x + T4.z + T4.w);
        const r = (hasTrunk ? T4.w : r0) + 0.15 * a.morph.size;
        const ax = hasTrunk ? T4.x : tree.position[0], az = hasTrunk ? T4.z : tree.position[2];
        x = ax + dx / dl * r; z = az + dz / dl * r;
        a.heading = Math.atan2(-dx, -dz);
        a.cr.climbTree = tree.id;
        a.cr.seated = false;
        if (inNest) { x = a.cr.nestX; y = a.cr.nestY; z = a.cr.nestZ; }
      } else {
        if (a.cr.ownFrame !== frameNo || a.branch.tree !== tree.id) ownSeat(a, tree, x, z, y);
        x = a.cr.ownX; y = a.cr.ownY; z = a.cr.ownZ; a.cr.onBranch = a.cr.ownLimb; crownTop = a.cr.ownTop; SC[SC_PERCH_YAW] = a.cr.ownYaw;
        if (a.cr.seatHost >= 0) { x = a.cr.seatX; y = a.cr.seatY; z = a.cr.seatZ; a.cr.onBranch = true; }
        if (inNest) { x = a.cr.nestX; y = a.cr.nestY; z = a.cr.nestZ; }
        fx = x; fy = y; fz = z;
        const sdx = x - a.cr.sx, sdy = y - a.cr.sy, sdz = z - a.cr.sz;
        if (!a.cr.seated || a.track.jumped || a.cr.ownCut === frameNo || curSimRate > K_ABOUT_MAX_RATE || sdx * sdx + sdy * sdy + sdz * sdz > CROWN_JUMP_M * CROWN_JUMP_M) { a.cr.sx = x; a.cr.sy = y; a.cr.sz = z; }
        else if (a.cr.sx !== x || a.cr.sy !== y || a.cr.sz !== z) {
          const el = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz);
          G_ARGS[0] = curSimRate; clamberSpeedAt(G_ARGS, 0);
          const k = Math.min(1 - Math.exp(-2.5 * curDt), el > 1e-6 ? G_ARGS[0] * curDt / el : 1);
          if (el < 2e-3) { a.cr.sx = x; a.cr.sy = y; a.cr.sz = z; } else { a.cr.sx += sdx * k; a.cr.sy += sdy * k; a.cr.sz += sdz * k; a.cr.glide = el * (1 - k); }
        }
        a.cr.seated = true; x = a.cr.sx; y = a.cr.sy; z = a.cr.sz;
      }
      if (a.trunkK > 1e-3 && !climbAct) {
        const yT = g + h < crownTop ? g + h : crownTop;
        const ty = yT + 0.8 * a.morph.size;
        const hasTrunk = !!ctx.trunkAt && ctx.trunkAt(tree.id, ty, T4) && T4.w > 0 && Number.isFinite(T4.x + T4.z + T4.w);
        const r = (hasTrunk ? T4.w : r0) + 0.15 * a.morph.size;
        let lt = (h - 0.3) / 0.7; if (lt < 0) lt = 0; else if (lt > 1) lt = 1;
        const low = 1 - lt * lt * (3 - 2 * lt);
        const tx = (hasTrunk ? T4.x : tree.position[0]) + dx / dl * r, tz = (hasTrunk ? T4.z : tree.position[2]) + dz / dl * r;
        const px = tx + (a.x - tx) * low, pz = tz + (a.z - tz) * low, py = yT + (ctx.groundHeight(a.x, a.z) + h - yT) * low;
        let kt = a.trunkK; if (kt < 0) kt = 0; else if (kt > 1) kt = 1;
        const ks = kt * kt * (3 - 2 * kt), k = ks > low ? ks : low;
        x += (px - x) * k; z += (pz - z) * k; y += (py - y) * k;
        if (a.onTrunk || low > 0) { fx = px; fy = py; fz = pz; }
        if (k > 0.5) {
          a.cr.onBranch = false; a.cr.climbTree = tree.id;
          if (!a.cr.clamber) { const dtgt = Math.atan2(-dx, -dz) - a.heading; a.heading += Math.atan2(Math.sin(dtgt), Math.cos(dtgt)) * (1 - Math.exp(-8 * curDt)); }
        }
      } else if (!climbAct && a.speed < 0.3 * a.morph.size) {
        const turned = !a.cr.clamber && a.way === Way.soon && a.beat.phase >= Phase.look && beatGoal(a, Gaze.goal);
        if (!a.cr.nestSlew && (turned || !a.branch.valid || a.cr.seatFace !== a.branch.yaw)) {
          const tgtH = turned ? Math.atan2(GOAL[0] - x, GOAL[2] - z) : Number.isFinite(a.cr.seatFace) ? a.cr.seatFace : SC[SC_PERCH_YAW] + (a.ca.h45 - 0.5) * 1.2 + (a.act === 'nest' ? a.cr.nt.h : 0);
          const dtgt = tgtH - a.heading;
          a.heading += Math.atan2(Math.sin(dtgt), Math.cos(dtgt)) * (1 - Math.exp(-0.1));
        }
      }
    } else { a.cr.seated = false; if (inNest) { x = a.cr.nestX; y = a.cr.nestY; z = a.cr.nestZ; } }
    let steady = false;
    {
      const tr = a.track;
      let sx = 0, sy = 0, sz = 0;
      steady = a.cr.cFrame === frameNo - 1 && !tr.jumped && a.cr.ownCut !== frameNo && curSimRate <= K_ABOUT_MAX_RATE;
      if (steady) {
        if (!a.cr.leapActive && !a.onTrunk && !climbAct && a.carry === 0 && c.alive && !Number.isNaN(fx)) {
          const gdx = fx - a.cr.cx, gdz = fz - a.cr.cz, gapXZ = Math.sqrt(gdx * gdx + gdz * gdz);
          if (leapNeeded(gapXZ) && gapXZ <= CROWN_JUMP_M) {
            const gdy = fy - a.cr.cy, d3 = Math.sqrt(gdx * gdx + gdy * gdy + gdz * gdz);
            a.cr.leapActive = true; a.cr.leapT = 0;
            G_ARGS[0] = curSimRate; clamberSpeedAt(G_ARGS, 0);
            a.cr.leapDur = Math.max(0.25, d3 / Math.max(0.1, G_ARGS[0]));
            a.cr.leapX0 = a.cr.cx; a.cr.leapY0 = a.cr.cy; a.cr.leapZ0 = a.cr.cz;
            a.cr.leapX1 = fx; a.cr.leapY1 = fy; a.cr.leapZ1 = fz;
          }
        }
        if (a.cr.leapActive) {
          if (!Number.isNaN(fx)) {
            const ldx = fx - a.cr.leapX1, ldy = fy - a.cr.leapY1, ldz = fz - a.cr.leapZ1;
            if (ldx * ldx + ldy * ldy + ldz * ldz < 2.25) { a.cr.leapX1 = fx; a.cr.leapY1 = fy; a.cr.leapZ1 = fz; }
          }
          a.cr.leapT += curDt;
          leapPoint(a.cr.leapT, a.cr.leapDur, a.cr.leapX0, a.cr.leapY0, a.cr.leapZ0, a.cr.leapX1, a.cr.leapY1, a.cr.leapZ1, LEAP_OUT, 0);
          x = LEAP_OUT[0]; y = LEAP_OUT[1]; z = LEAP_OUT[2];
          sx = x - a.cr.cx; sy = y - a.cr.cy; sz = z - a.cr.cz;
          if (a.cr.leapT >= a.cr.leapDur) {
            a.cr.leapActive = false;
            const ddx = a.cr.leapX1 - a.cr.leapX0, ddz = a.cr.leapZ1 - a.cr.leapZ0;
            const hApex = Math.max(0.25, 0.2 * Math.sqrt(ddx * ddx + ddz * ddz));
            const vImpact = Math.abs((a.cr.leapY1 - a.cr.leapY0 - 4 * hApex) / Math.max(0.05, a.cr.leapDur));
            startLanding(land, a.slot, vImpact, a.morph.size);
            a.cr.landedFrame = frameNo;
          }
        } else {
          const dx = x - a.cr.cx, dy = y - a.cr.cy, dz = z - a.cr.cz, d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d > 1e-6 && d <= CROWN_JUMP_M) {
            const qdx = tr.x - a.cr.qx, qdy = tr.y - a.cr.qy, qdz = tr.z - a.cr.qz;
            G_ARGS[0] = d; G_ARGS[1] = curDt; G_ARGS[2] = curSimRate; G_ARGS[3] = Math.sqrt(qdx * qdx + qdy * qdy + qdz * qdz);
            crownStepAt(G_ARGS);
            const k = G_ARGS[0];
            if (k < 1) { x = a.cr.cx + dx * k; y = a.cr.cy + dy * k; z = a.cr.cz + dz * k; }
            sx = x - a.cr.cx; sy = y - a.cr.cy; sz = z - a.cr.cz;
          }
        }
      } else { a.cr.leapActive = false; }
      a.cr.cx = x; a.cr.cy = y; a.cr.cz = z; a.cr.cFrame = frameNo; a.cr.qx = tr.x; a.cr.qy = tr.y; a.cr.qz = tr.z;
      const ldx = fx - x, ldy = fy - y, ldz = fz - z;
      const left = Number.isNaN(fx) ? 0 : Math.sqrt(ldx * ldx + ldy * ldy + ldz * ldz);
      a.cr.glide = left;
      const was = a.cr.clamber, step = Math.sqrt(sx * sx + sy * sy + sz * sz);
      a.cr.clamber = a.carry === 0 && c.alive && curSimRate <= 120 && left > (was ? 0.3 : 1.0);
      if (a.cr.clamber) {
        a.cr.clamberD += step;
        if (curDt > 0) a.cr.clamberV = was ? a.cr.clamberV + (step / curDt - a.cr.clamberV) * (1 - Math.exp(-10 * curDt)) : step / curDt;
        if (step > 1e-4) {
          const yaw = Math.atan2(sx, sz), pRaw = Math.atan2(sy, Math.sqrt(sx * sx + sz * sz));
          const pitch = -(pRaw < -0.9 ? -0.9 : pRaw > 0.9 ? 0.9 : pRaw);
          if (was) { const dcy = yaw - a.cr.clamberYaw; a.cr.clamberYaw += Math.atan2(Math.sin(dcy), Math.cos(dcy)) * (1 - Math.exp(-8 * curDt)); }
          else a.cr.clamberYaw = yaw;
          a.cr.clamberPitch = was ? a.cr.clamberPitch + (pitch - a.cr.clamberPitch) * (1 - Math.exp(-6 * curDt)) : pitch;
        } else if (!was) { a.cr.clamberYaw = a.heading; a.cr.clamberPitch = 0; }
        if (a.cr.nestSlew) {
          if (was) a.heading = slewHeading(a.cr.hs, a.heading, a.cr.clamberYaw, curDt);
        } else { const dhy = a.cr.clamberYaw - a.heading; a.heading += Math.atan2(Math.sin(dhy), Math.cos(dhy)) * (1 - Math.exp(-8 * curDt)); }
        a.cr.onBranch = true;
      } else { a.cr.clamberV = 0; a.cr.clamberD = 0; }
      a.cr.clamberK = a.cr.clamber || a.cr.clamberK > 1e-3 ? a.cr.clamberK + ((a.cr.clamber ? 1 : 0) - a.cr.clamberK) * (1 - Math.exp(-8 * curDt)) : 0;
    }
    let alignBranch = 0;
    if (a.cr.ownFrame === frameNo && a.branch.valid && a.cr.onBranch && a.cr.seatHost < 0 && !a.paired && !a.cr.lies && !a.cr.nestSlew &&
        a.act !== 'nest' && !(a.way === Way.soon && a.beat.phase >= Phase.look)) {
      let gt = a.cr.glide / 0.30; if (gt < 0) gt = 0; else if (gt > 1) gt = 1;
      alignBranch = 1 - gt * gt * (3 - 2 * gt);
    }
    if (alignBranch) {
      const baseH = steady ? a.cr.crownH : a.heading, dby = a.branch.yaw - baseH;
      const target = baseH + Math.atan2(Math.sin(dby), Math.cos(dby)) * (1 - Math.exp(-10 * curDt));
      a.heading += alignBranch * Math.atan2(Math.sin(target - a.heading), Math.cos(target - a.heading));
    }
    if (steady && !a.cr.nestSlew) {
      const dc = Math.atan2(Math.sin(a.heading - a.cr.crownH), Math.cos(a.heading - a.cr.crownH));
      const lim = 3 * (curDt > 0 ? curDt : 0);
      a.heading = dc > lim ? a.cr.crownH + lim : dc < -lim ? a.cr.crownH - lim : a.heading;
    }
    a.cr.crownH = a.heading;
    a.baseBy = y + LAND_OUT[0]; a.drop = 0; a.ap.stanceMask = 0;
    BF_IN[0] = x; BF_IN[1] = z; BF_IN[2] = a.baseBy; BF_IN[3] = 0;
    bodyFrameAt(a);
    const pitch = a.act === 'forage' ? (a.branch.pitch < -0.25 ? -0.25 : a.branch.pitch > 0.25 ? 0.25 : a.branch.pitch) : a.branch.pitch;
    if (a.cr.clamberK > 0 || alignBranch) {
      const px = a.cr.clamberPitch * a.cr.clamberK * (1 - alignBranch) + pitch * alignBranch;
      const c1 = Math.cos(px * 0.5), s1 = Math.sin(px * 0.5), c2 = Math.cos(a.heading * 0.5), s2 = Math.sin(a.heading * 0.5);
      a.bodyQ[0] = s1 * c2; a.bodyQ[1] = c1 * s2; a.bodyQ[2] = -s1 * s2; a.bodyQ[3] = c1 * c2;
    }
  }
  function placeOnGround(a: Anim) {
    const h = a.y;
    const curDt = SC[SC_CUR_DT], pbRate = SC[SC_PB_RATE];
    const x = a.x, z = a.z, wasUp = a.elevated > 0.5;
    a.elevated += (0 - a.elevated) * ELEV_EASE;
    if (wasUp && !a.track.jumped && !frameCut) {
      startLanding(land, a.slot, Math.max(1.5, Math.abs(a.track.vy * pbRate)), a.morph.size);
      a.cr.landedFrame = frameNo;
    }
    a.cr.leapActive = false;
    a.onTrunk = false; a.cr.seated = false; a.cr.clamber = false; a.cr.clamberK = 0; a.cr.clamberV = 0; a.cr.clamberD = 0;
    if (a.trunkK > 0) a.trunkK = a.trunkK < 1e-3 ? 0 : a.trunkK * Math.exp(-8 * curDt);
    const clip = a.clip;
    const lying = clip === 'groomee' && (a.role === GROOMEE.prone || a.role === GROOMEE.side);
    const align = clip === 'walk' || clip === 'gallop' || clip === 'sneak' || clip === 'stand' || clip === 'drink' || clip === 'hunt' || clip === 'charge' || clip === 'crouch' || clip === 'dead' || clip === 'sleep' || clip === 'rest' || lying || (clip === 'listen' && a.role !== Listen.tall) ? 0.85 : 0.4;
    const stMask = a.planted ? a.ap.stanceMask : 0;
    const ca = a.ca, sb = a.ap.subBuf;
    sb[15] = 0;
    if (!ctx.contactSurface && ca.gCacheSettled && !frameCut && ca.gCacheEp === a.cc.epoch && ca.gCacheSt === stMask && x === ca.gCacheX && z === ca.gCacheZ && a.heading === ca.gCacheH && align === ca.gCacheA) {
      a.cr.waterY = ca.gCacheW; a.planeG = ca.gCacheG; a.planePitch = ca.gCacheP; a.planeRoll = ca.gCacheR;
    } else {
      SURF_PT[0] = x; SURF_PT[2] = z;
      const hasSurf = groundPlaneQ.contactSurfaceAt!(SURF_PT, 0, SURF) && SURF.y - SURF.y === 0;
      let floorY = 0;
      if (hasSurf) floorY = SURF.y;
      else floorY = ctx.groundHeight(x, z);
      let wy = hasSurf && Number.isFinite(SURF.waterY) ? SURF.waterY : -Infinity;
      if (!Number.isFinite(wy) && ctx.waterLevelAt) { const wl = ctx.waterLevelAt(x, z); if (Number.isFinite(wl)) wy = wl; }
      a.cr.waterY = wy;
      const ss = a.girdle.s;
      for (let k = 0; k < 7; k++) sb[k] = ss[8 + k];
      for (let l = 0; l < 4; l++) sb[7 + l] = a.cc.s[l * K_CS_STRIDE + CS.y];
      sb[11] = stMask; sb[14] = floorY; sb[22] = a.by;
      sb[15] = !frameCut && !a.cc.cut && ss[14] > 0 ? 1 : 0;
      const io = a.cc.io;
      io[FRAME.size] = a.morph.size;
      io[FRAME.fx] = Math.sin(a.heading); io[FRAME.fz] = Math.cos(a.heading);
      io[FRAME.floor] = floorY; io[FRAME.align] = align;
      const move2 = a.ap.stepDx * a.ap.stepDx + a.ap.stepDz * a.ap.stepDz;
      const nSub = !frameCut && a.girdle.s[14] > 0 && curDt > 0.02 && move2 > 1e-6 ? Math.min(4, Math.ceil(curDt / 0.01)) : 1;
      if (nSub === 1) {
        io[FRAME.dt] = curDt; io[FRAME.bx] = x; io[FRAME.bz] = z;
        supportPlane(a.girdle, a.cc, groundPlaneQ, SURF, stMask, PLANE_RES);
      } else {
        const subDt = curDt / nSub;
        io[FRAME.dt] = subDt;
        const x0 = x - a.ap.stepDx, z0 = z - a.ap.stepDz;
        for (let k = 1; k <= nSub; k++) {
          const f = k / nSub;
          const sx = x0 + a.ap.stepDx * f, sz = z0 + a.ap.stepDz * f;
          io[FRAME.bx] = sx; io[FRAME.bz] = sz;
          if (k < nSub) {
            SURF_PT[0] = sx; SURF_PT[2] = sz;
            io[FRAME.floor] = groundPlaneQ.contactSurfaceAt!(SURF_PT, 0, SURF) && SURF.y - SURF.y === 0 ? SURF.y : floorY;
          } else {
            io[FRAME.floor] = floorY;
          }
          supportPlane(a.girdle, a.cc, groundPlaneQ, SURF, stMask, PLANE_RES);
        }
      }
      const pg = PLANE_RES[PLANE_OUT.g], pp = PLANE_RES[PLANE_OUT.pitch], pr = PLANE_RES[PLANE_OUT.roll];
      if (!ctx.contactSurface) {
        const same = ca.gCacheEp === a.cc.epoch && ca.gCacheSt === stMask && x === ca.gCacheX && z === ca.gCacheZ && a.heading === ca.gCacheH && align === ca.gCacheA;
        ca.gCacheSettled = same && Math.abs(pg - ca.gCacheG) < 1e-6 && Math.abs(pp - ca.gCacheP) < 1e-6 && Math.abs(pr - ca.gCacheR) < 1e-6;
        ca.gCacheX = x; ca.gCacheZ = z; ca.gCacheH = a.heading; ca.gCacheA = align; ca.gCacheSt = stMask; ca.gCacheEp = a.cc.epoch;
        ca.gCacheG = pg; ca.gCacheP = pp; ca.gCacheR = pr; ca.gCacheW = wy;
      }
      a.planeG = pg; a.planePitch = pp; a.planeRoll = pr;
    }
    if (!a.planted) a.drop *= 0.8;
    a.baseBy = a.planeG + h + LAND_OUT[0];
    BF_IN[0] = x; BF_IN[1] = z; BF_IN[2] = a.baseBy + a.drop; BF_IN[3] = align;
    bodyFrameAt(a);
  }
  function placeGrounded(a: Anim) {
    a.cr.climbTree = -1;
    a.cr.glide = 0;
    a.cr.onBranch = false;
    stepLandingAt(land, a.slot, SC, SC_CUR_DT, LAND_OUT, 0);
    if (a.y > 0.3) placeElevated(a);
    else placeOnGround(a);
  }

  const motherQ = new Float32Array(4), motherP = new Float32Array(3);
  /**
   * Stage W14, second reader: an infant put down leaves its carrier from where it is drawn on her. The carry's blend-out
   * used to ease from the carried place toward the carried place (it stayed on her), and in the frame the carry ended
   * the body was drawn at its own place at once: every one of 22 put-downs in the stage's films jumped, 2.8 m in a frame
   * in a crown (1.4 m down) and up to 9 m on the ground at Watch 4x. Its own place now starts where it is drawn: in a
   * crown, the seat's easing (it clambers to its seat at a clamber's speed: crownStep, clambering); on the ground, its
   * layout offset (it walks to its path's place, as a partner sliding into place does). During the blend-out it is placed
   * there first (placeGrounded) and placeCarried mixes from the carrier to it. Not in time-lapse, where places are drawn
   * at once by design. A drawing rule.
   */
  function startPutDown(a: Anim) {
    a.putDown = true;
    const tr = a.track;
    if (tr.y > 0.3) {
      let rx = a.bx, ry = a.by, rz = a.bz;
      if (ctx.branchOffset && a.carrierId >= 0) {
        const m = anims.get(a.carrierId);
        if (m && appliedBranchShiftFrame[m.slot] === frameNo - 1) {
          const mo = m.slot * 3;
          rx -= appliedBranchShift[mo]; ry -= appliedBranchShift[mo + 1]; rz -= appliedBranchShift[mo + 2];
        }
      }
      a.cr.sx = a.cr.cx = rx; a.cr.sy = a.cr.cy = ry; a.cr.sz = a.cr.cz = rz; a.cr.seated = true; a.cr.cFrame = frameNo - 1;
      a.cr.qx = tr.x; a.cr.qy = tr.y; a.cr.qz = tr.z; a.cr.crownH = a.heading;   // (the crown's turn limit starts from the carried heading)
    } else { a.ox = a.bx - tr.x; a.oz = a.bz - tr.z; }
  }
  const SQRT1_2 = Math.SQRT1_2;
  function placeCarried(a: Anim) {
    const dt = SC[SC_DT];
    const m = anims.get(a.carrierId);
    if (!m) { a.carry = 0; a.carryBlend = 0; a.carrierId = -1; placeGrounded(a); return; }
    const ms = m.morph.size, dorsal = a.carry === 2;
    let vy: number, vz: number;
    if (dorsal) {
      boneWorldAt(m.fk, m.bodyQ, atLift(m), K_B_SPINE, motherP, motherQ);
      vy = 0.1 * ms; vz = -0.1 * ms - 0.02 * a.morph.size;
    } else {
      boneWorldAt(m.fk, m.bodyQ, atLift(m), K_B_CHEST, motherP, motherQ);
      vy = -0.06 * ms; vz = 0.12 * ms + 0.05 * a.morph.size;
    }
    const qx = motherQ[0], qy = motherQ[1], qz = motherQ[2], qw = motherQ[3];
    // Rotate (0, vy, vz) by motherQ.
    const tx0 = 2 * (qy * vz - qz * vy), ty0 = 2 * (-qx * vz), tz0 = 2 * (qx * vy);
    const vx = qw * tx0 + qy * tz0 - qz * ty0;
    const vyW = vy + qw * ty0 + qz * tx0 - qx * tz0;
    const vzW = vz + qw * tz0 + qx * ty0 - qy * tx0;
    const e = a.envelope;
    // Rotate (0, 0, +-1) and (1, 0, 0) by motherQ into e.side and e.lateral.
    const sgn = dorsal ? -1 : 1;
    e.side[0] = 2 * (qx * qz + qw * qy) * sgn;
    e.side[1] = 2 * (qy * qz - qw * qx) * sgn;
    e.side[2] = (1 - 2 * (qx * qx + qy * qy)) * sgn;
    e.lateral[0] = 1 - 2 * (qy * qy + qz * qz);
    e.lateral[1] = 2 * (qx * qy + qw * qz);
    e.lateral[2] = 2 * (qx * qz - qw * qy);
    // Multiply motherQ by Euler(-PI/2, 0, 0) = (-SQRT1_2, 0, 0, SQRT1_2) or Euler(0, PI, 0) = (0, 1, 0, 0).
    let rx: number, ry: number, rz: number, rw: number;
    if (dorsal) {
      rx = (qx - qw) * SQRT1_2; ry = (qy - qz) * SQRT1_2; rz = (qz + qy) * SQRT1_2; rw = (qw + qx) * SQRT1_2;
    } else {
      rx = -qz; ry = qw; rz = qx; rw = -qy;
    }
    // Extract YXZ Euler angles (ex, ey, ez) directly from unit quaternion (rx, ry, rz, rw) matching THREE.Euler.
    const m23 = 2 * (ry * rz - rw * rx);
    const m11 = 1 - 2 * (ry * ry + rz * rz), m13 = 2 * (rx * rz + rw * ry);
    const m21 = 2 * (rx * ry + rw * rz), m22 = 1 - 2 * (rx * rx + rz * rz);
    const m31 = 2 * (rx * rz - rw * ry), m33 = 1 - 2 * (rx * rx + ry * ry);
    const m23c = m23 < -1 ? -1 : m23 > 1 ? 1 : m23;
    const ex = Math.asin(-m23c);
    let ey: number, ez: number;
    if (Math.abs(m23c) < 0.9999999) {
      ey = Math.atan2(m13, m33);
      ez = Math.atan2(m21, m22);
    } else {
      ey = Math.atan2(-m31, m11);
      ez = 0;
    }
    const k = a.carryBlend;
    if (k < 1 || frameCut || m.track.jumped || !a.headLag.valid) resetCling(cling, a.slot);
    G_ARGS[0] = ey; G_ARGS[1] = ex; G_ARGS[2] = ez; G_ARGS[3] = dt;
    stepClingAt(cling, a.slot, G_ARGS);
    const co = a.slot * 3;
    // Compose YXZ quaternion from (cx=out[co+1], cy=out[co], cz=out[co+2]).
    const hx = cling.out[co + 1] * 0.5, hy = cling.out[co] * 0.5, hz = cling.out[co + 2] * 0.5;
    const c1 = Math.cos(hx), s1 = Math.sin(hx), c2 = Math.cos(hy), s2 = Math.sin(hy), c3 = Math.cos(hz), s3 = Math.sin(hz);
    const q1x = s1 * c2 * c3 + c1 * s2 * s3;
    const q1y = c1 * s2 * c3 - s1 * c2 * s3;
    const q1z = c1 * c2 * s3 - s1 * s2 * c3;
    const q1w = c1 * c2 * c3 + s1 * s2 * s3;
    const ax0 = motherP[0] + vx, ay0 = motherP[1] + vyW, az0 = motherP[2] + vzW;
    G_ARGS[0] = ax0; G_ARGS[1] = ay0; G_ARGS[2] = az0;
    G_ARGS[3] = motherP[0]; G_ARGS[4] = motherP[1]; G_ARGS[5] = motherP[2]; G_ARGS[6] = cling.lag[co];
    clingRootAt(G_ARGS, CLING_OUT, 0);
    const gx = CLING_OUT[0], gy = CLING_OUT[1], gz = CLING_OUT[2];
    e.reference[0] = (a.bx - m.bx) * (1 - k) + ax0 * k;
    e.reference[1] = (a.by - m.by) * (1 - k) + ay0 * k;
    e.reference[2] = (a.bz - m.bz) * (1 - k) + az0 * k;
    const ddx = a.rs[0].x - gx, ddy = a.rs[1].x - gy, ddz = a.rs[2].x - gz;
    if (k < 1 || frameCut || m.track.jumped || !a.headLag.valid || ddx * ddx + ddy * ddy + ddz * ddz > 0.16) { a.rs[0].x = gx; a.rs[1].x = gy; a.rs[2].x = gz; a.rs[0].v = a.rs[1].v = a.rs[2].v = 0; }
    else {
      G_ARGS[2] = dt;
      G_ARGS[0] = gx; G_ARGS[1] = 0.04; springStepAt(a.rs[0], G_ARGS);
      G_ARGS[0] = gy; G_ARGS[1] = 0.06; springStepAt(a.rs[1], G_ARGS);
      G_ARGS[0] = gz; G_ARGS[1] = 0.04; springStepAt(a.rs[2], G_ARGS);
    }
    const tx = m.bx + a.rs[0].x, ty = m.by + a.rs[1].x, tz = m.bz + a.rs[2].x;
    if (k < 1) {
      Q.set(q1x, q1y, q1z, q1w);
      const q0 = Q3.set(a.bodyQ[0], a.bodyQ[1], a.bodyQ[2], a.bodyQ[3]);
      q0.slerp(Q, k);
      a.bx += (tx - a.bx) * k; a.by += (ty - a.by) * k; a.bz += (tz - a.bz) * k;
      a.bodyQ[0] = q0.x; a.bodyQ[1] = q0.y; a.bodyQ[2] = q0.z; a.bodyQ[3] = q0.w;
    } else {
      a.bx = tx; a.by = ty; a.bz = tz;
      a.bodyQ[0] = q1x; a.bodyQ[1] = q1y; a.bodyQ[2] = q1z; a.bodyQ[3] = q1w;
    }
    a.x = a.bx; a.z = a.bz; a.heading = m.heading;
  }

  function clearRider(a: Anim, m: Anim) {
    const e = a.envelope, scale = m.morph.scale;
    for (let i = B.hips; i <= B.chest; i++) {
      boneWorldAt(m.fk, m.bodyQ, atLift(m), i, TP, TQ4);
      e.axis.set(TP, i * 3);
      const o = i * 3;
      if (i < B.chest) e.radii[i] = 0.15 * m.morph.size * Math.max(scale[o], scale[o + 2], scale[o + 3], scale[o + 5]) + 0.04 * a.morph.size + 0.002;
    }
    boneWorldAt(a.fk, a.bodyQ, atLift(a), B.hips, TP, TQ4);
    for (let i = 0; i < 3; i++) e.reference[i] += TP[i];
    e.point[0] = a.bx - m.bx + TP[0]; e.point[1] = a.by - m.by + TP[1]; e.point[2] = a.bz - m.bz + TP[2];
    constrainRider(e, a.rs);
    a.bx = a.x = m.bx + e.point[0] - TP[0]; a.by = m.by + e.point[1] - TP[1]; a.bz = a.z = m.bz + e.point[2] - TP[2];
  }

  function finishAnim(a: Anim) {
    // Skin, head position, pick volume.
    writeSkinAt(a.fk, a.morph, a.bodyQ, at(a), mats.data, a.slot * K_ROW_TEXELS * 4, a.out);
    boneWorldAt(a.fk, a.bodyQ, at(a), K_B_HEAD, TP, TQ4);
    const hx = TP[0], hy = TP[1] + 0.07 * a.morph.size * a.morph.headScale, hz = TP[2];
    a.head.x = hx; a.head.y = hy; a.head.z = hz;
    boneWorldAt(a.fk, a.bodyQ, at(a), K_B_CHEST, TP, TQ4);
    const s = a.morph.size;
    const tpy = TP[1] + 0.2 * s;
    a.top = hy > tpy ? hy : tpy;
    const px = (TP[0] + hx) * 0.5, py = (TP[1] + hy) * 0.5 - 0.05 * s, pz = (TP[2] + hz) * 0.5;
    const sx = 0.42 * s, sy = 0.5 * s, pp = a.ca.pickPrev;
    const dx = px - pp[0], dy = py - pp[1], dz = pz - pp[2];
    if (dx > 1e-4 || dx < -1e-4 || dy > 1e-4 || dy < -1e-4 || dz > 1e-4 || dz < -1e-4 || sx !== pp[3] || sy !== pp[4]) {
      pp[0] = px; pp[1] = py; pp[2] = pz; pp[3] = sx; pp[4] = sy;
      a.pick.position.x = px; a.pick.position.y = py; a.pick.position.z = pz;
      a.pick.scale.x = sx; a.pick.scale.y = sy; a.pick.scale.z = sx;
      a.pick.updateMatrix(); a.pick.updateMatrixWorld();
    }
  }

  // Props (fruit, meat, branches) attached to hands/mouth.
  const downAxis = new THREE.Vector3(0, -1, 0), dragAxis = new THREE.Vector3();
  function rainContact(a: Anim) {
    const c = a.cues, size = a.morph.size;
    if (!c.rain.active || c.phase === 'done' || a.clip === 'drum' || a.carry || a.holds || SC[SC_CUR_DT] <= 0) return;
    if (a.out.propR === PROP.branch && !c.released) {
      boneWorldAt(a.fk, a.bodyQ, at(a), B.fingR, TP, TQ4);
      const d = c.drop, len = 0.925 * size;
      d[0] = TP[0]; d[1] = TP[1]; d[2] = TP[2];
      let horiz = len;
      for (let i = 0; i < 3; i++) {
        const x = d[0] - horiz * Math.sin(a.heading), z = d[2] - horiz * Math.cos(a.heading);
        const y = surface(ctx, x, z) + 0.025;
        const dy = _clamp((y - d[1]) / len, -1, 1);
        horiz = len * Math.sqrt(1 - dy * dy);
        dragAxis.set(-horiz * Math.sin(a.heading), dy * len, -horiz * Math.cos(a.heading)).normalize();
      }
      d[1] += Math.max(0, surface(ctx, d[0] + dragAxis.x * len, d[2] + dragAxis.z * len) + 0.01 - d[1] - dragAxis.y * len);
      Q.setFromUnitVectors(downAxis, dragAxis).toArray(d, 3);
      // Per-actor dragged tip from rotating (0, -len, 0) by this actor's own drop quaternion d[3..6].
      const qx = d[3], qy = d[4], qz = d[5], qw = d[6];
      a.ap.dragTipX = d[0] + 2 * (qw * qz - qx * qy) * len;
      a.ap.dragTipZ = d[2] - 2 * (qy * qz + qw * qx) * len;
      a.ap.dragFrame = frameNo;
    }
    boneWorldAt(a.fk, a.bodyQ, at(a), B.handR, TP, TQ4);
    rainEdge(c, a.id, TP[0], TP[1] - 0.055 * size, TP[2], size, ctx, a.visible);
  }
  function put(a: Anim, bone: number, kind: number) {
    const s = a.morph.size;
      boneWorldAt(a.fk, a.bodyQ, at(a), bone, TP, TQ4);
      Q.set(TQ4[0], TQ4[1], TQ4[2], TQ4[3]);
      V.set(0, -0.03 * s, -0.012 * s).applyQuaternion(Q);
      props.add(kind, TP[0] + V.x, TP[1] + V.y, TP[2] + V.z, Q, s);
  }
  function emitProps(a: Anim) {
    const pose = a.out;
    const s = a.morph.size;
    const cue = a.cues, drop = cue.drop;
    if (cue.rain.active && cue.phase !== 'done' && (pose.propR === PROP.branch || cue.released) && drop[3] ** 2 + drop[4] ** 2 + drop[5] ** 2 + drop[6] ** 2 > 0.5) {
      const age = Math.max(0, cue.rain.time - 0.67), scale = 1 - _smoothstep(0.38, 0.53, age);
      Q.fromArray(drop, 3);
      props.add(PROP.branch, drop[0], Math.max(surface(ctx, drop[0], drop[2]) + 0.03, drop[1] - 4.9 * age * age), drop[2], Q, s * scale);
    } else if (pose.propR && (!cue.rain.active || a.clip === 'drum')) put(a, B.fingR, pose.propR);
    if (pose.propL) put(a, B.fingL, pose.propL);
    if (a.chimp.carryingMeat > 0.05 && !cue.rain.active && !pose.propR && a.clip !== 'sleep') put(a, B.fingR, PROP.meat);
    const stick = a.elevated > 0.5 && !a.cr.onBranch && a.carry === 0 && a.clip !== 'climb' && a.clip !== 'clingTrunk' && a.clip !== 'sleep' && a.clip !== 'nestBuild';
    if (!stick && !(a.cr.gm > 0.02)) return;
    // Stage W11: the branch prop is drawn as a limb of its tree: tapered, in the colour the tree's limbs read as (the
    // environment's, when it draws this tree), and joined to it. It was a level log of one thickness, near black
    // beside the mossy limbs, ending in the air at both ends.
    const tree = treeFor(a);
    if (!(tree && ctx.barkColor && ctx.barkColor(tree.id, BARK))) BARK.copy(BARK_FAR);
    if (stick) {
      // Under an animal in a tree with no drawn limbs: a branch from the bark out under it and 0.6 body lengths on,
      // thick end at the trunk (it was 2.2 body lengths of log centred near the animal, touching nothing).
      const yaw = tree ? Math.atan2(a.bx - tree.position[0], a.bz - tree.position[2]) : a.heading, y = a.by - 0.03 * s;
      const ux = Math.sin(yaw), uz = Math.cos(yaw);
      let from = 1.6 * s;
      if (tree) { trunkPoint(tree, y, T4b); from = Math.max(0.3 * s, _hyp2(a.bx - T4b.x, a.bz - T4b.z) - T4b.w * 0.85); }
      // (0.06 body lengths thick under the animal, as the log was.)
      const len = from + 0.6 * s, r0 = 0.06 * s / (1 - (1 - LIMB_TIP) * from / len);
      props.limb(a.bx - ux * from, y, a.bz - uz * from, a.bx + ux * 0.6 * s, y, a.bz + uz * 0.6 * s, r0, BARK);
    }
    // Stage W9: the bough this animal hosts (a pair, a chain, or its own lying body), along its eased extent. Stage
    // W11: two tapered halves that fork at the host's seat, their tops level with it, and where the fork does not lie
    // in a limb the environment draws, a stem from the nearest such limb or from the bark (perch.ts boughStem).
    if (a.cr.gm > 0.02) {
      const r = Math.min(a.cr.gr, (a.cr.lies ? BOUGH_R_LIE : BOUGH_R) * s), fy = a.cr.gy - 0.8 * r, ux = Math.cos(a.cr.gyaw), uz = -Math.sin(a.cr.gyaw);
      const e0 = a.cr.g0 - a.cr.gm, e1 = a.cr.g1 + a.cr.gm, lift = (1 - LIMB_TIP) * r;
      props.limb(a.cr.gx, fy, a.cr.gz, a.cr.gx + ux * e1, fy + lift, a.cr.gz + uz * e1, r, BARK);
      props.limb(a.cr.gx, fy, a.cr.gz, a.cr.gx + ux * e0, fy + lift, a.cr.gz + uz * e0, r, BARK);
      if (tree) {
        const limb = !!ctx.limbNear?.(tree.id, a.cr.gx, fy, a.cr.gz, T4) && T4.w > 0 && Number.isFinite(T4.x + T4.y + T4.z + T4.w);
        trunkPoint(tree, fy, T4b);
        a.cr.gJoin = boughStem(a.cr.gx, fy, a.cr.gz, r, limb, T4.x, T4.y, T4.z, T4.w, T4b.x, T4b.z, T4b.w, STEM);
        // (The stem grows in with the bough: its base radius follows the eased end margin.)
        if (a.cr.gJoin !== 0) props.limb(STEM[0], STEM[1], STEM[2], a.cr.gx, fy, a.cr.gz, STEM[3] * Math.min(1, a.cr.gm / (BOUGH_MARGIN * s)), BARK);
      } else a.cr.gJoin = -1;
    }
  }
  const BARK = new THREE.Color(), BARK_FAR = new THREE.Color('#5f6442'), STEM = new Float64Array(4);

  const actorIds = new Uint8Array(CAPACITY), placedIds = new Uint8Array(CAPACITY);
  const order = new Array<Anim>(CAPACITY);
  const branchShift = new Float64Array(CAPACITY * 3);
  const branchShiftFrame = new Int32Array(CAPACITY).fill(-1);
  const appliedBranchShift = new Float64Array(CAPACITY * 3);
  const appliedBranchShiftFrame = new Int32Array(CAPACITY).fill(-1);
  let orderCount = 0;
  let plantMinPx = 45;
  /** Apply the current frame's WoodQueries.branchOffset once to animal h's support frame & non-persistent bough origin (zero alloc). */
  function ensureBranchOffset(h: Anim): void {
    const sl = h.slot;
    if (branchShiftFrame[sl] === frameNo) return;
    branchShiftFrame[sl] = frameNo;
    const o = sl * 3;
    branchShift[o] = 0; branchShift[o + 1] = 0; branchShift[o + 2] = 0;
    if (!ctx.branchOffset || !h.branch.valid || h.cr.ownFrame !== frameNo) return;
    const ox0 = h.branch.top.x, oy0 = h.branch.top.y, oz0 = h.branch.top.z;
    if (!applyBranchOffset(h.branch, h.branch.tree, h.id, h.branch.u, ctx.branchOffset, BRANCH_SCRATCH)) return;
    const dx = h.branch.top.x - ox0, dy = h.branch.top.y - oy0, dz = h.branch.top.z - oz0;
    branchShift[o] = dx; branchShift[o + 1] = dy; branchShift[o + 2] = dz;
    if (h.cr.gFrame === frameNo) {
      h.cr.gx += dx; h.cr.gy += dy; h.cr.gz += dz;
    }
  }
  /** Non-destructively apply this frame's branchOffset to animal a's deflected support, hosted bough, and rendered body, recording the exact applied body displacement for put-down rest seeding. */
  function applyBranchDeflection(a: Anim): void {
    const sl = a.slot, ao = sl * 3;
    appliedBranchShiftFrame[sl] = frameNo;
    appliedBranchShift[ao] = 0; appliedBranchShift[ao + 1] = 0; appliedBranchShift[ao + 2] = 0;
    if (a.branch.valid && a.cr.ownFrame === frameNo) ensureBranchOffset(a);
    if (!a.cr.onBranch || (a.carry !== 0 && !a.putDown)) return;
    const src = a.cr.seatHost >= 0 ? (anims.get(a.cr.seatHost) ?? a) : a;
    ensureBranchOffset(src);
    const so = src.slot * 3;
    let w = 1;
    if (a.trunkK > 1e-3 && a.chimp.action !== 'climb') {
      let lt = (a.y - 0.3) / 0.7; if (lt < 0) lt = 0; else if (lt > 1) lt = 1;
      const low = 1 - lt * lt * (3 - 2 * lt);
      let kt = a.trunkK; if (kt < 0) kt = 0; else if (kt > 1) kt = 1;
      const ks = kt * kt * (3 - 2 * kt);
      w = 1 - (ks > low ? ks : low);
    }
    const dx = branchShift[so] * w, dy = branchShift[so + 1] * w, dz = branchShift[so + 2] * w;
    appliedBranchShift[ao] = dx; appliedBranchShift[ao + 1] = dy; appliedBranchShift[ao + 2] = dz;
    a.bx += dx;
    a.by += dy;
    a.baseBy += dy;
    a.bz += dz;
  }
  /** Shared pre-env frame advance (Phase A when collectSupports runs, else Phase B update-only): timing, roster, paths, drawn act, carry, layout, motion, rest-frame placement & transfer (ZERO FK, ZERO camera, ZERO branchOffset). */
  function preparePreFK(frame: CreatureFrame) {
    const dt = _clamp(frame.dt, 0, 0.1);
    SC[SC_CUR_SIM_RATE] = frame.simRate;
    SC[SC_CUR_SET_RATE] = frame.playbackRate;
    SC[SC_CUR_DT] = dt;
    SC[SC_DT] = dt;
    SC[SC_SUB_TICK] = frame.subTick ?? 0;
    curEpoch = frame.epoch ?? 0;
    const daylight = _clamp(frame.daylight, 0, 1);
    SC[SC_CUR_DAYLIGHT] = daylight;
    const q = frame.quality ?? 'high';
    plantMinPx = q === 'high' ? 45 : q === 'medium' ? 135 : 0;
    frameNo++;
    const animRate = _clamp(Math.sqrt(Math.max(1, frame.simRate) / 60), 1, 3);
    const dtAnim = dt * animRate;
    SC[SC_ANIM_RATE_NOW] = animRate;
    SC[SC_DT_ANIM] = dtAnim;
    SC[SC_ANIM_CLOCK] += dtAnim;
    const now = frame.elapsed;
    SC[SC_NOW] = now;
    frameCut = frame.cut === true || frame.dt > 0.25 || now < SC[SC_LAST_ELAPSED] || world.time < SC[SC_LAST_WORLD];
    SC[SC_LAST_WORLD] = world.time;
    SC[SC_LAST_ELAPSED] = now;
    SC[SC_STATE_CLOCK] += dt;
    syncRoster();
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.ap.appearanceAt < 0) { updateAppearance(a); a.ap.appearanceAt = now; }
    }
    interpolateAll();
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      readDrawnLocal(a);
      const onWay = DRAWN.way >= Way.going;
      a.act = onWay ? 'travel' : DRAWN.action; a.actTarget = onWay ? -1 : DRAWN.targetId;
      a.way = DRAWN.way === Way.walking && a.fastGait ? Way.going : DRAWN.way;
      a.tagWay = a.cr.clamber && a.way === Way.none && a.carry === 0 && a.cr.seatHost >= 0 && a.cr.seatHost !== a.id && BODY_SIGN[a.chimp.action] === 'stay' ? Way.going : a.way;
    }
    // Resolve carry state once per frame (used identically by Phase A SupportLoads and Phase B update).
    const curSimRate = SC[SC_CUR_SIM_RATE];
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      const mode = carryMode(a);
      if (mode !== 0) { a.carry = mode; a.carryBlend = Math.min(1, a.carryBlend + dt / 0.4); a.putDown = false; }
      else {
        if (a.carry !== 0 && !a.putDown && a.chimp.alive && curSimRate <= K_ABOUT_MAX_RATE) startPutDown(a);
        a.carryBlend = Math.max(0, a.carryBlend - dt / 0.4);
        if (a.carryBlend <= 0) { a.carry = 0; a.carrierId = -1; a.putDown = false; }
      }
      if (frameCut || a.track.jumped || a.ap.riding !== a.carrierId || a.ap.riderMode !== a.carry) a.ap.cutFrame = frameNo;
    }
    // Pairings from actions and targets.
    pairCount = 0; receiver.fill(0);
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      a.paired = false;
      a.pairClip = null;
      a.partnerId = -1;
      a.headingTarget = NaN;
      a.holds = false;
      a.cr.holdsBack = false;
      a.cr.nursed = false;
      a.ap.bears = 0;
      a.tx = a.cr.deadDrop ? a.cr.dropX : a.track.x;
      a.tz = a.cr.deadDrop ? a.cr.dropZ : a.track.z;
    }
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.carry === 0 || a.carrierId < 0) continue;
      const m = anims.get(a.carrierId);
      if (!m) continue;
      m.holds = true; m.ap.bears |= a.carry;
      if (a.carry === 2) m.cr.holdsBack = true;
      if (a.chimp.alive && a.act === 'nurse') m.cr.nursed = true;
    }
    G_ARGS[0] = playback.renderT; G_ARGS[1] = dt; G_ARGS[2] = paramsOf(world).snakeAlarmRangeM;
    collectCuesAt(world, animList, anims, G_ARGS, ctx.groundHeight, frameCut, curSimRate <= K_ABOUT_MAX_RATE);
    for (let i = 0; i < animList.length; i++) pairingFor(animList[i]);
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.cues.roll.stamp === frameNo) continue;
      a.cues.roll.partner = -1; a.cues.roll.arc = 0;
    }
    actorIds.fill(0);
    for (let i = 0; i < pairCount; i++) actorIds[pairings[i].a.slot] = 1;
    for (let i = 0; i < pairCount; i++) {
      const p = pairings[i];
      if (p.clipB === 'groomee' && p.roleB !== GROOMEE.sit && actorIds[p.b.slot]) p.roleB = GROOMEE.sit;
    }
    placedIds.fill(0);
    contactPairs.fill(0);
    SP.n = 0;
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      const c = a.chimp;
      a.cr.up = a.carry === 0 && c.alive && a.track.y > 0.3 && a.act !== 'climb' && a.act !== 'nest' && c.action !== 'climb' && c.action !== 'dead' && !a.onTrunk && !(Math.abs(a.track.vy) / 3600 > PATH_MOVING_MPS);
    }
    for (let i = 0; i < pairCount; i++) {
      const p = pairings[i], a = p.a, b = p.b;
      a.paired = true; a.partnerId = b.id; if (p.kind !== 'play') a.role = p.roleA; a.pairClip = p.clipA;
      if (p.clipB) { b.paired = true; b.partnerId = a.id; }
      else if (b.partnerId < 0) b.partnerId = a.id;
      if (p.sep < 0.3) contactPairs[a.slot * CAPACITY + b.slot] = contactPairs[b.slot * CAPACITY + a.slot] = 1;
      if (p.kind === 'lap') continue; // the infant is on her body: nothing to lay out
      const placeB = !!p.clipB && !actorIds[b.slot] && !placedIds[b.slot];
      if (placedIds[a.slot]) continue;
      placedIds[a.slot] = 1;
      if (placeB) placedIds[b.slot] = 1;
      const crown = a.cr.up && b.cr.up && SP.n < SP.a.length ? treeFor(a) : null;
      if (crown && crown === treeFor(b)) {
        p.tree = true; p.placeB = placeB;
        SP.a[SP.n] = a.slot; SP.b[SP.n] = b.slot; SP.sep[SP.n] = p.sep * (a.morph.size + b.morph.size); SP.n++;
        slotAnim[a.slot] = a; slotAnim[b.slot] = b;
        continue;
      }
      const ax = a.track.x, az = a.track.z, bx = b.track.x, bz = b.track.z;
      let dx = bx - ax, dz = bz - az;
      let d = Math.sqrt(dx * dx + dz * dz);
      if (d < 1e-3) { const h = a.heading; dx = Math.sin(h); dz = Math.cos(h); d = 1; }
      dx /= d; dz /= d;
      if (p.kind === 'play') {
        const turn = 0.35 * a.cues.roll.arc, old = dx;
        dx = old * Math.cos(turn) + dz * Math.sin(turn); dz = dz * Math.cos(turn) - old * Math.sin(turn);
      }
      const sep = p.sep * (a.morph.size + b.morph.size);
      if (d < 2.6 || p.clipB) {
        const mx = (ax + bx) / 2, mz = (az + bz) / 2;
        const wa = b.morph.size / (a.morph.size + b.morph.size);
        if (placeB) { a.tx = mx - dx * sep * wa; a.tz = mz - dz * sep * wa; b.tx = mx + dx * sep * (1 - wa); b.tz = mz + dz * sep * (1 - wa); }
        else { a.tx = bx - dx * sep; a.tz = bz - dz * sep; }
        const face = Math.atan2(dx, dz);
        a.headingTarget = face;
        if (placeB) b.headingTarget = face + p.bHeading;
      }
    }
    layoutCrowns();
    separate();
    if (world.parties.length > 0 || patrolParties.size > 0) phasedParties(world.parties, patrolParties);
    if (patrolParties.size > 0) for (let i = 0; i < animList.length; i++) resolvePatrol(animList[i]);
    else for (let i = 0; i < animList.length; i++) if (animList[i].pCode !== PatrolCode.none) resolvePatrol(animList[i]);
    const pbRate = SC[SC_PB_RATE];
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      const c = a.chimp;
      const rel = c.alive && releasing(a);
      const drummer = c.alive && c.vocal === 'drum' && a.elevated < 0.5 && (c.action === 'call' || (rel && c.action === 'display' && Math.sqrt(a.track.vx * a.track.vx + a.track.vz * a.track.vz) * pbRate < 0.1 * a.morph.size));
      a.drumTree = drummer ? drumTree(a, rel ? RELEASE_DRUM_REACH * a.morph.size : 0) : -1;
      if (a.chimp.alive && (a.act === 'drink' || (a.chimp.action === 'drink' && a.way >= Way.going)) && a.carry === 0 && a.elevated < 0.5) drinkSpot(a);
    }
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.partnerId >= 0 || a.actTarget < 0 || a.actTarget === a.id) continue;
      const b = anims.get(a.actTarget);
      if (!b) continue;
      const bdx = b.x - a.x, bdz = b.z - a.z;
      if (bdx * bdx + bdz * bdz < 196) a.partnerId = b.id;
    }
    // Freeze the last drawn targets before any FK, placement or morph is advanced.
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i], gm = a.slot * 4;
      groomMeta[gm + 3] = 0;
      if (!a.paired || (a.act !== 'groom' && a.pairClip !== 'groom') || frameCut || a.track.jumped) continue;
      const b = anims.get(a.partnerId);
      if (b && b.lastSkinFrame === frameNo - 1 && !b.track.jumped &&
          (!b.carry || (a.role === GROOM_LAP && b.carrierId === a.id))) {
        groomMeta[gm] = b.bx; groomMeta[gm + 1] = b.by; groomMeta[gm + 2] = b.bz; groomMeta[gm + 3] = b.morph.size;
        const joints = groomTargets[a.slot].joints, bp = b.fk.p, bq = b.bodyQ, blift = b.lift;
        for (let gi = 0; gi < GROOM_BONES.length; gi++) {
          const bo = 3 * GROOM_BONES[gi];
          ROT_IN[0] = bp[bo]; ROT_IN[1] = bp[bo + 1] + blift; ROT_IN[2] = bp[bo + 2];
          _rotQ(bq, joints, gi * 3);
        }
      }
    }
    let nOrder = 0;
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < animList.length; i++) {
        const a = animList[i];
        const group = a.carry !== 0 ? 2 : receiver[a.slot] ? 0 : 1;
        if (group === pass) order[nOrder++] = a;
      }
    }
    orderCount = nOrder;
    // Per-animal pre-FK placement & transfer pass (zero FK, zero camera).
    const stateClock = SC[SC_STATE_CLOCK];
    const dimK = 1 - Math.exp(-5 * dt);
    for (let i = 0; i < nOrder; i++) {
      const a = order[i];
      const carried = a.carry !== 0;
      const c = a.chimp;
      if (now - a.ap.appearanceAt > 2 || a.ap.appearanceAt < 0) {
        const ca = a.ca;
        const fur = c.appearance ? c.appearance.fur : ca.h1;
        const light = c.appearance ? c.appearance.face : ca.h2;
        const age = c.age ?? 20, inj = c.injury ?? 0;
        if (ca.appAge !== age || ca.appInj !== inj || ca.appFur !== fur || ca.appFace !== light || ca.appStage !== c.stage || ca.appSex !== c.sex) updateAppearance(a);
        a.ap.appearanceAt = now;
      }
      if (stateClock >= a.ap.stateAt) {
        const tg = a.tg;
        if (c.alive) {
          if (debug.body || trackE) bodyChannels(c, debug.body ? debug.body(c) : bodyStateOf(world, c), world.time, tg);
          else {
            const h0 = c.hunger ?? 0.3, fill = 1 - (h0 < 0 ? 0 : h0 > 1 ? 1 : h0);
            const gut = fill >= 0.7 ? (fill - 0.7) / 0.3 : (fill - 0.7) / 0.7;
            const pregD = c.pregnancy ?? 0;
            let preg = 0;
            if (pregD > 0) { let pt = (pregD / 227 - 0.25) / 0.75; if (pt < 0) pt = 0; else if (pt > 1) pt = 1; preg = 0.8 * pt * pt * (3 - 2 * pt); }
            const b0 = gut + preg; tg.belly = b0 < -1 ? -1 : b0 > 1.8 ? 1.8 : b0;
            const hp = ((c.health ?? 1) - 0.9) / 0.5, f0 = (hp < -1 ? -1 : hp > 0 ? 0 : hp) + 0.5 * gut;
            tg.flank = f0 < -1 ? -1 : f0 > 1 ? 1 : f0;
            const sl0 = 1 - (c.energy ?? 1); tg.sleepy = sl0 < 0 ? 0 : sl0 > 1 ? 1 : sl0;
            let lt = (tg.sleepy - 0.45) / 0.40; if (lt < 0) lt = 0; else if (lt > 1) lt = 1;
            tg.lid = K_LID_MAX * lt * lt * (3 - 2 * lt);
            let st = ((c.stress ?? 0) - 0.3) / 0.5; if (st < 0) st = 0; else if (st > 1) st = 1;
            const aState = 0.6 * st * st * (3 - 2 * st);
            const aFloor = c.mood === 'aggressive' ? 0.6 : c.mood === 'excited' ? 0.3 : 0;
            const ar = aState > aFloor ? aState : aFloor;
            tg.arousal = ar < 0 ? 0 : ar > 1 ? 1 : ar;
            tg.fear = c.mood === 'fearful' && c.action !== 'alarm' ? 1 : 0;
            const lc = c.lastConflict, hsl = lc && !lc.won ? world.time - lc.time : -1;
            tg.scratch = 1 + 2 * tg.arousal + (hsl >= 0 && hsl < 10 / 60 ? 2.5 : 0);
            let yt = (tg.sleepy - 0.35) / 0.50; if (yt < 0) yt = 0; else if (yt > 1) yt = 1;
            tg.yawn = 1 + 6 * yt * yt * (3 - 2 * yt);
          }
        } else { tg.arousal = 0; tg.fear = 0; tg.lid = 0; tg.sleepy = 0; tg.scratch = 1; tg.yawn = 1; }
        if (a.ap.stateAt < 0) { const ch = a.ch; ch.belly = tg.belly; ch.flank = tg.flank; ch.lid = tg.lid; ch.arousal = tg.arousal; ch.fear = tg.fear; }
        let hs = Math.imul((a.slot | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(91 + 0x632be5ab, 0xc2b2ae35);
        hs ^= hs >>> 15; hs = Math.imul(hs, 0x2c1b3c6d); hs ^= hs >>> 12; hs = Math.imul(hs, 0x297a2d39); hs ^= hs >>> 15;
        a.ap.stateAt = stateClock + 0.8 + 0.4 * ((hs >>> 0) / 4294967296);
      }
      if (!carried || a.carryBlend < 1) updateMotion(a);
      if (!c.alive || c.action === 'dead') {
        const since = c.deathTime != null ? world.time - c.deathTime : (Number.isNaN(a.ap.deadAt) ? (a.ap.deadAt = world.time, 0) : world.time - a.ap.deadAt);
        if (c.remains !== undefined) a.fade = c.remains === 'body' ? 0 : _damp(a.fade, 1, 0.8, dt);
        else if (a.carry !== 0 && a.cr.deadCarried) a.fade = 0;
        else if (a.cr.deadDrop) a.fade = _damp(a.fade, _smoothstep(DEAD_VISIBLE_HOURS - 4, DEAD_VISIBLE_HOURS, since), 0.8, dt);
        else a.fade = _smoothstep(DEAD_VISIBLE_HOURS - 4, DEAD_VISIBLE_HOURS, since);
      } else { a.fade = 0; a.ap.deadAt = NaN; }
      const dimTarget = frame.highlightTroopId != null && c.troopId !== frame.highlightTroopId ? 0.75 : 0;
      a.dim += (dimTarget - a.dim) * dimK;
      a.troopColor = troopColor.get(c.troopId) ?? '#cccccc';
      const cut = a.ap.cutFrame === frameNo || frameCut || a.track.jumped || a.ap.riding !== a.carrierId || a.ap.riderMode !== a.carry;
      if (cut) {
        a.ap.cutFrame = frameNo;
        a.headLag.valid = false; clearCover(a);
        clearRotInertia(a.rotInert); resetGaze(a.gaze); a.ap.gazeYawInit = false;
        a.cr.leapActive = false; land.depth[a.slot] = 0; land.t[a.slot] = 0; a.ca.gCacheEp = -1;
      }
      if (beginContactFrame(a.cc, curEpoch, cut)) {
        resetGirdle(a.girdle);
        for (let l = 0; l < 4; l++) resetLock(a.locks[l]);
        a.ap.stanceMask = 0; a.ap.stanceEnded = 0; a.ap.replanMask = 0; a.drop = 0; a.ca.gCacheEp = -1;
      }
      a.ap.riding = a.carrierId; a.ap.riderMode = a.carry;
      if (carried) { a.cr.clamber = false; a.cr.clamberK = 0; if (a.putDown) placeGrounded(a); }
      else placeGrounded(a);
      prepareTransfer(a, cut);
    }
  }
  function update(frame: CreatureFrame) {
    if (disposed) return;
    const usedPhaseA = phaseAPrepared && phaseAFrame === frameNo && (frame.serial === undefined || frame.serial === supportsSerial);
    phaseAPrepared = false;
    if (!usedPhaseA) preparePreFK(frame);
    const dt = SC[SC_DT], daylight = SC[SC_CUR_DAYLIGHT], now = SC[SC_NOW], q = frame.quality ?? 'high';
    const cam = frame.camera;
    {
      const cp = cam.position, cq = cam.quaternion, cs = cam.scale, pm = cam.projectionMatrix.elements;
      if (cam.parent !== null || cp.x !== CAM_PREV[0] || cp.y !== CAM_PREV[1] || cp.z !== CAM_PREV[2] ||
          cq.x !== CAM_PREV[3] || cq.y !== CAM_PREV[4] || cq.z !== CAM_PREV[5] || cq.w !== CAM_PREV[6] ||
          cs.x !== CAM_PREV[7] || cs.y !== CAM_PREV[8] || cs.z !== CAM_PREV[9] ||
          pm[0] !== CAM_PREV[10] || pm[5] !== CAM_PREV[11] || pm[10] !== CAM_PREV[12] || pm[14] !== CAM_PREV[13]) {
        cam.updateMatrixWorld();
        projView.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
        frustum.setFromProjectionMatrix(projView);
        CAM_PREV[0] = cp.x; CAM_PREV[1] = cp.y; CAM_PREV[2] = cp.z;
        CAM_PREV[3] = cq.x; CAM_PREV[4] = cq.y; CAM_PREV[5] = cq.z; CAM_PREV[6] = cq.w;
        CAM_PREV[7] = cs.x; CAM_PREV[8] = cs.y; CAM_PREV[9] = cs.z;
        CAM_PREV[10] = pm[0]; CAM_PREV[11] = pm[5]; CAM_PREV[12] = pm[10]; CAM_PREV[13] = pm[14];
      }
    }
    const viewH = view.h || 800;
    frame.viewW = view.w; frame.viewH = view.h;
    const rw = frame.rain * 1.25;
    const wetTgt = rw < 0 ? 0 : rw > 1 ? 1 : rw;
    const curWet = mats.uniforms.uWet.value;
    if (curWet !== wetTgt) {
      let nw = curWet + (wetTgt - curWet) * (1 - Math.exp(-0.6 * dt));
      if (Math.abs(wetTgt - nw) < 1e-6) nw = wetTgt;
      mats.uniforms.uWet.value = nw;
    }
    mats.uniforms.uTime.value = now;
    const closeTgt = frame.closeView ? 1 : 0;
    let ck = SC[SC_CLOSE_K];
    if (ck !== closeTgt) {
      ck += (closeTgt - ck) * (1 - Math.exp(-3 * dt));
      if (Math.abs(closeTgt - ck) < 1e-6) ck = closeTgt;
      SC[SC_CLOSE_K] = ck;
    }
    const keyHeight = key instanceof THREE.DirectionalLight
      ? (key.position.y - key.target.position.y) / Math.max(0.001, key.position.distanceTo(key.target.position)) : 1;
    if (lightPrev[0] !== daylight || lightPrev[1] !== ck || lightPrev[2] !== frame.rain || lightPrev[3] !== keyHeight) {
      CL_ARGS[0] = daylight; CL_ARGS[1] = ck; CL_ARGS[2] = frame.rain; CL_ARGS[3] = keyHeight;
      setChimpLightAt(mats.uniforms, CL_ARGS, lightPrev);
    }

    if (c3Binder && c3ManifestMode === 'v2') {
      if (c3Binder.promoteAll(heroLodBusy(animList)) > 0) c3FacsActive = hasPromotedV2();
      if (c3Binder.tierMix.value < 1) c3Binder.step(dt);
    }
    const a0 = perf.on ? perfNow() : 0;
    stepAnimals(frame, cam, orderCount, viewH);

    for (let i = 0; i < pairCount; i++) {
      const p = pairings[i];
      if (p.kind !== 'groom' && p.kind !== 'lap') continue;
      linkPalms(p.a, p.b);
      if (p.clipB === 'groom') linkPalms(p.b, p.a);
    }

    // A level change draws both meshes for LOD_FADE seconds (G5 D7).
    snapshot.count = 0;
    for (let i = 0; i < CAPACITY; i++) {
      const row = proxies[i], a = anims.get(row.id);
      if (a && a.slot === i && a.fade <= 0.5 && a.posed >= 0) snapshot.rows[snapshot.count++] = row;
    }
    snapshot.serial++;
    publishKinetic(frame, cam, usedPhaseA);
    // One hero in the world. Pick focal hero before syncHero so lods[3] tracks its 4-family C3 geometry.
    const heroId = debug.hero.id = _pickHeroAt(heroPick, animList, frame.heroHint ?? -1, frame.selectedId ?? -1, SC, SC_DT);
    if (c3Binder && c3ManifestMode !== 'legacy') {
      let c3NewReq = false;
      if (heroId !== lastDesiredHeroId) {
        lastDesiredHeroId = heroId;
        lastDesiredHeroAnim = heroId >= 0 ? anims.get(heroId) : undefined;
      } else if (lastDesiredHeroAnim && !lastDesiredHeroAnim.chimp.alive) {
        lastDesiredHeroAnim = heroId >= 0 ? anims.get(heroId) : undefined;
      }
      desiredHeroFamily = lastDesiredHeroAnim ? familyOfChimp(lastDesiredHeroAnim.chimp) : null;
      if (desiredHeroFamily !== null && requestC3Family(desiredHeroFamily)) c3NewReq = true;
      const selId = frame.selectedId ?? -1;
      if (selId >= 0 && selId !== heroId) {
        const selAnim = anims.get(selId);
        if (selAnim && requestC3Family(familyOfChimp(selAnim.chimp))) c3NewReq = true;
      }
      if (c3NewReq && c3ManifestMode === 'v2' && c3Binder.promoteAll(heroLodBusy(animList)) > 0) {
        c3FacsActive = hasPromotedV2();
      }
    }
    syncHero(!lods[3]);
    SC[SC_HERO_FADE_T] = debug.lodFade ? Math.min(K_LOD_FADE, SC[SC_HERO_FADE_T] + dt) : K_LOD_FADE;
    const heroK = heroOut && SC[SC_HERO_FADE_T] < K_LOD_FADE ? Math.max(0.001, 1 - SC[SC_HERO_FADE_T] / K_LOD_FADE) : 0;
    let heroOutCount = 0;
    counts.fill(0);
    shells[0].buffer.count = shells[1].buffer.count = 0;
    props.begin();
    const heroFree = !heroLevelHeld(animList, heroId);
    const doLodFade = debug.lodFade, heroFading = heroK > 0;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      if (!a.visible) {
        a.hadTips = a.drainTips = false;
        // Out of view nothing is drawn: a former hero comes back at level 0, not as a second hero mesh fading out.
        if (a.lod === 3) { a.lod = a.lodFrom = 0; a.lodT = K_LOD_FADE; } else if (a.lodFrom === 3) a.lodT = K_LOD_FADE;
        continue;
      }
      const prevLod = a.lod, px = a.px, fine = prevLod === 0 || prevLod === 3;
      const allowHero = a.id === heroId && (heroFree || prevLod === 3);
      let rawLod: number;
      if ((ready & 1) && (px > 160 || (fine && px >= 135))) {
        rawLod = allowHero && (ready & 8) && (px > K_HERO_ENTER_PX || (prevLod === 3 && px >= K_HERO_EXIT_PX)) ? 3 : 0;
      } else {
        rawLod = (ready & 2) && (px > 55 || (prevLod !== 2 && px >= 45)) ? 1 : 2;
      }
      const lod = heroFading && rawLod !== prevLod && (rawLod === 3 || prevLod === 3) ? prevLod : rawLod;
      if (a.lod !== lod) {
        debug.lodSwitches++; if (doLodFade) debug.lodBlends++;
        const reversing = lod === a.lodFrom && a.lodT < K_LOD_FADE;
        if (reversing || a.lodT >= K_LOD_FADE * 0.5) { a.lodFrom = a.lod; a.drainTips = a.hadTips; }
        a.lod = lod;
        a.lodT = reversing ? K_LOD_FADE - a.lodT : 0;
      }
      a.lodT = doLodFade ? (a.lodT + dt < K_LOD_FADE ? a.lodT + dt : K_LOD_FADE) : K_LOD_FADE;
      const k = a.lodT < K_LOD_FADE ? (1 - a.lodT / K_LOD_FADE > 0.001 ? 1 - a.lodT / K_LOD_FADE : 0.001) : 0;
      slotAttrs[lod].array[counts[lod]] = a.slot;
      const protect = frame.closeView || a.id === frame.selectedId;
      fadeAttrs[lod].array[counts[lod]++] = k ? (protect ? (1 - 2 * k < 0 ? 1 - 2 * k : 0) : -k) : 0;
      if (k) {
        slotAttrs[a.lodFrom].array[counts[a.lodFrom]] = a.slot;
        fadeAttrs[a.lodFrom].array[counts[a.lodFrom]++] = protect ? (2 * k < 1 ? 2 * k : 1) : k;
      } else if (heroK && lod === 3 && heroOut) {
        // W6: the hero surface changed under a settled animal; dissolve from the old one into the new.
        fadeAttrs[3].array[counts[3] - 1] = protect ? (1 - 2 * heroK < 0 ? 1 - 2 * heroK : 0) : -heroK;
        heroOut.slots.array[heroOutCount] = a.slot;
        heroOut.fades.array[heroOutCount++] = protect ? (2 * heroK < 1 ? 2 * heroK : 1) : heroK;
      }
      shellK[a.slot] = k;
      if (px > 18) emitProps(a);
    }
    props.end();
    // GP-5: the bodies are what they are. Shell layers come out of what the shot's budget has left: the focal animal's
    // first, then its partner's, then the same number for every other neighbour.
    const tri = debug.triangles, layerTriangles = trianglesOf(shells[0].mesh);
    tri.hero = counts[3] * trianglesOf(lods[3]) + (heroOut ? heroOutCount * trianglesOf(heroOut.mesh) : 0);
    tri.body = tri.hero + counts[0] * trianglesOf(lods[0]) + counts[1] * trianglesOf(lods[1]) + counts[2] * trianglesOf(lods[2]);
    const budgeted = tri.hero > 0 && !debug.heroShells && layerTriangles > 0;
    let room = budgeted ? Math.max(0, debug.shotBudget - tri.body) : Infinity, others = 0, withheld = 0;
    if (budgeted) {
      const selectedId = frame.selectedId ?? -1;
      const heroPartner = heroId >= 0 ? anims.get(heroId)?.partnerId ?? -1 : -1, selectedPartner = selectedId >= 0 ? anims.get(selectedId)?.partnerId ?? -1 : -1;
      for (let index = 0; index < animList.length; index++) {
        const a = animList[index], rank = shellRanks[a.slot] = shellRank(a, heroId, selectedId, heroPartner, selectedPartner);
        if (rank === 2 && _shellLayersWanted(a, shellK[a.slot], q, false)) others++;
      }
      for (let rank = 0; rank < 2; rank++) {
        for (let index = 0; index < animList.length; index++) {
          const a = animList[index];
          if (!a.visible || shellRanks[a.slot] !== rank) continue;
          const grant = Math.min(_shellLayersWanted(a, shellK[a.slot], q, false), Math.floor(room / layerTriangles));
          shellGrant[a.slot] = grant; room -= grant * layerTriangles;
        }
      }
    }
    const each = others ? Math.floor(room / (others * layerTriangles)) : 0;
    const ease = debug.lodFade ? dt / K_LOD_FADE : 1;
    const fineBuf = shells[0].buffer, midBuf = shells[1].buffer, hs = debug.heroShells, maxQ = q === 'high' ? 3 : 1, qLow = q === 'low', closeV = frame.closeView;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index], rank = budgeted ? shellRanks[a.slot] : 0;
      // Out of view nothing eases: the animal comes back as the budget has it, not with a coat that then thins out.
      if (!a.visible) { a.shellCut = budgeted && rank === 2 && each === 0 ? 1 : 0; continue; }
      const k = shellK[a.slot];
      const ok = a.fade < 0.01 && !a.carry && !qLow;
      const nowS = ok && (a.lod === 0 || (hs && a.lod === 3)), fromS = ok && k > 0 && (a.lodFrom === 0 || (hs && a.lodFrom === 3));
      const want = nowS || fromS ? maxQ : 0;
      const grant = !budgeted ? want : rank < 2 ? shellGrant[a.slot] : (want < each ? want : each);
      withheld += want - grant;
      // Taken away or given back over the length of a level change. While they thin out the animal draws all it asked for.
      a.shellCut = want > 0 && grant === 0 ? (a.shellCut + ease < 1 ? a.shellCut + ease : 1) : (a.shellCut - ease > 0 ? a.shellCut - ease : 0);
      const layers = grant > 0 ? grant : want, cutS = a.shellCut;
      a.hadTips = false;
      if (!ok) { a.drainTips = false; continue; }
      const nS = maxQ < layers ? maxQ : layers;
      if ((nowS || fromS) && nS > 0 && cutS < 1) {
        const sign = (nowS && fromS) || !k ? (cutS > 0 ? 1 - cutS : 0) : nowS ? -k : k;
        for (let j = 1; j <= nS; j++) { fineBuf.slots[fineBuf.count] = a.slot; fineBuf.depth[fineBuf.count] = j / nS; fineBuf.fades[fineBuf.count++] = sign; }
      }
      if (!closeV || q !== 'high') { a.drainTips = false; continue; }
      if (a.lod === 1 && a.px > 250) {
        const sign = k ? -k : 0;
        for (let j = 1; j <= 3; j++) { midBuf.slots[midBuf.count] = a.slot; midBuf.depth[midBuf.count] = j / 3; midBuf.fades[midBuf.count++] = sign; }
        a.hadTips = true;
      } else if (k && a.lodFrom === 1 && a.drainTips) {
        for (let j = 1; j <= 3; j++) { midBuf.slots[midBuf.count] = a.slot; midBuf.depth[midBuf.count] = j / 3; midBuf.fades[midBuf.count++] = k; }
      }
    }
    tri.withheld = withheld * layerTriangles;
    tri.shell = shells[0].buffer.count * layerTriangles + shells[1].buffer.count * trianglesOf(shells[1].mesh);
    for (let l = 0; l < 4; l++) if (lods[l]) { lods[l].count = counts[l]; slotAttrs[l].needsUpdate = true; fadeAttrs[l].needsUpdate = true; }
    if (heroOut) {
      heroOut.mesh.count = heroOutCount;
      if (heroOutCount) { heroOut.slots.needsUpdate = true; heroOut.fades.needsUpdate = true; }
      if (!heroK) {
        retireHeroMesh(heroOut);
        heroOut = null;
      }
    }
    for (let i = 0; i < shells.length; i++) {
      const batch = shells[i];
      batch.mesh.count = batch.buffer.count;
      if (batch.mesh.count) for (let j = 0; j < 3; j++) batch.attributes[j].needsUpdate = true;
    }
    if (frame.shadowUpdate !== false) {
      if (lightCamera) lightBounds.setFromProjectionMatrix(lightMatrix.multiplyMatrices(lightCamera.projectionMatrix, lightCamera.matrixWorldInverse));
      shadowProxy.count = packShadowSlots(animList, shadowSlots, lightCamera ? lightBounds : null, sphere);
    }
    // RTS: every animal; close view: only the focal animal and its partner, as a fallback when foliage covers them.
    // Close view: the env cutaway handles foliage; the focal animal keeps a thin gold "seen-through"
    // outline behind anything else (logs, nests, other animals). (Stage W14: the outline alone. The fill was meant to be
    // faint there, but each overlapping hidden part laid its 14% over the last and the hidden part of the selected
    // animal read as a solid orange plank across a bough or a slab on its mother's back; blended by maximum, as tried in
    // the stage's second run, it was still a flat brown block over dark fur.)
    const xrTgt = frame.closeView ? 0.85 : 0.92;
    let xrayStrength = SC[SC_XRAY_STRENGTH];
    if (xrayStrength !== xrTgt) {
      xrayStrength += (xrTgt - xrayStrength) * (1 - Math.exp(-4 * dt));
      if (Math.abs(xrTgt - xrayStrength) < 1e-6) xrayStrength = xrTgt;
      SC[SC_XRAY_STRENGTH] = xrayStrength;
    }
    if (xray.uniforms.uOpacity.value !== xrayStrength) xray.uniforms.uOpacity.value = xrayStrength;
    const xrBias = frame.closeView ? 1.2 : 0.9;
    if (xray.uniforms.uBias.value !== xrBias) xray.uniforms.uBias.value = xrBias;
    const xrFill = frame.closeView ? 0.14 : 1;
    if (xray.uniforms.uFillK.value !== xrFill) xray.uniforms.uFillK.value = xrFill;
    if (frame.lens) xray.uniforms.uLens.value.copy(frame.lens); else xray.uniforms.uLens.value.w = 0;
    const xrAsp = frame.aspect ?? 1.6;
    if (xray.uniforms.uLensAspect.value !== xrAsp) xray.uniforms.uLensAspect.value = xrAsp;
    if (frame.closeView) xray.uniforms.uLine.value.copy(GOLD_LINE); else xray.uniforms.uLine.value.setRGB(0.015, 0.02, 0.018);
    const dpr0 = window.devicePixelRatio || 1, dpr = dpr0 < 1.5 ? dpr0 : 1.5;
    const vpx = (view.w || 1440) * dpr, vpy = viewH * dpr;
    const uv = xray.uniforms.uViewport.value;
    if (uv.x !== vpx || uv.y !== vpy) { uv.x = vpx; uv.y = vpy; }
    let xc = 0;
    const focal = frame.selectedId != null ? anims.get(frame.selectedId) : undefined;
    if (xrayStrength > 0.02) for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      if (!a.visible || a.fade > 0.5 || a.carry !== 0) continue;
      if (frame.closeView && a !== focal) continue;
      (xraySlots.array as Float32Array)[xc] = a.slot;
      vividColor(a.troopColor, tintColor);
      const hl = frame.highlightTroopId;
      const k = hl != null && a.chimp.troopId !== hl ? 0.3 : 1;
      const tint = xrayTint.array as Float32Array;
      tint[xc * 3] = tintColor.r * k; tint[xc * 3 + 1] = tintColor.g * k; tint[xc * 3 + 2] = tintColor.b * k;
      xc++;
    }
    xrayOutline.count = xc; xrayMesh.count = frame.closeView ? 0 : xc; xraySlots.needsUpdate = true; xrayTint.needsUpdate = true;
    mats.texture.needsUpdate = true;

    if (perf.on) perfEnd('anim', a0);
    // Overlays (skip empty subsystems so Map.values/forEach never allocate when unused).
    const o0 = perf.on ? perfNow() : 0;
    if (!hasActiveNests) {
      for (let i = 0; i < world.chimps.length; i++) if (world.chimps[i].nest !== null) { hasActiveNests = true; break; }
    }
    if (hasActiveNests) nests.update(world, frame, dt);
    if (!hasActiveRemains && world.deaths > 0) hasActiveRemains = true;
    if (hasActiveRemains) remains.update(world, frame);
    if (!hasActivePrey && world.prey.length > 0) hasActivePrey = true;
    if (hasActivePrey) prey.update(world, frame, dt, SC[SC_ANIM_CLOCK]);
    social.updateAt(frame, animList, anims, SC, SC_DT);
    fx.updateAt(frame, world, anims, SC, SC_DT, animList);
    selection.update(frame, anims, world);
    if (perf.on) perfEnd('overlays', o0);
    const l0 = perf.on ? perfNow() : 0;
    labels.update(frame, animList, anims, world, cam, social.parties, social.pulse, wayOf);
    if (perf.on) perfEnd('labels', l0);
  }
  function stepAnimals(frame: CreatureFrame, cam: THREE.Camera, nOrder: number, viewH: number) {
    const camIsOrtho = !!(cam as THREE.OrthographicCamera).isOrthographicCamera;
    const camX = cam.position.x, camY = cam.position.y, camZ = cam.position.z;
    const camScale = camIsOrtho
      ? viewH * (cam as THREE.OrthographicCamera).zoom / Math.max(1e-3, (cam as THREE.OrthographicCamera).top - (cam as THREE.OrthographicCamera).bottom)
      : viewH * (cam as THREE.PerspectiveCamera).zoom / (2 * Math.tan((cam as THREE.PerspectiveCamera).fov * Math.PI / 360));
    const dt = SC[SC_DT], dtAnim = SC[SC_DT_ANIM], animRate = SC[SC_ANIM_RATE_NOW], animClock = SC[SC_ANIM_CLOCK];
    const planes = frustum.planes;
    const hasBranchOffset = !!ctx.branchOffset;
    for (let i = 0; i < nOrder; i++) {
      const a = order[i];
      const carried = a.carry !== 0;
      const c = a.chimp;
      const s = a.morph.size;
      if (hasBranchOffset) applyBranchDeflection(a);
      if (a.ap.transferStartFrame === frameNo) initTransferTargets(a);
      const vx = a.lastSkinFrame >= 0 ? a.bx : a.x, vz = a.lastSkinFrame >= 0 ? a.bz : a.z;
      let sy = 0;
      if (a.lastSkinFrame >= 0) sy = a.by + 0.5 * s;
      else sy = ctx.groundHeight(vx, vz) + 0.5 * s;
      let vis = a.fade < 0.999;
      if (vis) {
        const nr = -1.2 * s;
        for (let p = 0; p < 6; p++) {
          const pl = planes[p], n = pl.normal;
          if (n.x * vx + n.y * sy + n.z * vz + pl.constant < nr) { vis = false; break; }
        }
      }
      a.visible = vis;
      if (camIsOrtho) a.px = s * camScale;
      else {
        const ddx = vx - camX, ddy = sy - camY, ddz = vz - camZ;
        const dist = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
        a.px = s * camScale / (dist > 0.1 ? dist : 0.1);
      }
      const plant = !carried && vis && c.alive && a.elevated < 0.5 && plantMinPx > 0 && a.px > plantMinPx;
      const interval = !vis ? 0.25 : plant || a.px > 60 ? 0 : a.px > 25 ? 1 / 30 : a.moving && a.lapse < 0.5 ? 1 / 20 : 1 / 12;
      a.poseAccum += dt;
      const cut = a.ap.cutFrame === frameNo;
      a.poseAge += frame.dt > 0 ? frame.dt : 0;
      const needPose = a.cues.roll.stamp === frameNo || a.cues.rain.active || a.cues.caller || cut || a.poseAccum >= interval || a.clip === '' || a.lastSkinFrame < 0;
      if (carried) placeCarried(a);
      if (needPose || a.transfer.mask) {
        const acc = a.poseAge;
        const accAnim = acc * animRate;
        SC[SC_POSE_DT_ANIM] = dtAnim > accAnim ? dtAnim : accAnim;
        SC[SC_POSE_DT_REAL] = acc;
        evaluatePose(a, cam, plant);
        a.poseAge = 0; a.posed = frameNo;
        a.poseAccum = a.lastSkinFrame < 0 ? -_hash01(a.slot, 77) * 0.08 : 0;
      }
      const mother = a.carry && a.carryBlend > 0 ? anims.get(a.carrierId) : undefined;
      if (mother) clearRider(a, mother);
      if (!needPose && (a.act !== 'play' || !c.alive || c.mood === 'fearful' || (c.vocal && c.vocal !== 'laugh' && (c.vocalUntil ?? 0) >= world.time))) clearCover(a);
      if (a.cues.rain.active) rainContact(a);
      finishAnim(a); a.lastSkinFrame = frameNo;
      if (a.fade <= 0.5) packProxyRow(proxies[a.slot], a, hostTree(a));
      if (ctx.ripple && !a.cues.rain.active && vis && a.moving && !carried && a.elevated < 0.5 && a.planeG < 0.3 && Math.floor(animClock * 3 + a.id * 0.37) !== Math.floor((animClock - dtAnim) * 3 + a.id * 0.37)) ctx.ripple(a.x, a.z, 0.8);
      writeParams(a);
    }
  }
  function publishKinetic(frame: CreatureFrame, cam: THREE.Camera, usedPhaseA: boolean) {
    const dt = SC[SC_DT];
    const focalId = frame.heroHint ?? frame.selectedId ?? -1;
    const focalA = focalId >= 0 ? anims.get(focalId) : undefined;
    snapIn.serial = usedPhaseA ? supportsSerial : (frame.serial ?? frameNo);
    snapIn.focalId = focalId;
    snapIn.focusX = frame.focusX !== undefined ? frame.focusX : focalA ? focalA.bx : cam.position.x;
    snapIn.focusZ = frame.focusZ !== undefined ? frame.focusZ : focalA ? focalA.bz : cam.position.z;
    snapIn.cut = frameCut;
    beginSnapshot(kinetic, snapIn);
    const coatWet = mats.uniforms.uWet.value;
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.fade > 0.5 || a.posed < 0) continue;
      const row = proxies[a.slot];
      if (row.id !== a.id) continue;
      let lMask = 0;
      if (!a.track.jumped) {
        for (let l = 0; l < 4; l++) {
          const groundStance = (a.ap.stanceMask & (1 << l)) !== 0 && a.locks[l].state === 1;
          if (groundStance || (a.cr.climbTree >= 0 && a.out.v[K_PI_CONTACT + l] > 0.5) || (a.cr.seated && l >= 2)) lMask |= 1 << l;
        }
      }
      let ev = 0;
      if (a.cr.landedFrame === frameNo) ev |= EVENT.landed;
      if (a.transfer.phase !== 'idle') ev |= EVENT.transferred;
      if (a.clip === 'display') ev |= EVENT.shake;
      const dragging = a.cues.rain.active && a.out.propR === PROP.branch && !a.cues.released && a.ap.dragFrame === frameNo;
      if (dragging) ev |= EVENT.drag;
      if (a.clip === 'drum') ev |= EVENT.drum;
      if (a.clip === 'drink') ev |= EVENT.drink;
      if (a.cues.rain.active && a.cues.released) ev |= EVENT.release;
      rowIn.slot = a.slot; rowIn.id = a.id; rowIn.hostTree = row.hostTree; rowIn.size = row.size;
      rowIn.carried = row.carried; rowIn.low = row.low; rowIn.ageS = row.ageS;
      rowIn.points = row.points; rowIn.relSize = a.morph.relSize; rowIn.dt = dt;
      rowIn.limbContactMask = lMask; rowIn.eventLevel = ev;
      rowIn.cut = a.ap.cutFrame === frameNo;
      rowIn.charging = a.clip === 'charge' || (a.clip === 'gallop' && a.role === 1);
      const perched = row.hostTree >= 0 && a.cr.onBranch;
      rowIn.branchSeed = perched ? a.id : -1;
      rowIn.branchU = perched ? a.branch.u : 0;
      rowIn.rightHandConstrained = a.out.propR !== 0 && !a.cues.released;
      rowIn.waterY = a.cr.waterY;
      rowIn.wet = coatWet;
      rowIn.dryGround = frame.rain < 0.1 && !(a.cr.waterY > -Infinity);
      const en = a.chimp.energy ?? 0.5;
      rowIn.burstStrength = en < 0 ? 0 : en > 1 ? 1 : en;
      const pub = publishRow(kinetic, rowIn);
      if (!pub) continue;
      emitWakes(kinetic, a.slot);
      emitWater(kinetic, a.slot);
      emitEventBursts(kinetic, a.slot);
      if (dragging) {
        const d = a.cues.drop, sc = kinetic.scratch;
        const spd = Math.sqrt(pub.vx * pub.vx + pub.vz * pub.vz);
        sc[0] = d[0]; sc[1] = d[2]; sc[2] = a.ap.dragTipX; sc[3] = a.ap.dragTipZ;
        sc[4] = pub.vx; sc[5] = pub.vz; sc[6] = 0.08 * a.morph.size; sc[7] = spd >= 1.5 ? 1 : spd / 1.5;
        commitSlotWake(kinetic, a.slot, NO_LIMB);
      }
    }
    finishSnapshot(kinetic);
  }

  function getPosition(id: number, out: THREE.Vector3) {
    const a = anims.get(id);
    if (!a) return false;
    out.set(a.bx, a.by, a.bz);
    return true;
  }
  function getScale(id: number) { return anims.get(id)?.morph.size ?? 1; }
  // Stage W4: which act the drawn body is in (creatures/drawn.ts). One scratch record and one body reading for the
  // name tags; the interface passes its own record. Nothing is allocated per call and nothing is written to the World.
  const DRAWN: DrawnAct = { action: 'rest', targetId: -1, about: false, way: 0 };
  const BODY: BodyState = { moving: false, climbing: false, gap: 0, shuffling: false, passive: false };
  const walkMps = paramsOf(world).walkMps;
  const bodyOn = movingMps(walkMps) * 3600;
  const shuffleMaxMps = K_SHUFFLE_SHARE * walkMps;
  /** Allocation-free local copy of drawn.ts readBody + readDrawn (avoids Math.hypot & cross-module float boxing; GP-1). */
  function readDrawnLocal(a: Anim): void {
    const c = a.chimp, tr = a.track;
    const cy = c.position[1] ?? 0, y = cy > 0 ? cy : 0;
    const dx = tr.x - c.position[0], dy = tr.y - y, dz = tr.z - c.position[2];
    const moving = a.moving || Math.sqrt(tr.vx * tr.vx + tr.vz * tr.vz) > bodyOn;
    const climbing = Math.abs(tr.vy) > bodyOn;
    const down = tr.vy < -bodyOn;
    const gap = Math.sqrt(dx * dx + dy * dy + dz * dz);
    let shuffling = false;
    if (!climbing && tr.n >= 3) {
      const h = tr.hist;
      let newer = tr.head * 4;
      shuffling = true;
      for (let k = 1; k <= 2; k++) {
        const older = ((tr.head - k + K_HIST) % K_HIST) * 4;
        const far = shuffleMaxMps * (h[newer] - h[older]) * 3600;
        const sdx = h[newer + 1] - h[older + 1], sdy = h[newer + 2] - h[older + 2], sdz = h[newer + 3] - h[older + 3];
        if (!(far > 0) || sdx * sdx + sdy * sdy + sdz * sdz > far * far) { shuffling = false; break; }
        newer = older;
      }
    }
    let striding = false;
    if (tr.n >= 2) {
      const h = tr.hist, newer = tr.head * 4, older = ((tr.head - 1 + K_HIST) % K_HIST) * 4;
      if (h[newer] - h[older] <= K_SKIP_TICKS * K_TICK_HOURS) {
        const far = shuffleMaxMps * (h[newer] - h[older]) * 3600;
        const sdx = h[newer + 1] - h[older + 1], sdy = h[newer + 2] - h[older + 2], sdz = h[newer + 3] - h[older + 3];
        striding = far > 0 && sdx * sdx + sdy * sdy + sdz * sdz > far * far;
      }
    }
    const passive = a.carry !== 0 || !c.alive;
    BODY.moving = moving; BODY.climbing = climbing; BODY.down = down; BODY.gap = gap;
    BODY.shuffling = shuffling; BODY.striding = striding; BODY.passive = passive;

    const actTr = a.acts, h = actTr.head, renderT = playback.renderT - a.late, rate = SC[SC_CUR_SIM_RATE];
    let about = false, way: number = Way.none;
    if (actTr.n > 0) {
      const since = actTr.since, action = actTr.action[h], sign = BODY_SIGN[action];
      const shows = sign === 'go' ? moving || climbing : sign === 'stay' ? (gap <= K_ARRIVED_M && !moving && !climbing) || shuffling : true;
      if (since > -Infinity && actTr.shown !== since && !passive && shows && (sign !== 'stay' || renderT >= since)) { actTr.shown = since; actTr.shownAt = renderT; }
      const unseen = actTr.unseen === since;
      if (actTr.shown !== since && !passive && rate <= K_ABOUT_MAX_RATE && since > -Infinity) {
        if (unseen) about = sign === 'stay' && (renderT >= since ? !shows : striding);
        else if (sign === 'go') about = renderT < since + K_ABOUT_TICKS * K_TICK_HOURS && !shows;
        else about = sign === 'stay' && (renderT < since || !shows);
      }
      if (about) {
        actTr.told = since;
        const mv = sign === 'stay' && !shuffling && (moving || climbing);
        if (mv) actTr.left = since;
        way = !mv ? (actTr.left === since || unseen ? Way.going : Way.soon) : !climbing ? Way.walking : down ? Way.down : Way.climbing;
      }
      actTr.plain = about ? NaN : since;
    }
    DRAWN.about = about; DRAWN.way = way;
    DRAWN.action = about ? actTr.was : actTr.action[h];
    DRAWN.targetId = about ? actTr.wasTarget : actTr.target[h];
  }
  // Stage W6: the reading is taken once a frame in update() (the poses use it too); the tags and the interface get that
  // same reading, so a tag and its body change at the same moment.
  function drawnAct(id: number, out: DrawnAct): boolean {
    const a = anims.get(id);
    if (!a) return false;
    out.action = a.act; out.targetId = a.actTarget; out.way = a.tagWay; out.about = a.tagWay !== Way.none;
    return true;
  }
  const wayOf = (a: Anim): number => a.tagWay;
  // --- Portrait (creatures/portrait.ts): one instance of the finest body mesh loaded so far, on its own layer and
  // outside the creature group (which hides in the field overview). A wrapper geometry shares the LOD's vertex
  // buffers (never disposed here: they belong to the LOD) and adds a one-instance slot, so the body material's
  // program and textures serve it unchanged. Which level: portraitLevel (the sculpted hero when drawn, stage W6).
  const PORTRAIT_BORROWED = ['position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC'] as const;
  function disposePortraitWrapper(g: THREE.BufferGeometry): void {
    for (let i = 0; i < PORTRAIT_BORROWED.length; i++) g.deleteAttribute(PORTRAIT_BORROWED[i]);
    g.deleteAttribute('aSlot');
    g.deleteAttribute('aLodFade');
    g.setIndex(null);
    g.dispose();
  }
  const portraitSlot = new THREE.InstancedBufferAttribute(new Float32Array(1), 1).setUsage(THREE.DynamicDrawUsage);
  const portraitFade = new THREE.InstancedBufferAttribute(new Float32Array(1), 1);
  let portraitMesh: THREE.InstancedMesh | null = null, portraitSrc: THREE.BufferGeometry | null = null;
  const portraitQ = new THREE.Quaternion();
  function portrait(id: number, out: PortraitSubject): boolean {
    const a = anims.get(id);
    if (disposed || !a || a.lastSkinFrame < 0 || a.fade > 0.5) return false;
    const src = lods[portraitLevel(ready, debug.hero.drawn === 'asset')].geometry;
    if (src !== portraitSrc) {
      const g = new THREE.BufferGeometry();
      for (let i = 0; i < PORTRAIT_BORROWED.length; i++) {
        const name = PORTRAIT_BORROWED[i];
        const at = src.getAttribute(name);
        if (at) g.setAttribute(name, at);
      }
      g.setIndex(src.getIndex());
      g.setAttribute('aSlot', portraitSlot); g.setAttribute('aLodFade', portraitFade);
      if (portraitMesh) {
        const prev = portraitMesh.geometry;
        portraitMesh.geometry = g;
        disposePortraitWrapper(prev);
      } else {
        portraitMesh = new THREE.InstancedMesh(g, mats.material, 1);
        portraitMesh.castShadow = false; portraitMesh.receiveShadow = true; portraitMesh.frustumCulled = false;
        portraitMesh.name = 'chimp-portrait';
        portraitMesh.layers.set(PORTRAIT_LAYER);
        scene.add(portraitMesh);
      }
      portraitSrc = src;
    }
    (portraitSlot.array as Float32Array)[0] = a.slot; portraitSlot.needsUpdate = true;
    // Stage W8: the picture is taken from an arm's length, whatever the main camera's distance, so the coat is drawn
    // at its own height in it, without the gain an animal small on screen gets (seen in the review: a portrait asked
    // for from the strategy view showed a raised coat twice as high, the crown a pale dome). The picture is drawn
    // straight after this call, after the main frame; the row is written again on the next frame (writeParams).
    { const o = (a.slot * ROW_TEXELS + ROW.P2) * 4, near = coatNear(a); if (mats.data[o] !== near) { mats.data[o] = near; mats.texture.needsUpdate = true; } }
    // The head bone's frame (bind pose: +Z out of the face, +Y to the crown): the picture faces the face, head upright.
    boneWorldAt(a.fk, a.bodyQ, at(a), B.head, TP, TQ4);
    portraitQ.set(TQ4[0], TQ4[1], TQ4[2], TQ4[3]);
    out.face.set(0, 0, 1).applyQuaternion(portraitQ); out.up.set(0, 1, 0).applyQuaternion(portraitQ);
    const s = a.morph.size, hs = s * a.morph.headScale;
    out.head.set(TP[0], TP[1], TP[2]).addScaledVector(out.up, 0.035 * hs).addScaledVector(out.face, 0.04 * hs);
    out.size = s;
    return true;
  }
  function hostTree(a: Anim) { return a.cr.climbTree >= 0 ? a.cr.climbTree : a.drumTree >= 0 ? a.drumTree : a.elevated > 0.5 ? (treeFor(a)?.id ?? -1) : -1; }
  function keepClearCandidates(out: KeepCandidate[], camera: THREE.Camera): number {
    let n = 0;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      if (n >= out.length) break;
      if (a.carry !== 0 || a.fade > 0.5 || a.lastSkinFrame < 0) continue;
      const s = a.morph.size, o = out[n++];
      o.id = a.id; o.x = a.bx; o.y = a.by + 0.5 * s; o.z = a.bz; o.r = 0.55 * s; o.host = -1;
      o.hostTree = hostTree(a);
      V.set(o.x, o.y, o.z).project(camera);
      o.sx = V.x; o.sy = V.y; o.visible = a.visible && V.z < 1 && Math.abs(V.x) <= 1 && Math.abs(V.y) <= 1;
    }
    return n;
  }
  // Screen-space pick buffers (reused): body centre in CSS px, on-screen reach, and the chimp id per candidate.
  const pickX = new Float32Array(CAPACITY), pickY = new Float32Array(CAPACITY), pickR = new Float32Array(CAPACITY), pickId = new Int32Array(CAPACITY);
  function nearestAt(x: number, y: number, camera: THREE.Camera, radius: number, preferId: number): number {
    const w = view.w || 1440, h = view.h || 800;
    let n = 0, prefer = -1;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      if (n >= CAPACITY) break;
      if (!a.visible || a.fade > 0.6 || a.lastSkinFrame < 0) continue;
      V.set(a.bx, a.by + 0.5 * a.morph.size, a.bz).project(camera);
      if (V.z > 1 || V.z < -1) continue;
      pickX[n] = (V.x * 0.5 + 0.5) * w; pickY[n] = (-V.y * 0.5 + 0.5) * h; pickR[n] = 0.6 * a.px; pickId[n] = a.id;
      if (a.id === preferId) prefer = n;
      n++;
    }
    const i = nearestOnScreen(n, pickX, pickY, pickR, x, y, radius, prefer);
    return i >= 0 ? pickId[i] : -1;
  }
  function bendSources(x: number, z: number, out: THREE.Vector4[]): number {
    let n = 0;
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      if (!a.visible || a.carry !== 0 || a.elevated > 0.5 || a.fade > 0.5) continue;
      const d2 = (a.bx - x) ** 2 + (a.bz - z) ** 2;
      if (d2 > 900) continue; // within 30 m of the near-field centre
      if (n < out.length) out[n++].set(a.bx, a.bz, 0.55 * a.morph.size, d2);
      else { let far = 0; for (let k = 1; k < n; k++) if (out[k].w > out[far].w) far = k; if (d2 < out[far].w) out[far].set(a.bx, a.bz, 0.55 * a.morph.size, d2); }
    }
    return n;
  }
  function v2FamilyOfGeo(geo: THREE.BufferGeometry | null | undefined): ChimpFamily | null {
    if (!geo) return null;
    return c3GeoFamily.get(geo) ?? null;
  }
  function v2BindingsOfGeo(geo: THREE.BufferGeometry | null | undefined): ChimpV2Bindings | undefined {
    if (disposed || !c3Binder || !geo || !c3GeoFamily.has(geo)) return undefined;
    const slot = c3GeoSlot.get(geo);
    if (slot && c3Binder.active(slot)?.geometry === geo) return c3Binder.v2Bindings(slot);
    for (let i = 0; i < CHIMP_FAMILIES.length; i++) {
      const f = CHIMP_FAMILIES[i];
      if (c3Binder.active(f)?.geometry === geo) {
        c3GeoSlot.set(geo, f);
        return c3Binder.v2Bindings(f);
      }
    }
    return undefined;
  }
  function heroFamily(): ChimpFamily | null {
    if (disposed || !c3Binder || !lods[3]) return null;
    return v2FamilyOfGeo(lods[3].geometry);
  }
  function heroBindings(): ChimpV2Bindings | undefined {
    return lods[3] ? v2BindingsOfGeo(lods[3].geometry) : undefined;
  }
  function outgoingHeroFamily(): ChimpFamily | null {
    if (disposed || !c3Binder || !heroOut) return null;
    return v2FamilyOfGeo(heroOut.mesh.geometry);
  }
  function outgoingHeroBindings(): ChimpV2Bindings | undefined {
    return heroOut ? v2BindingsOfGeo(heroOut.mesh.geometry) : undefined;
  }
  function bindingsForMesh(mesh: THREE.Object3D | null | undefined): ChimpV2Bindings | undefined {
    if (disposed || !c3Binder || !mesh) return undefined;
    if (mesh === lods[3]) return v2BindingsOfGeo(lods[3].geometry);
    if (heroOut && mesh === heroOut.mesh) return v2BindingsOfGeo(heroOut.mesh.geometry);
    return undefined;
  }
  function liveChimpById(id: number): Chimp | null {
    if (disposed || !Number.isInteger(id) || id < 0) return null;
    const chimps = world.chimps;
    for (let i = 0; i < chimps.length; i++) {
      const c = chimps[i];
      if (c.id === id) return c.alive ? c : null;
    }
    return null;
  }
  function portraitFamily(id: number): ChimpFamily | null {
    const c = liveChimpById(id);
    return c ? selectChimpFamily(c.age ?? 20, c.sex) : null;
  }
  function portraitBust(id: number): THREE.BufferGeometry | null {
    if (disposed || !c3Binder || c3ManifestMode === 'legacy') return null;
    const fam = portraitFamily(id);
    if (!fam) return null;
    requestC3Family(fam);
    return c3Binder.portraitBust(fam);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    stopManifest?.(); stopManifest = null;
    stopHero?.(); stopHero = null;
    if (legacyHeroRequested && ctx.assets) {
      legacyHeroRequested = false;
      ctx.assets.release(LEGACY_HERO_ID);
    }
    viewObserver.disconnect();
    window.clearTimeout(lodTimer);
    lodWorker?.terminate(); lodWorker = null;
    pendingLods = [];
    cancelHeroNext();
    if (heroOut) { retireHeroMesh(heroOut); heroOut = null; }
    scene.remove(group);
    if (portraitMesh) {
      scene.remove(portraitMesh);
      disposePortraitWrapper(portraitMesh.geometry);
      portraitMesh.dispose();
      portraitMesh = null;
      portraitSrc = null;
    }
    for (const { mesh } of shells) {
      for (const name of borrowed) mesh.geometry.deleteAttribute(name);
      mesh.geometry.setIndex(null);
      mesh.geometry.dispose(); mesh.dispose();
    }
    for (let l = 0; l < 3; l++) if (lods[l]) { lods[l].geometry.dispose(); lods[l].dispose(); }
    for (const { mesh } of heroMeshes.values()) {
      mesh.count = 0;
      mesh.visible = false;
      if (c3Geos.has(mesh.geometry)) {
        mesh.geometry.deleteAttribute('aSlot');
        mesh.geometry.deleteAttribute('aLodFade');
      }
      mesh.dispose();
    }
    heroMeshes.clear();
    lods.length = 0; slotAttrs.length = 0; fadeAttrs.length = 0;
    // Single terminal owner per geometry identity: heroGeo owns procedural/legacy geometries (disposed exactly once,
    // including never-instantiated sources); c3Binder owns all C3 geometries (disposed exactly once below).
    if (heroGeo.procedural) { heroGeo.procedural.dispose(); heroGeo.procedural = null; }
    if (heroGeo.asset) { heroGeo.asset.dispose(); heroGeo.asset = null; }
    heroOut = null; heroNext = null;
    c3Binder?.dispose();
    c3FacsActive = false; desiredHeroFamily = null; lastDesiredHeroId = -1; lastDesiredHeroAnim = undefined;
    loGeometry.dispose(); shadowGeo.dispose(); clipMat.dispose(); shadowProxy.dispose(); xrayGeo.dispose(); xrayFill.dispose(); xrayLine.dispose(); xrayMesh.dispose(); xrayOutline.dispose();
    mats.material.dispose(); mats.shell.dispose(); mats.depth.dispose(); mats.texture.dispose();
    pickGeometry.dispose(); pickMaterial.dispose();
    props.dispose(); selection.dispose(); social.dispose(); labels.dispose(); fx.dispose(); nests.dispose(); remains.dispose(); prey.dispose();
    group.clear();
    picks.length = 0; anims.clear(); animList.length = 0;
  }
  /** Phase A (E/1, GK-20): resolve placement, carry & transfer state once and publish SupportLoads from a.transfer before EnvPasses.begin without running FK. */
  function collectSupports(frame: CreatureFrame): SupportLoads {
    if (disposed) return kinetic.loads;
    preparePreFK(frame);
    const serial = frame.serial ?? frameNo;
    beginLoads(kinetic, serial);
    for (let i = 0; i < animList.length; i++) riderKgArr[animList[i].slot] = 0;
    // Fold carried infants' mass onto their carrier (a carried infant publishes no support row of its own).
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.carry === 0 || a.carrierId < 0) continue;
      const m = anims.get(a.carrierId);
      if (m) { const r = a.morph.relSize; riderKgArr[m.slot] += 45 * r * r * r; }
    }
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      a.ap.supTree0 = -1; a.ap.supLimb0 = -1; a.ap.supU0 = 0.5; a.ap.supW0 = 1;
      a.ap.supTree1 = -1; a.ap.supLimb1 = -1; a.ap.supU1 = 0.5; a.ap.supW1 = 0;
      if (!a.chimp.alive || a.fade > 0.5 || a.carry !== 0) continue;
      let tree0 = -1, limb0 = -1, u0 = 0.5, weight0 = 1;
      let tree1 = -1, limb1 = -1, u1 = 0.5, weight1 = 0;
      const tr = a.transfer;
      if (tr.phase !== 'idle' && tr.tree >= 0) {
        const uTr = tr.duration > 1e-4 ? (tr.elapsed < 0 ? 0 : tr.elapsed > tr.duration ? 1 : tr.elapsed / tr.duration) : 1;
        const wTo = uTr * uTr * (3 - 2 * uTr), wFrom = 1 - wTo;
        let bLimb = a.branch.limbIndex >= 0 ? a.branch.limbIndex : 0, bU = a.branch.u;
        if (ctx.limbInfo?.(tr.tree, a.id, LIMB_INFO_SCRATCH)) { bLimb = LIMB_INFO_SCRATCH.limbIndex; bU = LIMB_INFO_SCRATCH.u; }
        if (tr.from === 'branch' || tr.from === 'trunk') {
          tree0 = tr.tree; limb0 = tr.from === 'branch' ? bLimb : 0; u0 = tr.from === 'branch' ? bU : 0; weight0 = wFrom;
        }
        if (tr.to === 'branch' || tr.to === 'trunk') {
          tree1 = tr.tree; limb1 = tr.to === 'branch' ? bLimb : 0; u1 = tr.to === 'branch' ? bU : 0; weight1 = wTo;
        }
      } else if (tr.tree >= 0 && (tr.support === 'trunk' || tr.support === 'branch')) {
        tree0 = tr.tree;
        if (tr.support === 'trunk') { limb0 = 0; u0 = 0; }
        else if (ctx.limbInfo?.(tr.tree, a.id, LIMB_INFO_SCRATCH)) { limb0 = LIMB_INFO_SCRATCH.limbIndex; u0 = LIMB_INFO_SCRATCH.u; }
        else { limb0 = a.branch.limbIndex >= 0 ? a.branch.limbIndex : 0; u0 = a.branch.u; }
      }
      a.ap.supTree0 = tree0; a.ap.supLimb0 = limb0; a.ap.supU0 = u0; a.ap.supW0 = weight0;
      a.ap.supTree1 = tree1; a.ap.supLimb1 = limb1; a.ap.supU1 = u1; a.ap.supW1 = weight1;
      a.ap.supTree = tree0 >= 0 ? tree0 : tree1;
      a.ap.supLimb = tree0 >= 0 ? limb0 : limb1;
      a.ap.supU = tree0 >= 0 ? u0 : u1;
      if (tree0 < 0 && tree1 < 0) continue;
      const r = a.morph.relSize;
      supIn.actorId = a.id;
      supIn.massKg = 45 * r * r * r;
      supIn.riderKg = riderKgArr[a.slot];
      supIn.carried = false;
      supIn.eventBits = (a.cr.landedFrame === frameNo ? EVENT.landed : 0) | (tr.phase !== 'idle' ? EVENT.transferred : 0) | (a.clip === 'display' ? EVENT.shake : 0);
      supIn.tree0 = tree0; supIn.limb0 = limb0; supIn.u0 = u0; supIn.weight0 = weight0;
      supIn.tree1 = tree1; supIn.limb1 = limb1; supIn.u1 = u1; supIn.weight1 = weight1;
      const vDown = a.cr.leapActive && a.cr.leapDur > 0.05 ? -(a.cr.leapY1 - a.cr.leapY0) / a.cr.leapDur : -a.track.vy * SC[SC_PB_RATE];
      supIn.downSpeed = vDown > 0 ? vDown : 0;
      supIn.shakeGain = a.clip === 'display' || a.act === 'display' ? 1 : 0;
      supIn.windX = 0; supIn.windZ = 0;
      publishSupport(kinetic, supIn);
    }
    supportsSerial = serial;
    phaseAPrepared = true;
    phaseAFrame = frameNo;
    return kinetic.loads;
  }
  function getGroundContacts(out: Float32Array, max: number) {
    return disposed ? 0 : writeGroundContacts(animList, proxies, ctx, out, max);
  }
  return { picks, collectSupports, update, kinetic, getGroundContacts, setOverlayPass: selection.setOverlayPass, renderOverlay: selection.renderOverlay,
    keptProxies: () => disposed || !snapshot.serial ? undefined : snapshot, getPosition, getScale, bendSources, keepClearCandidates, portrait, labelAt: labels.hitTest, nearestAt, drawnAct,
    c3Binder, heroFamily, heroBindings, outgoingHeroFamily, outgoingHeroBindings, bindingsForMesh, portraitBust, portraitFamily,
    gpu: { rows: mats.texture, look: mats.uniforms, xray: xray.uniforms }, dispose, debug } as CreatureLayer & { debug: typeof debug };
}
