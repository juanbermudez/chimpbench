import type { LegendItemData } from "@/components/charts/legend";
import type { RadarData, RadarMetric } from "@/components/charts/radar-context";
import type { RingData } from "@/components/charts/ring-context";

export interface HeroStat {
  value: string;
  label: string;
  detail: string;
  accent?: string;
}

export const HERO_STATS: HeroStat[] = [
  {
    value: "150",
    label: "Published field targets",
    detail: "38 fitted · 112 held-out (~19 scorable in 7d runs)",
  },
  {
    value: "-0.1161",
    label: "Best 1d Dev Tier-1",
    detail: "v10-hc1 · d1-Omni-2B + LadybugDB",
    accent: "var(--gold)",
  },
  {
    value: "8P / 11F",
    label: "7-day sealed champion",
    detail: "v92-hc4 · 5P / 6F held-out · 0 deaths",
    accent: "var(--tai)",
  },
  {
    value: "100% / 92%",
    label: "Live threat steering",
    detail: "Small retreat / large confront · 68.4% snake safe",
    accent: "var(--east)",
  },
];

/* Koruza physiological drives for Bklit RingChart + Legend */
export const KORUZA_DRIVES: (RingData & LegendItemData & { note: string })[] = [
  {
    label: "Health",
    value: 96,
    maxValue: 100,
    color: "var(--ink)",
    note: "Uninjured, steady recovery",
  },
  {
    label: "Energy",
    value: 80,
    maxValue: 100,
    color: "var(--tai)",
    note: "Morning fruit reserves",
  },
  {
    label: "Hunger",
    value: 58,
    maxValue: 100,
    color: "var(--gold)",
    note: "Rising toward afternoon feed",
  },
  {
    label: "Thirst",
    value: 30,
    maxValue: 100,
    color: "var(--east)",
    note: "Hydrated from ripe fruit",
  },
  {
    label: "Lonely",
    value: 22,
    maxValue: 100,
    color: "var(--north)",
    note: "Currently grooming Mbelo",
  },
  {
    label: "Stress",
    value: 18,
    maxValue: 100,
    color: "var(--rival)",
    note: "Settled after morning bout",
  },
];

export const KORUZA_PERSONALITY = [
  { label: "Bold", value: 0.8 },
  { label: "Sociable", value: 0.5 },
  { label: "Aggressive", value: 0.64 },
  { label: "Playful", value: 0.3 },
] as const;

export const KORUZA_SKILLS = [
  { label: "Climbing", value: 0.72 },
  { label: "Foraging", value: 0.8 },
  { label: "Hunting", value: 0.4 },
  { label: "Social", value: 0.58 },
] as const;

export const KORUZA_RANK = [
  { rank: 1, name: "Tavuni", note: "alpha", isAlpha: true, isMe: false },
  { rank: 2, name: "Mbelo", note: "", isAlpha: false, isMe: false },
  { rank: 3, name: "Koruza", note: "selected", isAlpha: false, isMe: true },
  { rank: 4, name: "Sanaki", note: "", isAlpha: false, isMe: false },
  { rank: 5, name: "+ 4 more", note: "", isAlpha: false, isMe: false },
] as const;

export const KORUZA_BONDS = [
  { name: "Mbelo", role: "ally", bond: 0.8, tension: 0 },
  { name: "Rukaso", role: "brother", bond: 0.66, tension: 0 },
  { name: "Sanaki", role: "tense, fought yesterday", bond: 0.18, tension: 0.46 },
] as const;

/* Kibale monthly rainfall (mm) for Bklit stacked BarChart (dry vs wet pattern) */
export interface KibaleRainRow extends Record<string, unknown> {
  month: string;
  fullMonth: string;
  mm: number;
  dryMm: number;
  wetMm: number;
  season: "Wet season" | "Drier spell";
  isStart?: boolean;
}

export const KIBALE_RAINFALL: KibaleRainRow[] = [
  { month: "Jan", fullMonth: "January", mm: 62, dryMm: 62, wetMm: 0, season: "Drier spell" },
  { month: "Feb", fullMonth: "February", mm: 78, dryMm: 78, wetMm: 0, season: "Drier spell" },
  { month: "Mar", fullMonth: "March", mm: 150, dryMm: 0, wetMm: 150, season: "Wet season" },
  { month: "Apr", fullMonth: "April", mm: 185, dryMm: 0, wetMm: 185, season: "Wet season" },
  { month: "May", fullMonth: "May", mm: 160, dryMm: 0, wetMm: 160, season: "Wet season" },
  { month: "Jun", fullMonth: "June", mm: 78, dryMm: 78, wetMm: 0, season: "Drier spell" },
  { month: "Jul", fullMonth: "July", mm: 60, dryMm: 60, wetMm: 0, season: "Drier spell" },
  { month: "Aug", fullMonth: "August", mm: 110, dryMm: 110, wetMm: 0, season: "Drier spell" },
  { month: "Sep", fullMonth: "September", mm: 155, dryMm: 0, wetMm: 155, season: "Wet season", isStart: true },
  { month: "Oct", fullMonth: "October", mm: 185, dryMm: 0, wetMm: 185, season: "Wet season" },
  { month: "Nov", fullMonth: "November", mm: 180, dryMm: 0, wetMm: 180, season: "Wet season" },
  { month: "Dec", fullMonth: "December", mm: 95, dryMm: 95, wetMm: 0, season: "Drier spell" },
];

