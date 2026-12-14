import { useEffect, useState } from "react";

export interface GuideDataset {
  id: string;
  name: string;
  site: string;
  years: [number, number];
  size: string;
  use: string;
  licence: string;
  cite: string;
  url: string;
}

export interface GuideSource {
  short: string;
  url?: string;
}

export interface GuideTargetFieldEntry {
  population: string;
  years?: string;
  value: string;
}

export interface GuideTarget {
  id: string;
  domain: string;
  metric: string;
  role: "fitted" | "held-out";
  encoded: boolean;
  evidence: string;
  units: string;
  basis?: string;
  field?: GuideTargetFieldEntry[];
  sources?: string[];
  verdict: string;
  key: string;
  flags?: string[];
  band?: string;
  range: { lo: number; hi: number } | null;
  note?: string;
  mean: number | null;
  perSeed?: (number | null)[];
  parts?: { male?: number; female?: number };
  fresh?: {
    verdict: string;
    key: string;
    mean: number | null;
  } | null;
}

export interface GuideRunInfo {
  file: string;
  date: string;
  days: number;
  seeds: number[];
  burnInDays: number;
  protocolHash: string;
  frozenAt: string;
  phenology: string;
}

export interface GuideValidationData {
  title: string;
  runs: {
    standard: GuideRunInfo;
    fresh?: GuideRunInfo;
  };
  counts: {
    targets: number;
    fitted: number;
    heldOut: number;
    encoded: number;
    sources: number;
  };
  summary: {
    standard: Record<string, Record<string, number>>;
    fresh?: Record<string, Record<string, number>>;
  };
  registry: {
    params: number;
    evidence: Record<string, number>;
    note: string;
  };
  datasets: GuideDataset[];
  sources: Record<string, GuideSource>;
  targets: GuideTarget[];
}

export interface GuideFruitSpecies {
  name: string;
  fig: boolean;
  months: (number | null)[][];
  monthly: number[];
}

export interface GuideFruitData {
  title: string;
  attribution: string;
  site: {
    years: [number, number];
    first: string;
    last: string;
    rfs: (number | null)[][];
    share: (number | null)[][];
    rain: (number | null)[][];
    annualRain: (number | null)[];
    monthlyRfs: number[];
    monthlyRain: number[];
    note: string;
  };
  species: {
    years: [number, number];
    unit: string;
    list: GuideFruitSpecies[];
    unmatched: string[];
    note: string;
  };
}

export interface GuideDataState {
  validation: GuideValidationData | null;
  fruit: GuideFruitData | null;
  loading: boolean;
  error: string | null;
}

function resolveGuideUrl(name: "validation" | "fruit", fallback: string): string {
  if (typeof document !== "undefined") {
    const link = document.querySelector<HTMLLinkElement>(
      `link[data-guide="${name}"]`
    );
    if (link?.href) return link.href;
  }
  return fallback;
}

export function useGuideData(): GuideDataState {
  const [state, setState] = useState<GuideDataState>({
    validation: null,
    fruit: null,
    loading: true,
    error: null,
  });

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.protocol === "file:") {
      setState({
        validation: null,
        fruit: null,
        loading: false,
        error:
          "Live field data loads when the page is served over HTTP (pnpm dev or production build); browsers block JSON fetches on file:// URLs.",
      });
      return;
    }

    let cancelled = false;
    const valUrl = resolveGuideUrl(
      "validation",
      "/docs/data/guide-validation.json"
    );
    const fruitUrl = resolveGuideUrl("fruit", "/docs/data/guide-fruit.json");

    Promise.all([
      fetch(valUrl, { cache: "no-cache" }).then((r) =>
        r.ok ? (r.json() as Promise<GuideValidationData>) : null
      ),
      fetch(fruitUrl, { cache: "no-cache" }).then((r) =>
        r.ok ? (r.json() as Promise<GuideFruitData>) : null
      ),
    ])
      .then(([validation, fruit]) => {
        if (cancelled) return;
        setState({
          validation,
          fruit,
          loading: false,
          error:
            !validation && !fruit
              ? "Field validation and Ngogo phenology JSON files could not be loaded."
              : null,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setState({
          validation: null,
          fruit: null,
          loading: false,
          error:
            "Field validation and Ngogo phenology JSON files could not be loaded.",
        });
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
