import type { DecisionTraceSource, LockstepPassProgress, ResourceCallTrace } from '../decision';
import type { AdapterIdentity, BioTraceReadout, ProviderId } from '../providers/types';
import type { Vec3 } from 'math';
import type { Action, Candidate, Chimp, DecisionContext, InterventionKind, Layer, Quality, Relation, Relationship, SceneAPI, Stimulus, ViewMode, World } from '../types';

// Structural mirrors of the clock and decision-controller contracts.
// UI components depend on these views instead of concrete modules so the UI can
// be previewed with a synthetic world (src/ui/preview.html).

export interface SpeedPresetView { id: string; label: string; ecoSecondsPerSecond: number; }

export interface ClockView {
  playing: boolean; speedId: string; ecoSecondsPerSecond: number;
  ticksPerSecond: number; effectiveRate: number; limited: boolean; blockedByModel: boolean;
  /** Optional: ecological seconds accrued toward the next tick (sub-tick interpolation for the sun/moon glide). */
  accumulator?: number;
}

export interface DecisionTraceView {
  id: string; chimpId: number; chimpName: string; time: number; context: DecisionContext;
  options: Candidate[]; probabilities: number[]; choiceIndex: number; rulesIndex: number;
  applied: boolean; discardedReason: string; latencyMs: number; inputTokens: number; source: DecisionTraceSource;
  /** '' or how an applied answer was applied, e.g. 'applied to newer state (still legal)'. */
  note?: string; provider?: string; model?: string; identity?: AdapterIdentity; resourceCalls?: ResourceCallTrace[];
  bioTrace?: BioTraceReadout;
}

export interface DeciderView {
  enabled: boolean; ready: boolean; busy: boolean; phase: string; status: string; lastError: string;
  /** Non-empty when fail-closed halted (provider not ready, disconnected, errored, or timed out). */
  pausedReason?: string;
  /** Provider selection is host configuration, independent of the saved World. */
  provider?: string; providerLabel?: string; progress?: number | null; identity?: AdapterIdentity;
  /** The provider holds no model (a dry run's fake scorer). */
  dry?: boolean;
  model: string; device: string; latencyMs: number | null; inputTokens: number | null;
  calls: number; applied: number; discarded: number;
  /** All living chimp ids under population-wide model control. */
  focalIds: number[];
  /** Total living population count (N / N controlled). */
  living?: number;
  traces: DecisionTraceView[];
  /** Optional extras from the real controller. */
  revalidated?: number; singleOptions?: number; waiting?: number; inflightChimpId?: number;
  pass?: LockstepPassProgress | null;
}

export interface FootprintView { pts: ArrayLike<number>; fx: number; fz: number; version: number; followId: number; }

export interface PortraitView { request(id: number, canvas: HTMLCanvasElement, refresh?: boolean): boolean }

export interface DrawnActView {
  action: Action; targetId: number; about: boolean;
  way: number;
}

/** Everything the UI needs from the outside world, injected by main.ts (or the preview). */
export interface UiDeps {
  getWorld(): World;
  clock: ClockView;
  speedPresets: SpeedPresetView[];
  decider: DeciderView;
  getScene(): (SceneAPI & { getFootprint?(): FootprintView; followChimp?(id: number): void; portrait?: PortraitView; drawnAct?(id: number, out: DrawnActView): boolean; cineSubject?(): { interactionId: number; chimpId: number } | null }) | null;
  setSpeed(id: string): void;
  lapseRate?(): number;
  /** Optional achieved lockstep rate (simulated s/s over rolling real window, waits included). */
  achievedRate?(): { rate: number | null; seconds: number };
  setPlaying(playing: boolean): void;
  retryModel(): Promise<void>;
  setProvider?(id: ProviderId): void;
  applyIntervention(kind: InterventionKind, options: { troopId?: number; position?: Vec3 }): Stimulus | null;
  relationOf(world: World, a: Chimp, b: Chimp): Relation;
  relationshipOf?(world: World, a: Chimp, b: Chimp): Relationship;
  newWorld(seed: number, name?: string, profile?: 'compressed' | 'field'): void;
  setQuality(quality: Quality): void;
  guideUrl: string;
  getSound?(): SoundControls | null;
  persistence?: PersistenceView;
}

export interface PersistenceStatusView {
  mode: string; message: string;
  simId: string | null; simName: string; scratch: boolean;
  paramsNote?: string;
  autosave: boolean; saving: boolean; lastSavedAt: number | null; lastError: string;
  usage: number | null; quota: number | null; persisted: boolean | null;
}
export interface SimListItemView {
  id: string; name: string; seed: number; updatedAt: number; day: number; hour: number; tick: number; population: number; ageRate: number;
  communities: string;
  snapshots: number; bytes: number; appVersion: string; compatible: boolean; reason: string; current: boolean;
}
export interface OlderParamsView { id: string; name: string; seed: number; saved: string; current: string }
export interface PersistenceView {
  status(): PersistenceStatusView;
  list(): Promise<SimListItemView[]>;
  saveNow(): Promise<boolean>;
  open(id: string, acceptOlderParams?: boolean): Promise<OlderParamsView | void>;
  rename(id: string, name: string): Promise<void>;
  duplicate(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
  exportSimulation(id: string): Promise<{ blob: Blob; filename: string }>;
  exportLibrary(): Promise<{ blob: Blob; filename: string }>;
  importFile(file: File): Promise<string>;
  requestPersist(): Promise<boolean>;
  requestHandoff(): void;
  setAutosave(on: boolean): void;
}

export interface SoundSettingsView { muted: boolean; master: number; ambience: number; animals: number; weather: number; bonobo: boolean; }
export interface SoundControls {
  status(): 'locked' | 'running' | 'suspended' | 'unavailable';
  settings(): SoundSettingsView;
  set(patch: Partial<SoundSettingsView>): void;
  toggleMute(): void;
}

export type InspectorTab = 'overview' | 'log' | 'mind' | 'family' | 'social';
export const INSPECTOR_TABS: readonly InspectorTab[] = ['overview', 'log', 'mind', 'family', 'social'];
export type SocietyView = 'kinship' | 'dominance' | 'alliances' | 'alphas';
export type RightMode = 'communities' | 'society' | 'experiments' | 'model';

export interface ExperimentMark {
  kind: InterventionKind; label: string; time: number; chimpId: number; troopId: number;
  beforeTraceId: string;
}

export interface UiState {
  selectedId: number;
  highlightTroopId: number | null;
  hoverTroopId: number | null;
  tab: InspectorTab;
  view: ViewMode;
  layers: Record<Layer, boolean>;
  quality: Quality;
  society: { open: boolean; troop: number | 'all'; view: SocietyView };
  rightMode: RightMode;
  rightOpen: boolean;
  chimpOpen: boolean;
  feedMuted: Set<string>;
  pinnedTraceId: string | null;
  experiment: ExperimentMark | null;
  sidebarOpen: boolean;
  panelTroopId: number | null;
  picking: boolean;
}
