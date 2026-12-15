import { describeOption, MAX_TRACES, type DecisionController, type DecisionTrace } from '../decision';
import type { World } from '../types';
import { shares, type Minutes, type WindowMinutes } from './ledger';
import type { DriveLoop, PassReport } from './loop';
import { armDriveWorld, burnIn, driveArmProblem, driveBase, DRIVE_RESULT, DRIVE_RESULT_LONG, isDrivenChimp } from './world';

// Population-wide lockstep drive helpers: achieved-speed smoothing, pass
// recording into DecisionController (zero rules fallbacks), and population readout.

/** Builds a population-wide lockstep D1 world in slices (0 burn-in days by default). */
export async function buildDriveWorld(seed: number, days: number, progress: (share: number) => void): Promise<World> {
  const base = driveBase(seed);
  if (days > 0) {
    let last = performance.now();
    progress(0);
    for (const share of burnIn(base, days)) {
      if (performance.now() - last < 100) continue;
      progress(share);
      await new Promise(done => setTimeout(done, 0));
      last = performance.now();
    }
  }
  progress(1);
  return armDriveWorld(base, days);
}

let sequence = 0;
/**
 * Records a settled population lockstep pass into DecisionController (counts,
 * latency, tokens, status, traces). Every settled ask is either 'model' or
 * 'single-legal-option' — never 'rules-fallback'.
 */
export function recordPass(d: DecisionController, w: World, r: PassReport): void {
  let single = 0;
  for (const { result, calls } of r.settled) {
    const request = result.second ?? result.request;
    d.calls += result.calls;
    d.applied++;
    const isSingle = result.by === 'single-legal-option';
    if (isSingle) { d.singleOptions++; single++; }
    const last = calls.at(-1), c = w.chimps.find(x => x.id === result.chimpId);
    const trace: DecisionTrace = {
      id: `d${w.tick}-${result.chimpId}-${++sequence}`,
      chimpId: result.chimpId,
      chimpName: c?.name ?? `#${result.chimpId}`,
      time: w.time,
      context: request.context,
      options: request.options,
      probabilities: isSingle ? [1] : (last ? last.probabilities : []),
      choiceIndex: result.index,
      rulesIndex: request.rulesIndex,
      applied: true,
      discardedReason: '',
      latencyMs: isSingle ? 0 : calls.reduce((s, x) => s + x.ms, 0),
      inputTokens: isSingle ? 0 : calls.reduce((s, x) => s + (x.tokens ?? 0), 0),
      source: isSingle ? 'single-legal-option' : 'model',
      note: isSingle ? 'only one legal option' : '',
      provider: d.provider,
      model: d.identity?.model ?? d.model,
      identity: d.identity,
      stageCalls: isSingle ? undefined : calls.map(call => ({
        stage: call.stage,
        choiceIndex: call.kernelIndex,
        probability: call.probabilities[call.kernelIndex] ?? 0,
        label: call.stage === 'kind'
          ? (call.context.resourceKinds?.[call.kernelIndex] ?? 'activity')
          : describeOption(w, call.context.candidates[call.kernelIndex] ?? request.options[result.index]),
      })),
    };
    if (!isSingle && result.second && result.request) {
      const kindCall = calls.find(x => x.stage === 'kind');
      const kindIdx = kindCall?.kernelIndex ?? 0;
      trace.note = `activity chosen first: ${describeOption(w, result.request.options[kindIdx] ?? request.options[0])}`;
    }
    d.traces.push(trace);
    if (last) { d.latencyMs = last.ms; d.inputTokens = last.tokens; }
  }
  if (d.traces.length > MAX_TRACES) d.traces.splice(0, d.traces.length - MAX_TRACES);
  d.status = `Population lockstep · ${r.settled.length} settled in ${(r.ms / 1000).toFixed(1)} s${single ? ` (${single} single-option)` : ''}`;
}

/**
 * Simulated seconds gained per real second over a rolling real-time window,
 * including lockstep model wait time.
 */
