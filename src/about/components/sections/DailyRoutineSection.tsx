import {
  CloudLightning,
  Flag,
  Leaf,
  Moon,
  Sun,
  Volume2,
} from "lucide-react";
import { Bar } from "@/components/charts/bar";
import { BarChart } from "@/components/charts/bar-chart";
import { BarXAxis } from "@/components/charts/bar-x-axis";
import { ChartCallout } from "@/components/charts/chart-callout";
import { Grid } from "@/components/charts/grid";
import { PatternPreset } from "@/components/charts/pattern-preset";
import { ReferenceArea } from "@/components/charts/reference-area";
import { ChartTooltip } from "@/components/charts/tooltip/chart-tooltip";
import { YAxis } from "@/components/charts/y-axis";
import { FigureFrame, type LightboxImagePayload } from "@/components/media/FigureFrame";
import { DataTableDisclosure } from "@/components/ui/DataTableDisclosure";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { ABOUT_IMAGES } from "@/data/assets";
import { KIBALE_RAINFALL, type KibaleRainRow } from "@/data/research-metrics";
import { MOTION_TOKENS } from "@/lib/motion-tokens";

interface DailyRoutineSectionProps {
  onZoom: (payload: LightboxImagePayload) => void;
}

const TIMELINE_HOURS = [6, 8, 10, 12, 14, 16, 18, 20] as const;

function pctLeft(hour: number): string {
  return `${((hour - 5) / 16) * 100}%`;
}

function pctWidth(start: number, end: number): string {
  return `${((end - start) / 16) * 100}%`;
}

