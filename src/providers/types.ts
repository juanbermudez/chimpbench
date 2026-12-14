import type { DecisionContext } from '../types';

export const PROVIDERS = [
  { id: 'browser', label: 'Browser GLiNER' },
  { id: 'server', label: 'Server GLiNER' },
  { id: 'jev', label: 'Jev API' },
  { id: 'r15', label: 'R15 trained resources' },
  { id: 'endor', label: 'Endor' },
  { id: 'd1-v12', label: 'D1 v12 Neurosymbolic' },
] as const;
export type ProviderId = (typeof PROVIDERS)[number]['id'];
export type HttpProviderId = Exclude<ProviderId, 'browser'>;
export interface AdapterIdentity { adapter: string; sha256: string; packetVersion: string }
export interface ProviderStatus {
  ready: boolean; phase: string; error?: string; model?: string; device?: string; progress?: number; identity?: AdapterIdentity;
  /** A stand-in that holds no model (a dry run's fake scorer); the interface says so on every readout. */
  dry?: boolean;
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
/** Providers choose only; the decision loop owns validation, freshness, fail-closed pausing and application. */
export interface ProviderAnswer {
  choice?: unknown; index?: unknown; probabilities?: unknown; inputTokens?: unknown;
  latencyMs?: unknown; device?: unknown; model?: unknown; error?: unknown; phase?: unknown; identity?: unknown;
  bioTrace?: BioTraceReadout;
}
export interface DecisionProvider {
  id: ProviderId; label: string;
  status(): Promise<ProviderStatus>;
  start(): Promise<void>;
  decide(context: DecisionContext, signal: AbortSignal): Promise<ProviderAnswer>;
  decidePayload?(payload: unknown, signal: AbortSignal): Promise<ProviderAnswer>;
  reset?(payload: { worldSeed: number; generation: number; ladybugSessionId?: string }): Promise<void>;
  dispose?(): void;
}
export class ProviderError extends Error {
  constructor(message: string, readonly status = 0, readonly phase?: string) { super(message); }
}