/* Live 15-Minute Threat Ecology (72 closed-loop episodes, 165 subjects) */
export interface ThreatEcologyRow extends Record<string, unknown> {
  label: string;
  fullName: string;
  regime: string;
  snakeSafe: number;
  smallRetreat: number;
  deaths: number;
  deltaSnakeVsV8a: string;
}

export const THREAT_ECOLOGY: ThreatEcologyRow[] = [
  {
    label: "Rules",
    fullName: "M6-W50 Handcrafted Rules",
    regime: "Built-in baseline",
    snakeSafe: 32.9,
    smallRetreat: 98.7,
    deaths: 0,
    deltaSnakeVsV8a: "+11.8 pp",
  },
  {
    label: "600M v8a",
    fullName: "600M v8a (no graph)",
    regime: "600M model, graph off",
    snakeSafe: 14.5,
    smallRetreat: 38.2,
    deaths: 0,
    deltaSnakeVsV8a: "-6.6 pp",
  },
  {
    label: "600M hc4",
    fullName: "600M v8-hc4 (fusion λ=0.55)",
    regime: "600M + hard logit fusion",
    snakeSafe: 48.7,
    smallRetreat: 84.2,
    deaths: 0,
    deltaSnakeVsV8a: "+27.6 pp",
  },
  {
    label: "2B v8a",
    fullName: "d1-Omni-2B v8a (no graph)",
    regime: "2B model, graph off",
    snakeSafe: 21.1,
    smallRetreat: 67.1,
    deaths: 0,
    deltaSnakeVsV8a: "baseline",
  },
  {
    label: "2B v8b",
    fullName: "d1-Omni-2B v8b (Ladybug ctx)",
    regime: "2B + Graph-as-Context",
    snakeSafe: 22.4,
    smallRetreat: 88.2,
    deaths: 0,
    deltaSnakeVsV8a: "+1.3 pp",
  },
  {
    label: "v9 ctx",
    fullName: "v9-w1-lb9-context",
    regime: "v9 graph context",
    snakeSafe: 32.9,
    smallRetreat: 88.2,
    deaths: 0,
    deltaSnakeVsV8a: "+11.8 pp",
  },
  {
    label: "v92-hc4",
    fullName: "v92-hc4 (7d sealed champion, λ=0.95)",
    regime: "v9 Ridge critic + threat steering",
    snakeSafe: 67.1,
    smallRetreat: 100.0,
    deaths: 0,
    deltaSnakeVsV8a: "+46.0 pp",
  },
  {
    label: "v10-hc1",
    fullName: "v10-hc1 (gut-ceiling + threat λ=0.95)",
    regime: "v10 best Dev & 92.3% large confront",
    snakeSafe: 68.4,
    smallRetreat: 100.0,
    deaths: 0,
    deltaSnakeVsV8a: "+47.3 pp",
  },
];

/* ChimpBench v2 -> v9 Dev Tier-1 Trajectory (closer to 0.0 is better) */
export interface Tier1Milestone extends Record<string, unknown> {
  date: Date;
  shortLabel: string;
  model: string;
  tier1: number;
  deaths: number;
  era: string;
  note: string;
}

export function milestoneDate(index: number): Date {
  return new Date(2026, 0, index + 1);
}

