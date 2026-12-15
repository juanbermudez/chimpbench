import { applyDecision } from './simulation';
import { flatContextError, legalTargetRequest } from './sim/legal';
import { buildLegalRequest, buildRequest } from './sim/request';
import { secondRequest } from './sim/decide';
import { decode, optionKey } from './kernel/decode';
import { PACKET_V2_MAX_TOKENS, PACKET_V2_V12_BASE_TOKENS, type EndorDecisionPacket } from './kernel/packet-v2';
import { adapterIdentity, httpProvider } from './providers/http';
import { readAnswer } from './kernel/answer';
import { type BioDecisionMeta } from './rl/bio-meta';
import { attachNewbornGuard, createDecisionBiology, decisionBioMeta, decisionKey, decisionPacket, decisionSnapshot, detachNewbornGuard, observeDecisionBiology, settleDecision, type DecisionBiology } from './rl/decision-runtime';
import type { Candidate, Chimp, DecisionContext, World } from './types';
import { ProviderError, type AdapterIdentity, type BioTraceReadout, type DecisionProvider, type ProviderAnswer, type ProviderId } from './providers/types';

// Pure population-wide lockstep decision loop: every living chimpanzee has
// controller = 'model' and world.modelPolicy.mode = 'lockstep'. When living
// chimps reach decision points (awaitingDecisionSince !== null), this loop
// settles forced single-legal-option cases directly via applyDecision() and
// asks the active decision provider sequentially across all remaining waiting
// chimps in lockstep. Rules NEVER silently take over on slowness, disconnects,
// timeouts, or provider errors: the controller fails closed (pausedReason) so
// the clock pauses until the provider is ready again.

export interface ResourceCallTrace {
  stage: 'kind' | 'target'; context: DecisionContext; keys: string[];
  probabilities: number[]; kernelIndex: number; choiceIndex: number; draw: number;
}

export type DecisionTraceSource = 'model' | 'single-legal-option';

export interface DecisionTrace {
  id: string; chimpId: number; chimpName: string; time: number; context: DecisionContext;
  /** The bounded menu shown to the model; score is the sim's internal candidate score. */
  options: Candidate[];
  /** Model softmax aligned with options (or [1] for single-legal-option). */
  probabilities: number[];
  choiceIndex: number; rulesIndex: number;
  applied: boolean; discardedReason: string; latencyMs: number; inputTokens: number; source: DecisionTraceSource;
  /** '' or how an applied answer was applied, e.g. 'applied to newer state (still legal)'. */
  note: string;
  /** Provider that produced this trace; absent on older saves. */
  provider?: string; model?: string; identity?: AdapterIdentity; resourceCalls?: ResourceCallTrace[];
  /** Optional read-only neurosymbolic telemetry returned by d1-v12. */
  bioTrace?: BioTraceReadout;
}

export interface LockstepPassProgress {
  /** Total waiting chimps requiring model inference in the current pass. */
  total: number;
  /** Chimps settled by the model so far in this pass. */
  completed: number;
  /** Currently in-flight chimp id, or -1 between calls. */
  askingId: number;
  /** Currently in-flight chimp name, or ''. */
  askingName: string;
  /** Wall-clock timestamp (ms) when this pass began. */
  startedAt: number;
}

export interface DecisionController {
  enabled: boolean; ready: boolean; busy: boolean; phase: string; status: string; lastError: string;
  /** Non-empty when fail-closed halted (provider not ready, disconnected, errored, or timed out). */
  pausedReason: string;
  provider: string; providerLabel: string; progress: number | null; identity?: AdapterIdentity;
  /** The provider holds no model (a dry run's fake scorer): every readout says so. */
  dry?: boolean;
  model: string; device: string; latencyMs: number | null; inputTokens: number | null; calls: number;
  /** Total applied decisions (fresh + revalidated + single-legal-option). */
  applied: number;
  /** Subset of applied: the chimp's state changed during inference but the choice was still legal and it was still waiting. */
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
  /** Chimp whose request is in flight, -1 when idle. */
  inflightChimpId: number;
  /** Live progress of the current lockstep pass over waiting chimps (null when nobody waits). */
  pass: LockstepPassProgress | null;
  /** In-flight request timeout (real ms); exceeding it pauses the clock fail-closed rather than calling rules. */
  timeoutMs: number;
  /** Prefix for the bridge URL; '' in the browser (same origin), absolute in Node scripts. */
  baseUrl: string;
  generation: number; backoffUntil: number;
}

