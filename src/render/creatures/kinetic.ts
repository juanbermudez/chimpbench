// Kinetic publication (E/1.1 section 3, plan section 3.1): what the creature layer tells the environment about the
// animals each frame, in the environment's own records.
//
// Two phases, so a branch never bends under a pose computed from its own bend:
//   A. collectSupports: beginLoads, then publishSupport per animal. One row per supporting limb, or two during a
//      transfer, with weights normalized to 1. A carried infant has no row; its mass rides in its mother's row.
//   B. update: beginSnapshot, publishRow per posed animal, then the emitters per slot (emitWakes, emitWater,
//      emitEventBursts; a dragged prop writes bank.scratch and calls commitWake), then finishSnapshot.
//
// Everything is preallocated in createKineticBank. Nothing here allocates once the bank exists: rows are reused
// objects, records are written into fixed Float32Arrays, and inputs arrive in reusable objects (SupportInput,
// RowInput, SnapshotInput) or bank.scratch rather than as loose floats, because V8 boxes each float passed to or
// returned from a call it does not inline. The exported helpers that do take loose floats (massKg, waterDisp,
// pushWake, ...) are for tests and rare sources. Masses are render-only and never reach the simulation. No record
// holding NaN or Infinity is ever published: it would reach WGSL.
//
// Types come from the locked environment contract (E/1.1 section 3).
import type { KineticSnapshot, SupportLoads } from '../env/env-contract';
import { POINT } from '../env/camera-rules';
import type { Morph } from './rig';

export const MAX_ACTORS = 160, MAX_WAKES = 64, MAX_WATER = 32, MAX_BURSTS = 16;
/** Floats per packed record (two vec4s, 32 B) and per SupportLoads row. */
export const RECORD_FLOATS = 8, LOAD_IDS = 4, LOAD_VALUES = 8;
/** SupportLoads rows that fit: ids is Int32Array(640), values Float32Array(1280). */
export const MAX_LOADS = 160;
/** Rows older than this are kept for the camera but publish no wakes, water or bursts (E/1 section 3). */
export const EXPIRED_S = 0.30;
/** Seconds between wading rings while a limb end stays under the surface (a 3 Hz stroke). */
export const WADE_PERIOD_S = 1 / 3;

export const CONTACT = { handL: 1, handR: 2, footL: 4, footR: 8 } as const;
export const EVENT = { landed: 1, transferred: 2, shake: 4, drag: 8, drum: 16, drink: 32, release: 64, fruit: 128 } as const;
export const WATER_KIND = { foot: 0, hand: 1, drink: 2, fruit: 3, prop: 4 } as const;
export const BURST_KIND = { leaf: 0, droplet: 1, twig: 2, dust: 3 } as const;
/** Particle count range per burst kind (plan 3.1): leaf 6–24, droplet 12–32, twig 2–6, dust 8–16. */
export const BURST_COUNT = [[6, 24], [12, 32], [2, 6], [8, 16]] as const;
/** Limb index (0 handL, 1 handR, 2 footL, 3 footR) to its point offset in a proxy row. */
const LIMB_POINT = [POINT.handL, POINT.handR, POINT.footL, POINT.footR] as const;
/** The limb value of a record that has no limb (torso wake, prop, event burst). Sorts after every limb. */
export const NO_LIMB = 7;

/** Render-only body mass from the rig's growth curve: 45 kg adult male, 36 kg adult female, about 6 kg at 1.5 years. */
export function massKg(m: Pick<Morph, 'relSize'>): number { return 45 * m.relSize * m.relSize * m.relSize; }
/** Signed surface displacement of a water entry in metres, from the downward speed in m/s. */
export function waterDisp(vDown: number): number { return -clamp(0.012 + 0.010 * vDown, 0.008, 0.045); }
/** Ring radius of a water entry in metres, from morph.size. */
export function waterRadius(size: number): number { return clamp(0.17 * size, 0.18, 0.32); }
/** Wake strength from ground speed in m/s. */
export function wakeStrength(speed: number): number { return clamp(speed / 1.5, 0, 1); }

const clamp = (x: number, a: number, b: number) => x < a ? a : x > b ? b : x;
const finite = Number.isFinite;

// ---------------------------------------------------------------------------------------------------------------
// Bank

