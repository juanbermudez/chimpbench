import type { DecisionContext } from '../types';
import { adapterIdentity } from './http';
import {
  ProviderError,
  type AdapterIdentity,
  type D1DecisionItem,
  type DecisionProvider,
  type LadybugMemoryTelemetry,
  type ProviderAnswer,
  type ProviderStatus,
  type ReplayProgressInfo,
} from './types';

export const REPLAY_FORMAT = 'chimpbench-d1-replay-v1';

export interface ReplayDecisionRecord {
  tick: number;
  chimpId: number;
  stage: 'kind' | 'target' | 'flat';
  optionIndex: number;
  action: string;
  targetName: string;
  memorySummary: string;
  topProbs: [number, number][];
  numOptions?: number;
  inputTokens?: number;
}

export interface ReplayBundle {
  format: typeof REPLAY_FORMAT;
  seed: number;
  profile: 'field' | 'compressed';
  paramsHash: string;
  horizonDays: number;
  endTick: number;
  minAge: number;
  flatMenu: boolean;
  phaseMenu: boolean;
  temperature: number;
  recordedAt?: string;
  identity: AdapterIdentity;
  summary: {
    aliveStart?: number;
    aliveEnd?: number;
    deaths?: number;
    decisions: number;
    stage2Decisions?: number;
    fallbacks: number;
    meanDailyKm?: number;
    nightNestShare?: number;
    fruitShare?: number;
    meanPartySize?: number;
    tier1Score?: number;
    daytimeShares?: Record<string, number>;
    maxPacketTokens?: number;
    graph?: LadybugMemoryTelemetry;
  };
  decisions: ReplayDecisionRecord[];
}

export interface ReplayDecisionProvider extends DecisionProvider {
  id: 'replay';
  getBundle(): ReplayBundle | null;
  getProgress(): ReplayProgressInfo | null;
  isFinished(currentTick?: number): boolean;
  restart(): void;
}

/** Reconstructs a normalized probability vector of length `numOptions` from compact `topProbs`. */
export function reconstructProbabilities(
  topProbs: readonly [number, number][],
  numOptions: number,
  chosenIdx: number,
): number[] {
  if (numOptions <= 0) return [];
  const out = new Array<number>(numOptions).fill(-1);
  let knownSum = 0;
  let knownCount = 0;
  for (const [idx, p] of topProbs) {
    if (Number.isInteger(idx) && idx >= 0 && idx < numOptions && Number.isFinite(p) && p >= 0 && out[idx] < 0) {
      out[idx] = p;
      knownSum += p;
      knownCount++;
    }
  }
  const missing = numOptions - knownCount;
  if (missing > 0) {
    const rem = Math.max(0, 1 - knownSum);
    const fill = rem > 1e-6 ? rem / missing : 1e-5;
    for (let i = 0; i < numOptions; i++) if (out[i] < 0) out[i] = fill;
  }
  if (chosenIdx >= 0 && chosenIdx < numOptions && out[chosenIdx] <= 0) {
    out[chosenIdx] = 1e-4;
  }
  const total = out.reduce((a, b) => a + Math.max(0, b), 0);
  if (!(total > 0)) return out.map((_, i) => (i === chosenIdx ? 1 : 0));
  return out.map(v => Math.max(0, v) / total);
}