export class AchievedRate {
  private readonly real = new Float64Array(512); private readonly sim = new Float64Array(512);
  private head = 0; private n = 0;
  constructor(readonly windowMs = 60_000, readonly everyMs = 200) {}
  reset(): void { this.n = 0; }
  sample(nowMs: number, worldHours: number, playing: boolean): void {
    if (!playing) { this.n = 0; return; }
    if (this.n) {
      const last = (this.head + this.n - 1) % this.real.length;
      if (worldHours < this.sim[last] || nowMs < this.real[last]) this.n = 0;
      else if (nowMs - this.real[last] < this.everyMs) return;
    }
    if (this.n === this.real.length) { this.head = (this.head + 1) % this.real.length; this.n--; }
    const at = (this.head + this.n) % this.real.length;
    this.real[at] = nowMs; this.sim[at] = worldHours; this.n++;
    while (this.n > 2 && nowMs - this.real[(this.head + 1) % this.real.length] >= this.windowMs) { this.head = (this.head + 1) % this.real.length; this.n--; }
  }
  read(): { rate: number | null; seconds: number } {
    if (this.n < 2) return { rate: null, seconds: 0 };
    const a = this.head, b = (this.head + this.n - 1) % this.real.length, seconds = (this.real[b] - this.real[a]) / 1000;
    return { rate: seconds >= 2 ? ((this.sim[b] - this.sim[a]) * 3600) / seconds : null, seconds };
  }
}

/** Population-wide lockstep readout. */
export interface DriveReadout {
  bound: { adapter: string; sha256: string } | null; serving: { adapter: string; sha256: string } | null; dry: boolean;
  problem: string;
  result: string; resultLong: string; burnInDays: number; minAge: number;
  living: number; onModel: number;
  hour: WindowMinutes; share: Minutes;
  queue: {
    waiting: number; asking: number; passCalls: number; passWaiting: number; busy: boolean;
    msPerCall: number | null; lastPass: { ms: number; asks: number; calls: number } | null;
    passAsked: number; passStarted: number; worker: string;
  };
  asks: number; byModel: number; singleOptions: number; calls: number; targetCalls: number;
  achieved: { rate: number | null; seconds: number };
}

export function driveReadout(w: World, loop: DriveLoop, d: Pick<DecisionController, 'ready' | 'phase' | 'lastError' | 'identity' | 'dry'>,
  achieved: { rate: number | null; seconds: number } = { rate: null, seconds: 0 }): DriveReadout | null {
  const spec = w.modelPolicy.drive;
  if (!spec) return null;
  let living = 0, onModel = 0;
  for (const c of w.chimps) {
    if (!c.alive) continue;
    living++;
    if (isDrivenChimp(c, spec.minAge) && c.controller === 'model') onModel++;
  }
  const hour = loop.ledger.window(), s = loop.stats;
  return {
    bound: spec.adapter ? { adapter: spec.adapter.adapter, sha256: spec.adapter.sha256 } : null,
    serving: d.identity ? { adapter: d.identity.adapter, sha256: d.identity.sha256 } : null,
    dry: d.dry === true,
    problem: driveArmProblem(spec, { ready: d.ready, phase: d.phase, error: d.lastError, identity: d.identity }),
    result: DRIVE_RESULT, resultLong: DRIVE_RESULT_LONG, burnInDays: spec.burnInDays, minAge: spec.minAge,
    living, onModel, hour, share: shares(hour),
    queue: {
      waiting: loop.waiting(), asking: s.pass?.asking ?? -1, passCalls: s.pass?.calls ?? 0, passWaiting: s.pass?.waiting ?? 0, busy: loop.busy,
      passAsked: s.pass?.asked ?? 0, passStarted: s.pass?.started ?? 0,
      msPerCall: s.calls ? s.callMs / s.calls : null, lastPass: s.last, worker: s.worker,
    },
    asks: s.asks, byModel: s.byModel, singleOptions: s.singleOptions, calls: s.calls, targetCalls: s.targetCalls, achieved,
  };
}

/** One animal's control state and last simulated hour. */
export function driveAnimal(w: World, loop: DriveLoop, id: number): { onModel: boolean; age: number; minAge: number; hour: (Minutes & { ticks: number }) | null } | null {
  const spec = w.modelPolicy.drive, c = w.chimps.find(x => x.id === id);
  if (!spec || !c) return null;
  return { onModel: isDrivenChimp(c, spec.minAge) && c.controller === 'model', age: c.age, minAge: spec.minAge, hour: loop.ledger.animal(id) };
}