/** One published row: the camera's PosedProxy plus the kinetic fields. Reused across frames, never replaced. */
export interface KineticRow {
  id: number; hostTree: number; size: number; carried: boolean; low: boolean; ageS: number;
  readonly points: Float64Array;
  vx: number; vy: number; vz: number;
  massKg: number;
  limbContactMask: number;
  eventFlags: number;
  branchSeed: number; branchU: number;
  releaseVX: number; releaseVY: number; releaseVZ: number;
  eventSerial: number;
}
interface Packed { readonly data: Float32Array; count: number }
interface Snapshot { serial: number; count: number; readonly rows: KineticRow[]; readonly wakes: Packed; readonly water: Packed; readonly bursts: Packed }
interface Loads { serial: number; count: number; readonly ids: Int32Array; readonly values: Float32Array }
/** Priority keys per packed record: focal (0 focal, 1 other), squared XZ distance to focus, actor id, limb. */
interface Keys { readonly focal: Uint8Array; readonly dist: Float64Array; readonly id: Float64Array; readonly limb: Uint8Array }

export interface KineticBank {
  readonly snapshot: KineticSnapshot;
  readonly loads: SupportLoads;
  /** Records dropped at capacity this frame, for the overlay. */
  readonly dropped: { wakes: number; water: number; bursts: number };
}

/** The bank with its writable side. The creature layer holds this; the environment sees KineticBank. */
export interface KineticState extends KineticBank {
  readonly snapshot: Snapshot;
  readonly loads: Loads;
  readonly dropped: { wakes: number; water: number; bursts: number; loads: number };
  /** Rows and records refused in phase B, and supports refused in phase A, because a value was not finite. */
  rejected: number;
  rejectedLoads: number;
  focusX: number; focusZ: number; focalId: number;
  /** Phase B calls so far. Continuity is consecutive publication, independent of how the caller numbers serials. */
  frame: number;
  /** Persistent per-slot rows; snapshot.rows[0..count) point into these. */
  readonly slots: KineticRow[];
  /** Per slot: the bank frame it was last published on (−1 never), and the previous frame's 27 points. */
  readonly slotFrame: Float64Array;
  readonly prevPoints: Float64Array;
  /** Per slot: the event bits held last frame (for rising edges) and four wading clocks. */
  readonly prevLevel: Uint8Array;
  readonly wade: Float64Array;
  /** Per slot: seconds over which the last velocity was taken (0 when there was none). */
  readonly slotDt: Float64Array;
  /** Priority keys per table, one spare slot at the end for the candidate. */
  readonly wakeKeys: Keys; readonly waterKeys: Keys; readonly burstKeys: Keys;
  /** Per slot, from RowInput: water surface (−Infinity dry), coat wetness, dry ground (0/1), burst strength, charge rising/prev. */
  readonly slotWaterY: Float64Array; readonly slotWet: Float64Array; readonly slotDry: Uint8Array; readonly slotBurst: Float64Array;
  readonly slotCharge: Uint8Array; readonly prevCharge: Uint8Array;
  /** One record written by a source and committed with commitWake / commitWater / commitBurst. */
  readonly scratch: Float32Array;
}

function keys(n: number): Keys {
  return { focal: new Uint8Array(n), dist: new Float64Array(n), id: new Float64Array(n), limb: new Uint8Array(n) };
}
function emptyRow(): KineticRow {
  return {
    id: -1, hostTree: -1, size: 0, carried: false, low: false, ageS: Infinity, points: new Float64Array(27),
    vx: 0, vy: 0, vz: 0, massKg: 0, limbContactMask: 0, eventFlags: 0, branchSeed: -1, branchU: 0,
    releaseVX: 0, releaseVY: 0, releaseVZ: 0, eventSerial: 0,
  };
}

export function createKineticBank(): KineticState {
  const slots: KineticRow[] = [];
  for (let i = 0; i < MAX_ACTORS; i++) slots.push(emptyRow());
  return {
    snapshot: {
      serial: 0, count: 0, rows: slots.slice(),
      wakes: { data: new Float32Array(MAX_WAKES * RECORD_FLOATS), count: 0 },
      water: { data: new Float32Array(MAX_WATER * RECORD_FLOATS), count: 0 },
      bursts: { data: new Float32Array(MAX_BURSTS * RECORD_FLOATS), count: 0 },
    },
    loads: { serial: 0, count: 0, ids: new Int32Array(MAX_LOADS * LOAD_IDS), values: new Float32Array(MAX_LOADS * LOAD_VALUES) },
    dropped: { wakes: 0, water: 0, bursts: 0, loads: 0 },
    rejected: 0, rejectedLoads: 0, focusX: 0, focusZ: 0, focalId: -1, frame: 0,
    slots,
    slotFrame: new Float64Array(MAX_ACTORS).fill(-1),
    prevPoints: new Float64Array(MAX_ACTORS * 27),
    prevLevel: new Uint8Array(MAX_ACTORS),
    wade: new Float64Array(MAX_ACTORS * 4),
    slotDt: new Float64Array(MAX_ACTORS),
    wakeKeys: keys(MAX_WAKES + 1), waterKeys: keys(MAX_WATER + 1), burstKeys: keys(MAX_BURSTS + 1),
    slotWaterY: new Float64Array(MAX_ACTORS).fill(-Infinity), slotWet: new Float64Array(MAX_ACTORS),
    slotDry: new Uint8Array(MAX_ACTORS), slotBurst: new Float64Array(MAX_ACTORS),
    slotCharge: new Uint8Array(MAX_ACTORS), prevCharge: new Uint8Array(MAX_ACTORS),
    scratch: new Float32Array(RECORD_FLOATS),
  };
}