export const TIER1_MILESTONES: Tier1Milestone[] = [
  {
    date: milestoneDate(0),
    shortLabel: "2B 0-shot",
    model: "d1-Omni-2B v8a (zero-shot)",
    tier1: -0.7172,
    deaths: 1,
    era: "Untrained",
    note: "Untrained base model; 1 starvation death in dev window",
  },
  {
    date: milestoneDate(1),
    shortLabel: "MLP 60K",
    model: "Micro-MLP (60K params)",
    tier1: -0.6424,
    deaths: 0,
    era: "Compact baseline",
    note: "Small neural policy without language grounding",
  },
  {
    date: milestoneDate(2),
    shortLabel: "v2 Homeo",
    model: "v2 Homeostatic 2B",
    tier1: -0.458,
    deaths: 0,
    era: "v2–v3 Homeostatic RL",
    note: "Switched to internal energy, water, and sleep drive rewards",
  },
  {
    date: milestoneDate(3),
    shortLabel: "v4 Bio 2B",
    model: "v4 Bio-fixed 2B",
    tier1: -0.3652,
    deaths: 0,
    era: "v4–v6 Bio signals",
    note: "Fixed inverted loneliness drive; grooming jumped to 13.2%",
  },
  {
    date: milestoneDate(4),
    shortLabel: "600M v8a",
    model: "600M v8a MPO (no graph)",
    tier1: -0.3249,
    deaths: 0,
    era: "v8 600M",
    note: "600M compact LoRA baseline without graph memory",
  },
  {
    date: milestoneDate(5),
    shortLabel: "2B v8a",
    model: "d1-Omni-2B v8a (no graph)",
    tier1: -0.227,
    deaths: 0,
    era: "v8 2B",
    note: "Soft-Target MPO on d1-Omni-2B with score-blind menus",
  },
  {
    date: milestoneDate(6),
    shortLabel: "v5 Bio 2B",
    model: "cb-v5-bio-2b",
    tier1: -0.225,
    deaths: 0,
    era: "v4–v6 Bio signals",
    note: "Added solitary vigilance, pant-grunt relief, and male arousal",
  },
  {
    date: milestoneDate(7),
    shortLabel: "v3 Flat 4B",
    model: "v3 Flat-menu 4B",
    tier1: -0.2226,
    deaths: 0,
    era: "v2–v3 Homeostatic RL",
    note: "Flat concrete legal menu scaled to 4B parameters",
  },
  {
    date: milestoneDate(8),
    shortLabel: "2B 0-shot LB",
    model: "d1-Omni-2B v8b (0-shot Ladybug)",
    tier1: -0.2049,
    deaths: 0,
    era: "v8–v9 LadybugDB",
    note: "+0.0221 immediate lift from reading LadybugDB graph context",
  },
  {
    date: milestoneDate(9),
    shortLabel: "2B v8b LB",
    model: "d1-Omni-2B v8b (MPO + Ladybug)",
    tier1: -0.191,
    deaths: 0,
    era: "v8–v9 LadybugDB",
    note: "First run to break -0.20; 5P/14F on 7-day sealed seeds",
  },
  {
    date: milestoneDate(10),
    shortLabel: "v9 ctx",
    model: "v9-w1-lb9-context",
    tier1: -0.1853,
    deaths: 0,
    era: "v8–v9 LadybugDB",
    note: "v9 LadybugDB context consolidation pass",
  },
  {
    date: milestoneDate(11),
    shortLabel: "v9 thr65",
    model: "v9-w1-lb9-threat65",
    tier1: -0.1729,
    deaths: 0,
    era: "v8–v9 LadybugDB",
    note: "v9 Wave 1 selective threat logit steering (λ=0.65)",
  },
  {
    date: milestoneDate(12),
    shortLabel: "v9 thr110",
    model: "v9-w1-lb9-threat110",
    tier1: -0.1799,
    deaths: 0,
    era: "v8–v9 LadybugDB",
    note: "Stronger threat logit steering (λ=1.10): 68.4% snake safe, 100% retreat",
  },
  {
    date: milestoneDate(13),
    shortLabel: "v92-hc4",
    model: "v92-hc4 (Ridge critic + Ladybug)",
    tier1: -0.151,
    deaths: 0,
    era: "v9–v10 Critic & Gut",
    note: "8P/11F on 7-day sealed seeds (5P/6F held-out); fixed telescoping-return bias",
  },
  {
    date: milestoneDate(14),
    shortLabel: "v10-hc1",
    model: "v10-hc1 (gut-ceiling + Ladybug)",
    tier1: -0.1161,
    deaths: 0,
    era: "v9–v10 Critic & Gut",
    note: "All-time best 1d Dev (-0.1161) & 2d Dev (-0.1233); 68.4% snake, 100% small retreat, 92.3% large confront",
  },
];

export const M6_RULES_TIER1 = -0.2119;

/* Ecological Footprint 5-axis Radar (100% verified 7-day sealed + threat metrics)
 * Formula per axis (0–100 attainment of published wild target or safe response):
 * - Grooming (wild band 8–18%): min(100, pct / 8 * 100) -> Rules 8.1% (100), v8a 11.1% (100), v92-hc4 10.8% (100)
 * - Fruit diet (wild band 60–78%): min(100, pct / 60 * 100) -> Rules 62.0% (100), v8a 30.1% (50), v92-hc4 28.2% (47)
 * - Daytime travel (wild band 12–25%): min(100, pct / 12 * 100) -> Rules 9.3% (78), v8a 4.4% (37), v92-hc4 6.2% (52)
 * - Snake safe (live 15-min): raw % -> Rules 32.9, v8a 21.1, v92-hc4 67.1
 * - Stranger retreat (live 15-min): raw % -> Rules 98.7, v8a 67.1, v92-hc4 100.0
 */
