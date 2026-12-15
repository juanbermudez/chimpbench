import { applyDecision } from './simulation';
import { buildLegalRequest, legalTargetRequest } from './sim/legal';
import { deficitDrive, digestaCaps, energyNeed, ledgerOf, massOf } from './sim/energy';
import { paramsOf } from './sim/params';
import { ix, TICK_HOURS } from './sim/state';
import { buildPacketV2, PACKET_V2_V12_BASE_TOKENS, type EndorDecisionPacket } from './kernel/packet-v2';
import { RESOURCE_KIND_LABELS } from './kernel/resource-contract';
import { readAnswer } from './kernel/answer';
import type { KernelRequest } from './kernel/types';
import { adapterIdentity, d1Provider } from './providers/http';
import { DEFAULT_D1_BASE_URL } from './providers/config';
import type { ReplayDecisionProvider } from './providers/replay';
import {
  ProviderError,
  type AdapterIdentity,
  type BioStateTelemetry,
  type BioTraceReadout,
  type D1DecisionItem,
  type DecisionProvider,
  type LadybugMemoryTelemetry,
  type ProviderAnswer,
  type ReplayProgressInfo,
} from './providers/types';
import { buildBioMeta, type BioDecisionMeta, type BoutIntegralMeta } from './rl/bio-meta';
import { computeDominanceTerm, DEFAULT_HOMEOSTATIC_WEIGHTS, snapshotHomeostasis, type HomeostaticSnapshot } from './rl/reward';
import { attachNewbornGuard, createDecisionBiology, decisionBioMeta, decisionKey, decisionPacket, decisionSnapshot, detachNewbornGuard, observeDecisionBiology, settleDecision, type DecisionBiology } from './rl/decision-runtime';
import type { Candidate, Chimp, DecisionContext, World } from './types';

// Pure population-wide D1 lockstep decision loop:
// - Every living chimpanzee (minAge = 0) has controller = 'model' and world.modelPolicy.mode = 'lockstep'.
// - Every decision uses the score-blind two-stage legal action space (buildLegalRequest + legalTargetRequest)
//   and canonical <= 256-token `chimp-v2` packets + biological outcome metadata (buildBioMeta).
// - Live D1 mode batches all waiting chimps on a tick into /decide_batch in lockstep.
// - Saved Replay mode replays recorded D1 decisions deterministically in exact world order.
// - D1 v12 makes sequential requests using the shared research decision runtime.
// - Forced single-legal-option cases apply options[0] directly via applyDecision() ('single-legal-option').
// - ZERO resolveByRules() fallbacks: on disconnect, timeout, or provider error in Live D1 mode,
//   the loop fails closed (pausedReason) so the simulation clock pauses cleanly.

export interface StageCallTrace {
  stage: 'kind' | 'target' | 'flat';
  label: string;
  choiceIndex: number;
  probability: number;
}

export type DecisionTraceSource = 'model' | 'single-legal-option';

export interface DecisionTrace {
  id: string;
  chimpId: number;
  chimpName: string;
  time: number;
  context: DecisionContext;
  /** The score-blind legal menu shown to D1 (Stage-2 targets when applicable, else Stage-1 kinds). */
  options: Candidate[];
  /** D1 softmax probabilities aligned with options (or [1] for single-legal-option). */
  probabilities: number[];
  choiceIndex: number;
  rulesIndex: number;
  applied: boolean;
  discardedReason: string;
  latencyMs: number;
  inputTokens: number;
  source: DecisionTraceSource;
  /** '' or how an applied answer was applied, e.g. 'activity chosen first: ...'. */
  note: string;
  provider?: string;
  model?: string;
  identity?: AdapterIdentity;
  /** Per-stage D1 choice summary (Stage-1 activity + Stage-2 target). */
  stageCalls?: StageCallTrace[];
  /** Human-readable LadybugDB memory summary injected into this decision (live or recorded). */
  memorySummary?: string;
  /** Raw state.graph_mem string injected by LadybugDB, when present. */
  graphMem?: string;
  /** Live bio-plasticity telemetry for this chimp, when returned by Local D1. */
  bioState?: BioStateTelemetry;
  bioTrace?: BioTraceReadout;
}

export interface LockstepPassProgress {
  /** Total waiting chimps requiring D1 inference in the current pass. */
  total: number;
  /** Chimps settled so far in this pass. */
  completed: number;
  /** Currently in-flight chimp id, or -1 for batch / idle. */
  askingId: number;
  /** Currently in-flight chimp name or batch description. */
  askingName: string;
  /** Wall-clock timestamp (ms) when this pass began. */
  startedAt: number;
}

export interface DecisionController {
  enabled: boolean;
  ready: boolean;
  busy: boolean;
  phase: string;
  status: string;
  lastError: string;
  /** Non-empty when fail-closed halted (Local D1 offline, disconnected, errored, or timed out). */
  pausedReason: string;
  /** True when Saved D1 Replay reached the end of its recorded trace cleanly. */
  replayFinished: boolean;
  /** Live replay progress metadata when provider === 'replay'. */
  replayProgress: ReplayProgressInfo | null;
  /** Live LadybugDB memory & bio-plasticity graph summary. */
  memory: LadybugMemoryTelemetry | null;
  provider: string;
  providerLabel: string;
  progress: number | null;
  identity?: AdapterIdentity;
  dry?: boolean;
  model: string;
  device: string;
  latencyMs: number | null;
  inputTokens: number | null;
  calls: number;
  /** Total applied decisions (fresh + revalidated + single-legal-option). */
  applied: number;
  /** Subset of applied: state changed during a batch pass but choice stayed legal. */
  revalidated: number;
  /** Subset of applied: forced 1-legal-option decisions applied directly via applyDecision(). */
  singleOptions: number;
  discarded: number;
  /** All living chimp ids currently under population-wide model control. */
  focalIds: number[];
  /** Living population count (matches focalIds.length in pure population mode). */
  living: number;
  traces: DecisionTrace[];
  /** Living chimps currently waiting at a decision point. */
  waiting: number;
  /** Chimp whose request is in flight, -1 when idle or batching. */
  inflightChimpId: number;
  /** Live progress of the current lockstep pass over waiting chimps (null when nobody waits). */
  pass: LockstepPassProgress | null;
  /** In-flight request timeout (real ms); exceeding it pauses the clock fail-closed rather than calling rules. */
  timeoutMs: number;
  /** Configured Local D1 server URL. */
  baseUrl: string;
  generation: number;
  backoffUntil: number;
}

interface BoutAcc {
  ticks: number;
  energyDefH: number;
  deficitH: number;
  needKcalH: number;
  hindFillH: number;
  waterDefH: number;
  sleepDebtH: number;
  thermalDebtH: number;
  injuryH: number;
  lonelinessH: number;
  stressH: number;
  vigilanceH: number;
  dominanceH: number;
  nightExposedH: number;
  sleepH: number;
}

function emptyBoutAcc(): BoutAcc {
  return {
    ticks: 0, energyDefH: 0, deficitH: 0, needKcalH: 0, hindFillH: 0, waterDefH: 0, sleepDebtH: 0, thermalDebtH: 0,
    injuryH: 0, lonelinessH: 0, stressH: 0, vigilanceH: 0, dominanceH: 0, nightExposedH: 0, sleepH: 0,
  };
}