/** Non-serializable per-controller state kept out of the UI-facing object. */
interface Internal {
  provider: DecisionProvider;
  world: World | null;
  abort: AbortController | null;
  waitingSince: Map<number, number>;
  bio: DecisionBiology;
  bioTick: number;
  d1Generation: number;
  d1Reset: Promise<void> | null;
  d1SessionId?: string;
  d1Payloads: Map<string, D1V12DecidePayload>;
  statusPollAt: number;
  requestAt: number | null;
  pauseKind: '' | 'unready' | 'error';
}
const internals = new WeakMap<DecisionController, Internal>();
function internal(controller: DecisionController): Internal {
  let state = internals.get(controller);
  if (!state) {
    state = {
      provider: httpProvider('server', () => `${controller.baseUrl}/api/decide`),
      world: null,
      abort: null,
      waitingSince: new Map(),
      bio: createDecisionBiology(),
      bioTick: -1,
      d1Generation: 0,
      d1Reset: null,
      d1Payloads: new Map(),
      statusPollAt: 0,
      requestAt: null,
      pauseKind: '',
    };
    internals.set(controller, state);
  }
  return state;
}

export const MAX_TRACES = 200;
const MODEL_NAME = 'fastino/GLiNER2.5-Decide';
const STATUS_POLL_MS = 3000;