export const RADAR_METRICS: RadarMetric[] = [
  { key: "groom", label: "Wild Grooming" },
  { key: "fruit", label: "Fruit Diet" },
  { key: "travel", label: "Daytime Travel" },
  { key: "snake", label: "Snake Safety" },
  { key: "retreat", label: "Small Retreat" },
];

export const RADAR_SERIES: RadarData[] = [
  {
    label: "d1-Omni-2B v92-hc4 (Ladybug)",
    color: "var(--gold)",
    values: { groom: 100, fruit: 47, travel: 52, snake: 67.1, retreat: 100 },
  },
  {
    label: "d1-Omni-2B v8a (no graph)",
    color: "var(--east)",
    values: { groom: 100, fruit: 50, travel: 37, snake: 21.1, retreat: 67.1 },
  },
  {
    label: "M6-W50 Handcrafted Rules",
    color: "var(--west)",
    values: { groom: 100, fruit: 100, travel: 78, snake: 32.9, retreat: 98.7 },
  },
];

export const RADAR_RAW_ROWS = [
  {
    axis: "Grooming share (wild 8–18%)",
    rules: "8.1% (100)",
    v8a: "11.1% (100)",
    v9: "10.8% (100)",
  },
  {
    axis: "Fruit share of diet (wild 60–78%)",
    rules: "62.0% (100)",
    v8a: "30.1% (50)",
    v9: "28.2% (47; v10: 28.5%)",
  },
  {
    axis: "Daytime travel share (wild 12–25%)",
    rules: "9.3% (78)",
    v8a: "4.4% (37)",
    v9: "6.2% (52; v10: 7.3%)",
  },
  {
    axis: "Live snake safety (15-min)",
    rules: "32.9%",
    v8a: "21.1%",
    v9: "67.1% (v10: 68.4%)",
  },
  {
    axis: "Small-party stranger retreat (15-min)",
    rules: "98.7%",
    v8a: "67.1%",
    v9: "100.0% (v10: 100.0%)",
  },
] as const;

export const RESEARCH_WAVES = [
  {
    wave: "v2–v3",
    title: "Train directly from internal needs",
    body: "Imitation training stalled in closed loop (0.04 km/day). Training from scratch on internal energy, water, and sleep needs let chimps forage and survive on their own, reaching 6P / 13F on 7-day sealed runs.",
  },
  {
    wave: "v4–v6",
    title: "Fix one flipped loneliness signal",
    body: "Early models barely groomed until we caught a sign bug in loneliness (social vs 1 − social). Fixing it—and adding vigilance, pant-grunt relief, and male tension—lifted grooming to 13.2% (PASS) with 0 deaths.",
  },
  {
    wave: "v8",
    title: "Give every chimp its own memory graph",
    body: "Without memory, chimps kept walking back to stripped trees. Adding a per-chimp LadybugDB graph and delayed fruit-trip credit pushed Dev error past -0.20 (-0.1910) with 0 deaths.",
  },
  {
    wave: "v9–v10",
    title: "Fix critic bias + gate threat steering",
    body: "Fixing a reward-telescoping bug with a Ridge critic, adding a gut-ceiling reserve target, and turning on threat logit nudges only for vipers or strangers (λ = 0.95) lifted v92-hc4 to 8P / 11F sealed and v10-hc1 to -0.1161 Dev, 68.4% snake safety, 100% small retreat, and 92.3% large-party confront.",
  },
] as const;

export const LADYBUG_SEALED_METRICS = [
  { label: "Places tracked", value: "1,567" },
  { label: "Peers modeled", value: "824" },
  { label: "Episodes logged", value: "17,815" },
  { label: "PolicyRules learned", value: "6,000" },
  { label: "Cypher consolidations", value: "1,064" },
] as const;

export const REMAINING_GAPS = [
  {
    title: "Daytime travel is still too low (6.2%–7.3% vs 12%–25% wild)",
    body: "Travel rose +66% from v8a (4.4%) to v10-hc1 (7.3%), but walking 800 m to a distant fruit tree still loses too often to quick nearby choices.",
  },
  {
    title: "Too many ground leaves (28.2%–28.5% fruit vs 60%–78% wild)",
    body: "Even with gut-bloat penalties and delayed fruit credit, d1-Omni-2B still settles for easy nearby leaves instead of chaining long fruit trips.",
  },
  {
    title: "Longer timelines & v11 bio-signaling (up next)",
    body: "1–7 day runs test daily life well, but seasonal ranging and group splits unfold over months. Next, we will test wiring our standalone v11 biological-signaling graph into training to see if richer internal dynamics close those gaps.",
  },
] as const;