function finalizeBoutAcc(acc: BoutAcc | undefined): BoutIntegralMeta | undefined {
  if (!acc || acc.ticks <= 0) return undefined;
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  return {
    dtH: r4(acc.ticks * TICK_HOURS),
    ticks: acc.ticks,
    energyDefH: r4(acc.energyDefH),
    deficitH: r4(acc.deficitH),
    needKcalH: r4(acc.needKcalH),
    hindFillH: r4(acc.hindFillH),
    waterDefH: r4(acc.waterDefH),
    sleepDebtH: r4(acc.sleepDebtH),
    thermalDebtH: r4(acc.thermalDebtH),
    injuryH: r4(acc.injuryH),
    lonelinessH: r4(acc.lonelinessH),
    stressH: r4(acc.stressH),
    vigilanceH: r4(acc.vigilanceH),
    dominanceH: r4(acc.dominanceH),
    nightExposedH: r4(acc.nightExposedH),
    sleepH: r4(acc.sleepH),
  };
}

interface Internal {
  provider: DecisionProvider;
  world: World | null;
  abort: AbortController | null;
  waitingSince: Map<number, number>;
  lastSnap: Map<number, HomeostaticSnapshot>;
  boutAcc: Map<number, BoutAcc>;
  statusPollAt: number;
  requestAt: number | null;
  pauseKind: '' | 'unready' | 'error';
  reqSeq: number;
  bio: DecisionBiology;
  bioTick: number;
  d1Generation: number;
  d1Reset: Promise<void> | null;
  d1SessionId?: string;
  d1Payloads: Map<string, D1V12DecidePayload>;
}

const internals = new WeakMap<DecisionController, Internal>();
function internal(controller: DecisionController): Internal {
  let state = internals.get(controller);
  if (!state) {
    state = {
      provider: d1Provider(() => controller.baseUrl || DEFAULT_D1_BASE_URL),
      world: null,
      abort: null,
      waitingSince: new Map(),
      lastSnap: new Map(),
      boutAcc: new Map(),
      statusPollAt: 0,
      requestAt: null,
      pauseKind: '',
      reqSeq: 0,
      bio: createDecisionBiology(),
      bioTick: -1,
      d1Generation: 0,
      d1Reset: null,
      d1Payloads: new Map(),
    };
    internals.set(controller, state);
  }
  return state;
}

export const MAX_TRACES = 200;
export const D1_MODEL_NAME = 'LiquidAI/d1-Omni-2B';
const STATUS_POLL_MS = 3000;
const D1_DEFAULT_TIMEOUT_MS = 30000;

export function createDecisionController(provider?: DecisionProvider): DecisionController {
  const controller: DecisionController = {
    enabled: true,
    ready: false,
    busy: false,
    phase: 'loading',
    status: 'Checking Local D1 server…',
    lastError: '',
    pausedReason: '',
    replayFinished: false,
    replayProgress: null,
    memory: null,
    provider: 'd1',
    providerLabel: 'Local D1 (d1-Omni-2B + v11)',
    progress: null,
    model: D1_MODEL_NAME,
    device: '',
    latencyMs: null,
    inputTokens: null,
    calls: 0,
    applied: 0,
    revalidated: 0,
    singleOptions: 0,
    discarded: 0,
    focalIds: [],
    living: 0,
    traces: [],
    waiting: 0,
    inflightChimpId: -1,
    pass: null,
    timeoutMs: D1_DEFAULT_TIMEOUT_MS,
    baseUrl: DEFAULT_D1_BASE_URL,
    generation: 0,
    backoffUntil: 0,
  };
  if (provider) setDecisionProvider(controller, provider);
  return controller;
}

/** Exposes the active DecisionProvider (e.g., to inspect Replay bundle metadata). */
export function activeProvider(controller: DecisionController): DecisionProvider {
  return internal(controller).provider;
}

/** Changing providers fences late inference and readiness replies from the previous provider. */
export function setDecisionProvider(controller: DecisionController, provider: DecisionProvider): void {
  const state = internal(controller);
  if (state.provider.id === 'd1-v12' && state.world) detachNewbornGuard(state.world);
  cancelDecisionRequests(controller);
  state.provider.dispose?.();
  state.provider = provider;
  state.statusPollAt = 0;
  state.pauseKind = '';
  state.lastSnap.clear();
  state.boutAcc.clear();
  controller.timeoutMs = provider.id === 'd1' ? D1_DEFAULT_TIMEOUT_MS : provider.id === 'd1-v12' ? 20000 : 10000;
  controller.provider = provider.id;
  controller.providerLabel = provider.label;
  controller.progress = null;
  controller.ready = false;
  controller.phase = 'loading';
  controller.identity = undefined;
  controller.memory = null;
  controller.replayFinished = false;
  controller.replayProgress = null;
  delete controller.dry;
  controller.model = provider.id === 'd1-v12' ? 'd1-Omni-2B-v12' : D1_MODEL_NAME;
  controller.device = provider.id === 'replay' ? 'replay' : '';
  controller.lastError = '';
  controller.pausedReason = '';
  controller.pass = null;
  controller.status = idleStatus(controller);
}

/** Invalidates every in-flight request; late answers are ignored. Use on world regeneration. */
export function cancelDecisionRequests(controller: DecisionController): void {
  controller.generation++;
  const state = internal(controller);
  state.abort?.abort();
  state.abort = null;
  state.requestAt = null;
  state.waitingSince.clear();
  state.bio = createDecisionBiology();
  state.bioTick = -1;
  state.d1Generation = 0;
  state.d1Reset = null;
  state.d1SessionId = undefined;
  state.d1Payloads.clear();
  controller.busy = false;
  controller.inflightChimpId = -1;
  controller.backoffUntil = 0;
  controller.pass = null;
}

/** Clears a fail-closed pause so the lockstep loop can retry/resume once the provider is ready. */
export function clearPause(controller: DecisionController): void {
  const state = internal(controller);
  state.pauseKind = '';
  state.waitingSince.clear();
  controller.pausedReason = '';
  controller.lastError = '';
  controller.backoffUntil = 0;
  if (!controller.busy) controller.status = idleStatus(controller);
}

export interface D1V12DecidePayload {
  worldSeed: number;
  generation: number;
  decisionKey: string;
  chimpId: number;
  stage: 'kind' | 'target' | 'flat';
  timeH: number;
  packet: EndorDecisionPacket;
  bioMeta: BioDecisionMeta;
}

let lastD1Generation = 0;

function prepareD1Generation(controller: DecisionController, world: World): Promise<void> {
  const state = internal(controller);
  if (!state.d1Generation) {
    lastD1Generation = Math.max(lastD1Generation + 1, Date.now() * 1024);
    state.d1Generation = lastD1Generation;
  }
  if (!state.d1Reset) {
    const reset = (state.provider.resetGeneration?.({
      worldSeed: world.seed,
      generation: state.d1Generation,
      ...(state.d1SessionId ? { ladybugSessionId: state.d1SessionId } : {}),
    }) ?? Promise.resolve()).catch(error => {
      if (state.d1Reset === reset) state.d1Reset = null;
      throw error;
    });
    state.d1Reset = reset;
    return reset;
  }
  return state.d1Reset;
}

/** Resets per-world biology and the active provider's memory on world replacement. */
export async function resetDecisionProvider(controller: DecisionController, worldOrSeed?: World | number, ladybugSessionId?: string): Promise<void> {
  const state = internal(controller);
  const provider = state.provider;
  cancelDecisionRequests(controller);
  state.lastSnap.clear();
  state.boutAcc.clear();
  controller.replayFinished = false;
  clearPause(controller);
  if (provider.id === 'd1-v12') {
    const world = typeof worldOrSeed === 'object' ? worldOrSeed : state.world;
    if (!world) return;
    enforcePopulationModel(controller, world);
    state.d1SessionId = ladybugSessionId;
    await prepareD1Generation(controller, world).catch(() => {});
    return;
  }
  const seed = typeof worldOrSeed === 'object' ? worldOrSeed.seed : worldOrSeed;
  try { await provider.reset?.(seed); } catch { /* handled by the next status check */ }
  if (state.provider === provider && provider.id === 'replay') {
    controller.replayProgress = (provider as ReplayDecisionProvider).getProgress();
  }
}