/** Validates and normalizes a loaded replay JSON bundle. */
export function parseReplayBundle(raw: unknown): ReplayBundle {
  if (!raw || typeof raw !== 'object') throw new Error('Replay bundle must be a JSON object');
  const b = raw as Record<string, unknown>;
  if (b.format !== REPLAY_FORMAT) {
    throw new Error(`Unsupported replay format "${String(b.format ?? '')}" (expected ${REPLAY_FORMAT})`);
  }
  const identity = adapterIdentity(b.identity);
  if (!identity) throw new Error('Replay bundle has invalid or missing D1 v11 identity metadata');
  if (typeof b.seed !== 'number' || !Number.isFinite(b.seed)) throw new Error('Replay bundle missing numeric seed');
  if (typeof b.paramsHash !== 'string' || !b.paramsHash) throw new Error('Replay bundle missing paramsHash');
  if (typeof b.endTick !== 'number' || b.endTick < 1) throw new Error('Replay bundle missing valid endTick');
  if (!Array.isArray(b.decisions)) throw new Error('Replay bundle missing decisions array');

  const decisions: ReplayDecisionRecord[] = b.decisions.map((d, i) => {
    if (!d || typeof d !== 'object') throw new Error(`Invalid replay decision entry at index ${i}`);
    const r = d as Record<string, unknown>;
    const stage = r.stage === 'target' || r.stage === 'flat' ? r.stage : 'kind';
    const topProbs: [number, number][] = Array.isArray(r.topProbs)
      ? r.topProbs.filter((pair): pair is [number, number] => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'number' && typeof pair[1] === 'number')
      : [];
    return {
      tick: Number(r.tick),
      chimpId: Number(r.chimpId),
      stage,
      optionIndex: Number(r.optionIndex),
      action: typeof r.action === 'string' ? r.action : '',
      targetName: typeof r.targetName === 'string' ? r.targetName : '',
      memorySummary: typeof r.memorySummary === 'string' ? r.memorySummary : '',
      topProbs,
      ...(typeof r.numOptions === 'number' ? { numOptions: r.numOptions } : {}),
      ...(typeof r.inputTokens === 'number' ? { inputTokens: r.inputTokens } : {}),
    };
  });

  const summary = (b.summary && typeof b.summary === 'object' ? b.summary : {}) as ReplayBundle['summary'];
  return {
    format: REPLAY_FORMAT,
    seed: b.seed,
    profile: b.profile === 'compressed' ? 'compressed' : 'field',
    paramsHash: b.paramsHash,
    horizonDays: typeof b.horizonDays === 'number' ? b.horizonDays : b.endTick / 5760,
    endTick: b.endTick,
    minAge: typeof b.minAge === 'number' ? b.minAge : 0,
    flatMenu: b.flatMenu === true,
    phaseMenu: b.phaseMenu === true,
    temperature: typeof b.temperature === 'number' ? b.temperature : 0.8,
    recordedAt: typeof b.recordedAt === 'string' ? b.recordedAt : undefined,
    identity,
    summary: {
      ...summary,
      decisions: typeof summary.decisions === 'number' ? summary.decisions : decisions.length,
      fallbacks: typeof summary.fallbacks === 'number' ? summary.fallbacks : 0,
    },
    decisions,
  };
}

/**
 * Deterministic recorded-D1 replay provider. Feeds pre-recorded `d1-Omni-2B + LadybugDB v11`
 * decisions tick-for-tick into the pure lockstep loop without requiring a local Python server.
 */
