import { DRAW_SALT, drawUniform } from '../decide/policies';
import { readAnswer } from '../kernel/answer';
import { newDecoder, type DecodeCall, type Decoder } from '../kernel/decoder';
import { KernelError, type Kernel, type KernelAnswer, type KernelEnv, type KernelRequest } from '../kernel/types';
import { applyDecision, tickWorld } from '../simulation';
import { decisionContextError } from '../sim/context-check';
import { loopTap, secondRequest, settleAnswer } from '../sim/decide';
import { buildRequest } from '../sim/request';
import { hash01 } from '../sim/rng';
import { index } from '../sim/state';
import type { DecisionContext, World } from '../types';
import { DriveLedger, type Owner } from './ledger';
import { DRIVE_DECODE, DRIVE_MIN_AGE, isDrivenChimp, setMembership } from './world';

// Pure population-wide lockstep loop with ZERO silent resolveByRules() fallbacks:
// - Every living chimp (minAge = 0 by default) has controller = 'model'.
// - When options.length === 1 (and no multi-target Stage-2 choice exists),
//   options[0] is applied directly via applyDecision() and recorded explicitly as
//   'single-legal-option' — never routed through resolveByRules().
// - On provider error, invalid answer, or engine rejection, pass() fails closed
//   by throwing KernelError and leaving unanswered chimps parked so the clock pauses.

/** One call as the pass saw it: the request's context, the kernel's odds, its own pick, time and tokens. */
export interface CallSeen { stage: 'kind' | 'target'; context: DecisionContext; probabilities: number[]; kernelIndex: number; ms: number; tokens: number | null }

export interface DriveStepResult {
  chimpId: number;
  kernel: Kernel['id'];
  by: 'kernel' | 'single-legal-option';
  index: number;
  request: KernelRequest;
  second?: KernelRequest;
  calls: number;
}

/** One settled ask of a pass, for traces and counts. */
export interface Settled { result: DriveStepResult; calls: CallSeen[]; decoded: DecodeCall[] }
export interface PassReport { settled: Settled[]; ms: number; calls: number }

export interface DriveStats {
  passes: number; asks: number; byModel: number; singleOptions: number; calls: number; targetCalls: number; callMs: number;
  /** The pass under way: chimps waiting at its start, calls made so far, the animal being asked (-1: none), how many
   * have been asked so far, and when it began (Date.now()). */
  pass: { waiting: number; calls: number; asking: number; asked: number; started: number } | null;
  last: { ms: number; asks: number; calls: number } | null;
  /** Why the pass under way waits for the worker ('' when it does not). */
  worker: string;
}

export class DriveLoop {
  readonly ledger: DriveLedger;
  readonly decoder: Decoder;
  readonly minAge: number;
  stats: DriveStats = { passes: 0, asks: 0, byModel: 0, singleOptions: 0, calls: 0, targetCalls: 0, callMs: 0, pass: null, last: null, worker: '' };
  private open = false;
  private inFlight = false;
  private held: number[] = [];
  private before = new Map<number, number>();

  constructor(readonly world: World, owners?: Record<string, Owner>) {
    this.minAge = world.modelPolicy.drive?.minAge ?? DRIVE_MIN_AGE;
    this.ledger = new DriveLedger(world, this.minAge, owners);
    const d = world.modelPolicy.drive?.decode ?? DRIVE_DECODE;
    this.decoder = newDecoder({ mode: d.mode, salt: d.salt, hold: d.hold });
    setMembership(world, this.minAge);
    this.open = this.waiting() > 0;
  }
  get busy(): boolean { return this.inFlight; }
  /** Living chimps on the model waiting at a decision point. */
  waiting(): number { let n = 0; for (const c of this.world.chimps) if (c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null) n++; return n; }
  /** Lockstep: no tick while a pass runs or any living chimp waits. */
  blocking(): boolean { return this.inFlight || this.waiting() > 0; }