/**
 * Canonical ChimpBench v12 browser-app payload builder (§6.2).
 * Produces byte-identical EndorDecisionPacket & BioDecisionMeta payloads as vec-env.ts.
 */
export function buildD1V12Payload(
  world: World,
  chimp: Chimp,
  request: KernelRequest,
  controller: DecisionController,
  stage: 'kind' | 'target' | 'flat',
  settleDelta = true,
): D1V12DecidePayload {
  const state = internal(controller);
  const key = decisionKey(world, chimp, request, stage);
  const previous = state.d1Payloads.get(key);
  if (previous) return previous;
  const payload: D1V12DecidePayload = {
    worldSeed: world.seed,
    generation: state.d1Generation || controller.generation,
    decisionKey: key,
    chimpId: chimp.id,
    stage,
    timeH: world.time,
    packet: decisionPacket(request, true, PACKET_V2_V12_BASE_TOKENS),
    bioMeta: decisionBioMeta(world, chimp, state.bio, request, decisionSnapshot(world, chimp, state.bio, settleDelta)),
  };
  state.d1Payloads.set(key, payload);
  return payload;
}

function halt(controller: DecisionController, reason: string, kind: 'unready' | 'error'): void {
  const state = internal(controller);
  state.pauseKind = kind;
  controller.pausedReason = reason;
  controller.pass = null;
  if (kind === 'error') controller.lastError = reason;
  controller.status = `Paused · ${reason}`;
}

export async function refreshDecideStatus(controller: DecisionController, signal?: AbortSignal): Promise<void> {
  const state = internal(controller);
  const provider = state.provider;
  try {
    const body = await provider.status(signal);
    if (internal(controller).provider !== provider) return;
    controller.identity = body.identity;
    if (body.dry === true) controller.dry = true; else delete controller.dry;
    if (body.memory) controller.memory = body.memory;
    if (body.replay) {
      controller.replayProgress = body.replay;
      controller.replayFinished = body.replay.finished;
    }
    const needsIdentity = provider.id !== 'd1-v12';
    controller.ready = body.ready && (!needsIdentity || body.identity !== undefined);
    controller.phase = body.phase;
    controller.model = body.model || body.identity?.model || controller.model;
    controller.device = body.device ?? body.identity?.device ?? controller.device;
    controller.progress = body.progress ?? null;
    controller.lastError = body.ready && needsIdentity && !body.identity
      ? 'D1 provider did not report compatible chimp-v2 identity metadata'
      : body.error ?? '';
    if (controller.ready && state.pauseKind === 'unready') {
      state.pauseKind = '';
      controller.pausedReason = '';
    }
    if (!controller.busy) {
      controller.status = controller.replayFinished
        ? replayFinishedStatus(controller)
        : controller.pausedReason
          ? `Paused · ${controller.pausedReason}`
          : idleStatus(controller);
    }
  } catch (error) {
    if (internal(controller).provider !== provider) return;
    controller.ready = false;
    controller.phase = 'unavailable';
    controller.lastError = error instanceof Error ? error.message : 'Local D1 server unavailable';
    halt(controller, controller.lastError, 'unready');
  }
}

/** Starts or reconnects whichever provider is currently selected (Local D1 or Saved Replay). */
export async function startLocalModel(controller: DecisionController): Promise<void> {
  const provider = internal(controller).provider;
  clearPause(controller);
  controller.replayFinished = false;
  try { await provider.start(); }
  catch (error) {
    if (internal(controller).provider === provider) {
      const msg = error instanceof Error ? error.message : String(error);
      halt(controller, msg, 'error');
    }
  }
  if (internal(controller).provider === provider) await refreshDecideStatus(controller);
}

function replayFinishedStatus(controller: DecisionController): string {
  const days = controller.replayProgress?.horizonDays;
  const label = days ? `${days} simulated day${days === 1 ? '' : 's'}` : 'recorded run';
  return `Replay finished · ${label} complete`;
}

function idleStatus(controller: DecisionController): string {
  if (controller.replayFinished) return replayFinishedStatus(controller);
  if (controller.provider === 'replay') {
    if (controller.ready) return 'Saved D1 Replay ready · v11-hc3 lockstep';
    if (controller.phase === 'failed') return `Saved D1 Replay failed${controller.lastError ? `: ${controller.lastError}` : ''}`;
    return 'Loading Saved D1 Replay…';
  }
  if (controller.provider === 'd1-v12') {
    return controller.ready ? 'D1 v12 Neurosymbolic ready' : `D1 v12 ${controller.phase} · simulation paused`;
  }
  if (controller.ready) return `Live D1 ready · ${controller.identity?.adapter ?? 'v11'} lockstep`;
  if (controller.phase === 'unavailable' || controller.phase === 'failed') {
    return `Local D1 ${controller.phase}${controller.lastError ? `: ${controller.lastError}` : ''} · simulation paused`;
  }
  return `Local D1 ${controller.phase || 'loading'} · simulation paused`;
}

// ---------------------------------------------------------------------------
// Pure population-wide lockstep enforcement & per-tick physiological integrals
// ---------------------------------------------------------------------------

/**
 * Ensures world.modelPolicy.mode is 'lockstep' and every living chimp has
 * controller === 'model' (minAge = 0, dead chimps cleared from focalIds). Never calls resolveByRules().
 */
export function enforcePopulationModel(controller: DecisionController, world: World): void {
  const state = internal(controller);
  if (state.world !== world) {
    if (state.provider.id === 'd1-v12' && state.world) detachNewbornGuard(state.world);
    cancelDecisionRequests(controller);
    state.world = world;
    state.lastSnap.clear();
    state.boutAcc.clear();
  }
  controller.enabled = true;
  if (world.modelPolicy.mode !== 'lockstep') world.modelPolicy.mode = 'lockstep';
  const ids: number[] = [];
  for (const chimp of world.chimps) {
    if (chimp.alive) {
      if (chimp.controller !== 'model') chimp.controller = 'model';
      if (!state.lastSnap.has(chimp.id)) {
        state.lastSnap.set(chimp.id, snapshotHomeostasis(world, chimp, DEFAULT_HOMEOSTATIC_WEIGHTS));
      }
      if (!state.boutAcc.has(chimp.id)) {
        state.boutAcc.set(chimp.id, emptyBoutAcc());
      }
      ids.push(chimp.id);
    } else if (chimp.controller !== 'rules') {
      chimp.controller = 'rules';
    }
  }
  if (controller.provider === 'd1-v12') {
    attachNewbornGuard(world, 0);
    if (state.bioTick < 0) {
      state.bio = createDecisionBiology(world);
      state.bioTick = world.tick;
    }
  }
  controller.focalIds = ids;
  controller.living = ids.length;
}

/**
 * Accumulates per-tick physiological bout integrals for live LadybugDB bio-plasticity updates
 * (matching src/rl/vec-env.ts recordTickTelemetry). Call once per tick right after tickWorld().
 */