export function replayProvider(bundleUrl: () => string, preloaded?: ReplayBundle): ReplayDecisionProvider {
  let bundle: ReplayBundle | null = preloaded ? parseReplayBundle(preloaded) : null;
  let phase: string = bundle ? 'ready' : 'loading';
  let error = '';
  let loading: Promise<void> | null = null;

  let cursor = 0;
  let consumedCount = 0;
  let consumed = new Uint8Array(0);
  let currentTick = 0;
  let finished = false;
  // Secondary lookup index by (tick, chimpId, stage) queue to stay resilient if UI focus inspects out of order
  let keyQueues = new Map<string, number[]>();

  function buildIndex(b: ReplayBundle) {
    cursor = 0;
    consumedCount = 0;
    consumed = new Uint8Array(b.decisions.length);
    currentTick = 0;
    finished = b.decisions.length === 0;
    keyQueues = new Map();
    for (let i = 0; i < b.decisions.length; i++) {
      const r = b.decisions[i];
      const key = `${r.tick}:${r.chimpId}:${r.stage}`;
      const list = keyQueues.get(key);
      if (list) list.push(i);
      else keyQueues.set(key, [i]);
    }
  }

  if (bundle) buildIndex(bundle);

  async function ensureLoaded(signal?: AbortSignal): Promise<void> {
    if (bundle) return;
    if (!loading) {
      phase = 'loading';
      error = '';
      loading = (async () => {
        try {
          const response = await fetch(bundleUrl(), { cache: 'default', signal: signal ?? AbortSignal.timeout(15000) });
          if (!response.ok) throw new ProviderError(`Replay bundle returned HTTP ${response.status}`, response.status);
          const raw = await response.json();
          bundle = parseReplayBundle(raw);
          buildIndex(bundle);
          phase = 'ready';
          error = '';
        } catch (err) {
          phase = 'failed';
          error = err instanceof Error ? err.message : String(err);
          throw err;
        } finally {
          loading = null;
        }
      })();
    }
    await loading;
  }

  function progress(): ReplayProgressInfo | null {
    if (!bundle) return null;
    return {
      seed: bundle.seed,
      paramsHash: bundle.paramsHash,
      horizonDays: bundle.horizonDays,
      endTick: bundle.endTick,
      totalDecisions: bundle.decisions.length,
      replayedDecisions: consumedCount,
      currentTick,
      finished,
      summary: bundle.summary as Record<string, unknown>,
    };
  }

  function restart() {
    if (bundle) buildIndex(bundle);
  }

  function isFinished(tick?: number): boolean {
    if (!bundle) return false;
    if (tick !== undefined) currentTick = Math.max(currentTick, tick);
    if (finished || currentTick >= bundle.endTick) {
      finished = true;
      return true;
    }
    return false;
  }

  return {
    id: 'replay',
    label: 'Saved D1 Replay (v11-hc3)',
    getBundle: () => bundle,
    getProgress: progress,
    isFinished,
    restart,
    async status(signal?: AbortSignal): Promise<ProviderStatus> {
      if (!bundle && phase !== 'failed') {
        try { await ensureLoaded(signal); } catch { /* captured in phase/error */ }
      }
      const p = progress();
      return {
        ready: bundle !== null && phase === 'ready',
        phase,
        error,
        model: bundle?.identity.model ?? 'LiquidAI/d1-Omni-2B',
        device: 'replay',
        identity: bundle?.identity,
        memory: bundle?.summary.graph,
        ...(p ? { replay: p } : {}),
      };
    },
    async start(): Promise<void> {
      await ensureLoaded();
      restart();
    },
    async reset(): Promise<void> {
      await ensureLoaded();
      restart();
    },
    async decide(context: DecisionContext, _signal: AbortSignal, item?: D1DecisionItem): Promise<ProviderAnswer> {
      if (!bundle) await ensureLoaded();
      if (!bundle) throw new ProviderError('Saved D1 replay bundle is not loaded', 503, 'failed');

      const tick = item ? item.tick : Math.round(context.time * 240);
      const chimpId = item ? item.chimpId : context.chimpId;
      const stage: 'kind' | 'target' | 'flat' = item ? item.stage : (context.resourceChoice ?? 'kind');
      const numOptions = item ? item.numOptions : context.candidates.length;
      currentTick = Math.max(currentTick, tick);

      if (tick >= bundle.endTick) {
        finished = true;
        return { replayFinished: true, identity: bundle.identity, model: bundle.identity.model, device: 'replay' };
      }

      // Fast path: advance cursor past already-consumed entries, then check exact sequential match
      while (cursor < bundle.decisions.length && consumed[cursor] === 1) cursor++;
      let rec: ReplayDecisionRecord | undefined;
      const next = bundle.decisions[cursor];
      if (next && next.tick === tick && next.chimpId === chimpId && next.stage === stage) {
        rec = next;
        consumed[cursor] = 1;
        consumedCount++;
        cursor++;
      } else {
        // Fallback: exact (tick, chimpId, stage) lookup from the bundle index
        const q = keyQueues.get(`${tick}:${chimpId}:${stage}`);
        while (q && q.length > 0) {
          const idx = q.shift()!;
          if (consumed[idx] === 0) {
            rec = bundle.decisions[idx];
            consumed[idx] = 1;
            consumedCount++;
            break;
          }
        }
      }

      if (!rec) {
        if (consumedCount >= bundle.decisions.length || tick >= bundle.endTick) {
          finished = true;
          return { replayFinished: true, identity: bundle.identity, model: bundle.identity.model, device: 'replay' };
        }
        throw new ProviderError(
          `Replay desync at tick ${tick} (chimp #${chimpId}, stage ${stage}); restart replay to restore deterministic playback`,
          409,
          'desync',
        );
      }

      const idx = Math.max(0, Math.min(numOptions - 1, rec.optionIndex));
      const probabilities = reconstructProbabilities(rec.topProbs, numOptions, idx);
      return {
        reqId: item?.reqId,
        chimpId,
        index: idx,
        choice: `c${idx}`,
        probabilities,
        inputTokens: rec.inputTokens ?? 0,
        latencyMs: 0,
        device: 'replay',
        model: bundle.identity.model,
        identity: bundle.identity,
        memorySummary: rec.memorySummary,
      };
    },
  };
}
