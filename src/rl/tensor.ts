import type { Candidate, DecisionContext } from '../types';
import { KIND_ORDER } from '../sim/legal';
import { optionKind } from '../sim/menu';

// Fixed-size numeric observation and per-option tensor encoder for ChimpBench v2.
// Used by the local laptop Micro-MLP baseline (training/v2/train_mlp.py).
// Strictly score-blind: never reads Candidate.score or Candidate.reason.

export const OBS_FEATURES = [
  'sex_male', 'age_norm', 'rank_share', 'is_alpha', 'lactating', 'has_infant', 'carrying_meat', 'injury', 'swelling',
  'hunger', 'thirst', 'energy', 'social', 'stress', 'reserves', 'deficit', 'gut_fill', 'hind_fill',
  'sleep_pressure', 'sleepiness', 'clock', 'clock_rising', 'water_deficit_norm', 'heat', 'arousal', 'affiliation', 'acute',
  'light_level', 'light_trend', 'phase_dawn', 'phase_day', 'phase_dusk', 'phase_night',
  'rain', 'temp_norm', 'fruit_nearby_norm', 'party_size_norm', 'party_males_norm', 'near_edge',
  'strangers_seen', 'strangers_heard', 'has_stimulus', 'has_snake', 'has_playback', 'is_stage2',
] as const;

export const OPT_CONTINUOUS_FEATURES = [
  'is_current_act', 'dist_prox', 'crop_kcal_norm', 'seen_freshness', 'chance', 'feeders_norm',
  'odds', 'target_is_chimp', 'target_bond', 'target_tension', 'target_dominates',
] as const;

export const OBS_DIM = OBS_FEATURES.length; // 45
export const OPT_DIM = KIND_ORDER.length + OPT_CONTINUOUS_FEATURES.length; // 23 + 11 = 34

const KIND_INDEX = new Map(KIND_ORDER.map((k, i) => [k, i]));

const clamp = (v: number, lo: number, hi: number): number => {
  if (!Number.isFinite(v)) return 0;
  return v < lo ? lo : v > hi ? hi : v;
};

export interface TensorObservation {
  obs: number[];
  options: number[][];
}

/** Encode a DecisionContext into a normalized fixed-length obs vector (OBS_DIM) and [numOptions, OPT_DIM] matrix. */
export function observeTensor(ctx: DecisionContext): TensorObservation {
  const f = ctx.focal, e = ctx.environment, b = ctx.body;
  const stimuliText = ctx.stimuli.join(' ').toLowerCase();
  const hasSnake = stimuliText.includes('snake') || stimuliText.includes('viper') ? 1 : 0;
  const hasPlayback = stimuliText.includes('playback') || stimuliText.includes('stranger') ? 1 : 0;

  const obs: number[] = [
    f.sex === 'male' ? 1 : 0,
    clamp(f.ageYears / 50, 0, 1),
    clamp(f.rankOf > 1 ? 1 - (f.rankOrder - 1) / (f.rankOf - 1) : 1, 0, 1),
    f.isAlpha ? 1 : 0,
    f.lactating ? 1 : 0,
    f.hasDependentInfant ? 1 : 0,
    clamp(f.carryingMeat, 0, 1),
    clamp(f.injury, 0, 1),
    clamp(f.swelling, 0, 1),

    clamp(f.hunger, 0, 1),
    clamp(f.thirst, 0, 1),
    clamp(f.energy, 0, 1),
    clamp(f.social, 0, 1),
    clamp(b?.stress ?? f.stress, 0, 1),
    clamp(b?.reserves ?? 0, -1, 1),
    clamp(b?.deficit ?? f.hunger, 0, 1),
    clamp(b?.gutFill ?? (1 - f.hunger), 0, 1),
    clamp(b?.hindFill ?? 0, 0, 1),

    clamp(b?.sleepPressure ?? (1 - f.energy), 0, 1),
    clamp(b?.sleepiness ?? (1 - f.energy), 0, 1),
    clamp(b?.clock ?? 0.5, 0, 1),
    b?.clockRising ? 1 : 0,
    clamp((b?.waterDeficitPct ?? f.thirst * 3) / 5, 0, 1),
    clamp(b?.heat ?? 0, -1, 1),
    clamp(b?.arousal ?? 0, 0, 1),
    clamp(b?.affiliation ?? 0, 0, 1),
    clamp(b?.acute ?? 0, 0, 1),

    clamp(ctx.light?.level ?? (e.phase === 'day' ? 1 : e.phase === 'night' ? 0 : 0.4), 0, 1),
    clamp(ctx.light?.trend ?? 0, -1, 1),
    e.phase === 'dawn' ? 1 : 0,
    e.phase === 'day' ? 1 : 0,
    e.phase === 'dusk' ? 1 : 0,
    e.phase === 'night' ? 1 : 0,

    clamp(e.rain, 0, 1),
    clamp((e.temperature - 10) / 25, 0, 1),
    clamp(e.fruitNearby > 1 ? e.fruitNearby / 5 : e.fruitNearby, 0, 1),
    clamp(e.partySize / 20, 0, 1),
    clamp(e.partyAdultMales / 10, 0, 1),
    e.nearTerritoryEdge ? 1 : 0,

    e.strangersSeen > 0 ? 1 : 0,
    e.strangersHeard > 0 ? 1 : 0,
    ctx.stimuli.length > 0 ? 1 : 0,
    hasSnake,
    hasPlayback,
    ctx.resourceChoice === 'target' ? 1 : 0,
  ];

  const peerById = new Map(ctx.social.map(p => [p.id, p]));
  const kinds = ctx.resourceKinds;

  const options: number[][] = ctx.candidates.map((c: Candidate, i: number) => {
    const vec = new Array<number>(OPT_DIM).fill(0);
    const kind = kinds?.[i] ?? optionKind(c);
    const kIdx = KIND_INDEX.get(kind) ?? (KIND_ORDER.length - 1);
    vec[kIdx] = 1;

    const base = KIND_ORDER.length;
    const dist = c.about?.distM ?? c.value?.distM ?? 0;
    const peer = peerById.get(c.targetId);

    vec[base + 0] = c.action === f.currentAction ? 1 : 0;
    vec[base + 1] = clamp(Math.exp(-Math.max(0, dist) / 200), 0, 1);
    vec[base + 2] = clamp((c.value?.cropKcal ?? 0) / 1500, 0, 1);
    vec[base + 3] = c.value?.seenH !== undefined ? clamp(Math.exp(-Math.max(0, c.value.seenH) / 24), 0, 1) : 0;
    vec[base + 4] = clamp(c.value?.chance ?? 0, 0, 1);
    vec[base + 5] = clamp((c.value?.feeders ?? 0) / 6, 0, 1);
    vec[base + 6] = clamp(c.value?.odds ?? 0.5, 0, 1);
    vec[base + 7] = peer ? 1 : 0;
    vec[base + 8] = peer ? clamp(peer.bond, -1, 1) : 0;
    vec[base + 9] = peer ? clamp(peer.tension ?? 0, 0, 1) : 0;
    vec[base + 10] = peer && peer.rankOrder > 0 && f.rankOrder > 0 ? (peer.rankOrder < f.rankOrder ? 1 : 0) : 0;
    return vec;
  });

  return { obs, options };
}
