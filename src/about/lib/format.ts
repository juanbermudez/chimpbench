export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export const DOMAIN_ORDER = [
  "Activity",
  "Parties",
  "Ranging",
  "Food",
  "Hunting",
  "Patrols",
  "Encounters",
  "Killings",
  "Fission",
  "Social life",
  "Life and death",
  "Communication",
] as const;

export const VLABEL: Record<string, string> = {
  pass: "Pass",
  fail: "Fail",
  inconclusive: "Too close to call",
  insufficient: "Not enough data yet",
  scale: "Not scored at this scale",
  "n/a": "Mechanism not built yet",
  structural: "Checked by a unit test",
  unscored: "Not scored in this run",
  unscorable: "Not scorable",
};

export const WEAK: Record<string, string> = {
  encoded:
    "encoded: the mechanism was designed from this pattern, so a match is weak evidence",
  tuned:
    "tuned: parameters were adjusted until it passed, so the pass does not count",
  compromised:
    "compromised: the protocol changed after the simulated value was seen",
};

const nf = new Intl.NumberFormat("en-US");

export function fin(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function formatInt(v: unknown): string {
  return fin(v) ? nf.format(Math.round(v)) : "—";
}

export function pct(v: unknown, digits = 0): string {
  return fin(v) ? `${(v * 100).toFixed(digits)}%` : "—";
}

export function num(v: unknown, digits = 2): string {
  if (!fin(v)) return "—";
  if (Math.abs(v) >= 100) return nf.format(Math.round(v));
  if (Math.abs(v) >= 10) return v.toFixed(Math.min(digits, 1));
  return v.toFixed(digits);
}

export function cellVariant(
  verdict: string
): "pass" | "fail" | "inconclusive" | "nodata" | "notbuilt" | "unscored" {
  if (verdict === "pass" || verdict === "fail" || verdict === "inconclusive") {
    return verdict;
  }
  if (verdict === "insufficient" || verdict === "scale") return "nodata";
  if (verdict === "n/a") return "notbuilt";
  return "unscored";
}

export function quantiles(values: number[], k: number): number[] {
  const sorted = values.filter(fin).sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  return Array.from({ length: k - 1 }, (_, i) => {
    const idx = Math.floor(((i + 1) / k) * (sorted.length - 1));
    return sorted[idx] ?? 0;
  });
}

export function fruitColorToken(
  v: number | null | undefined,
  thresholds: number[]
): string {
  if (!fin(v)) return "url(#about-fruit-hatch)";
  if (v <= 0) return "var(--f0)";
  let k = 1;
  while (k < 7 && v > (thresholds[k - 1] ?? Number.POSITIVE_INFINITY)) {
    k += 1;
  }
  return `var(--f${k})`;
}