export function observeDecisionTick(controller: DecisionController, world: World): void {
  const state = internal(controller);
  if (controller.provider === 'd1-v12') {
    if (state.bioTick >= world.tick || waitingChimps(world).length) return;
    state.bioTick = world.tick;
    state.d1Payloads.clear();
    for (const c of world.chimps) {
      if (c.alive && c.controller === 'model') observeDecisionBiology(world, c, state.bio);
    }
    return;
  }
  if (controller.provider === 'replay') return;
  const daylight = world.environment.daylight;
  const isDay = daylight >= 0.1;
  const isNight = daylight <= 0.03;
  const P = paramsOf(world);
  const dt = TICK_HOURS;

  for (const c of world.chimps) {
    if (!c.alive || c.controller !== 'model') continue;
    let acc = state.boutAcc.get(c.id);
    if (!acc) { acc = emptyBoutAcc(); state.boutAcc.set(c.id, acc); }
    const x = ix(c);
    acc.ticks++;
    const kg = Math.max(2, massOf(c, P));
    let enDef = Math.max(0, Math.min(1, c.hunger) - 0.35);
    let defDrv = 0;
    let needKcal = 0;
    let hindFill = 0;
    if (P.energyLedger === 1) {
      const L = ledgerOf(c, P);
      const usable = Math.max(100, kg * P.ledgerReserveKcalPerKg);
      const relRes = Math.max(-1.2, Math.min(1.0, L.res / usable));
      enDef = Math.max(0, -relRes) + 0.18 * Math.max(0, Math.min(1, c.hunger) - 0.35);
      if (P.ledgerDrive === 1 && L.eAvg !== undefined) {
        const dd = deficitDrive(c, P);
        if (Number.isFinite(dd)) defDrv = Math.max(0, dd);
        const nk = energyNeed(c, P);
        if (Number.isFinite(nk)) needKcal = Math.max(0, nk);
      }
      if (L.hind !== undefined && P.ledgerDigesta === 1) {
        const hCap = digestaCaps(c, P)[1];
        if (hCap > 0) hindFill = Math.max(0, Math.min(1, L.hind / hCap));
      }
    }
    let watDef = Math.max(0, Math.min(1, c.thirst));
    if (P.waterLedger === 1 && x.wat) {
      watDef = Math.max(0, Math.min(2.0, Math.max(0, x.wat.def) / (kg * 10) / 3.0));
    }
    const slp = x.slp ?? (1 - c.energy);
    const slpEx = Math.max(0, (slp - 0.30) / 0.70);
    const sleepDebt = 0.4 * slpEx + 0.6 * slpEx * slpEx;
    const heatEx = Math.max(0, Math.abs(x.heat ?? 0) - 0.15);
    const thermalDebt = 0.5 * heatEx + 0.5 * heatEx * heatEx;
    const sleeping = c.action === 'nest' && (x.phase >= 2 || x.v !== 0);
    const vig = isDay && !sleeping ? Math.exp(-Math.max(0, x.visibleOwn) / 2.5) : 0;
    const lon = Math.max(0, (1 - Math.max(0, Math.min(1, c.social))) - 0.15);
    const domTerm = computeDominanceTerm(world, c, DEFAULT_HOMEOSTATIC_WEIGHTS, isDay, sleeping);
    acc.energyDefH += enDef * dt;
    acc.deficitH += defDrv * dt;
    acc.needKcalH += needKcal * dt;
    acc.hindFillH += hindFill * dt;
    acc.waterDefH += watDef * dt;
    acc.sleepDebtH += sleepDebt * dt;
    acc.thermalDebtH += thermalDebt * dt;
    acc.injuryH += Math.max(0, Math.min(1, c.injury)) * dt;
    acc.lonelinessH += lon * dt;
    acc.stressH += Math.max(0, Math.min(1, c.stress)) * dt;
    acc.vigilanceH += vig * dt;
    acc.dominanceH += domTerm * dt;
    const isRestingAtNight = c.action === 'nest' || c.action === 'rest' || c.action === 'shelter';
    if (isNight && !isRestingAtNight) acc.nightExposedH += dt;
    if ((!isDay && isRestingAtNight) || sleeping) acc.sleepH += dt;
  }
}

/** Provider readiness check: empty string when ready to run population lockstep, else exact reason. */
export function providerProblem(controller: DecisionController, _world?: World): string {
  if (controller.replayFinished) return '';
  if (!controller.ready) return controller.lastError || idleStatus(controller);
  if (controller.provider !== 'd1-v12' && !controller.identity) return 'D1 provider did not identify compatible chimp-v2 weights';
  return '';
}

// ---------------------------------------------------------------------------
// Menu & request re-exports (unchanged frozen sim helpers)
// ---------------------------------------------------------------------------

export { boundedCandidates, copyCandidate, MAX_OPTIONS, nightMenu, phaseMenu } from './sim/menu';
export { buildRequest, collapseMemories } from './sim/request';
export { buildLegalRequest, legalTargetRequest } from './sim/legal';

// ---------------------------------------------------------------------------
// Lockstep population loop (fail-closed, zero resolveByRules fallbacks)
// ---------------------------------------------------------------------------

function waitingChimps(world: World): Chimp[] {
  return world.chimps.filter(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null);
}

/**
 * Fail-closed clock gate: blocks the simulation clock whenever replay has ended,
 * the provider is unready or halted, a lockstep pass is in flight, or any living
 * chimp is waiting at a decision point.
 */
export function isBlocking(controller: DecisionController, world: World): boolean {
  if (controller.replayFinished) return true;
  if (!controller.ready || controller.pausedReason !== '' || controller.busy) return true;
  if (providerProblem(controller, world) !== '') return true;
  return world.chimps.some(c => c.alive && c.awaitingDecisionSince !== null);
}

function pushTrace(controller: DecisionController, trace: DecisionTrace): void {
  controller.traces.push(trace);
  if (controller.traces.length > MAX_TRACES) controller.traces.splice(0, controller.traces.length - MAX_TRACES);
}

let traceSequence = 0;
function traceId(world: World, chimpId: number): string { return `${world.tick}-${chimpId}-${++traceSequence}`; }

function buildD1Item(
  controller: DecisionController,
  world: World,
  chimp: Chimp,
  stage: 'kind' | 'target',
  req: KernelRequest,
  includeBio: boolean,
): D1DecisionItem {
  const state = internal(controller);
  const reqId = ++state.reqSeq;
  const packet = buildPacketV2(req.context);
  let bioMeta: D1DecisionItem['bioMeta'] = undefined;
  if (includeBio) {
    const curr = snapshotHomeostasis(world, chimp, DEFAULT_HOMEOSTATIC_WEIGHTS);
    const prev = stage === 'kind' ? state.lastSnap.get(chimp.id) : undefined;
    const boutIntegral = stage === 'kind' ? finalizeBoutAcc(state.boutAcc.get(chimp.id)) : undefined;
    if (stage === 'kind') {
      state.lastSnap.set(chimp.id, curr);
      state.boutAcc.set(chimp.id, emptyBoutAcc());
    }
    bioMeta = buildBioMeta(world, chimp, req.context, req.options, curr, prev, boutIntegral, req.groups);
  }
  return {
    reqId,
    chimpId: chimp.id,
    tick: world.tick,
    timeH: world.time,
    stage,
    numOptions: req.options.length,
    packet,
    ...(bioMeta ? { bioMeta } : {}),
    context: req.context,
  };
}

