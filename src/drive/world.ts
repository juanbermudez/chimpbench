import workingBase from '../../data/presets/M6-W50.json';
import { PACKET_V2_VERSION } from '../kernel/packet-v2';
import type { AdapterIdentity } from '../providers/types';
import { V2_BASE_SWITCHES } from '../rl/vec-env';
import type { Overrides, ParamSettings } from '../sim/params';
import { TICK_HOURS } from '../sim/state';
import { createWorld, tickWorld } from '../simulation';
import type { Chimp, DriveSpec, World } from '../types';

// Pure population-wide D1 v11 world configuration: every living chimpanzee
// (minAge = 0) is controlled by the d1-Omni-2B + LadybugDB v11 decision model
// (or a deterministic recorded D1 replay) in lockstep, with zero rules burn-in.

/** Minimum age for model-controlled chimps: 0 = every living chimp (infants & juveniles included). */
export const DRIVE_MIN_AGE = 0;
/** Default rules burn-in days before model control begins: 0 = pure model from tick 0. */
export const DRIVE_BURN_IN_DAYS = 0;
/** Watchdog timeout on a single local D1 call (ms). Exceeding it pauses fail-closed rather than calling rules. */
export const DRIVE_CALL_MS = 30_000;
/** Canonical v2/v11 switches merged onto M6-W50 for both Live D1 and deterministic Replay worlds. */
export const DRIVE_SWITCHES = { ...V2_BASE_SWITCHES } as const;
/** Kernel-arm settings for D1 lockstep worlds. */
export const DRIVE_ARM = { kernelGate: 1, kernelNoRulesPick: 0 } as const;
/** Deterministic draw settings metadata (kept structurally compatible with saved World.modelPolicy.drive). */
export const DRIVE_DECODE: DriveSpec['decode'] = { mode: 'draw', salt: 1, hold: 'act' };
export const DRIVE_RESULT = 'd1-Omni-2B + LadybugDB v11';
export const DRIVE_RESULT_LONG = 'd1-Omni-2B + LadybugDB v11 population-wide lockstep (every living chimpanzee decides through D1, with zero silent rules fallbacks)';
export const DRIVE_REFUSED_SEEDS: readonly number[] = [3613, 4111, 4222, 3457, 3823, 4333, 4444, 3011, 3643, 3701, 3187, 3079, 3517];

/** Ticks in a simulated day (15 s/tick => 5760 ticks/day). */
export const DAY_TICKS = Math.round(24 / TICK_HOURS);

/** Parameters for a canonical ChimpBench v11 D1 world (`M6-W50 + V2_BASE_SWITCHES`). */
export function driveParams(): Overrides {
  return { ...(workingBase as Overrides), ...DRIVE_SWITCHES };
}

/** Alias used by live web app & replay loader. */
export const d1WorldParams = driveParams;

// Pure-JS synchronous SHA-256 (works identically in browser & Node, matching Python hashlib.sha256).
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(x => x.toString(16).padStart(8, '0')).join('');
}

let cachedParamsHash: string | null = null;
/** Canonical 16-hex SHA-256 over `{profile:'field', params:{...M6-W50, ...V2_BASE_SWITCHES}}` matching record_web_replay.py. */
export function d1ParamsHash(): string {
  if (cachedParamsHash) return cachedParamsHash;
  const merged = driveParams() as Record<string, number>;
  const sorted: Record<string, number> = {};
  for (const k of Object.keys(merged).sort()) sorted[k] = merged[k];
  cachedParamsHash = sha256Hex(JSON.stringify({ profile: 'field', params: sorted })).slice(0, 16);
  return cachedParamsHash;
}

/** A new field-profile world on the canonical D1 v11 switches, at day 0 / tick 0. */
export function driveBase(seed: number, profile: 'field' | 'compressed' = 'field'): World {
  return createWorld(seed, { profile, params: driveParams() });
}