/**
 * Forget every slot's history: velocities, release velocity and wading clocks start from zero, and events already
 * held are not reported again as new edges.
 */
export function resetKinetic(bank: KineticState): void {
  bank.slotFrame.fill(-1);
  bank.wade.fill(0);
  bank.prevLevel.fill(0);
  bank.prevCharge.fill(0);
  bank.slotCharge.fill(0);
  bank.slotDt.fill(0);
  for (let i = 0; i < MAX_ACTORS; i++) {
    const r = bank.slots[i];
    r.vx = r.vy = r.vz = r.releaseVX = r.releaseVY = r.releaseVZ = 0;
    r.eventFlags = 0;
  }
}
/** Forget a single slot's history (e.g. actor-local teleport/cut) without affecting any other slot. */
export function invalidateSlot(bank: KineticState, slot: number): void {
  if (!(slot >= 0 && slot < MAX_ACTORS) || (slot | 0) !== slot) return;
  bank.slotFrame[slot] = -1;
  bank.prevLevel[slot] = 0;
  bank.prevCharge[slot] = 0;
  bank.slotCharge[slot] = 0;
  bank.slotDt[slot] = 0;
  for (let k = 0; k < 4; k++) bank.wade[slot * 4 + k] = 0;
  const row = bank.slots[slot];
  row.vx = row.vy = row.vz = 0;
  row.releaseVX = row.releaseVY = row.releaseVZ = 0;
  row.limbContactMask = 0;
  row.eventFlags = 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Phase A: support loads

/**
 * One animal's intended supports this frame. Reuse one object. `tree` −1 means no support on that side; a ground or
 * carried animal publishes nothing. Weights need not be normalized; they are, here. `riderKg` is the mass of
 * whatever rides on the animal (a clinging infant), which has no row of its own.
 */
export interface SupportInput {
  actorId: number;
  massKg: number;
  riderKg: number;
  carried: boolean;
  eventBits: number;
  tree0: number; limb0: number; u0: number; weight0: number;
  tree1: number; limb1: number; u1: number; weight1: number;
  downSpeed: number;
  shakeGain: number;
  windX: number; windZ: number;
}
export function createSupportInput(): SupportInput {
  return {
    actorId: -1, massKg: 0, riderKg: 0, carried: false, eventBits: 0,
    tree0: -1, limb0: -1, u0: 0, weight0: 1, tree1: -1, limb1: -1, u1: 0, weight1: 0,
    downSpeed: 0, shakeGain: 0, windX: 0, windZ: 0,
  };
}

export function beginLoads(bank: KineticState, serial: number): void {
  bank.loads.serial = serial;
  bank.loads.count = 0;
  bank.dropped.loads = 0;
  bank.rejectedLoads = 0;
}

function writeLoad(l: Loads, s: SupportInput, tree: number, limb: number, u: number, kg: number, w: number) {
  const i = l.count++, a = i * LOAD_IDS, b = i * LOAD_VALUES;
  l.ids[a] = s.actorId; l.ids[a + 1] = tree; l.ids[a + 2] = limb; l.ids[a + 3] = s.eventBits;
  l.values[b] = u; l.values[b + 1] = kg; l.values[b + 2] = s.downSpeed; l.values[b + 3] = w;
  l.values[b + 4] = s.shakeGain; l.values[b + 5] = s.windX; l.values[b + 6] = s.windZ; l.values[b + 7] = 0;
}

/**
 * Write one animal's support rows. Returns the rows written (0, 1 or 2). A two-support transfer is written whole or
 * not at all, so a full table never splits an animal's mass.
 */
export function publishSupport(bank: KineticState, s: SupportInput): number {
  if (s.carried) return 0;
  const has0 = s.tree0 >= 0 && s.limb0 >= 0, has1 = s.tree1 >= 0 && s.limb1 >= 0;
  if (!has0 && !has1) return 0;
  const total = s.massKg + s.riderKg;
  if (!finite(total) || total < 0 || !finite(s.downSpeed) || !finite(s.shakeGain) || !finite(s.windX) || !finite(s.windZ)
    || (has0 && !finite(s.u0)) || (has1 && !finite(s.u1))) { bank.rejectedLoads++; return 0; }
  let w0 = has0 ? s.weight0 : 0, w1 = has1 ? s.weight1 : 0;
  if (!finite(w0) || w0 < 0) w0 = 0;
  if (!finite(w1) || w1 < 0) w1 = 0;
  const sum = w0 + w1;
  // No usable weights: the side that exists carries everything, the first when both do.
  if (sum <= 0) { if (has0) w0 = 1; else w1 = 1; } else { w0 /= sum; w1 = 1 - w0; }
  const both = w0 > 0 && w1 > 0, l = bank.loads;
  if (l.count + (both ? 2 : 1) > MAX_LOADS) { bank.dropped.loads += both ? 2 : 1; return 0; }
  if (both) {
    const kg0 = total * w0;
    writeLoad(l, s, s.tree0, s.limb0, s.u0, kg0, w0);
    writeLoad(l, s, s.tree1, s.limb1, s.u1, total - kg0, w1);
    return 2;
  }
  if (w0 > 0) writeLoad(l, s, s.tree0, s.limb0, s.u0, total, 1);
  else writeLoad(l, s, s.tree1, s.limb1, s.u1, total, 1);
  return 1;
}

/**
 * Read back the supported kg the table holds for (actor, tree, limb), the same rows phase B's update uses, or −1 if
 * there is none. Linear over the rows: at most 160.
 */
export function supportedKg(loads: SupportLoads, actorId: number, tree: number, limb: number): number {
  for (let i = 0; i < loads.count; i++) {
    const a = i * LOAD_IDS;
    if (loads.ids[a] === actorId && loads.ids[a + 1] === tree && loads.ids[a + 2] === limb) return loads.values[i * LOAD_VALUES + 1];
  }
  return -1;
}

/** Total supported kg in the table, summed in f64. */
export function totalSupportedKg(loads: SupportLoads): number {
  let kg = 0;
  for (let i = 0; i < loads.count; i++) kg += loads.values[i * LOAD_VALUES + 1];
  return kg;
}

// ---------------------------------------------------------------------------------------------------------------
// Phase B: rows

/**
 * One posed animal for publishRow. Reuse one object. `slot` is the animal's stable layer slot (0..159): a slot whose
 * id changes, or that was not published on the previous serial, is a reuse and starts with zero velocities.
 * `eventLevel` holds the event bits that are currently true; the row publishes their rising edges.
 */
export interface RowInput {
  slot: number;
  id: number; hostTree: number; size: number; carried: boolean; low: boolean; ageS: number;
  /** 27 values: hips, spine, chest, head, handL, handR, footL, footR, origin (POINT offsets). */
  points: ArrayLike<number>;
  relSize: number;
  /** Real pose time since the previous frame, seconds. */
  dt: number;
  limbContactMask: number;
  eventLevel: number;
  branchSeed: number; branchU: number;
  /** True while the right hand is constrained (gripping what it will release). */
  rightHandConstrained: boolean;
  /** Local water surface for emitWater, −Infinity on dry ground. */
  waterY: number;
  /** Coat wetness (P10.x) and whether the ground underfoot is dry, for emitEventBursts. */
  wet: number;
  dryGround: boolean;
  /** 0..1, where each burst's count sits within its kind's range. */
  burstStrength: number;
  /** True when this actor had a local discontinuity (teleport, carrier/mode switch) this frame. */
  cut?: boolean;
  /** True when this actor is charging (triggers §3.1 dry-ground dust burst without synthesizing a drum event). */
  charging?: boolean;
}
export function createRowInput(): RowInput {
  return {
    slot: 0, id: -1, hostTree: -1, size: 1, carried: false, low: false, ageS: 0, points: new Float64Array(27),
    relSize: 1, dt: 0, limbContactMask: 0, eventLevel: 0, branchSeed: -1, branchU: 0, rightHandConstrained: false,
    waterY: -Infinity, wet: 0, dryGround: true, burstStrength: 0.5, cut: false, charging: false,
  };
}

/** What phase B needs about the frame. Reuse one object. focalId is the follow target (heroHint), −1 for none. */
export interface SnapshotInput { serial: number; focusX: number; focusZ: number; focalId: number; cut: boolean }
export function createSnapshotInput(): SnapshotInput { return { serial: 0, focusX: 0, focusZ: 0, focalId: -1, cut: false }; }

/** Start phase B of a serial. A cut forgets all history, so every velocity this frame is zero. */
export function beginSnapshot(bank: KineticState, frame: SnapshotInput): void {
  const { serial, focusX, focusZ, focalId } = frame;
  if (frame.cut) resetKinetic(bank);
  const s = bank.snapshot;
  s.serial = serial; s.count = 0;
  s.wakes.count = s.water.count = s.bursts.count = 0;
  bank.dropped.wakes = bank.dropped.water = bank.dropped.bursts = 0;
  bank.rejected = 0;
  bank.frame++;
  bank.focusX = finite(focusX) ? focusX : 0;
  bank.focusZ = finite(focusZ) ? focusZ : 0;
  bank.focalId = focalId;
}

function popcount8(x: number) { x = x - ((x >> 1) & 0x55); x = (x & 0x33) + ((x >> 2) & 0x33); return (x + (x >> 4)) & 0x0f; }

/**
 * Publish one row. Returns the row, or null when it was refused (bad slot, a slot already published this frame, or a
 * non-finite point, size or branch value). A refused row leaves the slot's history untouched.
 */
export function publishRow(bank: KineticState, input: RowInput): KineticRow | null {
  const slot = input.slot, s = bank.snapshot;
  if (!(slot >= 0 && slot < MAX_ACTORS) || (slot | 0) !== slot || bank.slotFrame[slot] === bank.frame) { bank.rejected++; return null; }
  const p = input.points;
  if (!finite(input.size) || !finite(input.relSize) || !finite(input.branchU) || !finite(input.branchSeed)) { bank.rejected++; return null; }
  for (let k = 0; k < 27; k++) if (!finite(p[k])) { bank.rejected++; return null; }
  const row = bank.slots[slot], prev = bank.prevPoints, o = slot * 27, dt = input.dt;
  // History: the same animal in this slot on the bank's previous frame, with no global or actor-local cut in between.
  const historic = !input.cut && row.id === input.id && bank.slotFrame[slot] === bank.frame - 1;
  const moving = historic && finite(dt) && dt > 0;
  if (moving) {
    const inv = 1 / dt, r = POINT.origin, h = POINT.handR;
    row.vx = (p[r] - row.points[r]) * inv; row.vy = (p[r + 1] - row.points[r + 1]) * inv; row.vz = (p[r + 2] - row.points[r + 2]) * inv;
    if (input.rightHandConstrained) {
      row.releaseVX = (p[h] - row.points[h]) * inv; row.releaseVY = (p[h + 1] - row.points[h + 1]) * inv; row.releaseVZ = (p[h + 2] - row.points[h + 2]) * inv;
    }
  } else {
    // No elapsed time: nothing moves this frame, but the last constrained release velocity is kept.
    row.vx = row.vy = row.vz = 0;
    if (!historic) {
      // Cut, actor teleport, slot reuse or a gap: no history at all.
      row.releaseVX = row.releaseVY = row.releaseVZ = 0;
      for (let k = 0; k < 4; k++) bank.wade[slot * 4 + k] = 0;
      if (row.id !== input.id) row.eventSerial = 0;
    }
  }
  bank.slotDt[slot] = moving ? dt : 0;
  // The previous frame's points are kept for limb sweeps and water crossings; without history they equal this frame.
  for (let k = 0; k < 27; k++) { prev[o + k] = historic ? row.points[k] : p[k]; row.points[k] = p[k]; }
  row.id = input.id; row.hostTree = input.hostTree; row.size = input.size; row.carried = input.carried;
  row.low = input.low; row.ageS = input.ageS;
  row.massKg = 45 * input.relSize * input.relSize * input.relSize;   // massKg, inline: no boxed return
  row.limbContactMask = input.limbContactMask & 15;
  // Rising edges only against a known previous frame: an event already under way is not new after a cut or reuse.
  const level = input.eventLevel & 255, rising = historic ? level & ~bank.prevLevel[slot] & 255 : 0;
  row.eventFlags = rising;
  row.eventSerial += popcount8(rising);
  bank.prevLevel[slot] = level;
  const charge = input.charging ? 1 : 0;
  bank.slotCharge[slot] = historic ? charge & ~bank.prevCharge[slot] : 0;
  bank.prevCharge[slot] = charge;
  if (input.branchSeed < 0 || input.hostTree < 0) { row.branchSeed = -1; row.branchU = 0; }
  else { row.branchSeed = input.branchSeed; row.branchU = input.branchU; }
  bank.slotWaterY[slot] = input.waterY === -Infinity || finite(input.waterY) ? input.waterY : -Infinity;
  const wet = input.wet, strength = input.burstStrength;
  bank.slotWet[slot] = wet > 0 ? wet < 1 ? wet : 1 : 0;              // NaN fails both tests and lands on 0
  bank.slotDry[slot] = input.dryGround ? 1 : 0;
  bank.slotBurst[slot] = strength > 0 ? strength < 1 ? strength : 1 : 0;
  bank.slotFrame[slot] = bank.frame;
  s.rows[s.count++] = row;
  return row;
}

/** True when a row may source wakes, water and bursts: fresh, not carried, and published this serial. */
function sources(bank: KineticState, row: KineticRow, slot: number) {
  return !row.carried && row.ageS <= EXPIRED_S && bank.slotFrame[slot] === bank.frame;
}

// ---------------------------------------------------------------------------------------------------------------
// Packed records with priority eviction
//
// The hot path passes no loose floating-point numbers between functions: V8 boxes each one handed to a call it does
// not inline, which is an allocation per argument. A record is written into bank.scratch and committed with small
// integers only. pushWake / pushWater / pushBurst take loose numbers for convenience (rare sources, tests).

/** Table index for commit: wakes, water, bursts. */
const WAKES = 0, WATER = 1, BURSTS = 2;

/** Lower is more important: focal actor, then distance to the focus, then actor id, then limb. < 0 when a outranks b. */
function rank(k: Keys, a: number, b: number): number {
  if (k.focal[a] !== k.focal[b]) return k.focal[a] - k.focal[b];
  if (k.dist[a] !== k.dist[b]) return k.dist[a] < k.dist[b] ? -1 : 1;
  if (k.id[a] !== k.id[b]) return k.id[a] < k.id[b] ? -1 : 1;
  return k.limb[a] - k.limb[b];
}

/**
 * Commit bank.scratch to a table. The candidate's keys go in the spare key slot at index `cap`. At capacity the least
 * important record, the candidate or an existing one, is dropped and counted. Returns true when the candidate is in.
 */
function commit(bank: KineticState, which: number, id: number, limb: number): boolean {
  const c = bank.scratch, s = bank.snapshot;
  const table = which === WAKES ? s.wakes : which === WATER ? s.water : s.bursts;
  const k = which === WAKES ? bank.wakeKeys : which === WATER ? bank.waterKeys : bank.burstKeys;
  const cap = which === WAKES ? MAX_WAKES : which === WATER ? MAX_WATER : MAX_BURSTS;
  if (which === BURSTS) {
    if (c[7] !== 0 && c[7] !== 1 && c[7] !== 2 && c[7] !== 3) { bank.rejected++; return false; }
    // An integer index: a float key into an array is a slow, allocating lookup.
    const kind = c[7] | 0, lo = BURST_COUNT[kind][0], hi = BURST_COUNT[kind][1];
    if (finite(c[3])) c[3] = Math.round(c[3] < lo ? lo : c[3] > hi ? hi : c[3]);
  } else if (which === WAKES) c[7] = c[7] < 0 ? 0 : c[7] > 1 ? 1 : c[7];
  for (let i = 0; i < RECORD_FLOATS; i++) if (!finite(c[i])) { bank.rejected++; return false; }
  // Record centre in XZ: the segment midpoint for wakes, x and z for water (lanes 0, 1) and bursts (lanes 0, 2).
  const x = which === WAKES ? 0.5 * (c[0] + c[2]) : c[0];
  const z = which === WAKES ? 0.5 * (c[1] + c[3]) : which === WATER ? c[1] : c[2];
  const dx = x - bank.focusX, dz = z - bank.focusZ;
  k.focal[cap] = id === bank.focalId && id >= 0 ? 0 : 1; k.dist[cap] = dx * dx + dz * dz; k.id[cap] = id; k.limb[cap] = limb;
  let at = table.count;
  if (at >= cap) {
    let worst = 0;
    for (let i = 1; i < cap; i++) if (rank(k, i, worst) > 0) worst = i;
    if (which === WAKES) bank.dropped.wakes++; else if (which === WATER) bank.dropped.water++; else bank.dropped.bursts++;
    if (rank(k, worst, cap) <= 0) return false;
    at = worst;
  } else table.count++;
  table.data.set(c, at * RECORD_FLOATS);
  k.focal[at] = k.focal[cap]; k.dist[at] = k.dist[cap]; k.id[at] = id; k.limb[at] = limb;
  return true;
}

/** Commit the wake in bank.scratch (ax, az, bx, bz, vx, vz, radius, strength). No allocation. */
export function commitWake(bank: KineticState, id: number, limb: number): boolean { return commit(bank, WAKES, id, limb); }
/** Commit a slot-sourced wake (e.g. dragged branch) enforcing the same freshness & carry exclusions as emitWakes. */
export function commitSlotWake(bank: KineticState, slot: number, limb: number): boolean {
  if (!(slot >= 0 && slot < MAX_ACTORS) || (slot | 0) !== slot) return false;
  const row = bank.slots[slot];
  if (!sources(bank, row, slot)) return false;
  return commit(bank, WAKES, row.id, limb);
}
/** Commit the water entry in bank.scratch (x, z, radius, surfaceY, vx, vz, signed displacement, kind). No allocation. */
export function commitWater(bank: KineticState, id: number, limb: number): boolean { return commit(bank, WATER, id, limb); }
/** Commit the burst in bank.scratch (x, y, z, count, vx, vy, vz, kind); the count is clamped to the kind's range. */
export function commitBurst(bank: KineticState, id: number): boolean { return commit(bank, BURSTS, id, NO_LIMB); }

function swap(table: Packed, k: Keys, a: number, b: number) {
  const d = table.data, oa = a * RECORD_FLOATS, ob = b * RECORD_FLOATS;
  for (let i = 0; i < RECORD_FLOATS; i++) { const t = d[oa + i]; d[oa + i] = d[ob + i]; d[ob + i] = t; }
  let t = k.focal[a]; k.focal[a] = k.focal[b]; k.focal[b] = t;
  let f = k.dist[a]; k.dist[a] = k.dist[b]; k.dist[b] = f;
  f = k.id[a]; k.id[a] = k.id[b]; k.id[b] = f;
  t = k.limb[a]; k.limb[a] = k.limb[b]; k.limb[b] = t;
}
/** Insertion sort into priority order, so the published layout does not depend on the order sources arrived in. */
function order(table: Packed, k: Keys) {
  for (let i = 1; i < table.count; i++)
    for (let j = i; j > 0 && rank(k, j - 1, j) > 0; j--) swap(table, k, j - 1, j);
}

/** One wake segment from loose numbers. Convenience for rare sources; the per-frame path uses commitWake. */
export function pushWake(bank: KineticState, id: number, limb: number,
  ax: number, az: number, bx: number, bz: number, vx: number, vz: number, radius: number, strength: number): boolean {
  const c = bank.scratch;
  c[0] = ax; c[1] = az; c[2] = bx; c[3] = bz; c[4] = vx; c[5] = vz; c[6] = radius; c[7] = strength;
  return commit(bank, WAKES, id, limb);
}
/** One water entry from loose numbers. */
export function pushWater(bank: KineticState, id: number, limb: number,
  x: number, z: number, radius: number, surfaceY: number, vx: number, vz: number, disp: number, kind: number): boolean {
  const c = bank.scratch;
  c[0] = x; c[1] = z; c[2] = radius; c[3] = surfaceY; c[4] = vx; c[5] = vz; c[6] = disp; c[7] = kind;
  return commit(bank, WATER, id, limb);
}
/** One burst from loose numbers. The count is clamped to the kind's range. */
export function pushBurst(bank: KineticState, id: number, kind: number, count: number,
  x: number, y: number, z: number, vx: number, vy: number, vz: number): boolean {
  const c = bank.scratch;
  c[0] = x; c[1] = y; c[2] = z; c[3] = count; c[4] = vx; c[5] = vy; c[6] = vz; c[7] = kind;
  return commit(bank, BURSTS, id, NO_LIMB);
}

/**
 * Ground wakes of one published slot: the hips-to-chest torso segment (radius 0.15·size) and a sweep per planted limb
 * from where it was last frame (radius 0.05·size). Strength clamp(speed / 1.5, 0, 1). Only for fresh, uncarried
 * animals on the ground (hostTree < 0).
 */
export function emitWakes(bank: KineticState, slot: number): void {
  const row = bank.slots[slot];
  if (!sources(bank, row, slot) || row.hostTree >= 0) return;
  const p = row.points, c = bank.scratch, prev = bank.prevPoints, o = slot * 27;
  const speed = Math.sqrt(row.vx * row.vx + row.vz * row.vz), strength = speed >= 1.5 ? 1 : speed / 1.5;
  c[0] = p[POINT.hips]; c[1] = p[POINT.hips + 2]; c[2] = p[POINT.chest]; c[3] = p[POINT.chest + 2];
  c[4] = row.vx; c[5] = row.vz; c[6] = 0.15 * row.size; c[7] = strength;
  commit(bank, WAKES, row.id, NO_LIMB);
  for (let limb = 0; limb < 4; limb++) {
    if (!(row.limbContactMask & (1 << limb))) continue;
    const q = LIMB_POINT[limb];
    c[0] = prev[o + q]; c[1] = prev[o + q + 2]; c[2] = p[q]; c[3] = p[q + 2];
    c[4] = row.vx; c[5] = row.vz; c[6] = 0.05 * row.size; c[7] = strength;
    commit(bank, WAKES, row.id, limb);
  }
}

/**
 * Water entries of one published slot against its row's waterY (−Infinity when dry): a ring when a limb end crosses
 * the surface downward, and every WADE_PERIOD_S while it stays under. Feet are kind 0, hands kind 1.
 */
export function emitWater(bank: KineticState, slot: number): void {
  const row = bank.slots[slot], waterY = bank.slotWaterY[slot];
  if (!sources(bank, row, slot) || !finite(waterY)) return;
  const p = row.points, prev = bank.prevPoints, o = slot * 27, dt = bank.slotDt[slot], c = bank.scratch;
  for (let limb = 0; limb < 4; limb++) {
    const q = LIMB_POINT[limb], y = p[q + 1], wi = slot * 4 + limb;
    if (y > waterY) { bank.wade[wi] = 0; continue; }
    if (!(dt > 0)) continue;
    const y0 = prev[o + q + 1], crossed = y0 > waterY;
    let ring = crossed;
    if (crossed) bank.wade[wi] = 0;
    else {
      bank.wade[wi] += dt;
      if (bank.wade[wi] >= WADE_PERIOD_S) { bank.wade[wi] -= WADE_PERIOD_S; ring = true; }
    }
    if (!ring) continue;
    const inv = 1 / dt, vDown = crossed && y0 > y ? (y0 - y) * inv : 0;
    // waterRadius and waterDisp, written out: a float returned from a call that is not inlined is boxed.
    const radius = 0.17 * row.size, disp = 0.012 + 0.010 * vDown;
    c[0] = p[q]; c[1] = p[q + 2]; c[2] = radius < 0.18 ? 0.18 : radius > 0.32 ? 0.32 : radius; c[3] = waterY;
    c[4] = (p[q] - prev[o + q]) * inv; c[5] = (p[q + 2] - prev[o + q + 2]) * inv;
    c[6] = disp < 0.008 ? -0.008 : disp > 0.045 ? -0.045 : -disp; c[7] = limb < 2 ? WATER_KIND.hand : WATER_KIND.foot;
    commit(bank, WATER, row.id, limb);
  }
}

/** Fill bank.scratch with a burst of `kind` at point offset `at` of a row, count from the slot's burst strength. */
function burst(bank: KineticState, row: KineticRow, slot: number, kind: number, at: number, vy: boolean) {
  const c = bank.scratch, p = row.points, range = BURST_COUNT[kind];
  c[0] = p[at]; c[1] = p[at + 1]; c[2] = p[at + 2];
  c[3] = range[0] + bank.slotBurst[slot] * (range[1] - range[0]);   // kind is an integer here
  c[4] = row.vx; c[5] = vy ? row.vy : 0; c[6] = row.vz; c[7] = kind;
  commit(bank, BURSTS, row.id, NO_LIMB);
}

/**
 * Bursts from this frame's rising events of one published slot: leaves on landing in a tree and on a display shake,
 * droplets on a shake while the coat is wet (wet > 0.3), twigs on a drag, dust on a drum over dry ground. The row's
 * burstStrength (0..1) scales each count within its kind's range.
 */
export function emitEventBursts(bank: KineticState, slot: number): void {
  const row = bank.slots[slot];
  if (!sources(bank, row, slot)) return;
  const e = row.eventFlags, ch = bank.slotCharge[slot];
  if (!e && !ch) return;
  if ((e & EVENT.landed && row.hostTree >= 0) || e & EVENT.shake) burst(bank, row, slot, BURST_KIND.leaf, POINT.chest, true);
  if (e & EVENT.shake && bank.slotWet[slot] > 0.3) burst(bank, row, slot, BURST_KIND.droplet, POINT.chest, true);
  if (e & EVENT.drag) burst(bank, row, slot, BURST_KIND.twig, POINT.handR, true);
  if (((e & EVENT.drum) || ch) && bank.slotDry[slot]) burst(bank, row, slot, BURST_KIND.dust, POINT.origin, false);
}

/** End phase B: put each packed table in priority order. */
export function finishSnapshot(bank: KineticState): void {
  const s = bank.snapshot;
  order(s.wakes, bank.wakeKeys);
  order(s.water, bank.waterKeys);
  order(s.bursts, bank.burstKeys);
}