function extractBioState(raw: unknown): BioStateTelemetry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const b = raw as Record<string, unknown>;
  if (typeof b.allostaticLoad !== 'number' || typeof b.pfcWeight !== 'number') return undefined;
  return {
    allostaticLoad: b.allostaticLoad,
    pfcWeight: b.pfcWeight,
    amygWeight: typeof b.amygWeight === 'number' ? b.amygWeight : 1 - b.pfcWeight,
    gHipp: typeof b.gHipp === 'number' ? b.gHipp : 0.65,
    gStr: typeof b.gStr === 'number' ? b.gStr : 0.35,
    gAmyg: typeof b.gAmyg === 'number' ? b.gAmyg : 0.25,
    daPhasic: typeof b.daPhasic === 'number' ? b.daPhasic : 0,
    deltaAversive: typeof b.deltaAversive === 'number' ? b.deltaAversive : 0,
    endocannabinoidExt: typeof b.endocannabinoidExt === 'number' ? b.endocannabinoidExt : 0.15,
  };
}

/**
 * Forced single-option edge case (e.g., riding infant or solitary legal move):
 * applies options[0] directly via applyDecision() and records it explicitly as
 * 'single-legal-option' — never routes through resolveByRules().
 */
function settleSingleOption(
  controller: DecisionController,
  world: World,
  chimp: Chimp,
  request: KernelRequest,
): boolean {
  const { context, options, rulesIndex } = request;
  if (options.length === 0) {
    halt(controller, `No legal options available for ${chimp.name}`, 'error');
    return false;
  }
  const choice = options[0];
  let applied = false;
  try {
    applied = controller.provider === 'd1-v12'
      ? !!settleDecision(world, chimp.id, request, 0, 'flat').chosen
      : applyDecision(world, chimp.id, choice, 'decide', context.version);
  } catch (error) {
    halt(controller, String(error), 'error');
  }
  const trace: DecisionTrace = {
    id: traceId(world, chimp.id),
    chimpId: chimp.id,
    chimpName: chimp.name,
    time: world.time,
    context,
    options,
    probabilities: [1],
    choiceIndex: 0,
    rulesIndex,
    applied,
    discardedReason: applied ? '' : 'engine rejected sole legal option',
    latencyMs: 0,
    inputTokens: 0,
    source: 'single-legal-option',
    note: 'only one legal option',
    provider: controller.provider,
    model: controller.model,
    identity: controller.identity,
  };
  pushTrace(controller, trace);
  internal(controller).waitingSince.delete(chimp.id);
  if (applied) {
    controller.singleOptions++;
    controller.applied++;
    return true;
  }
  controller.discarded++;
  halt(controller, `Engine rejected sole legal option for ${chimp.name}`, 'error');
  return false;
}

function kindLabel(req: KernelRequest, idx: number, world: World): string {
  const k = req.context.resourceKinds?.[idx];
  if (k && k in RESOURCE_KIND_LABELS) return RESOURCE_KIND_LABELS[k];
  const opt = req.options[idx];
  return opt ? describeOption(world, opt) : `option ${idx}`;
}

/**
 * Call once per frame, before advancing the clock. Enforces pure population-wide
 * lockstep across all living chimps, handles end-of-replay cleanly, monitors
 * in-flight timeouts (fail-closed, never calling rules), and dispatches waiting
 * chimps (batched lockstep for Local D1; exact deterministic sequential lockstep
 * for Saved D1 Replay).
 */
export function pumpDecisions(controller: DecisionController, world: World, _selectedId: number, now = Date.now()): void {
  const state = internal(controller);
  enforcePopulationModel(controller, world);

  // Saved Replay: detect clean end-of-replay horizon before doing any work.
  if (state.provider.id === 'replay') {
    const rp = state.provider as ReplayDecisionProvider;
    const progress = rp.getProgress();
    if (progress) controller.replayProgress = progress;
    if (rp.isFinished(world.tick)) {
      controller.replayFinished = true;
      controller.replayProgress = rp.getProgress();
      controller.pass = null;
      controller.waiting = waitingChimps(world).length;
      controller.status = replayFinishedStatus(controller);
      return;
    }
  }

  // Self-healing readiness poll while the provider is not ready.
  if (!controller.ready && now >= state.statusPollAt) {
    state.statusPollAt = now + STATUS_POLL_MS;
    void refreshDecideStatus(controller);
  }

  const problem = providerProblem(controller, world);
  if (problem) {
    if (!controller.pausedReason || state.pauseKind === 'unready') {
      halt(controller, problem, 'unready');
    }
    controller.waiting = waitingChimps(world).length;
    return;
  }

  if (state.pauseKind === 'unready') {
    state.pauseKind = '';
    controller.pausedReason = '';
  }

  if (controller.pausedReason) {
    controller.waiting = waitingChimps(world).length;
    return;
  }

  // Timeout check on the currently in-flight request (fail-closed: abort & pause clock, zero rules fallback).
  if (controller.busy && state.requestAt !== null && now - state.requestAt >= controller.timeoutMs) {
    const timedOut = world.chimps.find(c => c.id === controller.inflightChimpId);
    state.abort?.abort();
    state.abort = null;
    state.requestAt = null;
    controller.generation++;
    controller.busy = false;
    controller.inflightChimpId = -1;
    const msg = `No D1 answer within ${Math.round(controller.timeoutMs / 1000)} s${timedOut ? ` (${timedOut.name})` : ''}`;
    if (timedOut && timedOut.alive) {
      const req = buildLegalRequest(world, timedOut, { phaseMenu: false, flat: false });
      pushTrace(controller, {
        id: traceId(world, timedOut.id),
        chimpId: timedOut.id,
        chimpName: timedOut.name,
        time: world.time,
        context: req.context,
        options: req.options,
        probabilities: [],
        choiceIndex: -1,
        rulesIndex: req.rulesIndex,
        applied: false,
        discardedReason: msg,
        latencyMs: now - (state.waitingSince.get(timedOut.id) ?? now),
        inputTokens: 0,
        source: 'model',
        note: '',
        provider: controller.provider,
        model: controller.model,
        identity: controller.identity,
      });
    }
    controller.discarded++;
    halt(controller, msg, 'error');
    controller.waiting = waitingChimps(world).length;
    return;
  }

  if (controller.provider === 'd1-v12' && !controller.busy) {
    for (let chimp = waitingChimps(world)[0]; chimp; chimp = waitingChimps(world)[0]) {
      const req = buildLegalRequest(world, chimp, { phaseMenu: false, flat: false });
      if (req.options.length > 1 || legalTargetRequest(req, 0)) break;
      if (!settleSingleOption(controller, world, chimp, req)) {
        controller.waiting = waitingChimps(world).length;
        return;
      }
    }
    observeDecisionTick(controller, world);
  }

  const waiting = waitingChimps(world);
  controller.waiting = waiting.length;
  const parked = new Set(waiting.map(c => c.id));
  for (const id of [...state.waitingSince.keys()]) if (!parked.has(id)) state.waitingSince.delete(id);
  for (const chimp of waiting) if (!state.waitingSince.has(chimp.id)) state.waitingSince.set(chimp.id, now);

  if (!waiting.length) {
    controller.pass = null;
    if (!controller.busy) controller.status = idleStatus(controller);
    return;
  }

  if (controller.busy || now < controller.backoffUntil) return;

  if (state.provider.id === 'replay') {
    void runReplayTickPass(controller, world, now);
    return;
  }

  if (state.provider.id === 'd1-v12') {
    void runSingleDecision(controller, world, waiting[0], now);
    return;
  }

  // Settle any single-legal-option chimps immediately before dispatching Local D1 inference.
  for (const chimp of waitingChimps(world)) {
    const req = buildLegalRequest(world, chimp, { phaseMenu: false, flat: false });
    if (req.options.length === 0) {
      settleSingleOption(controller, world, chimp, req);
      controller.waiting = waitingChimps(world).length;
      return;
    }
    if (req.options.length === 1 && legalTargetRequest(req, 0) === null) {
      if (!settleSingleOption(controller, world, chimp, req)) {
        controller.waiting = waitingChimps(world).length;
        return;
      }
    }
  }

  const remaining = waitingChimps(world);
  controller.waiting = remaining.length;
  if (!remaining.length) {
    controller.pass = null;
    controller.status = idleStatus(controller);
    return;
  }

  if (state.provider.decideBatch) {
    void runD1BatchPass(controller, world, remaining, now);
  } else {
    void runSingleDecision(controller, world, remaining[0], now);
  }
}