/** Optional burn-in generator (0 days by default = zero ticks on rules). */
export function* burnIn(world: World, days: number): Generator<number, void, void> {
  const n = Math.max(0, Math.round(days * DAY_TICKS));
  for (let i = 0; i < n; i++) {
    tickWorld(world);
    if ((i + 1) % 240 === 0 || i + 1 === n) yield (i + 1) / n;
  }
}

/**
 * Arms a world for pure population-wide lockstep D1 model control across every
 * living chimp (minAge = 0 by default).
 */
export function armDriveWorld(base: World, burnInDays = DRIVE_BURN_IN_DAYS, minAge = DRIVE_MIN_AGE): World {
  const w = structuredClone(base), settings = (w as unknown as { sim: { params: ParamSettings } }).sim.params;
  settings.overrides = { ...settings.overrides, ...DRIVE_ARM };
  const drive: DriveSpec = { who: 'all', minAge, contract: PACKET_V2_VERSION, burnInDays, decode: { ...DRIVE_DECODE }, adapter: null };
  w.modelPolicy = { ...w.modelPolicy, mode: 'lockstep', drive };
  setMembership(w, minAge);
  return w;
}

/** Builds a population-wide lockstep D1 world (zero burn-in by default, minAge = 0). */
export function createDriveWorld(seed: number, burnInDays = DRIVE_BURN_IN_DAYS, minAge = DRIVE_MIN_AGE, profile: 'field' | 'compressed' = 'field'): World {
  const base = driveBase(seed, profile);
  for (const _ of burnIn(base, burnInDays)) { /* optional burn-in */ }
  return armDriveWorld(base, burnInDays, minAge);
}

export const isDriveWorld = (w: World): boolean => w.modelPolicy.drive !== undefined;
/** Every living chimp (age >= minAge; default minAge = 0 includes infants & juveniles). */
export const isDrivenChimp = (c: Chimp, minAge = DRIVE_MIN_AGE): boolean => c.alive && c.age >= minAge;
/** Backwards-compatible alias for isDrivenChimp. */
export const isDrivenAdult = isDrivenChimp;

/** Sets every living chimp's controller to 'model' (default minAge = 0). */
export function setMembership(world: World, minAge = world.modelPolicy.drive?.minAge ?? DRIVE_MIN_AGE): void {
  for (const c of world.chimps) c.controller = isDrivenChimp(c, minAge) ? 'model' : 'rules';
}

/** All living model-controlled chimp ids, in world order. */
export function drivenIds(world: World, minAge = world.modelPolicy.drive?.minAge ?? DRIVE_MIN_AGE): number[] {
  return world.chimps.filter(c => isDrivenChimp(c, minAge)).map(c => c.id);
}

/** Narrowed provider status view for D1 v11 adapter contract verification. */
export interface Serving { ready: boolean; phase: string; error?: string; identity?: AdapterIdentity }

/** Why this D1 world may not play now, or '' when ready. */
export function driveArmProblem(spec: DriveSpec, s: Serving): string {
  if (!s.ready) {
    return `Local D1 model is not ready${s.error ? `: ${s.error}` : ` (${s.phase || 'offline'})`}. Connect Local D1 or switch to the Saved D1 Replay; the simulation stays paused.`;
  }
  const id = s.identity;
  if (!id) return 'The D1 provider did not report compatible chimp-v2 identity metadata, so the simulation stays paused.';
  if (id.packetVersion !== spec.contract) {
    return `Adapter ${id.adapter} serves contract ${id.packetVersion}; this world expects ${spec.contract}.`;
  }
  const b = spec.adapter;
  if (b && (b.adapter !== id.adapter || b.sha256 !== id.sha256 || b.packetVersion !== id.packetVersion)) {
    return `This world was saved with adapter ${b.adapter} (${b.sha256.slice(0, 12)}); the provider now serves ${id.adapter} (${id.sha256.slice(0, 12)}).`;
  }
  return '';
}