export function DailyRoutineSection({ onZoom }: DailyRoutineSectionProps) {
  return (
    <section
      id="routine"
      aria-labelledby="h-routine"
      className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
    >
      <SectionHeader
        id="h-routine"
        eyebrow="Daily cycle · light, heat, and rain"
        title="Daily routine"
        lead="Near the equator, sunrise stays near 06:50 and sunset near 18:50 all year. Sleep pressure, midday heat, and afternoon storms shape the day before the model picks a move. Keys 1 to 7 step the speed."
      />

      {/* Equatorial 24h routine track */}
      <div className="about-panel p-5 sm:p-6">
        <div className="grid grid-cols-1 gap-y-3 lg:grid-cols-[88px_minmax(0,1fr)] lg:gap-y-2.5">
          {/* Sky row (desktop) */}
          <span
            className="hidden items-center text-[12.5px] text-[var(--ink-3)] lg:flex"
            aria-hidden="true"
          >
            Light
          </span>
          <div
            className="relative hidden h-8 overflow-hidden rounded-[8px] lg:block"
            aria-hidden="true"
          >
            <span
              className="absolute inset-y-0 bg-[#0e0e10]"
              style={{ left: pctLeft(5), width: pctWidth(5, 6.35) }}
            />
            <span
              className="absolute inset-y-0 bg-[#18181c]"
              style={{ left: pctLeft(6.35), width: pctWidth(6.35, 7.5) }}
            />
            <span
              className="absolute inset-y-0 bg-[#222227]"
              style={{ left: pctLeft(7.5), width: pctWidth(7.5, 18.2) }}
            />
            <span
              className="absolute inset-y-0 bg-[#18181c]"
              style={{ left: pctLeft(18.2), width: pctWidth(18.2, 19.25) }}
            />
            <span
              className="absolute inset-y-0 bg-[#0e0e10]"
              style={{ left: pctLeft(19.25), width: pctWidth(19.25, 21) }}
            />
            <span
              className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-[var(--ink-2)]"
              style={{ left: pctLeft(6.82) }}
            >
              <Sun className="h-3.5 w-3.5" />
            </span>
            <span
              className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-[12px] text-[var(--ink-2)]"
              style={{ left: pctLeft(12.5) }}
            >
              daylight (~12 h)
            </span>
            <span
              className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-[var(--ink-2)]"
              style={{ left: pctLeft(18.82) }}
            >
              <Sun className="h-3.5 w-3.5" />
            </span>
            <span
              className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-[var(--ink-3)]"
              style={{ left: pctLeft(20.2) }}
            >
              <Moon className="h-3.5 w-3.5" />
            </span>
          </div>

          {/* Calls */}
          <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--ink-2)] lg:font-normal lg:text-[var(--ink-3)]">
            <Volume2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Calls
          </span>
          <ol
            aria-label="Calls"
            className="grid gap-1.5 lg:relative lg:block lg:h-8"
          >
            <li
              className="flex flex-col rounded-[7px] border border-[var(--line-3)] px-2.5 py-1.5 text-[12.5px] lg:absolute lg:inset-y-0 lg:flex-row lg:items-center lg:py-0"
              style={{ left: pctLeft(6.4), width: pctWidth(6.4, 7.4) }}
            >
              <strong className="font-medium text-[var(--ink-2)] lg:absolute lg:left-[calc(100%+10px)] lg:whitespace-nowrap">
                Dawn chorus
              </strong>
              <span className="text-[12px] text-[var(--ink-3)] lg:sr-only">
                06:24–07:24 · rising pant-hoots carrying across the canopy
              </span>
            </li>
            <li
              className="flex flex-col rounded-[7px] border border-[var(--line-3)] px-2.5 py-1.5 text-[12.5px] lg:absolute lg:inset-y-0 lg:flex-row lg:items-center lg:py-0"
              style={{ left: pctLeft(18), width: pctWidth(18, 19) }}
            >
              <strong className="font-medium text-[var(--ink-2)] lg:absolute lg:right-[calc(100%+10px)] lg:whitespace-nowrap">
                Dusk chorus
              </strong>
              <span className="text-[12px] text-[var(--ink-3)] lg:sr-only">
                18:00–19:00 · final round of calls before nesting
              </span>
            </li>
          </ol>

          {/* Doing */}
          <span className="mt-2 flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--ink-2)] lg:mt-0 lg:font-normal lg:text-[var(--ink-3)]">
            <Leaf className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Doing
          </span>
          <ol
            aria-label="What most chimps are doing"
            className="grid gap-1.5 lg:relative lg:block lg:h-8"
          >
            {[
              {
                a: 5,
                b: 6.8,
                title: "Asleep",
                desc: "until ~06:50 · still in last night's nests",
                dashed: true,
              },
              {
                a: 6.8,
                b: 11.5,
                title: "Breakfast, mostly fruit",
                desc: "06:50–11:30 · feeding at fruit trees and moving between crowns",
                dashed: false,
              },
              {
                a: 11.5,
                b: 14.5,
                title: "Siesta, grooming",
                desc: "11:30–14:30 · resting through peak heat, grooming allies",
                dashed: false,
              },
              {
                a: 14.5,
                b: 17.8,
                title: "More feeding",
                desc: "14:30–17:50 · afternoon foraging bout",
                dashed: false,
              },
              {
                a: 17.8,
                b: 21,
                title: "Build nest, sleep",
                desc: "from ~17:50 · fresh tree nest, then overnight sleep",
                dashed: true,
              },
            ].map((slot) => (
              <li
                key={slot.title}
                className={`flex flex-col justify-center overflow-hidden rounded-[7px] border px-2.5 py-1.5 text-[12.5px] lg:absolute lg:inset-y-0 lg:mr-0.5 lg:flex-row lg:items-center lg:py-0 ${
                  slot.dashed
                    ? "border-dashed border-[var(--line-2)] bg-transparent text-[var(--ink-3)]"
                    : "border-[var(--line-2)] bg-[var(--surface-2)] text-[var(--ink-2)]"
                }`}
                style={{ left: pctLeft(slot.a), width: pctWidth(slot.a, slot.b) }}
              >
                <strong className="truncate font-medium text-[var(--ink)]">
                  {slot.title}
                </strong>
                <span className="text-[12px] text-[var(--ink-3)] lg:sr-only">
                  {slot.desc}
                </span>
              </li>
            ))}
          </ol>

          {/* Patrols */}
          <span className="mt-2 flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--ink-2)] lg:mt-0 lg:font-normal lg:text-[var(--ink-3)]">
            <Flag className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Patrols
          </span>
          <ol
            aria-label="Patrols"
            className="grid gap-1.5 lg:relative lg:block lg:h-8"
          >
            <li
              className="flex flex-col justify-center rounded-[7px] border border-dashed border-[var(--line-3)] px-2.5 py-1.5 text-[12.5px] lg:absolute lg:inset-y-0 lg:flex-row lg:items-center lg:py-0"
              style={{ left: pctLeft(8), width: pctWidth(8, 15.5) }}
            >
              <strong className="truncate font-medium text-[var(--ink)]">
                A border patrol may set out
              </strong>
              <span className="text-[12px] text-[var(--ink-3)] lg:sr-only">
                08:00–15:30 · every few weeks, a party of males heads quietly to
                the border
              </span>
            </li>
          </ol>

          {/* Storms */}
          <span className="mt-2 flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--ink-2)] lg:mt-0 lg:font-normal lg:text-[var(--ink-3)]">
            <CloudLightning
              className="h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            Storms
          </span>
          <ol
            aria-label="Storms"
            className="grid gap-1.5 lg:relative lg:block lg:h-8"
          >
            <li
              className="flex flex-col justify-center rounded-[7px] border border-[var(--rain)]/40 bg-[var(--rain)]/10 px-2.5 py-1.5 text-[12.5px] lg:absolute lg:inset-y-0 lg:flex-row lg:items-center lg:py-0"
              style={{ left: pctLeft(12.5), width: pctWidth(12.5, 19) }}
            >
              <strong className="truncate font-medium text-[var(--rain)]">
                Thunderstorms most likely
              </strong>
              <span className="text-[12px] text-[var(--ink-3)] lg:sr-only">
                12:30–19:00 · roughly two-thirds of rain falls in the afternoon
              </span>
            </li>
          </ol>

          {/* Hour ticks (desktop) */}
          <span className="hidden lg:block" aria-hidden="true" />
          <div
            className="relative mt-1 hidden h-4 lg:block"
            aria-hidden="true"
          >
            {TIMELINE_HOURS.map((h) => (
              <span
                key={h}
                className="absolute -translate-x-1/2 font-mono text-[11.5px] text-[var(--ink-3)] tabular-nums"
                style={{ left: pctLeft(h) }}
              >
                {String(h).padStart(2, "0")}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Rainy seasons + Recipe 2 Bklit BarChart */}
      <div className="mt-12 grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.25fr)] lg:gap-10">
        <div className="grid max-w-[65ch] gap-4">
          <h3 className="text-[17px] font-medium text-[var(--ink)]">
            Rainy seasons
          </h3>
          <p className="text-[15.5px] leading-[1.65] text-[var(--ink-2)]">
            Kibale receives two wet peaks—March to May and September to
            November—with drier spells between them. In the default forest, ripe
            fruit follows Ngogo&rsquo;s 20-year field record year by year (see{" "}
            <a
              href="#field-data"
              className="about-link text-[var(--ink)] underline decoration-[var(--line-3)] underline-offset-[3px]"
            >
              Field data
            </a>
            ).
          </p>
          <p className="text-[15.5px] leading-[1.65] text-[var(--ink-2)]">
            Figs fruit asynchronously on individual schedules, keeping fallback
            crops available when seasonal fruit trees drop off.
          </p>
          <dl className="mt-2 flex gap-8 border-t border-[var(--line)] pt-4 text-[13px] text-[var(--ink-3)]">
            <div>
              <dd className="font-mono text-[26px] font-medium leading-[1.1] tracking-[-0.02em] text-[var(--ink)] tabular-nums">
                15 °C
              </dd>
              <dt className="mt-1">at dawn</dt>
            </div>
            <div>
              <dd className="font-mono text-[26px] font-medium leading-[1.1] tracking-[-0.02em] text-[var(--ink)] tabular-nums">
                24 °C
              </dd>
              <dt className="mt-1">after lunch</dt>
            </div>
          </dl>
        </div>

        <figure className="about-panel p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[13px]">
            <figcaption className="font-medium text-[var(--ink)]">
              Kibale monthly rainfall (mm)
            </figcaption>
            <div className="flex flex-wrap items-center gap-4 text-[12px] text-[var(--ink-3)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--rain)]" />
                Wet season (hatched)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-[2px] bg-white/25" />
                Drier spell
              </span>
            </div>
          </div>

          <div className="about-well min-w-0 p-3">
            <div className="overflow-x-auto">
              <div className="min-w-[440px]">
                <BarChart
                  data={KIBALE_RAINFALL}
                  xDataKey="month"
                  aspectRatio="16 / 9"
                  barGap={0.22}
                  stacked
                  margin={{ top: 44, right: 20, bottom: 32, left: 42 }}
                  animationDuration={MOTION_TOKENS.durations.chartMs}
                >
                  <PatternPreset
                    id="about-wet-hatch"
                    preset="diagonal-up"
                    color="#0a0a0b"
                    opacity={0.35}
                  />
                  <Grid
                    horizontal
                    numTicksRows={4}
                    highlightRowValues={[150]}
                    highlightRowStroke="var(--rain)"
                    highlightRowStrokeDasharray="3 4"
                    highlightRowStrokeOpacity={0.55}
                  />
                  <ReferenceArea
                    x1="Mar"
                    x2="May"
                    fill="var(--rain)"
                    fillOpacity={0.07}
                    stroke="var(--rain)"
                    strokeStyle="dashed"
                  />
                  <ReferenceArea
                    x1="Sep"
                    x2="Nov"
                    fill="var(--rain)"
                    fillOpacity={0.07}
                    stroke="var(--rain)"
                    strokeStyle="dashed"
                  />
                  <Bar
                    dataKey="dryMm"
                    fill="rgba(255, 255, 255, 0.22)"
                    lineCap="round"
                  />
                  <Bar
                    dataKey="wetMm"
                    fill="var(--rain)"
                    pattern="url(#about-wet-hatch)"
                    lineCap="round"
                  />
                  <ChartCallout
                    x="Sep"
                    y={155}
                    label="Starts Sep 28"
                    direction="up-right"
                    flip
                    marker="diamond"
                    color="var(--gold)"
                  />
                  <BarXAxis showAllLabels />
                  <YAxis numTicks={4} formatValue={(v) => `${Math.round(v)}`} />
                  <ChartTooltip
                    showCrosshair={false}
                    rows={(point) => {
                      const row = point as unknown as KibaleRainRow;
                      return [
                        {
                          color:
                            row.season === "Wet season"
                              ? "var(--rain)"
                              : "rgba(255,255,255,0.45)",
                          label: row.fullMonth,
                          value: `${row.mm} mm`,
                        },
                        {
                          color: "var(--ink-3)",
                          label: "Season",
                          value: row.season,
                        },
                      ];
                    }}
                  />
                </BarChart>
              </div>
            </div>
          </div>

          <p className="mt-3 text-[13px] leading-[1.5] text-[var(--ink-3)]">
            A simulated year receives roughly 1,500–1,700 mm following this
            monthly profile. Every new forest opens at 06:30 on 28 September,
            inside the second rains.
          </p>

          <DataTableDisclosure
            label="Show monthly rainfall numbers"
            headers={["Month", "Rainfall (mm)", "Season", "Note"]}
            rows={KIBALE_RAINFALL.map((r) => [
              r.fullMonth,
              String(r.mm),
              r.season,
              r.isStart ? "Simulation start (Sep 28 · 06:30)" : "—",
            ])}
          />
        </figure>
      </div>

      <div className="mt-12 grid grid-cols-1 gap-6 md:grid-cols-2">
        <FigureFrame
          src={ABOUT_IMAGES.night}
          width={1600}
          height={1000}
          title="Night"
          alt="The forest at night from above, following Dembiri, who is labelled nesting in a tree crown. His Overview on the right reads Nesting · 3 h, Calm, In nest. The field log on the left lists the day's events."
          captionText="Dembiri in his night nest; his Overview shows he has been nesting for three hours."
          caption="Dembiri in his night nest; his Overview shows he has been nesting for three hours."
          onZoom={onZoom}
        />
        <FigureFrame
          src={ABOUT_IMAGES.storm}
          width={1600}
          height={1000}
          title="A storm"
          alt="A heavy storm in the close view: rain streaks across the forest floor and Dembiri sits hunched, resting, with a pill reading Following Dembiri. The field log reports that a thunderstorm broke over the forest."
          captionText="Dembiri sits hunched in heavy rain, waiting it out. The field log records the thunderstorm."
          caption="Dembiri sits hunched in heavy rain, waiting it out. The field log records the thunderstorm."
          onZoom={onZoom}
        />
      </div>
    </section>
  );
}