// ---------------------------------------------------------------------------
// Deterministic Saved D1 Replay Pass (matches VectorizedChimpEnv order bit-for-bit)
// ---------------------------------------------------------------------------

async function runReplayTickPass(controller: DecisionController, world: World, now: number): Promise<void> {
  const state = internal(controller);
  const rp = state.provider as ReplayDecisionProvider;
  const generation = controller.generation;
  const abort = new AbortController();
  state.abort = abort;
  state.requestAt = now;
  controller.busy = true;

  const initialWaiting = waitingChimps(world);
  controller.pass = { total: initialWaiting.length, completed: 0, askingId: -1, askingName: 'Saved D1 Replay', startedAt: now };

  try {
    for (let guard = 0; guard < 256; guard++) {
      if (controller.generation !== generation) return;
      if (rp.isFinished(world.tick)) {
        controller.replayFinished = true;
        controller.replayProgress = rp.getProgress();
        controller.status = replayFinishedStatus(controller);
        break;
      }

      const waiting = waitingChimps(world);
      if (!waiting.length) break;
      const chimp = waiting[0]; // Exact world.chimps order (identical to VectorizedChimpEnv)
      controller.inflightChimpId = chimp.id;
      if (controller.pass) {
        controller.pass.askingId = chimp.id;
        controller.pass.askingName = chimp.name;
      }

      const req = buildLegalRequest(world, chimp, { phaseMenu: false, flat: false });
      const version = req.context.version;
      if (req.options.length === 0) {
        settleSingleOption(controller, world, chimp, req);
        break;
      }
      if (req.options.length === 1) {
        const forcedStage2 = legalTargetRequest(req, 0);
        if (!forcedStage2) {
          if (!settleSingleOption(controller, world, chimp, req)) break;
          if (controller.pass) controller.pass.completed++;
          continue;
        }
        const item2 = buildD1Item(controller, world, chimp, 'target', forcedStage2, false);
        controller.calls++;
        const ans2 = await rp.decide(forcedStage2.context, abort.signal, item2);
        if (controller.generation !== generation) return;
        if (ans2.replayFinished === true) {
          controller.replayFinished = true;
          controller.replayProgress = rp.getProgress();
          controller.status = replayFinishedStatus(controller);
          break;
        }
        const ok = applyAndRecordTrace(controller, world, chimp, req, forcedStage2, null, ans2, version, 0);
        if (!ok) break;
        if (controller.pass) controller.pass.completed++;
        continue;
      }

      const item1 = buildD1Item(controller, world, chimp, 'kind', req, false);
      controller.calls++;
      const ans1 = await rp.decide(req.context, abort.signal, item1);
      if (controller.generation !== generation) return;
      if (ans1.replayFinished === true) {
        controller.replayFinished = true;
        controller.replayProgress = rp.getProgress();
        controller.status = replayFinishedStatus(controller);
        break;
      }
      const read1 = readAnswer(ans1, req.options.length);
      if (!read1) {
        halt(controller, `Invalid replay decision for ${chimp.name}`, 'error');
        break;
      }

      const stage2 = legalTargetRequest(req, read1.index);
      if (stage2) {
        const item2 = buildD1Item(controller, world, chimp, 'target', stage2, false);
        controller.calls++;
        const ans2 = await rp.decide(stage2.context, abort.signal, item2);
        if (controller.generation !== generation) return;
        if (ans2.replayFinished === true) {
          controller.replayFinished = true;
          controller.replayProgress = rp.getProgress();
          controller.status = replayFinishedStatus(controller);
          break;
        }
        const ok = applyAndRecordTrace(controller, world, chimp, req, stage2, { ans: ans1, index: read1.index, prob: read1.probabilities[read1.index] ?? 0 }, ans2, version, 0);
        if (!ok) break;
      } else {
        const ok = applyAndRecordTrace(controller, world, chimp, req, null, null, ans1, version, 0);
        if (!ok) break;
      }
      if (controller.pass) controller.pass.completed++;
    }
    controller.replayProgress = rp.getProgress();
  } catch (error) {
    if (controller.generation !== generation) return;
    const msg = error instanceof Error ? error.message : String(error);
    controller.discarded++;
    halt(controller, msg, 'error');
  } finally {
    if (controller.generation === generation) {
      controller.busy = false;
      controller.inflightChimpId = -1;
      state.abort = null;
      state.requestAt = null;
      controller.waiting = waitingChimps(world).length;
      if (controller.waiting === 0 || controller.pausedReason || controller.replayFinished) {
        controller.pass = null;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Batched Live Local D1 Pass (/decide_batch)
// ---------------------------------------------------------------------------

interface PendingBatchEntry {
  chimp: Chimp;
  version: number;
  stage1Req: KernelRequest;
  forcedStage2: KernelRequest | null;
  item: D1DecisionItem;
}

async function runD1BatchPass(controller: DecisionController, world: World, waiting: Chimp[], now: number): Promise<void> {
  const state = internal(controller);
  const provider = state.provider;
  const generation = controller.generation;
  const abort = new AbortController();
  state.abort = abort;
  state.requestAt = now;
  controller.busy = true;
  controller.inflightChimpId = waiting.length === 1 ? waiting[0].id : -1;
  controller.pass = {
    total: waiting.length,
    completed: 0,
    askingId: waiting[0].id,
    askingName: waiting.length === 1 ? waiting[0].name : `${waiting.length} chimps (batched)`,
    startedAt: now,
  };
  controller.status = waiting.length === 1
    ? `Deciding for ${waiting[0].name} via Local D1…`
    : `Batched D1 pass · asking ${waiting.length} chimps…`;

  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();

  try {
    const entries: PendingBatchEntry[] = [];
    for (const chimp of waiting) {
      if (!chimp.alive || chimp.awaitingDecisionSince === null) continue;
      const req = buildLegalRequest(world, chimp, { phaseMenu: false, flat: false });
      if (req.options.length === 0) {
        settleSingleOption(controller, world, chimp, req);
        continue;
      }
      if (req.options.length === 1) {
        const s2 = legalTargetRequest(req, 0);
        if (!s2) {
          settleSingleOption(controller, world, chimp, req);
          continue;
        }
        entries.push({
          chimp,
          version: req.context.version,
          stage1Req: req,
          forcedStage2: s2,
          item: buildD1Item(controller, world, chimp, 'target', s2, true),
        });
        continue;
      }
      entries.push({
        chimp,
        version: req.context.version,
        stage1Req: req,
        forcedStage2: null,
        item: buildD1Item(controller, world, chimp, 'kind', req, true),
      });
    }

    if (!entries.length) return;

    controller.calls += entries.length;
    const res1 = await provider.decideBatch!(entries.map(e => e.item), abort.signal);
    if (controller.generation !== generation) return;
    if (res1.memory) controller.memory = res1.memory;
    const batchIdentity = adapterIdentity(res1.identity);
    if (batchIdentity) controller.identity = batchIdentity;
    if (res1.answers.length !== entries.length) {
      throw new ProviderError(`Local D1 /decide_batch returned ${res1.answers.length} answers for ${entries.length} chimps`, 502);
    }

    const batchMs1 = typeof res1.latencyMs === 'number'
      ? res1.latencyMs
      : (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
    const perItemMs1 = batchMs1 / Math.max(1, entries.length);

    interface PendingStage2 {
      entry: PendingBatchEntry;
      stage2Req: KernelRequest;
      stage1Meta: { ans: ProviderAnswer; index: number; prob: number };
      item2: D1DecisionItem;
    }
    const stage2Queue: PendingStage2[] = [];

    let batchMutated = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const ans = res1.answers[i];
      if (entry.forcedStage2) {
        const ok = applyAndRecordTrace(controller, world, entry.chimp, entry.stage1Req, entry.forcedStage2, null, ans, entry.version, perItemMs1, true, batchMutated);
        if (ok) batchMutated = true;
        if (!ok && controller.pausedReason) return;
        if (controller.pass) controller.pass.completed++;
        continue;
      }
      const read1 = readAnswer(ans, entry.stage1Req.options.length);
      if (!read1) {
        halt(controller, `Local D1 answer did not match submitted options for ${entry.chimp.name}`, 'error');
        controller.discarded++;
        return;
      }
      const next = legalTargetRequest(entry.stage1Req, read1.index);
      if (next) {
        stage2Queue.push({
          entry,
          stage2Req: next,
          stage1Meta: { ans, index: read1.index, prob: read1.probabilities[read1.index] ?? 0 },
          item2: buildD1Item(controller, world, entry.chimp, 'target', next, true),
        });
      } else {
        const ok = applyAndRecordTrace(controller, world, entry.chimp, entry.stage1Req, null, null, ans, entry.version, perItemMs1, true, batchMutated);
        if (ok) batchMutated = true;
        if (!ok && controller.pausedReason) return;
        if (controller.pass) controller.pass.completed++;
      }
    }

    if (stage2Queue.length > 0) {
      state.requestAt = Date.now();
      controller.calls += stage2Queue.length;
      controller.status = `Batched D1 Stage-2 · choosing targets for ${stage2Queue.length} chimp${stage2Queue.length === 1 ? '' : 's'}…`;
      const t2 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const res2 = await provider.decideBatch!(stage2Queue.map(s => s.item2), abort.signal);
      if (controller.generation !== generation) return;
      if (res2.memory) controller.memory = res2.memory;
      if (res2.answers.length !== stage2Queue.length) {
        throw new ProviderError(`Local D1 Stage-2 /decide_batch returned ${res2.answers.length} answers for ${stage2Queue.length} chimps`, 502);
      }
      const batchMs2 = typeof res2.latencyMs === 'number'
        ? res2.latencyMs
        : (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t2;
      const perItemMs2 = batchMs2 / Math.max(1, stage2Queue.length);

      for (let i = 0; i < stage2Queue.length; i++) {
        const s2 = stage2Queue[i];
        const ok = applyAndRecordTrace(
          controller, world, s2.entry.chimp, s2.entry.stage1Req, s2.stage2Req, s2.stage1Meta,
          res2.answers[i], s2.entry.version, perItemMs1 + perItemMs2, true, batchMutated,
        );
        if (ok) batchMutated = true;
        if (!ok && controller.pausedReason) return;
        if (controller.pass) controller.pass.completed++;
      }
    }
  } catch (error) {
    if (controller.generation !== generation) return;
    handleProviderFailure(controller, world, error);
  } finally {
    if (controller.generation === generation) {
      controller.busy = false;
      controller.inflightChimpId = -1;
      state.abort = null;
      state.requestAt = null;
      controller.waiting = waitingChimps(world).length;
      if (controller.waiting === 0 || controller.pausedReason) controller.pass = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Sequential D1 decisions
// ---------------------------------------------------------------------------

async function runSingleDecision(controller: DecisionController, world: World, chimp: Chimp, now: number): Promise<void> {
  const state = internal(controller);
  const provider = state.provider;
  const d1v12 = provider.id === 'd1-v12';
  const generation = controller.generation;
  const abort = new AbortController();
  state.abort = abort;
  state.requestAt = now;
  controller.busy = true;
  controller.inflightChimpId = chimp.id;
  const waitingCount = waitingChimps(world).length;
  controller.pass ??= { total: waitingCount, completed: 0, askingId: chimp.id, askingName: chimp.name, startedAt: now };
  controller.pass.askingId = chimp.id;
  controller.pass.askingName = chimp.name;

  const ask = async (req: KernelRequest, stage: 'kind' | 'target' | 'flat', settleDelta: boolean) => {
    if (d1v12) {
      await prepareD1Generation(controller, world);
      if (abort.signal.aborted || controller.generation !== generation
        || !chimp.alive || chimp.awaitingDecisionSince === null || chimp.decisionVersion !== req.context.version) return;
      const payload = buildD1V12Payload(world, chimp, req, controller, stage, settleDelta);
      return provider.decidePayload
        ? provider.decidePayload(payload, abort.signal)
        : provider.decide(req.context, abort.signal);
    }
    return provider.decide(req.context, abort.signal, buildD1Item(controller, world, chimp, stage === 'target' ? 'target' : 'kind', req, true));
  };
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    const req = buildLegalRequest(world, chimp, { phaseMenu: false, flat: false });
    const version = req.context.version;
    if (req.options.length === 0) { settleSingleOption(controller, world, chimp, req); return; }
    if (req.options.length === 1) {
      const s2 = legalTargetRequest(req, 0);
      if (!s2) { settleSingleOption(controller, world, chimp, req); return; }
      controller.calls++;
      const ans2 = await ask(s2, 'target', true);
      if (!ans2 || controller.generation !== generation) return;
      const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
      applyAndRecordTrace(controller, world, chimp, req, s2, null, ans2, version, elapsed, true);
      if (controller.pass) controller.pass.completed++;
      return;
    }
    controller.calls++;
    const ans1 = await ask(req, req.context.resourceChoice ?? 'flat', true);
    if (!ans1 || controller.generation !== generation) return;
    const read1 = readAnswer(ans1, req.options.length);
    if (!read1 || (d1v12 && !matchesD1V12Answer(ans1, read1))) {
      controller.discarded++;
      halt(controller, `Model answer did not match submitted options for ${chimp.name}`, 'error');
      return;
    }
    const stage2 = legalTargetRequest(req, read1.index);
    if (stage2) {
      state.requestAt = Date.now();
      controller.calls++;
      const ans2 = await ask(stage2, 'target', false);
      if (!ans2 || controller.generation !== generation) return;
      const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
      applyAndRecordTrace(
        controller, world, chimp, req, stage2,
        { ans: ans1, index: read1.index, prob: read1.probabilities[read1.index] ?? 0 },
        ans2, version, elapsed, true,
      );
    } else {
      const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
      applyAndRecordTrace(controller, world, chimp, req, null, null, ans1, version, elapsed, true);
    }
    if (controller.pass) controller.pass.completed++;
  } catch (error) {
    if (controller.generation !== generation) return;
    handleProviderFailure(controller, world, error);
  } finally {
    if (controller.generation === generation) {
      controller.busy = false;
      controller.inflightChimpId = -1;
      state.abort = null;
      state.requestAt = null;
      controller.waiting = waitingChimps(world).length;
      if (controller.waiting === 0 || controller.pausedReason) controller.pass = null;
    }
  }
}

function handleProviderFailure(controller: DecisionController, world: World, error: unknown): void {
  const msg = error instanceof Error ? error.message : 'Local D1 request failed';
  let status = 0;
  let phase: string | undefined;
  if (error instanceof ProviderError) {
    status = error.status;
    phase = error.phase;
  }
  if (status === 429) {
    controller.backoffUntil = Date.now() + 150;
    return;
  }
  if (phase && phase !== 'ready') {
    controller.ready = false;
    controller.phase = phase;
  } else if (status === 0 || status >= 500) {
    controller.ready = false;
    controller.phase = 'unavailable';
  }
  controller.discarded++;
  halt(controller, msg, 'error');
  controller.waiting = waitingChimps(world).length;
}

function matchesD1V12Answer(answer: ProviderAnswer, read: NonNullable<ReturnType<typeof readAnswer>>): boolean {
  return (answer.index === undefined || answer.index === read.index)
    && (answer.choice === undefined || answer.choice === 'c' + read.index)
    && Math.abs(read.probabilities.reduce((sum, p) => sum + p, 0) - 1) <= 0.01;
}

function applyAndRecordTrace(
  controller: DecisionController,
  world: World,
  chimp: Chimp,
  stage1Req: KernelRequest,
  stage2Req: KernelRequest | null,
  stage1Meta: { ans: ProviderAnswer; index: number; prob: number } | null,
  finalAns: ProviderAnswer,
  version: number,
  fallbackMs: number,
  allowRevalidate = false,
  batchMutated = false,
): boolean {
  const state = internal(controller);
  const d1v12 = controller.provider === 'd1-v12';
  const finalReq = stage2Req ?? stage1Req;
  const options = finalReq.options;
  const read = readAnswer(finalAns, options.length);
  const sumNum = (a: unknown, b: unknown, fb: number): number =>
    typeof a === 'number' ? (typeof b === 'number' ? a + b : a) : (typeof b === 'number' ? b : fb);

  const latencyMs = sumNum(finalAns.latencyMs, stage1Meta?.ans.latencyMs, fallbackMs);
  const inputTokens = sumNum(finalAns.inputTokens, stage1Meta?.ans.inputTokens, 0);
  controller.latencyMs = latencyMs;
  controller.inputTokens = inputTokens;
  if (typeof finalAns.device === 'string' && finalAns.device) controller.device = finalAns.device;
  if (typeof finalAns.model === 'string' && finalAns.model) controller.model = finalAns.model;
  const ansId = adapterIdentity(finalAns.identity);
  if (ansId) controller.identity = ansId;

  const mem1 = typeof stage1Meta?.ans.memorySummary === 'string' ? stage1Meta.ans.memorySummary.trim() : '';
  const mem2 = typeof finalAns.memorySummary === 'string' ? finalAns.memorySummary.trim() : '';
  const memorySummary = mem2 || mem1 || undefined;
  const graphMem = (typeof finalAns.graphMem === 'string' && finalAns.graphMem.trim())
    || (typeof stage1Meta?.ans.graphMem === 'string' && stage1Meta.ans.graphMem.trim())
    || undefined;
  const bioTrace = finalAns.bioTrace ?? stage1Meta?.ans.bioTrace;
  const bioState = extractBioState(finalAns.bioState) ?? extractBioState(stage1Meta?.ans.bioState);

  const trace: DecisionTrace = {
    id: traceId(world, chimp.id),
    chimpId: chimp.id,
    chimpName: chimp.name,
    time: world.time,
    context: finalReq.context,
    options,
    probabilities: [],
    choiceIndex: -1,
    rulesIndex: finalReq.rulesIndex,
    applied: false,
    discardedReason: '',
    latencyMs,
    inputTokens,
    source: 'model',
    note: '',
    provider: controller.provider,
    model: controller.model,
    identity: controller.identity,
    ...(memorySummary ? { memorySummary } : {}),
    ...(graphMem ? { graphMem } : {}),
    ...(bioState ? { bioState } : {}),
    ...(bioTrace && typeof bioTrace === 'object' ? { bioTrace } : {}),
  };

  if (!read || (d1v12 && !matchesD1V12Answer(finalAns, read))) {
    const msg = `Model answer did not match the submitted options (${chimp.name})`;
    trace.discardedReason = 'invalid model answer';
    controller.discarded++;
    pushTrace(controller, trace);
    halt(controller, msg, 'error');
    return false;
  }

  const { probabilities, index } = read;
  trace.probabilities = probabilities;
  trace.choiceIndex = index;

  const stageCalls: StageCallTrace[] = [];
  if (stage1Meta) {
    const kLabel = kindLabel(stage1Req, stage1Meta.index, world);
    stageCalls.push({ stage: 'kind', label: kLabel, choiceIndex: stage1Meta.index, probability: stage1Meta.prob });
    trace.note = `activity chosen first: ${kLabel}`;
  } else if (stage2Req) {
    const kLabel = kindLabel(stage1Req, 0, world);
    trace.note = `activity forced: ${kLabel}`;
  }
  const choice = options[index];
  stageCalls.push({
    stage: stage2Req ? 'target' : 'kind',
    label: stage2Req ? describeOption(world, choice) : kindLabel(stage1Req, index, world),
    choiceIndex: index,
    probability: probabilities[index] ?? 0,
  });
  trace.stageCalls = stageCalls;

  if (d1v12) {
    try {
      trace.applied = !!settleDecision(world, chimp.id, finalReq, index, 'flat').chosen;
    } catch (error) {
      halt(controller, String(error), 'error');
    }
  } else {
    trace.applied = applyDecision(world, chimp.id, choice, 'decide', version);
  }
  const stillWaiting = chimp.alive && chimp.controller === 'model' && chimp.awaitingDecisionSince !== null;
  if (!d1v12 && allowRevalidate && !trace.applied && stillWaiting && chimp.decisionVersion !== version) {
    trace.applied = applyDecision(world, chimp.id, choice, 'decide', chimp.decisionVersion);
    if (trace.applied) {
      trace.note = `${trace.note ? `${trace.note}; ` : ''}applied to newer state (still legal)`;
      controller.revalidated++;
    }
  }

  const verb = describeOption(world, choice);
  const confidence = Math.round((probabilities[index] ?? 0) * 100);
  if (trace.applied) {
    controller.lastError = '';
    controller.applied++;
    state.waitingSince.delete(chimp.id);
    controller.status = `${chimp.name} → ${verb} (${confidence}%)`;
    pushTrace(controller, trace);
    return true;
  }

  controller.discarded++;
  trace.discardedReason = !chimp.alive ? 'chimp died before the answer'
    : chimp.awaitingDecisionSince === null ? 'chimp no longer waiting at this decision point'
    : chimp.decisionVersion !== version ? 'no longer legal in the newer state'
    : batchMutated ? 'option became stale after earlier batch decisions'
    : 'engine rejected the choice';
  controller.status = `${chimp.name}: answer discarded · ${trace.discardedReason}`;
  pushTrace(controller, trace);

  if (!controller.pausedReason && !batchMutated && chimp.alive && chimp.awaitingDecisionSince !== null && chimp.decisionVersion === version) {
    halt(controller, `Engine rejected D1 choice for ${chimp.name}`, 'error');
    return false;
  }
  return false;
}

/** "groom Nala", "rest", "forage" — for status lines. */
export function describeOption(world: World, c: Pick<Candidate, 'action' | 'targetId'>): string {
  const target = c.targetId >= 0 ? world.chimps.find(o => o.id === c.targetId) : undefined;
  return target ? `${c.action} ${target.name}` : c.action;
}