  /** One tick in pure population-wide lockstep. */
  tick(w: World = this.world): void {
    if (w !== this.world) throw new Error('this drive loop belongs to another world');
    if (this.open && this.waiting() === 0) this.closeTick();
    w.modelPolicy.mode = 'lockstep';
    setMembership(w, this.minAge);
    this.before.clear(); this.held.length = 0;
    for (const c of w.chimps) if (c.alive) this.before.set(c.id, c.decisionVersion);
    loopTap.gate = (c, verdict) => { if (verdict === 'kept' || verdict === 'arrived') this.held.push(c.id); };
    try { tickWorld(w); } finally { loopTap.gate = null; }
    // Ensure newborn chimps immediately inherit model control before their first decision point.
    setMembership(w, this.minAge);
    this.ledger.afterTick(w, this.before, index(w).byId);
    this.ledger.held(this.held);
    this.open = true;
    if (this.waiting() === 0) this.closeTick();
  }
  private closeTick(): void { this.ledger.close(this.world); this.open = false; }

  /**
   * Answers every waiting living chimp through `kernel` (one lockstep pass).
   * Forced single-legal-option cases are applied directly via applyDecision()
   * and recorded as 'single-legal-option'. Any provider failure or invalid
   * answer fails closed (throws KernelError; zero resolveByRules() fallbacks).
   */
  async pass(kernel: Kernel, signal?: AbortSignal): Promise<PassReport> {
    if (this.inFlight) throw new Error('a pass is already under way');
    const w = this.world, t0 = Date.now(), seen = new Map<number, CallSeen[]>();
    this.inFlight = true;
    this.stats.pass = { waiting: this.waiting(), calls: 0, asking: -1, asked: 0, started: t0 };

    const askOne = async (request: KernelRequest, env: KernelEnv): Promise<KernelAnswer> => {
      const id = request.context.chimpId;
      const stage = request.context.resourceChoice === 'target' ? 'target' : 'kind';
      const c0 = Date.now();
      if (this.stats.pass!.asking !== id) this.stats.pass!.asked++;
      this.stats.pass!.asking = id;
      const answer: KernelAnswer = await kernel.decide(request, env);
      const waited = (answer as { waitedMs?: unknown }).waitedMs;
      const read = readAnswer(answer, request.options.length);
      const ms = Date.now() - c0 - (typeof waited === 'number' ? waited : 0);
      this.stats.pass!.calls++; this.stats.calls++; this.stats.callMs += ms;
      if (stage === 'target') this.stats.targetCalls++;
      if (read) {
        const list = seen.get(id) ?? []; seen.set(id, list);
        list.push({
          stage, context: request.context, probabilities: read.probabilities, kernelIndex: read.index,
          ms: typeof answer.latencyMs === 'number' ? answer.latencyMs : ms,
          tokens: typeof answer.inputTokens === 'number' ? answer.inputTokens : null,
        });
      }
      return answer;
    };

    const decodeStep = this.decoder.step(w);
    const applyDecode = (c: World['chimps'][number], req: KernelRequest, ans: KernelAnswer): KernelAnswer => {
      const read = readAnswer(ans, req.options.length);
      if (!read) return ans;
      const idx = decodeStep(c, req, read);
      return Number.isInteger(idx) && idx >= 0 && idx < req.options.length && idx !== read.index
        ? { ...ans, index: idx, choice: `c${idx}` }
        : ans;
    };

    try {
      const settled: Settled[] = [];
      // Process waiting living chimps sequentially in deterministic chimp order.
      // Building each chimp's request right before asking ensures earlier chimps'
      // applied actions (which may interrupt or bump decisionVersion of a partner
      // in the same pass) are reflected immediately with zero stale refusals and
      // zero resolveByRules() fallbacks.
      for (let round = 0; round < 6; round++) {
        const waitingList = w.chimps.filter(c => isDrivenChimp(c, this.minAge) && c.controller === 'model' && c.awaitingDecisionSince !== null);
        if (waitingList.length === 0) break;

        for (const c of waitingList) {
          if (!c.alive || c.controller !== 'model' || c.awaitingDecisionSince === null) continue;
          const req = buildRequest(w, c);
          if (req.options.length === 0) {
            throw new KernelError(`No legal options available for ${c.name}`);
          }
          if (req.options.length === 1) {
            const forcedSecond = secondRequest(w, req, { index: 0, choice: 'c0', probabilities: [1] });
            if (!forcedSecond) {
              const ok = applyDecision(w, c.id, req.options[0], 'decide', req.context.version);
              if (!ok) throw new KernelError(`Engine rejected sole legal option for ${c.name}`);
              const result: DriveStepResult = { chimpId: c.id, kernel: kernel.id, by: 'single-legal-option', index: 0, request: req, calls: 0 };
              settled.push({ result, calls: [], decoded: [] });
              this.stats.asks++; this.stats.singleOptions++;
              this.ledger.settledOne(c.id, 'model');
              continue;
            }
            let n = 0;
            const env: KernelEnv = {
              random: () => n++ === 0 ? drawUniform(w.seed, c.id, c.decisionVersion) : hash01(w.seed, c.id, c.decisionVersion, DRAW_SALT + n - 1),
              signal,
            };
            const a2 = applyDecode(c, forcedSecond, await askOne(forcedSecond, env));
            const s = settleAnswer(w, c, forcedSecond, a2);
            if (s.refusal !== '') throw new KernelError(`Model answer refused for ${c.name} (${s.refusal})`);
            const result: DriveStepResult = { chimpId: c.id, kernel: kernel.id, by: 'kernel', index: s.index, request: req, second: forcedSecond, calls: 1 };
            const decoded = this.decoder.settleCalls(w, { ...result, by: 'kernel', refusal: '', detail: '' });
            settled.push({ result, calls: seen.get(c.id) ?? [], decoded });
            seen.delete(c.id);
            this.stats.asks++; this.stats.byModel++;
            this.ledger.settledOne(c.id, 'model');
            continue;
          }

          const ctxErr = decisionContextError(req.context);
          if (ctxErr) throw new KernelError(`Invalid decision context for ${c.name}: ${ctxErr}`);
          let n = 0;
          const env: KernelEnv = {
            random: () => n++ === 0 ? drawUniform(w.seed, c.id, c.decisionVersion) : hash01(w.seed, c.id, c.decisionVersion, DRAW_SALT + n - 1),
            signal,
          };
          let finalReq = req;
          let second: KernelRequest | undefined;
          let answer = applyDecode(c, req, await askOne(req, env));
          let calls = 1;
          const next = secondRequest(w, req, answer);
          if (next) {
            second = next;
            finalReq = next;
            answer = applyDecode(c, next, await askOne(next, env));
            calls = 2;
          }

          const s = settleAnswer(w, c, finalReq, answer);
          if (s.refusal !== '') {
            throw new KernelError(`Model answer refused for ${c.name} (${s.refusal})`);
          }
          const result: DriveStepResult = {
            chimpId: c.id, kernel: kernel.id, by: 'kernel', index: s.index,
            request: req, ...(second ? { second } : {}), calls,
          };
          const decoded = this.decoder.settleCalls(w, { ...result, by: 'kernel', refusal: '', detail: '' });
          settled.push({ result, calls: seen.get(c.id) ?? [], decoded });
          seen.delete(c.id);
          this.stats.asks++; this.stats.byModel++;
          this.ledger.settledOne(c.id, 'model');
        }
      }

      if (this.waiting() > 0) {
        throw new KernelError(`Lockstep pass left ${this.waiting()} waiting chimp(s) unsettled`);
      }

      this.stats.passes++;
      const report: PassReport = { settled, ms: Date.now() - t0, calls: this.stats.pass.calls };
      this.stats.last = { ms: report.ms, asks: settled.length, calls: report.calls };
      if (this.open && this.waiting() === 0) this.closeTick();
      return report;
    } finally {
      this.inFlight = false;
      this.stats.pass = null;
      this.stats.worker = '';
    }
  }
}

/** Headless helper: n ticks in pure population-wide lockstep, each followed by its pass when anyone waits. */
export async function runDriveTicks(loop: DriveLoop, kernel: Kernel, n: number): Promise<PassReport[]> {
  const out: PassReport[] = [];
  for (let k = 0; k < n; k++) { loop.tick(); if (loop.waiting() > 0) out.push(await loop.pass(kernel)); }
  return out;
}