export function createDecisionController(provider?: DecisionProvider): DecisionController {
  const controller: DecisionController = {
    enabled: true,
    ready: false,
    busy: false,
    phase: 'loading',
    status: 'Server GLiNER loading · simulation paused',
    lastError: '',
    pausedReason: '',
    provider: 'server',
    providerLabel: 'Server GLiNER',
    progress: null,
    model: MODEL_NAME,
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
    timeoutMs: 6000,
    baseUrl: '',
    generation: 0,
    backoffUntil: 0,
  };
  if (provider) setDecisionProvider(controller, provider);
  return controller;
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
  controller.timeoutMs = provider.id === 'd1-v12' ? 20000 : provider.id === 'endor' ? 17000 : provider.id === 'r15' ? 22000
    : controller.provider === 'd1-v12' || controller.provider === 'endor' || controller.provider === 'r15' ? 6000 : controller.timeoutMs;
  controller.provider = provider.id;
  controller.providerLabel = provider.label;
  controller.progress = null;
  controller.ready = false;
  controller.phase = provider.id === 'browser' ? 'stopped' : 'loading';
  controller.identity = undefined;
  delete controller.dry;
  controller.model = provider.id === 'd1-v12' ? 'd1-Omni-2B-v12' : provider.id === 'endor' ? 'Endor model pending' : provider.id === 'jev' ? 'jev-latest' : provider.id === 'r15' ? 'R15 adapter not loaded' : MODEL_NAME;
  controller.device = '';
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

function halt(controller: DecisionController, reason: string, kind: 'unready' | 'error'): void {
  const state = internal(controller);
  state.pauseKind = kind;
  controller.pausedReason = reason;
  controller.pass = null;
  if (kind === 'error') controller.lastError = reason;
  controller.status = `Paused · ${reason}`;
}

export async function refreshDecideStatus(controller: DecisionController): Promise<void> {
  const state = internal(controller);
  const provider = state.provider;
  try {
    const body = await provider.status();
    if (internal(controller).provider !== provider) return;
    controller.identity = body.identity;
    if (body.dry === true) controller.dry = true; else delete controller.dry;
    controller.ready = body.ready && (controller.provider !== 'r15' || body.identity !== undefined);
    controller.phase = body.phase;
    controller.model = body.model || controller.model;
    controller.device = body.device ?? controller.device;
    controller.progress = body.progress ?? null;
    controller.lastError = controller.provider === 'r15' && body.ready && !body.identity
      ? 'R15 provider did not identify compatible loaded weights'
      : body.error ?? '';
    if (controller.ready && state.pauseKind === 'unready') {
      state.pauseKind = '';
      controller.pausedReason = '';
    }
    if (!controller.busy) controller.status = controller.pausedReason ? `Paused · ${controller.pausedReason}` : idleStatus(controller);
  } catch (error) {
    if (internal(controller).provider !== provider) return;
    controller.ready = false;
    controller.phase = 'unavailable';
    controller.lastError = error instanceof Error ? error.message : 'Decision provider unavailable';
    halt(controller, controller.lastError, 'unready');
  }
}

/** Starts or restarts whichever decision provider is currently selected. */
export async function startLocalModel(controller: DecisionController): Promise<void> {
  const provider = internal(controller).provider;
  clearPause(controller);
  try { await provider.start(); }
  catch (error) {
    if (internal(controller).provider === provider) {
      const msg = error instanceof Error ? error.message : String(error);
      halt(controller, msg, 'error');
    }
  }
  if (internal(controller).provider === provider) await refreshDecideStatus(controller);
}

function idleStatus(controller: DecisionController): string {
  const label = controller.providerLabel;
  if (controller.ready) return `${label} ready · lockstep population control`;
  if (controller.phase === 'stopped') return `${label} not loaded · simulation paused`;
  if (controller.phase === 'unavailable' || controller.phase === 'failed') {
    return `${label} ${controller.phase}${controller.lastError ? `: ${controller.lastError}` : ''} · simulation paused`;
  }
  return `${label} loading${controller.progress !== null ? ` · ${Math.round(controller.progress)}%` : ''} · simulation paused`;
}

// ---------------------------------------------------------------------------
// Pure population-wide lockstep enforcement (every living chimp on model)
// ---------------------------------------------------------------------------

/**
 * Ensures world.modelPolicy.mode is 'lockstep' and every living chimp has
 * controller === 'model' (dead chimps are cleared from focalIds). Never calls
 * resolveByRules().
 */
export function enforcePopulationModel(controller: DecisionController, world: World): void {
  const state = internal(controller);
  if (state.world !== world) {
    cancelDecisionRequests(controller);
    state.world = world;
  }
  controller.enabled = true;
  if (world.modelPolicy.mode !== 'lockstep') world.modelPolicy.mode = 'lockstep';
  const ids: number[] = [];
  for (const chimp of world.chimps) {
    if (chimp.alive) {
      if (chimp.controller !== 'model') chimp.controller = 'model';
      ids.push(chimp.id);
    } else if (chimp.controller !== 'rules') {
      chimp.controller = 'rules';
    }
  }
  if (controller.provider === 'd1-v12') {
    attachNewbornGuard(world, 0);
    if (state.bioTick === -1) {
      state.bio = createDecisionBiology(world);
      state.bioTick = world.tick;
    }
  }
  controller.focalIds = ids;
  controller.living = ids.length;
}

/** Verify optional adapter binding when using the R15 provider on a bound world. */
function adapterBindingProblem(controller: DecisionController, world: World): string {
  const spec = world.modelPolicy.drive;
  if (!spec || controller.provider !== 'r15') return '';
  const id = controller.identity;
  if (!id) return 'R15 provider did not identify compatible loaded weights';
  if (id.packetVersion !== spec.contract) {
    return `Adapter ${id.adapter} serves contract ${id.packetVersion}; this world requires ${spec.contract}`;
  }
  const bound = spec.adapter;
  if (bound && (bound.adapter !== id.adapter || bound.sha256 !== id.sha256 || bound.packetVersion !== id.packetVersion)) {
    return `World is bound to adapter ${bound.adapter} (${bound.sha256.slice(0, 12)}), but server serves ${id.adapter} (${id.sha256.slice(0, 12)})`;
  }
  return '';
}

/** Provider readiness check: empty string when ready to run population lockstep, else exact reason. */
export function providerProblem(controller: DecisionController, world: World): string {
  if (!controller.ready) return controller.lastError || idleStatus(controller);
  if (controller.provider === 'r15' && !controller.identity) return 'R15 provider did not identify compatible loaded weights';
  return adapterBindingProblem(controller, world);
}

// ---------------------------------------------------------------------------
// Menu & request re-exports (unchanged frozen sim helpers)
// ---------------------------------------------------------------------------

export { boundedCandidates, copyCandidate, MAX_OPTIONS, nightMenu, phaseMenu } from './sim/menu';
export { buildRequest, collapseMemories } from './sim/request';

// ---------------------------------------------------------------------------
// Lockstep population loop (fail-closed, zero resolveByRules fallbacks)
// ---------------------------------------------------------------------------

function waitingChimps(world: World): Chimp[] {
  return world.chimps.filter(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null);
}

/**
 * Fail-closed clock gate: blocks the simulation clock whenever the provider is
 * not ready, the controller is halted on an error/timeout, an inference call is
 * in flight, or any living chimp is waiting at a decision point.
 */
export function isBlocking(controller: DecisionController, world: World): boolean {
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

/**
 * Forced single-option edge case (e.g., riding infant or solitary legal move):
 * applies options[0] directly via applyDecision() and records it explicitly as
 * 'single-legal-option' — never routes through resolveByRules().
 */
function settleSingleOption(
  controller: DecisionController,
  world: World,
  chimp: Chimp,
  request: ReturnType<typeof buildRequest>,
): boolean {
  const { context, options, rulesIndex } = request;
  if (options.length === 0) {
    halt(controller, `No legal options available for ${chimp.name}`, 'error');
    return false;
  }
  const choice = options[0];
  let applied = false;
  if (controller.provider === 'd1-v12') {
    try { applied = !!settleDecision(world, chimp.id, request, 0, 'flat').chosen; }
    catch (error) { halt(controller, String(error), 'error'); }
  } else applied = applyDecision(world, chimp.id, choice, 'decide', context.version);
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

/**
 * Call once per frame, before advancing the clock. Enforces pure population-wide
 * lockstep, settles any forced single-legal-option decision points directly,
 * monitors in-flight timeouts (fail-closed, never calling rules), and dispatches
 * the next waiting chimp in the active lockstep pass.
 */
export function pumpDecisions(controller: DecisionController, world: World, selectedId: number, now = Date.now()): void {
  const state = internal(controller);
  enforcePopulationModel(controller, world);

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

  // Provider recovered from an unready state: clear readiness pause automatically.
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
    const msg = `No model answer within ${Math.round(controller.timeoutMs / 1000)} s${timedOut ? ` (${timedOut.name})` : ''}`;
    if (timedOut && timedOut.alive) {
      const req = state.provider.id === 'd1-v12' ? requestForProvider('d1-v12', world, timedOut) : buildRequest(world, timedOut);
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

  if (controller.provider === 'd1-v12') {
    if (!controller.busy) {
      for (let chimp = waitingChimps(world)[0]; chimp; chimp = waitingChimps(world)[0]) {
        const req = requestForProvider('d1-v12', world, chimp);
        if (req.options.length > 1 || legalTargetRequest(req, 0)) break;
        if (!settleSingleOption(controller, world, chimp, req)) {
          controller.waiting = waitingChimps(world).length;
          return;
        }
      }
      observeDecisionTick(controller, world);
    }
  } else {
    // Settle any waiting chimps that truly have only 1 legal move (no Stage-2 choice).
    for (const chimp of waitingChimps(world)) {
      if (chimp.id === controller.inflightChimpId) continue;
      const req = requestForProvider(state.provider.id, world, chimp);
      if (req.options.length === 0) {
        settleSingleOption(controller, world, chimp, req);
        controller.waiting = waitingChimps(world).length;
        return;
      }
      if (req.options.length === 1) {
        const needsTarget = nextStageRequest(state.provider.id, world, req, { index: 0, choice: 'c0', probabilities: [1] }) !== null;
        if (!needsTarget) {
          if (!settleSingleOption(controller, world, chimp, req)) {
            controller.waiting = waitingChimps(world).length;
            return;
          }
        }
      }
    }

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

  // Track lockstep pass progress across all waiting living chimps.
  if (!controller.pass) {
    controller.pass = { total: waiting.length, completed: 0, askingId: -1, askingName: '', startedAt: now };
  } else if (controller.pass.completed + waiting.length > controller.pass.total) {
    controller.pass.total = controller.pass.completed + waiting.length;
  }

  const chimp = controller.provider === 'd1-v12' ? waiting[0] : waiting.find(c => c.id === selectedId)
    ?? [...waiting].sort((a, b) =>
      (a.awaitingDecisionSince! - b.awaitingDecisionSince!)
      || ((state.waitingSince.get(a.id) ?? now) - (state.waitingSince.get(b.id) ?? now))
      || (a.id - b.id))[0];

  controller.pass.askingId = chimp.id;
  controller.pass.askingName = chimp.name;
  state.requestAt = now;
  void requestDecision(controller, world, chimp, now);
}

type BridgeAnswer = ProviderAnswer;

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

export function observeDecisionTick(controller: DecisionController, world: World): void {
  if (controller.provider !== 'd1-v12' || waitingChimps(world).length) return;
  const state = internal(controller);
  if (state.bioTick >= world.tick) return;
  state.bioTick = world.tick;
  state.d1Payloads.clear();
  for (const c of world.chimps) {
    if (c.alive && c.controller === 'model') observeDecisionBiology(world, c, state.bio);
  }
}

let lastD1Generation = 0;

function prepareD1Generation(controller: DecisionController, world: World): Promise<void> {
  const state = internal(controller);
  if (!state.d1Generation) {
    lastD1Generation = Math.max(lastD1Generation + 1, Date.now() * 1024);
    state.d1Generation = lastD1Generation;
  }
  if (!state.d1Reset) {
    const reset = (state.provider.reset?.({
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

/** Reset remote/local neurosymbolic provider graph state cleanly on world replace / new simulation. */
export function resetDecisionProvider(controller: DecisionController, world: World, ladybugSessionId?: string): void {
  const state = internal(controller);
  if (controller.provider === 'd1-v12') {
    state.bio = createDecisionBiology(world);
    state.bioTick = world.tick;
    state.d1Generation = 0;
    state.d1Reset = null;
    state.d1SessionId = ladybugSessionId;
    state.d1Payloads.clear();
    void prepareD1Generation(controller, world).catch(() => {});
  } else if (state.provider.reset) {
    void state.provider.reset({
      worldSeed: world.seed,
      generation: controller.generation,
      ...(ladybugSessionId ? { ladybugSessionId } : {}),
    }).catch(() => {});
  }
}

/**
 * Canonical ChimpBench v12 browser-app payload builder (§6.2).
 * Produces byte-identical EndorDecisionPacket & BioDecisionMeta payloads as vec-env.ts.
 */
export function buildD1V12Payload(
  world: World,
  chimp: Chimp,
  request: ReturnType<typeof buildLegalRequest>,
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

function requestForProvider(id: ProviderId, world: World, chimp: Chimp) {
  if (id === 'd1-v12') return buildLegalRequest(world, chimp, { flat: false, phaseMenu: false });
  if (id === 'endor') return buildLegalRequest(world, chimp, { flat: true, phaseMenu: false });
  return buildRequest(world, chimp);
}

function nextStageRequest(
  id: ProviderId,
  world: World,
  req: ReturnType<typeof buildRequest>,
  answer: BridgeAnswer,
): ReturnType<typeof secondRequest> {
  if (id === 'endor') return null;
  if (id === 'd1-v12') {
    const read = readAnswer(answer, req.options.length);
    if (!read || !matchesD1Answer(answer, read)) throw new Error('Model answer did not match the submitted options');
    return legalTargetRequest(req, read.index);
  }
  return secondRequest(world, req, answer);
}

function matchesD1Answer(answer: BridgeAnswer, read: NonNullable<ReturnType<typeof readAnswer>>): boolean {
  return (answer.index === undefined || answer.index === read.index)
    && (answer.choice === undefined || answer.choice === 'c' + read.index)
    && Math.abs(read.probabilities.reduce((sum, p) => sum + p, 0) - 1) <= 0.01;
}

function passStatus(controller: DecisionController, chimpName: string, detail: string): string {
  const pass = controller.pass;
  if (pass && pass.total > 1) {
    const current = Math.min(pass.completed + 1, pass.total);
    return `Asking ${current} of ${pass.total} chimps in pass · ${chimpName} (${detail})`;
  }
  return `Deciding for ${chimpName} · ${detail}`;
}

async function requestDecision(controller: DecisionController, world: World, chimp: Chimp, now = Date.now()): Promise<void> {
  const state = internal(controller);
  const provider = state.provider, endor = provider.id === 'endor', d1v12 = provider.id === 'd1-v12';
  const request = requestForProvider(provider.id, world, chimp);
  const { context } = request;
  let { options, rulesIndex } = request;

  // Guard single-option / zero-option cases without ever invoking resolveByRules().
  if (options.length === 0) {
    settleSingleOption(controller, world, chimp, request);
    controller.waiting = waitingChimps(world).length;
    return;
  }
  const singleKindTarget = options.length === 1
    ? nextStageRequest(provider.id, world, request, { index: 0, choice: 'c0', probabilities: [1] })
    : null;
  if (options.length === 1 && singleKindTarget === null) {
    settleSingleOption(controller, world, chimp, request);
    controller.waiting = waitingChimps(world).length;
    if (controller.waiting === 0) controller.pass = null;
    return;
  }
  if (endor) {
    const err = flatContextError(context);
    if (err) {
      const msg = `invalid flat context: ${err}`;
      pushTrace(controller, {
        id: traceId(world, chimp.id), chimpId: chimp.id, chimpName: chimp.name, time: world.time,
        context, options, probabilities: [], choiceIndex: -1, rulesIndex, applied: false,
        discardedReason: msg, latencyMs: 0, inputTokens: 0, source: 'model', note: '',
        provider: controller.provider, model: controller.model, identity: controller.identity,
      });
      controller.discarded++;
      halt(controller, msg, 'error');
      controller.waiting = waitingChimps(world).length;
      return;
    }
  }
  const generation = controller.generation;
  const version = context.version;
  const fresh = () => state.world === world && state.provider === provider && controller.generation === generation
    && chimp.alive && chimp.controller === 'model' && chimp.awaitingDecisionSince !== null && chimp.decisionVersion === version;
  const resource = context.resourceChoice !== undefined;
  const r15Resource = resource && !d1v12;
  const identity = controller.identity;
  const abort = new AbortController();
  state.abort = abort;
  controller.busy = true;
  controller.inflightChimpId = chimp.id;
  controller.calls++;
  controller.status = passStatus(controller, chimp.name, `${options.length} options`);
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const trace: DecisionTrace = {
    id: traceId(world, chimp.id),
    chimpId: chimp.id,
    chimpName: chimp.name,
    time: world.time,
    context,
    options,
    probabilities: [],
    choiceIndex: -1,
    rulesIndex,
    applied: false,
    discardedReason: '',
    latencyMs: 0,
    inputTokens: 0,
    source: 'model',
    note: '',
    provider: controller.provider,
  };
  if (r15Resource) { trace.resourceCalls = []; trace.identity = identity; }

  let failure = '';
  let answer: BridgeAnswer = {};
  let status = 0;
  let clock = 0;

  let callCount = 0;
  /** One provider call. False when superseded or failed (failure handled fail-closed). */
  const ask = async (
    reqObj: ReturnType<typeof buildRequest>,
    stage: 'kind' | 'target' | 'flat',
    settleDelta: boolean,
    more: (a: BridgeAnswer) => boolean,
  ): Promise<boolean> => {
    const ctx = reqObj.context;
    failure = ''; answer = {}; status = 0; state.requestAt = callCount++ === 0 ? now : Date.now();
    try {
      if (r15Resource && (controller.provider !== 'r15' || !identity)) throw new Error('R15 decisions require verified R15 weights');
      if (d1v12) {
        await prepareD1Generation(controller, world);
        if (abort.signal.aborted || !fresh()) return false;
        const payload = buildD1V12Payload(world, chimp, reqObj, controller, stage, settleDelta);
        answer = provider.decidePayload
          ? await provider.decidePayload(payload, abort.signal)
          : await provider.decide(ctx, abort.signal);
        if (answer.bioTrace && typeof answer.bioTrace === 'object') {
          trace.bioTrace = answer.bioTrace;
        }
      } else {
        answer = await provider.decide(ctx, abort.signal);
      }
      if (r15Resource) {
        const loaded = adapterIdentity(answer.identity);
        if (!loaded || !identity || loaded.adapter !== identity.adapter || loaded.sha256 !== identity.sha256 || loaded.packetVersion !== identity.packetVersion) {
          throw new Error('R15 adapter identity changed or is missing');
        }
        const read = readAnswer(answer, ctx.candidates.length);
        if (read) {
          const rStage = ctx.resourceChoice!;
          const keys = rStage === 'kind' ? ctx.resourceKinds!.map(k => `kind/${k}`) : ctx.candidates.map(optionKey);
          const result = decode(
            { mode: 'draw', salt: 1 },
            { seed: world.seed, chimpId: chimp.id, version, epoch: 0, stage: rStage === 'kind' ? 'kind' : `target/${ctx.resourceKinds![0]}` },
            keys,
            read.probabilities,
            read.index,
          );
          trace.resourceCalls!.push({ stage: rStage, context: ctx, keys, probabilities: read.probabilities, kernelIndex: read.index, choiceIndex: result.index, draw: result.u! });
          answer = { ...answer, index: result.index, choice: `c${result.index}` };
        }
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : 'request failed';
      if (error instanceof ProviderError) { status = error.status; answer.phase = error.phase; }
    }
    // Superseded by cancel, timeout, or a new world: late answer is ignored.
    if (controller.generation !== generation) return false;
    let another = false;
    if (!failure) {
      try { another = more(answer); }
      catch (error) { failure = error instanceof Error ? error.message : 'invalid second request'; }
    }
    if (failure || !another) {
      controller.busy = false;
      controller.inflightChimpId = -1;
      state.abort = null;
      state.requestAt = null;
    }
    clock = Date.now();
    if (endor && !fresh()) {
      controller.discarded++;
      trace.discardedReason = 'Endor decision expired';
      pushTrace(controller, trace);
      return false;
    }
    if (failure) {
      // HTTP 429 means the single-flight provider is momentarily busy; back off briefly and retry within lockstep.
      if (status === 429) {
        controller.backoffUntil = clock + (endor ? 10000 : controller.provider === 'jev' ? 2000 : 120);
        return false;
      }
      if (typeof answer.phase === 'string' && answer.phase !== 'ready') {
        controller.ready = false;
        controller.phase = answer.phase;
      }
      trace.discardedReason = failure;
      trace.model = controller.model;
      controller.discarded++;
      pushTrace(controller, trace);
      halt(controller, failure, 'error');
      controller.waiting = waitingChimps(world).length;
      return false;
    }
    return true;
  };

  let second: ReturnType<typeof secondRequest> = singleKindTarget;
  if (singleKindTarget === null) {
    const firstStage: 'kind' | 'target' | 'flat' = context.resourceChoice === 'kind' ? 'kind' : context.resourceChoice === 'target' ? 'target' : 'flat';
    if (!await ask(request, firstStage, true, a => (second = nextStageRequest(provider.id, world, request, a)) !== null)) return;
  } else {
    trace.note = `activity forced: ${describeOption(world, options[0])}`;
    trace.context = singleKindTarget.context;
    trace.options = options = singleKindTarget.options;
    trace.rulesIndex = rulesIndex = singleKindTarget.rulesIndex;
    controller.status = passStatus(controller, chimp.name, `${singleKindTarget.options.length} targets`);
    if (!await ask(singleKindTarget, 'target', true, () => false)) return;
    second = null;
  }

  const sum = (a: unknown, b: unknown): number | undefined => typeof a === 'number' ? (typeof b === 'number' ? a + b : a) : undefined;
  if (second !== null) {
    const two: NonNullable<ReturnType<typeof secondRequest>> = second;
    const first = answer;
    const kind = options[readAnswer(first, options.length)!.index];
    controller.calls++;
    controller.status = passStatus(controller, chimp.name, `${two.options.length} target options`);
    if (!await ask(two, 'target', false, () => false)) return;
    answer = { ...answer, latencyMs: sum(answer.latencyMs, first.latencyMs), inputTokens: sum(answer.inputTokens, first.inputTokens) };
    trace.context = two.context;
    trace.options = options = two.options;
    trace.rulesIndex = rulesIndex = two.rulesIndex;
    trace.note = `activity chosen first: ${describeOption(world, kind)}`;
  }
  // the answer check every kernel shares (src/kernel/answer.ts, stage R1)
  if (endor && !fresh()) return;
  const read = readAnswer(answer, options.length);
  trace.latencyMs = typeof answer.latencyMs === 'number' ? answer.latencyMs : (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
  trace.inputTokens = typeof answer.inputTokens === 'number' ? answer.inputTokens : 0;
  controller.latencyMs = trace.latencyMs;
  controller.inputTokens = trace.inputTokens;
  if (typeof answer.device === 'string' && answer.device) controller.device = answer.device;
  if (!read || ((endor || d1v12) && !matchesD1Answer(answer, read))) {
    const msg = 'Model answer did not match the submitted options';
    trace.discardedReason = 'invalid model answer';
    trace.model = controller.model;
    controller.discarded++;
    pushTrace(controller, trace);
    halt(controller, msg, 'error');
    controller.waiting = waitingChimps(world).length;
    return;
  }

  controller.lastError = '';
  const { probabilities, index } = read;
  if (typeof answer.model === 'string' && answer.model) controller.model = answer.model;
  trace.model = controller.model;
  trace.probabilities = probabilities;
  trace.choiceIndex = index;

  const choice = options[index];
  if (d1v12) {
    try {
      trace.applied = !!settleDecision(world, chimp.id, { context: trace.context, options, rulesIndex }, index, 'flat').chosen;
    } catch (error) {
      halt(controller, String(error), 'error');
    }
  } else trace.applied = applyDecision(world, chimp.id, choice, 'decide', version);
  const stillWaiting = chimp.alive && chimp.controller === 'model' && chimp.awaitingDecisionSince !== null;
  if (!d1v12 && !endor && !resource && !trace.applied && stillWaiting && chimp.decisionVersion !== version) {
    trace.applied = applyDecision(world, chimp.id, choice, 'decide', chimp.decisionVersion);
    if (trace.applied) {
      trace.note = `${trace.note ? `${trace.note}; ` : ''}applied to newer state (still legal)`;
      controller.revalidated++;
    }
  }

  const verb = describeOption(world, choice);
  const confidence = Math.round(probabilities[index] * 100);
  if (trace.applied) {
    state.waitingSince.delete(chimp.id);
    controller.applied++;
    if (controller.pass) controller.pass.completed++;
    const remaining = waitingChimps(world).length;
    controller.waiting = remaining;
    if (remaining === 0) {
      controller.pass = null;
      controller.status = `${chimp.name} → ${verb} (${confidence}%)`;
    } else if (controller.pass) {
      const next = Math.min(controller.pass.completed + 1, controller.pass.total);
      controller.status = `Asking ${next} of ${controller.pass.total} chimps in pass · last: ${chimp.name} → ${verb} (${confidence}%)`;
    } else {
      controller.status = `${chimp.name} → ${verb} (${confidence}%)`;
    }
  } else {
    controller.discarded++;
    trace.discardedReason = !chimp.alive ? 'chimp died before the answer'
      : chimp.awaitingDecisionSince === null ? 'chimp no longer waiting at this decision point'
      : chimp.decisionVersion !== version ? 'no longer legal in the newer state'
      : 'engine rejected the choice';
    controller.status = `${chimp.name}: model answer discarded · ${trace.discardedReason}`;
    // If the choice was rejected for the exact same decision point version, fail-closed rather than calling rules.
    if (chimp.alive && chimp.awaitingDecisionSince !== null && chimp.decisionVersion === version) {
      halt(controller, `Engine rejected model choice for ${chimp.name}`, 'error');
    }
    controller.waiting = waitingChimps(world).length;
  }
  pushTrace(controller, trace);
}

/** "groom Nala", "rest", "forage" — for status lines. */
export function describeOption(world: World, c: Pick<Candidate, 'action' | 'targetId'>): string {
  const target = c.targetId >= 0 ? world.chimps.find(o => o.id === c.targetId) : undefined;
  return target ? `${c.action} ${target.name}` : c.action;
}
