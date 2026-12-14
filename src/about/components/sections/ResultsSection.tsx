import { Database, ShieldCheck, Wrench } from "lucide-react";
import { useState } from "react";
import { ChartCallout } from "@/components/charts/chart-callout";
import { ChartCrosshair } from "@/components/charts/chart-crosshair";
import { Grid } from "@/components/charts/grid";
import {
  Legend,
  LegendItem,
  LegendLabel,
  LegendMarker,
} from "@/components/charts/legend";
import { Line } from "@/components/charts/line";
import { LineChart } from "@/components/charts/line-chart";
import { RadarArea } from "@/components/charts/radar-area";
import { RadarAxis } from "@/components/charts/radar-axis";
import { RadarChart } from "@/components/charts/radar-chart";
import { RadarGrid } from "@/components/charts/radar-grid";
import { RadarLabels } from "@/components/charts/radar-labels";
import { ReferenceArea } from "@/components/charts/reference-area";
import { ChartTooltip } from "@/components/charts/tooltip/chart-tooltip";
import { XAxis } from "@/components/charts/x-axis";
import { YAxis } from "@/components/charts/y-axis";
import { DataTableDisclosure } from "@/components/ui/DataTableDisclosure";
import { SectionHeader } from "@/components/ui/SectionHeader";
import {
  LADYBUG_SEALED_METRICS,
  M6_RULES_TIER1,
  milestoneDate,
  RADAR_METRICS,
  RADAR_RAW_ROWS,
  RADAR_SERIES,
  REMAINING_GAPS,
  RESEARCH_WAVES,
  TIER1_MILESTONES,
  type Tier1Milestone,
} from "@/data/research-metrics";
import { MOTION_TOKENS } from "@/lib/motion-tokens";

const TIER1_LABELS = TIER1_MILESTONES.map((m) => m.shortLabel);

