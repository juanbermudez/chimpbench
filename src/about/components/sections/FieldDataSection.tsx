import { ExternalLink } from "lucide-react";
import { useMemo, useState } from "react";
import { Area } from "@/components/charts/area";
import { AreaChart } from "@/components/charts/area-chart";
import { Bar } from "@/components/charts/bar";
import { BarChart } from "@/components/charts/bar-chart";
import { BarXAxis } from "@/components/charts/bar-x-axis";
import { BarYAxis } from "@/components/charts/bar-y-axis";
import { ChartCrosshair } from "@/components/charts/chart-crosshair";
import { Grid } from "@/components/charts/grid";
import { PatternPreset } from "@/components/charts/pattern-preset";
import { ReferenceArea } from "@/components/charts/reference-area";
import { ChartTooltip } from "@/components/charts/tooltip/chart-tooltip";
import { XAxis } from "@/components/charts/x-axis";
import { YAxis } from "@/components/charts/y-axis";
import { DataTableDisclosure } from "@/components/ui/DataTableDisclosure";
import { SectionHeader } from "@/components/ui/SectionHeader";
import type {
  GuideDataState,
  GuideDataset,
  GuideTarget,
} from "@/data/use-guide-data";
import {
  cellVariant,
  DOMAIN_ORDER,
  fin,
  formatInt,
  fruitColorToken,
  MONTHS,
  num,
  pct,
  quantiles,
  VLABEL,
  WEAK,
} from "@/lib/format";
import { MOTION_TOKENS } from "@/lib/motion-tokens";

interface FieldDataSectionProps {
  guideData: GuideDataState;
}

const SITE_COLORS: Record<string, string> = {
  Ngogo: "var(--ngogo)",
  Gombe: "var(--gombe)",
  "Taï": "var(--tai)",
};

const DATASET_SHORT_LABEL: Record<string, string> = {
  "gombe-patrols": "Gombe ptrls",
  "ngogo-patrols": "Ngogo ptrls",
  "tai-territory": "Taï range",
  "ngogo-phenology": "Ngogo fruit",
  "gombe-paths": "Gombe path",
  "ngogo-gps": "Ngogo GPS",
  "tai-movement": "Taï move",
  "ngogo-fission": "Ngogo split",
};

interface DatasetBarRow extends Record<string, unknown> {
  shortName: string;
  fullName: string;
  site: string;
  startYear: number;
  endYear: number;
  startOffset: number;
  endOffset: number;
  color: string;
  size: string;
  licence: string;
  cite: string;
  use: string;
  url: string;
}

