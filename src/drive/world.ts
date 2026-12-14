import workingBase from '../../data/presets/M6-W50.json';
import { R15_PACKET_VERSION } from '../kernel/resource-contract';
import type { Overrides, ParamSettings } from '../sim/params';
import { TICK_HOURS } from '../sim/state';
import { createWorld, tickWorld } from '../simulation';
import type { Chimp, DriveSpec, World } from '../types';

// Pure population-wide model-drive configuration: every living chimpanzee
// (minAge = 0 by default) is controlled by the decision model in lockstep, with
// zero rules burn-in by default (optional burnInDays > 0 can still be requested
// explicitly when reproducing legacy staged protocols).

/** Minimum age for model-controlled chimps: 0 = every living chimp (infants & juveniles included). */
export const DRIVE_MIN_AGE = 0;
/** Default rules burn-in days before model control begins: 0 = pure model from tick 0. */
export const DRIVE_BURN_IN_DAYS = 0;
/** Watchdog timeout on a single provider call (ms). Exceeding it halts fail-closed rather than calling rules. */
export const DRIVE_CALL_MS = 30_000;
/** Two-stage resource-target switches for R15/R16 adapter worlds. */
export const DRIVE_SWITCHES = { observeV4: 1, observeV5: 1, menuParity: 1, resourceTargets: 1, activityFirst: 2 } as const;
/** Kernel-arm settings for adapter worlds. */
export const DRIVE_ARM = { kernelGate: 1, kernelNoRulesPick: 0 } as const;
/** Deterministic seeded draw decode at salt 1, epochs by act. */
export const DRIVE_DECODE: DriveSpec['decode'] = { mode: 'draw', salt: 1, hold: 'act' };
export const DRIVE_RESULT = 'population-wide decision model';
export const DRIVE_RESULT_LONG = 'population-wide decision model (every living chimpanzee decides through the active model provider in lockstep, with zero silent rules fallbacks)';
/**
 * Seeds reserved by registered sealed/test stages.
 */
export const DRIVE_REFUSED_SEEDS: readonly number[] = [3613, 4111, 4222, 3457, 3823, 4333, 4444, 3011, 3643, 3701, 3187, 3079, 3517];

/** Ticks in a simulated day. */
export const DAY_TICKS = Math.round(24 / TICK_HOURS);

/** Parameters for a two-stage adapter world. */
export function driveParams(): Overrides {
  return { ...(workingBase as Overrides), ...DRIVE_SWITCHES };
}

/** Why a reserved stage seed is refused, or ''. */
export function driveSeedRefusal(seed: number): string {
  return DRIVE_REFUSED_SEEDS.includes(seed) ? `Seed ${seed} is held by a registered stage (sealed, reserved or test worlds); choose another seed.` : '';
}

/** A new world on the adapter switches, at day 0. */
export function driveBase(seed: number): World {
  return createWorld(seed, { profile: 'field', params: driveParams() });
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
 * Arms a world for pure population-wide lockstep model control across every
 * living chimp (minAge = 0 by default).
 */
export function armDriveWorld(base: World, burnInDays = DRIVE_BURN_IN_DAYS, minAge = DRIVE_MIN_AGE): World {
  const w = structuredClone(base), settings = (w as unknown as { sim: { params: ParamSettings } }).sim.params;
  settings.overrides = { ...settings.overrides, ...DRIVE_ARM };
  const drive: DriveSpec = { who: 'all', minAge, contract: R15_PACKET_VERSION, burnInDays, decode: { ...DRIVE_DECODE }, adapter: null };
  w.modelPolicy = { ...w.modelPolicy, mode: 'lockstep', drive };
  setMembership(w, minAge);
  return w;
}

/** Builds a population-wide lockstep world (zero burn-in by default). */
export function createDriveWorld(seed: number, burnInDays = DRIVE_BURN_IN_DAYS, minAge = DRIVE_MIN_AGE): World {
  const base = driveBase(seed);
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

/** Narrowed provider status view for adapter contract verification. */
export interface Serving { ready: boolean; phase: string; error?: string; identity?: { adapter: string; sha256: string; packetVersion: string } }

/**
 * Why this adapter-bound world may not play now, or '' when ready.
 */
export function driveArmProblem(spec: DriveSpec, s: Serving): string {
  if (!s.ready) return `No verified adapter is ready on this server${s.error ? `: ${s.error}` : ` (${s.phase || 'not started'})`}. Start it in the model panel (M); the simulation stays paused until verified weights are ready.`;
  const id = s.identity;
  if (!id) return 'The server did not say which adapter it loaded, so the simulation stays paused.';
  if (id.packetVersion !== spec.contract) return `The adapter ${id.adapter} serves the contract ${id.packetVersion}; this world's menu is ${spec.contract}.`;
  const b = spec.adapter;
  if (b && (b.adapter !== id.adapter || b.sha256 !== id.sha256 || b.packetVersion !== id.packetVersion)) {
    return `This world was saved with the adapter ${b.adapter} (weights ${b.sha256.slice(0, 12)}); the server now serves ${id.adapter} (weights ${id.sha256.slice(0, 12)}). It plays only with the adapter it was saved with.`;
  }
  return '';
}
