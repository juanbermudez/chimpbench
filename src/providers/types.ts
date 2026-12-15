import type { DecisionContext } from '../types';
import type { EndorDecisionPacket } from '../kernel/packet-v2';
import type { BioDecisionMeta } from '../rl/bio-meta';

export type ProviderId = 'd1' | 'replay' | 'd1-v12';

export interface AdapterIdentity {
  model: string;
  adapter: string;
  sha256: string;
  packetVersion: 'chimp-v2';
  memoryMode: 'off' | 'context' | 'fusion';
  bioPlasticity: boolean;
  device: string;
}

export interface LadybugMemoryTelemetry {
  mode: string;
  places: number;
  species: number;
  peers: number;
  episodes: number;
  eat_fruit_episodes?: number;
  consolidations: number;
  context_injections: number;
  sme_matches?: number;
  bio_plasticity?: {
    enabled: boolean;
    tracked_chimps?: number;
    mean_allostatic_load?: number;
    mean_pfc_weight?: number;
    mean_g_amyg?: number;
    mean_endocannabinoid_ext?: number;
  };
}

export interface BioStateTelemetry {
  allostaticLoad: number;
  pfcWeight: number;
  amygWeight: number;
  gHipp: number;
  gStr: number;
  gAmyg: number;
  daPhasic: number;
  deltaAversive: number;
  endocannabinoidExt: number;
}

export interface ReplayProgressInfo {
  seed: number;
  paramsHash: string;
  horizonDays: number;
  endTick: number;
  totalDecisions: number;
  replayedDecisions: number;
  currentTick: number;
  finished: boolean;
  summary?: Record<string, unknown>;
}

export interface ProviderStatus {
  ready: boolean;
  phase: string;
  error?: string;
  model?: string;
  device?: string;
  progress?: number;
  identity?: AdapterIdentity;
  memory?: LadybugMemoryTelemetry;
  replay?: ReplayProgressInfo;
  /** A stand-in that holds no model (a dry run's fake scorer); the interface says so on every readout. */
  dry?: boolean;
}

/** Enriched chimp-v2 decision item sent by the lockstep loop to Local D1 or Replay. */
export interface D1DecisionItem {
  reqId?: number;
  chimpId: number;
  tick: number;
  timeH: number;
  stage: 'kind' | 'target' | 'flat';
  numOptions: number;
  packet: EndorDecisionPacket;
  bioMeta?: BioDecisionMeta;
  context: DecisionContext;
}

/** Optional read-only neurosymbolic telemetry returned by d1-v12 for the live Mind inspector card. */
export interface BioTraceReadout {
  regime?: string;
  attentionChannel?: string;
  sBio?: Record<string, number | boolean>;
  allostaticLoad?: number;
  pfcWeight?: number;
  amygWeight?: number;
  daPhasic?: number;
  graphMem?: string;
  optionTags?: Record<string, string>;
  inputTokens?: number;
  memorySurvivedBudget?: boolean;
}
export interface D1V12Reset {
  worldSeed: number;
  generation: number;
  ladybugSessionId?: string;
}

/** Providers choose only; the decision loop owns validation, freshness, fail-closed pausing and application. */
export interface ProviderAnswer {
  reqId?: unknown;
  chimpId?: unknown;
  choice?: unknown;
  index?: unknown;
  probabilities?: unknown;
  inputTokens?: unknown;
  latencyMs?: unknown;
  device?: unknown;
  model?: unknown;
  error?: unknown;
  phase?: unknown;
  identity?: unknown;
  memorySummary?: unknown;
  graphMem?: unknown;
  bioState?: unknown;
  replayFinished?: unknown;
  bioTrace?: BioTraceReadout;
}

export interface BatchProviderAnswer {
  answers: ProviderAnswer[];
  batchSize?: number;
  latencyMs?: number;
  device?: string;
  model?: string;
  identity?: unknown;
  memory?: LadybugMemoryTelemetry;
}

export interface DecisionProvider {
  id: ProviderId;
  label: string;
  status(signal?: AbortSignal): Promise<ProviderStatus>;
  start(): Promise<void>;
  reset?(seed?: number): Promise<void>;
  decide(context: DecisionContext, signal: AbortSignal, item?: D1DecisionItem): Promise<ProviderAnswer>;
  decidePayload?(payload: unknown, signal: AbortSignal): Promise<ProviderAnswer>;
  resetGeneration?(payload: D1V12Reset): Promise<void>;
  decideBatch?(items: D1DecisionItem[], signal: AbortSignal): Promise<BatchProviderAnswer>;
  dispose?(): void;
}

export class ProviderError extends Error {
  constructor(message: string, readonly status = 0, readonly phase?: string) { super(message); }
}

export const PROVIDERS: { id: ProviderId; label: string }[] = [
  { id: 'd1', label: 'Local D1 (d1-Omni-2B + v11)' },
  { id: 'replay', label: 'Saved D1 Replay (v11-hc3)' },
  { id: 'd1-v12', label: 'D1 v12 Neurosymbolic' },
];