export function FieldDataSection({ guideData }: FieldDataSectionProps) {
  const { validation, fruit, loading, error } = guideData;
  const [seedMode, setSeedMode] = useState<"standard" | "fresh">("standard");
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [hoveredTargetId, setHoveredTargetId] = useState<string | null>(null);
  const [hoveredHeatCell, setHoveredHeatCell] = useState<{
    year: number;
    monthIdx: number;
    rfs: number | null;
    share: number | null;
    rain: number | null;
  } | null>(null);

  const datasetRows = useMemo<DatasetBarRow[]>(() => {
    if (!validation) return [];
    return [...validation.datasets]
      .sort((a, b) => a.years[0] - b.years[0])
      .map((d: GuideDataset) => ({
        shortName: DATASET_SHORT_LABEL[d.id] ?? d.id,
        fullName: d.name,
        site: d.site,
        startYear: d.years[0],
        endYear: d.years[1],
        startOffset: d.years[0] - 1975,
        endOffset: d.years[1] + 1 - 1975,
        color: SITE_COLORS[d.site] ?? "var(--ink-2)",
        size: d.size,
        licence: d.use === "build" ? "builds the forest" : d.licence,
        cite: d.cite,
        use: d.use,
        url: d.url,
      }));
  }, [validation]);

  const ngogoMonthly = useMemo(() => {
    if (!fruit) return [];
    return MONTHS.map((m, idx) => ({
      date: new Date(2017, idx, 1),
      month: m,
      rfs: Math.round(fruit.site.monthlyRfs[idx] ?? 0),
      rain: Number((fruit.site.monthlyRain[idx] ?? 0).toFixed(1)),
    }));
  }, [fruit]);

  const fruitThresholds = useMemo(() => {
    if (!fruit) return [];
    const positives = fruit.site.rfs
      .flat()
      .filter((v): v is number => fin(v) && v > 0)
      .map((v) => Math.log(v));
    return quantiles(positives, 7).map(Math.exp);
  }, [fruit]);

  const maxAnnualRain = useMemo(() => {
    if (!fruit) return 1;
    const vals = fruit.site.annualRain.filter(fin);
    return vals.length ? Math.max(...vals) : 1;
  }, [fruit]);

  const defaultTargetId = useMemo(() => {
    if (!validation) return null;
    const firstFail = validation.targets.find(
      (t) => t.role === "held-out" && t.verdict === "fail" && t.range
    );
    return firstFail?.id ?? validation.targets[0]?.id ?? null;
  }, [validation]);

  const activeTargetId = hoveredTargetId ?? selectedTargetId ?? defaultTargetId;
  const activeTarget: GuideTarget | null = useMemo(() => {
    if (!validation || !activeTargetId) return null;
    return validation.targets.find((t) => t.id === activeTargetId) ?? null;
  }, [validation, activeTargetId]);

  const verdictOf = (t: GuideTarget) =>
    seedMode === "fresh" && t.fresh ? t.fresh.verdict : t.verdict;
  const keyOf = (t: GuideTarget) =>
    seedMode === "fresh" && t.fresh ? t.fresh.key : t.key;
  const meanOf = (t: GuideTarget) =>
    seedMode === "fresh" && t.fresh ? t.fresh.mean : t.mean;

  const summaryTiles = useMemo(() => {
    if (!validation) return [];
    const sumRoot =
      (seedMode === "fresh" && validation.summary.fresh) ||
      validation.summary.standard;
    const h = sumRoot["held-out"] ?? {};
    const a = sumRoot.all ?? {};
    const cant = [
      "insufficient",
      "n/a",
      "scale",
      "structural",
      "unscored",
      "unscorable",
    ].reduce((s, k) => s + (a[k] ?? 0), 0);
    const weak = (a.encoded ?? 0) + (a.tuned ?? 0) + (a.compromised ?? 0);
    return [
      { value: h.pass ?? 0, label: "held-out passes", tone: "var(--v-pass)" },
      { value: h.fail ?? 0, label: "held-out fails", tone: "var(--warn)" },
      {
        value: h.inconclusive ?? 0,
        label: "too close to call",
        tone: "var(--ink-2)",
      },
      {
        value: weak,
        label: "weak evidence",
        tone: "var(--ink-3)",
      },
      {
        value: cant,
        label: "can't be scored yet",
        tone: "var(--ink-3)",
      },
    ];
  }, [validation, seedMode]);

  const targetChartData = useMemo(() => {
    if (!activeTarget || !activeTarget.range) return null;
    const r = activeTarget.range;
    const m = meanOf(activeTarget);
    const rows: {
      name: string;
      value: number;
      color: string;
      inBand: boolean;
    }[] = [];

    if (
      seedMode === "standard" &&
      activeTarget.parts &&
      fin(activeTarget.parts.male) &&
      fin(activeTarget.parts.female)
    ) {
      const mv = activeTarget.parts.male;
      const fv = activeTarget.parts.female;
      rows.push({
        name: "Males",
        value: mv,
        inBand: mv >= r.lo && mv <= r.hi,
        color: mv >= r.lo && mv <= r.hi ? "var(--tai)" : "var(--warn)",
      });
      rows.push({
        name: "Females",
        value: fv,
        inBand: fv >= r.lo && fv <= r.hi,
        color: fv >= r.lo && fv <= r.hi ? "var(--tai)" : "var(--warn)",
      });
    } else if (
      seedMode === "standard" &&
      activeTarget.perSeed &&
      activeTarget.perSeed.some(fin)
    ) {
      activeTarget.perSeed.forEach((v, idx) => {
        if (!fin(v)) return;
        const ok = v >= r.lo && v <= r.hi;
        rows.push({
          name: `S${idx + 1}`,
          value: v,
          inBand: ok,
          color: ok ? "var(--tai)" : "var(--warn)",
        });
      });
      if (fin(m)) {
        const ok = m >= r.lo && m <= r.hi;
        rows.push({
          name: "Mean",
          value: m,
          inBand: ok,
          color: ok ? "var(--gold)" : "var(--rival)",
        });
      }
    } else if (fin(m)) {
      const ok = m >= r.lo && m <= r.hi;
      rows.push({
        name: seedMode === "fresh" ? "Fresh mean" : "Mean",
        value: m,
        inBand: ok,
        color: ok ? "var(--gold)" : "var(--warn)",
      });
    }

    if (rows.length === 0) return null;
    return { rows, lo: r.lo, hi: r.hi };
  }, [activeTarget, seedMode]);

  const ngogoSummaryText = useMemo(() => {
    if (!fruit) return "";
    const top2 = (arr: number[]) =>
      arr
        .map((v, i) => [v, i] as const)
        .filter(([v]) => fin(v))
        .sort((a, b) => b[0] - a[0])
        .slice(0, 2)
        .map(([, i]) => MONTHS[i])
        .sort((a, b) => MONTHS.indexOf(a) - MONTHS.indexOf(b))
        .join(" and ");
    const lowMonth = () => {
      const finite = fruit.site.monthlyRfs.filter(fin);
      const min = Math.min(...finite);
      return MONTHS[fruit.site.monthlyRfs.indexOf(min)] ?? "";
    };
    const annual = fruit.site.annualRain.filter(fin);
    return `Median fruit peaks in ${top2(fruit.site.monthlyRfs)} and bottoms out in ${lowMonth()}; rain peaks in ${top2(fruit.site.monthlyRain)}. Whole-year rainfall ranged from ${formatInt(Math.min(...annual))} to ${formatInt(Math.max(...annual))} mm.`;
  }, [fruit]);

  return (
    <section
      id="field-data"
      aria-labelledby="h-field-data"
      className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
    >
      <SectionHeader
        id="h-field-data"
        eyebrow="The yardstick · Ngogo, Gombe & Taï"
        title="Field data"
        lead="We grade every run against real wild studies from Ngogo, Kanyawara, Gombe, and Taï. Ngogo's 20-year fruit log drives the default forest calendar, while 150 published targets (112 strictly held out) score each model."
      />

      {error ? (
        <div
          role="status"
          className="about-panel border-[var(--warn)]/40 p-5 text-[14px] text-[var(--ink-2)]"
        >
          {error}
        </div>
      ) : null}

      {/* Panel 1: Recipe 6 — Open Field Datasets Horizontal BarChart */}
      <figure className="about-panel p-5 sm:p-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <figcaption className="text-[17px] font-medium text-[var(--ink)]">
            Open field datasets (1978–2024)
          </figcaption>
          <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-[var(--ink-2)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--ngogo)]" />
              Ngogo
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--gombe)]" />
              Gombe
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--tai)]" />
              Taï
            </span>
          </div>
        </div>
        <p className="mb-4 max-w-[65ch] text-[14px] text-[var(--ink-2)]">
          Each floating bar spans the field years covered by an open dataset.
          Raw GPS positions are never redistributed—only site-level summaries
          and validation metrics appear here.
        </p>

        {loading ? (
          <div className="about-well flex min-h-[300px] items-center justify-center text-[14px] text-[var(--ink-3)]">
            Loading field datasets…
          </div>
        ) : validation ? (
          <>
            <div className="about-well min-h-[300px] p-3">
              <BarChart
                data={datasetRows}
                xDataKey="shortName"
                orientation="horizontal"
                aspectRatio="16 / 9"
                barGap={0.28}
                margin={{ top: 14, right: 24, bottom: 34, left: 82 }}
                animationDuration={MOTION_TOKENS.durations.chartQuickMs}
              >
                <Grid horizontal={false} vertical numTicksColumns={5} />
                <Bar
                  dataKey="endOffset"
                  baseKey="startOffset"
                  colorKey="color"
                  lineCap="round"
                />
                <BarXAxis
                  numTicks={5}
                  formatValue={(v) => String(Math.round(1975 + v))}
                />
                <BarYAxis showAllLabels />
                <ChartTooltip
                  showCrosshair={false}
                  rows={(point) => {
                    const row = point as unknown as DatasetBarRow;
                    return [
                      {
                        color: row.color,
                        label: `${row.fullName} (${row.site})`,
                        value: `${row.startYear}–${row.endYear}`,
                      },
                      {
                        color: "var(--ink-3)",
                        label: `${row.cite} · ${row.licence}`,
                        value: row.size,
                      },
                    ];
                  }}
                />
              </BarChart>
            </div>

            {/* Direct clickable source cards */}
            <ul className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {datasetRows.map((d) => (
                <li
                  key={d.shortName}
                  className="about-well flex items-start justify-between gap-3 px-3.5 py-2.5 text-[13px]"
                >
                  <div className="min-w-0">
                    <a
                      href={d.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="about-link inline-flex items-center gap-1 font-medium text-[var(--ink)] underline decoration-[var(--line-3)] underline-offset-[3px]"
                    >
                      <span className="truncate">{d.fullName}</span>
                      <ExternalLink
                        className="h-3 w-3 shrink-0 text-[var(--ink-3)]"
                        aria-hidden="true"
                      />
                    </a>
                    <p className="mt-0.5 text-[12px] text-[var(--ink-3)]">
                      <span style={{ color: d.color }}>{d.site}</span> ·{" "}
                      {d.cite} · {d.size}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-[5px] border px-1.5 py-0.5 font-mono text-[11px] ${
                      d.use === "build"
                        ? "border-[var(--gold-3)]/50 bg-[var(--gold)]/10 text-[var(--gold-2)]"
                        : "border-[var(--line-2)] text-[var(--ink-3)]"
                    }`}
                  >
                    {d.licence}
                  </span>
                </li>
              ))}
            </ul>

            <DataTableDisclosure
              label="Show open datasets table"
              headers={["Dataset", "Site", "Years", "Size", "Role / Licence", "Citation"]}
              rows={datasetRows.map((d) => [
                d.fullName,
                d.site,
                `${d.startYear}–${d.endYear}`,
                d.size,
                d.licence,
                d.cite,
              ])}
            />
          </>
        ) : null}
      </figure>

      {/* Panel 2: Recipe 7 — Ngogo 20-Year Fruit Heatmap + AreaChart + Rain BarChart + Species */}
      <figure className="about-panel mt-8 min-w-0 p-5 sm:p-6">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <figcaption className="text-[17px] font-medium text-[var(--ink)]">
            Twenty years of ripe fruit at Ngogo (1998–2017)
          </figcaption>
          <span className="font-mono text-[12px] text-[var(--ink-3)]">
            Potts et al. 2020 · CC0
          </span>
        </div>
        <p className="max-w-[65ch] text-[14px] leading-[1.6] text-[var(--ink-2)]">
          Ripe fruit arrives in irregular pulses, and no two years repeat. The
          default forest steps through these recorded years in order, month by
          month.
        </p>
        {ngogoSummaryText ? (
          <p className="mt-2 max-w-[65ch] text-[13.5px] text-[var(--ink-3)]">
            {ngogoSummaryText}
          </p>
        ) : null}

        {loading ? (
          <div className="about-well mt-4 flex min-h-[380px] items-center justify-center text-[14px] text-[var(--ink-3)]">
            Loading Ngogo phenology record…
          </div>
        ) : fruit ? (
          <div className="mt-5 grid min-w-0 gap-6">
            {/* 20-year x 12-month SVG phenology heatmap */}
            <div className="about-well min-w-0 p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                <span className="font-medium text-[var(--ink-2)]">
                  Monthly ripe-fruit score (1998–2017) + annual rainfall
                </span>
                <span className="font-mono text-[12px] text-[var(--gold-2)] tabular-nums">
                  {hoveredHeatCell
                    ? `${MONTHS[hoveredHeatCell.monthIdx]} ${hoveredHeatCell.year} · RFS ${formatInt(hoveredHeatCell.rfs)}${fin(hoveredHeatCell.share) ? ` · ${pct(hoveredHeatCell.share, 1)} stems` : ""}${fin(hoveredHeatCell.rain) ? ` · ${Math.round(hoveredHeatCell.rain)} mm` : ""}`
                    : "Hover any month cell to inspect"}
                </span>
              </div>

              <div className="overflow-x-auto">
                <svg
                  viewBox="0 0 680 356"
                  role="img"
                  aria-label="Heat map of Ngogo monthly ripe-fruit score from 1998 to 2017 with annual rainfall bars on the right."
                  className="block h-auto w-full min-w-[500px]"
                  onMouseLeave={() => setHoveredHeatCell(null)}
                >
                  <defs>
                    <pattern
                      id="about-fruit-hatch"
                      width="4"
                      height="4"
                      patternUnits="userSpaceOnUse"
                      patternTransform="rotate(45)"
                    >
                      <rect width="4" height="4" fill="#111113" />
                      <line
                        x1="0"
                        y1="0"
                        x2="0"
                        y2="4"
                        stroke="rgba(255,255,255,0.14)"
                        strokeWidth="1.2"
                      />
                    </pattern>
                  </defs>

                  {MONTHS.map((m, idx) => (
                    <text
                      key={m}
                      x={46 + idx * 42 + 19}
                      y={14}
                      textAnchor="middle"
                      fontSize="11"
                      fill="var(--ink-3)"
                      fontFamily="var(--mono)"
                    >
                      {m}
                    </text>
                  ))}
                  <text
                    x={560}
                    y={14}
                    fontSize="11"
                    fill="var(--ink-3)"
                    fontFamily="var(--mono)"
                  >
                    rain / yr
                  </text>

                  {fruit.site.rfs.map((row, yIdx) => {
                    const yr = fruit.site.years[0] + yIdx;
                    const yPos = 22 + yIdx * 16;
                    const ar = fruit.site.annualRain[yIdx];
                    return (
                      <g key={yr}>
                        <text
                          x={38}
                          y={yPos + 11}
                          textAnchor="end"
                          fontSize="10.5"
                          fill="var(--ink-3)"
                          fontFamily="var(--mono)"
                        >
                          {yr}
                        </text>
                        {row.map((val, mIdx) => (
                          <rect
                            key={`${yr}-${mIdx}`}
                            x={46 + mIdx * 42}
                            y={yPos}
                            width={39}
                            height={13}
                            rx={2}
                            fill={fruitColorToken(val, fruitThresholds)}
                            className="cursor-pointer transition-opacity duration-100 hover:opacity-85"
                            onMouseEnter={() =>
                              setHoveredHeatCell({
                                year: yr,
                                monthIdx: mIdx,
                                rfs: val,
                                share: fruit.site.share[yIdx]?.[mIdx] ?? null,
                                rain: fruit.site.rain[yIdx]?.[mIdx] ?? null,
                              })
                            }
                          />
                        ))}
                        {fin(ar) ? (
                          <>
                            <rect
                              x={560}
                              y={yPos + 2}
                              width={Math.max(2, (ar / maxAnnualRain) * 72)}
                              height={9}
                              rx={1.5}
                              fill="var(--rain)"
                              fillOpacity={0.78}
                            />
                            <text
                              x={565 + (ar / maxAnnualRain) * 72}
                              y={yPos + 10.5}
                              fontSize="10"
                              fill="var(--ink-3)"
                              fontFamily="var(--mono)"
                            >
                              {formatInt(ar)}
                            </text>
                          </>
                        ) : (
                          <text
                            x={560}
                            y={yPos + 10.5}
                            fontSize="10"
                            fill="var(--ink-3)"
                            fontFamily="var(--mono)"
                          >
                            part yr
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-3 text-[12px] text-[var(--ink-3)]">
                <span>less</span>
                <span
                  className="inline-flex overflow-hidden rounded-[3px] border border-[var(--line-2)]"
                  title="Each step holds one seventh of recorded months"
                >
                  {[1, 2, 3, 4, 5, 6, 7].map((k) => (
                    <span
                      key={k}
                      className="h-2.5 w-4"
                      style={{ backgroundColor: `var(--f${k})` }}
                    />
                  ))}
                </span>
                <span>more ripe fruit</span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--rain)]" />
                  annual rain (mm)
                </span>
              </div>
            </div>

            {/* Two scale-separated Bklit charts: Monthly Median Fruit AreaChart + Rain BarChart */}
            <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="about-well min-w-0 p-4">
                <div className="mb-2 flex items-center justify-between gap-2 text-[13px]">
                  <span className="font-medium text-[var(--ink)]">
                    Median monthly ripe-fruit score
                  </span>
                  <span className="font-mono text-[11.5px] text-[var(--f6)]">
                    Sep–Nov peak
                  </span>
                </div>
                <div className="min-h-[210px]">
                  <AreaChart
                    data={ngogoMonthly}
                    xDataKey="date"
                    aspectRatio="16 / 9"
                    margin={{ top: 20, right: 16, bottom: 32, left: 44 }}
                    animationDuration={MOTION_TOKENS.durations.chartQuickMs}
                  >
                    <Grid horizontal numTicksRows={4} />
                    <ReferenceArea
                      x1={new Date(2017, 8, 1)}
                      x2={new Date(2017, 10, 1)}
                      fill="var(--f6)"
                      fillOpacity={0.09}
                      stroke="var(--f6)"
                      strokeStyle="dashed"
                    />
                    <Area
                      dataKey="rfs"
                      fill="var(--f5)"
                      stroke="var(--f6)"
                      strokeWidth={2}
                      showMarkers
                      showHighlight
                    />
                    <XAxis
                      tickMode="data"
                      labels={[...MONTHS]}
                      numTicks={6}
                      hoverEffect="highlight"
                    />
                    <YAxis numTicks={4} />
                    <ChartCrosshair vertical horizontal={false} />
                    <ChartTooltip
                      showDatePill={false}
                      rows={(point) => {
                        const row = point as { month: string; rfs: number };
                        return [
                          {
                            color: "var(--f6)",
                            label: `${row.month} median RFS`,
                            value: formatInt(row.rfs),
                          },
                        ];
                      }}
                    />
                  </AreaChart>
                </div>
              </div>

              <div className="about-well min-w-0 p-4">
                <div className="mb-2 flex items-center justify-between gap-2 text-[13px]">
                  <span className="font-medium text-[var(--ink)]">
                    Median monthly rainfall (mm)
                  </span>
                  <span className="font-mono text-[11.5px] text-[var(--rain)]">
                    separate scale
                  </span>
                </div>
                <div className="min-h-[210px] min-w-0">
                  <BarChart
                    data={ngogoMonthly}
                    xDataKey="month"
                    aspectRatio="16 / 9"
                    barGap={0.22}
                    margin={{ top: 20, right: 14, bottom: 32, left: 42 }}
                    animationDuration={MOTION_TOKENS.durations.chartQuickMs}
                  >
                    <PatternPreset
                      id="about-ngogo-rain"
                      preset="diagonal-up"
                      color="#0a0a0b"
                      opacity={0.32}
                    />
                    <Grid horizontal numTicksRows={4} />
                    <Bar
                      dataKey="rain"
                      fill="var(--rain)"
                      pattern="url(#about-ngogo-rain)"
                      lineCap="round"
                    />
                    <BarXAxis />
                    <YAxis numTicks={4} formatValue={(v) => `${Math.round(v)}`} />
                    <ChartTooltip
                      showCrosshair={false}
                      rows={(point) => {
                        const row = point as { month: string; rain: number };
                        return [
                          {
                            color: "var(--rain)",
                            label: `${row.month} rain`,
                            value: `${row.rain} mm`,
                          },
                        ];
                      }}
                    />
                  </BarChart>
                </div>
              </div>
            </div>

            {/* 8-Species Phenology Small Multiples */}
            <div className="min-w-0">
              <h3 className="text-[14.5px] font-medium text-[var(--ink)]">
                Eight recorded food-tree species ({fruit.species.years[0]}–
                {fruit.species.years[1]})
              </h3>
              <p className="mt-1 max-w-[65ch] text-[13.5px] text-[var(--ink-3)]">
                Rows are years ({fruit.species.years[0]} at top), columns are
                months (Jan–Dec). Figs keep ripe fruit across nearly all 12
                months, buffering seasonal drops in species like{" "}
                <em>Uvariopsis congensis</em>.
              </p>

              <div className="mt-3 grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
                {fruit.species.list.map((sp) => {
                  const peakIdx = sp.monthly.indexOf(
                    Math.max(...sp.monthly.filter(fin))
                  );
                  const spTh = [0.02, 0.05, 0.1, 0.2, 0.35, 0.5];
                  return (
                    <div key={sp.name} className="about-well min-w-0 p-3">
                      <div className="mb-2 flex items-baseline justify-between gap-1 text-[12px]">
                        <em className="truncate font-medium text-[var(--ink)] not-italic">
                          {sp.name}
                        </em>
                      </div>
                      <p className="mb-2 font-mono text-[11px] text-[var(--ink-3)]">
                        {sp.fig ? "fig · " : ""}peak {MONTHS[peakIdx] ?? "—"}
                      </p>
                      <svg
                        viewBox={`0 0 ${12 * 11} ${sp.months.length * 5}`}
                        role="img"
                        aria-label={`${sp.name}: monthly ripe stem share ${fruit.species.years[0]}–${fruit.species.years[1]}`}
                        className="block h-auto w-full"
                      >
                        {sp.months.map((row, yIdx) =>
                          row.map((val, mIdx) => (
                            <rect
                              key={`${yIdx}-${mIdx}`}
                              x={mIdx * 11}
                              y={yIdx * 5}
                              width={10}
                              height={4}
                              fill={fruitColorToken(val, spTh)}
                            />
                          ))
                        )}
                      </svg>
                    </div>
                  );
                })}
              </div>
            </div>

            <DataTableDisclosure
              label="Show the 20-year ripe-fruit scores table"
              headers={["Year", ...MONTHS, "Rain (mm)"]}
              rows={fruit.site.rfs.map((row, idx) => [
                String(fruit.site.years[0] + idx),
                ...row.map((v) => (fin(v) ? formatInt(v) : "—")),
                fin(fruit.site.annualRain[idx])
                  ? formatInt(fruit.site.annualRain[idx])
                  : "—",
              ])}
            />
          </div>
        ) : null}
      </figure>

      {/* Panel 3: Recipe 8 — Interactive 150-Target Scorecard + Detail BarChart */}
      <figure className="about-panel mt-8 p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-[65ch]">
            <figcaption className="text-[17px] font-medium text-[var(--ink)]">
              Every target, pass or fail (150 published targets)
            </figcaption>
            <p className="mt-1 text-[14px] leading-[1.6] text-[var(--ink-2)]">
              {validation ? (
                <>
                  Of {validation.counts.heldOut} held-out targets,{" "}
                  <strong className="text-[var(--ink)]">
                    {validation.summary.standard["held-out"]?.pass ?? 0} pass
                  </strong>{" "}
                  and{" "}
                  <strong className="text-[var(--warn)]">
                    {validation.summary.standard["held-out"]?.fail ?? 0} fail
                  </strong>{" "}
                  on tuning seeds; on fresh seeds it is{" "}
                  <strong className="text-[var(--ink)]">
                    {validation.summary.fresh?.["held-out"]?.pass ?? 0} pass
                  </strong>{" "}
                  and{" "}
                  <strong className="text-[var(--warn)]">
                    {validation.summary.fresh?.["held-out"]?.fail ?? 0} fail
                  </strong>
                  . Fitted targets may be tuned against; held-out targets never
                  are.
                </>
              ) : (
                "Each square represents one published field target. Fitted targets may be tuned against; held-out ones are the real test."
              )}
            </p>
            {validation ? (
              <p className="mt-1.5 font-mono text-[12px] text-[var(--ink-3)]">
                {(() => {
                  const run =
                    (seedMode === "fresh" && validation.runs.fresh) ||
                    validation.runs.standard;
                  return `${seedMode === "fresh" ? "Fresh seeds" : "Tuning seeds"} (${run.seeds.join(", ")}) · ${run.days}d observed after ${run.burnInDays}d burn-in · protocolHash ${run.protocolHash} · ${run.date}`;
                })()}
              </p>
            ) : null}
          </div>

          {validation?.runs.fresh ? (
            <div
              role="tablist"
              aria-label="Which simulated seeds"
              className="inline-flex shrink-0 gap-0.5 rounded-[9px] border border-[var(--line-2)] bg-[var(--well)] p-1"
            >
              {(
                [
                  ["standard", "Tuning seeds"],
                  ["fresh", "Fresh seeds"],
                ] as const
              ).map(([mode, label]) => {
                const selected = seedMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setSeedMode(mode)}
                    className={`about-btn min-h-[32px] rounded-[6px] px-3 text-[13px] font-medium ${
                      selected
                        ? "bg-[var(--surface-2)] text-[var(--ink)] ring-1 ring-inset ring-[var(--line-3)]"
                        : "text-[var(--ink-3)] hover:text-[var(--ink)]"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {loading ? (
          <div className="about-well mt-5 flex min-h-[380px] items-center justify-center text-[14px] text-[var(--ink-3)]">
            Loading 150-target validation scorecard…
          </div>
        ) : validation ? (
          <div className="mt-5 grid gap-5">
            {/* 5 Summary Tiles */}
            <dl
              aria-live="polite"
              className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5"
            >
              {summaryTiles.map((tile) => (
                <div key={tile.label} className="about-well px-3.5 py-3">
                  <dd
                    className="font-mono text-[22px] font-medium leading-[1.1] tabular-nums"
                    style={{ color: tile.tone }}
                  >
                    {tile.value}
                  </dd>
                  <dt className="mt-1 text-[12px] leading-[1.35] text-[var(--ink-3)]">
                    {tile.label}
                  </dt>
                </div>
              ))}
            </dl>

            {/* Two-column Fitted vs Held-out Domain Matrix */}
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              {(
                [
                  ["fitted", "Fitted", "may be tuned against"],
                  ["held-out", "Held out", "never tuned: the real test"],
                ] as const
              ).map(([role, heading, sub]) => {
                const targets = validation.targets.filter(
                  (t) => t.role === role
                );
                const domains = DOMAIN_ORDER.filter((d) =>
                  targets.some((t) => t.domain === d)
                );
                return (
                  <div key={role} className="about-well p-4">
                    <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--line)] pb-2.5">
                      <h3 className="text-[14px] font-medium text-[var(--ink)] tabular-nums">
                        {heading} · {targets.length}
                      </h3>
                      <span className="text-[12px] text-[var(--ink-3)]">
                        {sub}
                      </span>
                    </div>

                    <div className="grid gap-2">
                      {domains.map((domain) => (
                        <div
                          key={domain}
                          className="grid grid-cols-[106px_minmax(0,1fr)] items-center gap-3 text-[12.5px]"
                        >
                          <span className="truncate text-[var(--ink-3)]">
                            {domain}
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            {targets
                              .filter((t) => t.domain === domain)
                              .map((t) => {
                                const v = verdictOf(t);
                                const k = keyOf(t);
                                const isWeak = Boolean(WEAK[k]);
                                const variant = cellVariant(v);
                                const isSelected =
                                  (selectedTargetId ?? defaultTargetId) === t.id;
                                return (
                                  <button
                                    key={t.id}
                                    type="button"
                                    aria-pressed={isSelected}
                                    aria-label={`${t.id}, ${t.metric}: ${VLABEL[v] ?? v}${isWeak ? `, ${k}` : ""}`}
                                    onClick={() => setSelectedTargetId(t.id)}
                                    onMouseEnter={() =>
                                      setHoveredTargetId(t.id)
                                    }
                                    onMouseLeave={() =>
                                      setHoveredTargetId(null)
                                    }
                                    onFocus={() => setHoveredTargetId(t.id)}
                                    onBlur={() => setHoveredTargetId(null)}
                                    className={`vg-cell vg-cell-${variant}${isWeak ? " vg-cell-weak" : ""}`}
                                  />
                                );
                              })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Pattern + Color Legend */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-[var(--ink-3)]">
              {[
                { cls: "vg-cell-pass", label: "Pass" },
                { cls: "vg-cell-fail", label: "Fail" },
                { cls: "vg-cell-inconclusive", label: "Too close to call" },
                { cls: "vg-cell-nodata", label: "Not enough data / scale" },
                { cls: "vg-cell-notbuilt", label: "Mechanism not built yet" },
                { cls: "vg-cell-unscored", label: "Not scored" },
                {
                  cls: "vg-cell-pass vg-cell-weak",
                  label: "Weak evidence (inner dot: tuned/encoded/compromised)",
                },
              ].map((item) => (
                <span key={item.label} className="inline-flex items-center gap-1.5">
                  <span
                    className={`vg-cell pointer-events-none !h-3.5 !w-3.5 ${item.cls}`}
                    aria-hidden="true"
                  />
                  <span>{item.label}</span>
                </span>
              ))}
            </div>

            {/* Selected Target Detail Inspector + Bklit BarChart against Field Band */}
            {activeTarget ? (
              <div
                aria-live="polite"
                className="about-well grid grid-cols-1 gap-5 p-4 sm:p-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]"
              >
                <div className="min-w-0 grid content-start gap-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="rounded-[5px] bg-[var(--surface-2)] px-2 py-0.5 font-mono text-[12px] text-[var(--gold-2)]">
                      {activeTarget.id}
                    </code>
                    <strong className="text-[15px] font-medium text-[var(--ink)]">
                      {activeTarget.metric}
                    </strong>
                    <span
                      className={`rounded-[5px] border px-2 py-0.5 font-mono text-[11.5px] ${
                        verdictOf(activeTarget) === "pass"
                          ? "border-[var(--tai)]/50 bg-[var(--tai)]/15 text-[var(--ink)]"
                          : verdictOf(activeTarget) === "fail"
                            ? "border-[var(--warn)]/50 bg-[var(--warn)]/15 text-[var(--warn)]"
                            : "border-[var(--line-2)] text-[var(--ink-2)]"
                      }`}
                    >
                      {VLABEL[verdictOf(activeTarget)] ??
                        verdictOf(activeTarget)}
                    </span>
                    <span className="rounded-[5px] border border-[var(--line-2)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--ink-3)]">
                      {activeTarget.role === "fitted" ? "fitted" : "held out"}
                    </span>
                  </div>

                  <p className="text-[13.5px] text-[var(--ink-2)] tabular-nums">
                    Published band:{" "}
                    <strong className="text-[var(--ink)]">
                      {activeTarget.band ?? "—"}
                    </strong>{" "}
                    {activeTarget.units} · Simulated:{" "}
                    <strong className="text-[var(--ink)]">
                      {fin(meanOf(activeTarget))
                        ? num(meanOf(activeTarget), 3)
                        : "—"}
                    </strong>
                  </p>

                  {activeTarget.field && activeTarget.field.length > 0 ? (
                    <div className="text-[13px] leading-[1.55] text-[var(--ink-3)]">
                      <span className="font-medium text-[var(--ink-2)]">
                        Field studies:{" "}
                      </span>
                      {activeTarget.field
                        .map(
                          (f) =>
                            `${f.population}${f.years ? ` (${f.years})` : ""}: ${f.value}`
                        )
                        .join(" · ")}
                    </div>
                  ) : null}

                  {activeTarget.note ? (
                    <p className="text-[12.5px] leading-[1.5] text-[var(--ink-3)]">
                      {activeTarget.note}
                    </p>
                  ) : null}

                  {WEAK[keyOf(activeTarget)] ? (
                    <p className="text-[12.5px] text-[var(--warn)]">
                      {WEAK[keyOf(activeTarget)]}.
                    </p>
                  ) : null}

                  {activeTarget.sources && activeTarget.sources.length > 0 ? (
                    <p className="text-[12.5px] text-[var(--ink-3)]">
                      Sources:{" "}
                      {activeTarget.sources.map((srcKey, idx) => {
                        const s = validation.sources[srcKey];
                        return (
                          <span key={srcKey}>
                            {idx > 0 ? ", " : ""}
                            {s?.url ? (
                              <a
                                href={s.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="about-cite"
                              >
                                {s.short}
                              </a>
                            ) : (
                              (s?.short ?? srcKey)
                            )}
                          </span>
                        );
                      })}
                    </p>
                  ) : null}
                </div>

                {/* Bklit Seed-vs-Field-Band BarChart */}
                <div className="rounded-[10px] border border-[var(--line)] bg-[var(--surface)] p-3.5">
                  <div className="mb-2 flex items-center justify-between gap-2 text-[12px]">
                    <span className="font-medium text-[var(--ink-2)]">
                      Simulated seeds vs wild field band
                    </span>
                    {activeTarget.range ? (
                      <span className="font-mono text-[11px] text-[var(--tai)] tabular-nums">
                        band [{num(activeTarget.range.lo, 2)},{" "}
                        {num(activeTarget.range.hi, 2)}]
                      </span>
                    ) : null}
                  </div>

                  {targetChartData ? (
                    <div className="min-h-[180px]">
                      <BarChart
                        data={targetChartData.rows}
                        xDataKey="name"
                        aspectRatio="16 / 10"
                        barGap={0.32}
                        margin={{ top: 18, right: 12, bottom: 28, left: 42 }}
                        animationDuration={MOTION_TOKENS.durations.chartQuickMs}
                      >
                        <Grid horizontal numTicksRows={4} />
                        <ReferenceArea
                          y1={targetChartData.lo}
                          y2={targetChartData.hi}
                          fill="var(--tai)"
                          fillOpacity={0.14}
                          pattern="diagonal-up-sparse"
                          patternColor="var(--tai)"
                          stroke="var(--tai)"
                          strokeStyle="dashed"
                        />
                        <Bar
                          dataKey="value"
                          colorKey="color"
                          lineCap="round"
                        />
                        <BarXAxis showAllLabels />
                        <YAxis
                          numTicks={4}
                          formatValue={(v) => num(v, 2)}
                        />
                        <ChartTooltip
                          showCrosshair={false}
                          rows={(point) => {
                            const row = point as {
                              name: string;
                              value: number;
                              color: string;
                              inBand: boolean;
                            };
                            return [
                              {
                                color: row.color,
                                label: `${row.name} (${row.inBand ? "in band" : "outside band"})`,
                                value: num(row.value, 3),
                              },
                            ];
                          }}
                        />
                      </BarChart>
                    </div>
                  ) : (
                    <div className="flex min-h-[140px] items-center justify-center text-center text-[12.5px] text-[var(--ink-3)]">
                      {activeTarget.range
                        ? "No numeric seed values recorded for this target yet."
                        : "Qualitative pattern target (no single numeric band)."}
                    </div>
                  )}
                </div>
              </div>
            ) : null}

            <DataTableDisclosure
              label={`All ${validation.targets.length} targets as a table`}
              headers={[
                "Target",
                "Metric",
                "Role",
                "Band",
                "Simulated",
                "Verdict",
                "Fresh seeds",
              ]}
              rows={validation.targets.map((t) => [
                t.id,
                t.metric,
                t.role,
                t.band ?? "—",
                fin(t.mean) ? num(t.mean, 3) : "—",
                VLABEL[t.verdict] ?? t.verdict,
                t.fresh ? (VLABEL[t.fresh.verdict] ?? t.fresh.verdict) : "—",
              ])}
            />
          </div>
        ) : null}

        <p className="mt-4 text-[12.5px] leading-[1.55] text-[var(--ink-3)]">
          Targets and pass bands come from published field studies (
          <span className="font-mono text-[12px]">data/targets.json</span>). A
          tuned, encoded, or compromised target never counts as a pass.
        </p>
      </figure>
    </section>
  );
}