export function ResultsSection() {
  const [hoveredRadar, setHoveredRadar] = useState<number | null>(null);

  const radarLegendItems = RADAR_SERIES.map((series) => ({
    label: series.label,
    value: Math.round(
      Object.values(series.values).reduce((s, v) => s + v, 0) /
        Object.values(series.values).length
    ),
    maxValue: 100,
    color: series.color ?? "var(--gold)",
  }));

  return (
    <section
      id="results"
      aria-labelledby="h-results"
      className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
    >
      <SectionHeader
        id="h-results"
        eyebrow="Training log · v2 to v10"
        title="What worked—and where it still hits a wall"
        lead="Across v2–v10, we trained directly from internal needs, fixed two subtle reward bugs, gave every chimp its own LadybugDB memory graph, and tuned threat focus. Sealed passes doubled (4P/17F → 8P/11F) and Dev error dropped to -0.1161—while clearly showing what still needs work."
      />

      {/* 4 milestone cards */}
      <ol className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {RESEARCH_WAVES.map((item) => (
          <li
            key={item.wave}
            className="about-panel grid content-start gap-2 p-5"
          >
            <span className="font-mono text-[12px] font-medium text-[var(--gold)]">
              {item.wave}
            </span>
            <h3 className="text-[15.5px] font-medium text-[var(--ink)]">
              {item.title}
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              {item.body}
            </p>
          </li>
        ))}
      </ol>

      {/* Recipe 4: v2-v9 Dev Tier-1 Trajectory LineChart */}
      <figure className="about-panel mt-8 p-5 sm:p-6">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-[65ch]">
            <figcaption className="text-[17px] font-medium tracking-[-0.015em] text-[var(--ink)]">
              v2 → v10 Dev Tier-1 steering climb
            </figcaption>
            <p className="mt-1 text-[14px] leading-[1.55] text-[var(--ink-2)]">
              Closer to <span className="font-mono text-[13px]">0.00</span> is
              better. The shaded band marks{" "}
              <span className="text-[var(--gold-2)]">
                d1-Omni-2B + LadybugDB
              </span>
              ; the dashed line is handcrafted{" "}
              <span className="font-mono text-[13px]">M6-W50</span> rules on the
              1-day Dev check (
              <span className="font-mono text-[13px]">-0.2119</span>).
            </p>
          </div>
          <span className="font-mono text-[12px] text-[var(--gold)] tabular-nums">
            Best: -0.1161 (v10-hc1)
          </span>
        </div>

        <div className="about-well min-w-0 p-3">
          <div className="overflow-x-auto">
            <div className="min-w-[580px]">
              <LineChart
                data={TIER1_MILESTONES}
                xDataKey="date"
                aspectRatio="16 / 9"
                margin={{ top: 44, right: 24, bottom: 44, left: 54 }}
                animationDuration={MOTION_TOKENS.durations.chartMs}
              >
                <Grid
                  horizontal
                  numTicksRows={5}
                  highlightRowValues={[M6_RULES_TIER1]}
                  highlightRowStroke="var(--ink-3)"
                  highlightRowStrokeDasharray="4 4"
                  highlightRowStrokeOpacity={0.8}
                />
                <ReferenceArea
                  x1={milestoneDate(8)}
                  x2={milestoneDate(14)}
                  fill="var(--gold)"
                  fillOpacity={0.07}
                  pattern="diagonal-up-sparse"
                  patternColor="var(--gold)"
                  stroke="var(--gold)"
                  strokeStyle="dashed"
                />
                <Line
                  dataKey="tier1"
                  stroke="var(--gold)"
                  strokeWidth={2.5}
                  showMarkers
                  showHighlight
                  glow
                />
                <ChartCallout
                  x={milestoneDate(14)}
                  y={-0.1161}
                  label="v10 peak: -0.1161"
                  direction="up-left"
                  flip
                  marker="circle"
                  filled
                  color="var(--gold)"
                />
                <ChartCallout
                  x={milestoneDate(8)}
                  y={-0.2049}
                  label="+0.0221 0-shot lift"
                  direction="down-right"
                  flip
                  marker="diamond"
                  color="var(--east)"
                />
                <XAxis
                  tickMode="data"
                  labels={TIER1_LABELS}
                  numTicks={5}
                  hoverEffect="highlight"
                />
                <YAxis numTicks={5} formatValue={(v) => v.toFixed(2)} />
                <ChartCrosshair
                  horizontal
                  vertical
                  formatValue={(v) => v.toFixed(3)}
                />
                <ChartTooltip
                  showDatePill={false}
                  showDots
                  rows={(point) => {
                    const row = point as unknown as Tier1Milestone;
                    return [
                      {
                        color: "var(--gold)",
                        label: row.shortLabel,
                        value: row.tier1.toFixed(4),
                      },
                      {
                        color: "var(--ink-3)",
                        label: row.era,
                        value: `${row.deaths} deaths`,
                      },
                    ];
                  }}
                />
              </LineChart>
            </div>
          </div>
        </div>

        <DataTableDisclosure
          label="Show all 15 v2–v10 Dev Tier-1 milestones"
          headers={["Step", "Model", "Era", "Dev Tier-1", "Deaths", "Finding"]}
          rows={TIER1_MILESTONES.map((m, idx) => [
            String(idx + 1),
            m.model,
            m.era,
            m.tier1.toFixed(4),
            String(m.deaths),
            m.note,
          ])}
        />
      </figure>

      {/* Recipe 5: Ecological Footprint RadarChart + 7-day Sealed & LadybugDB Telemetry */}
      <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
        <figure className="about-panel p-5 sm:p-6">
          <div className="mb-3 max-w-[65ch]">
            <figcaption className="text-[16.5px] font-medium tracking-[-0.015em] text-[var(--ink)]">
              Ecological footprint across 5 verified axes
            </figcaption>
            <p className="mt-1 text-[13.5px] leading-[1.55] text-[var(--ink-2)]">
              Each axis scales verbatim 7-day sealed and 15-min live threat
              metrics to{" "}
              <span className="font-mono text-[12.5px]">0–100</span> (100 =
              wild lower bound met or 100% safe response; no interpolation).
            </p>
          </div>

          <div className="flex flex-col items-center gap-5">
            <div className="mx-auto flex min-h-[300px] w-full max-w-[330px] items-center justify-center">
              <RadarChart
                data={RADAR_SERIES}
                metrics={RADAR_METRICS}
                size={300}
                levels={4}
                margin={58}
                hoveredIndex={hoveredRadar}
                onHoverChange={setHoveredRadar}
                enterTransition={MOTION_TOKENS.springs.chart}
              >
                <RadarGrid showLabels />
                <RadarAxis />
                <RadarLabels interactive offset={22} fontSize={11} />
                {RADAR_SERIES.map((series, idx) => (
                  <RadarArea
                    key={series.label}
                    index={idx}
                    showPoints
                    showStroke
                    showGlow
                  />
                ))}
              </RadarChart>
            </div>

            <div className="grid w-full gap-3 border-t border-[var(--line)] pt-4">
              <Legend
                items={radarLegendItems}
                hoveredIndex={hoveredRadar}
                onHoverChange={setHoveredRadar}
                className="flex-row flex-wrap gap-2"
              >
                <LegendItem className="border border-transparent hover:border-[var(--line-2)]">
                  <div className="flex items-center gap-2">
                    <LegendMarker className="h-2.5 w-2.5 shrink-0 rounded-full" />
                    <LegendLabel className="text-[12.5px] font-medium text-[var(--ink)]" />
                  </div>
                </LegendItem>
              </Legend>
              <p className="text-[12px] leading-[1.5] text-[var(--ink-3)]">
                Hover a series to isolate its footprint.{" "}
                <strong className="text-[var(--ink-2)]">v92-hc4</strong> is our
                7-day sealed champion (8P / 11F, 67.1% snake safe, 100% small
                retreat), while{" "}
                <strong className="text-[var(--ink-2)]">v10-hc1</strong> pushed
                travel to 7.3%, snake safety to 68.4%, and large-party
                confrontation to 92.3%.
              </p>
            </div>
          </div>

          <DataTableDisclosure
            label="Show exact 5-axis footprint values"
            headers={[
              "Axis (normalization)",
              "M6-W50 Rules",
              "2B v8a (no graph)",
              "2B v92-hc4 (Ladybug)",
            ]}
            rows={RADAR_RAW_ROWS.map((r) => [r.axis, r.rules, r.v8a, r.v9])}
          />
        </figure>

        {/* Untouched Oct 7 Sealed Evaluation & LadybugDB Graph Telemetry */}
        <div className="grid content-start gap-6">
          <div className="about-panel p-5 sm:p-6">
            <div className="flex items-center gap-2 text-[var(--tai)]">
              <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="font-mono text-[12px] uppercase tracking-[0.08em]">
                Frozen 7-day sealed protocol
              </span>
            </div>
            <h3 className="mt-2 text-[16px] font-medium text-[var(--ink)]">
              Untouched Oct 7 <span className="font-mono text-[14px]">protocolHash()</span>
            </h3>
            <p className="mt-1.5 text-[14px] leading-[1.6] text-[var(--ink-2)]">
              With every adult (8+) running on the shared model in lockstep,
              upgrading <span className="font-mono text-[13px]">d1-Omni-2B</span>{" "}
              with our fixed critic and per-chimp{" "}
              <span className="font-mono text-[13px]">LadybugDB</span> graphs
              doubled 7-day sealed passes from{" "}
              <strong className="font-mono text-[var(--ink)]">4P / 17F</strong>{" "}
              to{" "}
              <strong className="font-mono text-[var(--gold-2)]">
                8P / 11F
              </strong>{" "}
              (<strong className="text-[var(--ink)]">5P / 6F held-out</strong>,{" "}
              <strong className="text-[var(--ink)]">0 deaths</strong>):
            </p>
            <ul className="mt-3 grid gap-2 text-[13.5px] tabular-nums">
              <li className="about-well flex items-center justify-between gap-2 px-3 py-2">
                <span className="font-mono text-[var(--gold-2)]">T-SOC-3</span>
                <span className="text-[var(--ink-2)]">
                  Grooming reciprocity · 0.617 · PASS
                </span>
              </li>
              <li className="about-well flex items-center justify-between gap-2 px-3 py-2">
                <span className="font-mono text-[var(--gold-2)]">T-SOC-10</span>
                <span className="text-[var(--ink-2)]">
                  Post-conflict affil. · 0.150 · PASS
                </span>
              </li>
              <li className="about-well flex items-center justify-between gap-2 px-3 py-2">
                <span className="font-mono text-[var(--gold-2)]">T-SOC-12</span>
                <span className="text-[var(--ink-2)]">
                  Relationship quality · 1.381 · PASS
                </span>
              </li>
              <li className="about-well flex items-center justify-between gap-2 px-3 py-2">
                <span className="font-mono text-[var(--gold-2)]">T-RNG-5</span>
                <span className="text-[var(--ink-2)]">
                  Lactating/male range · 0.430 · PASS
                </span>
              </li>
              <li className="about-well flex items-center justify-between gap-2 px-3 py-2">
                <span className="font-mono text-[var(--gold-2)]">T-COM-7</span>
                <span className="text-[var(--ink-2)]">
                  Drumming context · −0.118 · PASS
                </span>
              </li>
            </ul>
          </div>

          <div className="about-panel p-5 sm:p-6">
            <div className="flex items-center gap-2 text-[var(--gold)]">
              <Database className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="font-mono text-[12px] uppercase tracking-[0.08em]">
                Per-chimp .lbdb graph telemetry
              </span>
            </div>
            <p className="mt-1.5 text-[13.5px] leading-[1.55] text-[var(--ink-2)]">
              Recorded across the{" "}
              <span className="font-mono text-[12.5px]">v92-hc4</span> 7-day
              sealed champion run (3 worlds, all per-chimp graphs combined):
            </p>
            <dl className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {LADYBUG_SEALED_METRICS.map((m) => (
                <div key={m.label} className="about-well px-3 py-2.5">
                  <dd className="font-mono text-[18px] font-medium text-[var(--ink)] tabular-nums">
                    {m.value}
                  </dd>
                  <dt className="mt-0.5 text-[12px] text-[var(--ink-3)]">
                    {m.label}
                  </dt>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </div>

      {/* Honest "What still needs work" callout (ASD-100) */}
      <div className="about-panel mt-8 border-[var(--warn)]/35 p-5 sm:p-6">
        <div className="flex items-center gap-2 text-[var(--warn)]">
          <Wrench className="h-4 w-4 shrink-0" aria-hidden="true" />
          <h3 className="text-[15.5px] font-medium text-[var(--ink)]">
            What still needs work
          </h3>
        </div>
        <p className="mt-1.5 max-w-[65ch] text-[14px] leading-[1.6] text-[var(--ink-2)]">
          Survival, grooming, and danger responses are strong now. Three open
          gaps guide what we test next—including wiring our standalone{" "}
          <span className="font-mono text-[13px]">v11</span> biological-signaling
          graph into closed-loop training:
        </p>

        <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
          {REMAINING_GAPS.map((gap) => (
            <div key={gap.title} className="about-well grid content-start gap-1.5 p-4">
              <h4 className="text-[14px] font-medium text-[var(--ink)]">
                {gap.title}
              </h4>
              <p className="text-[13.5px] leading-[1.55] text-[var(--ink-2)]">
                {gap.body}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
