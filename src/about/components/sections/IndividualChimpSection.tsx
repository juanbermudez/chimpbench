import { ArrowRight, Crown } from "lucide-react";
import { useState } from "react";
import {
  Legend,
  LegendItem,
  LegendLabel,
  LegendMarker,
  LegendProgress,
  LegendValue,
} from "@/components/charts/legend";
import { Ring } from "@/components/charts/ring";
import { RingCenter } from "@/components/charts/ring-center";
import { RingChart } from "@/components/charts/ring-chart";
import { RingGrid } from "@/components/charts/ring-grid";
import { FigureFrame, type LightboxImagePayload } from "@/components/media/FigureFrame";
import { DataTableDisclosure } from "@/components/ui/DataTableDisclosure";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { ABOUT_IMAGES } from "@/data/assets";
import {
  KORUZA_BONDS,
  KORUZA_DRIVES,
  KORUZA_PERSONALITY,
  KORUZA_RANK,
  KORUZA_SKILLS,
} from "@/data/research-metrics";
import { MOTION_TOKENS } from "@/lib/motion-tokens";

interface IndividualChimpSectionProps {
  onZoom: (payload: LightboxImagePayload) => void;
}

const MOODS = [
  { label: "calm", active: true },
  { label: "excited", active: false },
  { label: "playful", active: false },
  { label: "fearful", active: false },
  { label: "aggressive", active: false },
  { label: "distressed", active: false },
] as const;

export function IndividualChimpSection({ onZoom }: IndividualChimpSectionProps) {
  const [hoveredDrive, setHoveredDrive] = useState<number | null>(null);

  return (
    <section
      id="chimp"
      aria-labelledby="h-chimp"
      className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
    >
      <SectionHeader
        id="h-chimp"
        eyebrow="Internal state · what each chimp feels"
        title="Inside a single chimp"
        lead="Each chimp tracks simple internal needs—hunger, energy, thirst, sleep, stress, and social need—plus rank, family, and private memory. It is not cell-for-cell biology; it is a live state vector that makes every minute feel different for every chimp."
      />

      <div className="grid gap-6">
        <FigureFrame
          src={ABOUT_IMAGES.closeParty}
          width={1600}
          height={1000}
          title="Close view"
          alt="Close view on the forest floor, following Dembiri, an adolescent West male, as he rests beside Nkeru, who is drinking; both are labelled and ringed in the West color. The panel on the right shows Dembiri's Overview: one state line, Resting · 2 min, Calm, then his needs, personality, skills and recent episodes, such as pant-grunting to Nkeru and being groomed by Ugazi."
          captionText="Following Dembiri, a young West male, resting next to Nkeru. His Overview opens with what he is doing and his mood, then his needs, personality, skills, and recent episodes. Press C in the app for this view."
          caption={
            <>
              Following Dembiri, a young West male, resting next to Nkeru. His
              Overview opens with one line—what he&rsquo;s doing and his
              mood—then his needs, personality, skills, and recent episodes.
              Press <strong className="text-[var(--ink)]">C</strong> in the app
              for this view.
            </>
          }
          onZoom={onZoom}
        />

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <FigureFrame
            src={ABOUT_IMAGES.follow}
            width={800}
            height={1000}
            title="Following one chimp"
            alt="The forest from above with Tavuni in the centre, labelled foraging, in the crown of a tree carrying red fruit. A pill at the bottom reads Following Tavuni, and a scale bar marks 10 m."
            captionText="Select a chimp and the camera stays on it as it moves. Here Tavuni forages in a fruiting tree; the scale bar marks 10 m."
            caption="Select a chimp and the camera stays on it as it moves. Here Tavuni forages in a fruiting tree; the bar marks 10 m."
            onZoom={onZoom}
          />
          <FigureFrame
            src={ABOUT_IMAGES.communityPanel}
            width={800}
            height={1000}
            title="A community and its members"
            alt="The community panel beside the forest: the three communities with West selected, its alpha Tavuni, a list of its current parties (travelling, foraging and social, with their members and sizes) and a grid of member tiles ordered by rank, each with a name, sex and age."
            captionText="The selected community's alpha, its current parties and what each is doing, and one tile per member ordered by rank."
            caption="The selected community's alpha, its current parties and what each is doing, and one tile per member, ordered by rank."
            onZoom={onZoom}
          />
        </div>

        {/* Koruza Live Inspector Panel */}
        <article
          className="about-panel overflow-hidden"
          aria-label="Example chimp card: Koruza"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-[var(--line)] px-5 py-5 sm:px-6">
            <div className="min-w-0">
              <h3 className="text-[22px] font-medium tracking-[-0.02em] text-[var(--ink)]">
                Koruza
              </h3>
              <div className="mt-1 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[13.5px] text-[var(--ink-3)]">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 rounded-full bg-[var(--west)]"
                    aria-hidden="true"
                  />
                  West community
                </span>
                <span>Adult male, 24</span>
                <span className="tabular-nums">Rank 3 of 8 males</span>
              </div>
            </div>
            <span className="inline-flex h-7 items-center rounded-[7px] border border-[var(--line-2)] bg-[var(--well)] px-2.5 text-[13px] text-[var(--ink-2)]">
              Right now: grooming Mbelo
            </span>
          </div>

          {/* Recipe 1: Body drives RingChart + synced Legend */}
          <div className="border-b border-[var(--line)] px-5 py-6 sm:px-6">
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
              <div className="max-w-[65ch]">
                <h4 className="text-[14px] font-medium text-[var(--ink)]">
                  Internal body signals
                </h4>
                <p className="mt-0.5 text-[13.5px] text-[var(--ink-3)]">
                  Needs rise and fall all day and feed straight into the
                  decision model. Hover a ring or row to inspect Koruza.
                </p>
              </div>
              <span className="font-mono text-[12px] text-[var(--ink-3)] tabular-nums">
                0–100 scale
              </span>
            </div>

            <div className="grid grid-cols-1 items-center gap-6 lg:grid-cols-[290px_minmax(0,1fr)]">
              <div className="mx-auto flex min-h-[280px] w-full max-w-[290px] items-center justify-center">
                <RingChart
                  data={KORUZA_DRIVES}
                  size={280}
                  strokeWidth={11}
                  ringGap={4}
                  baseInnerRadius={42}
                  startAngle={(-3 * Math.PI) / 4}
                  endAngle={(3 * Math.PI) / 4}
                  hoveredIndex={hoveredDrive}
                  onHoverChange={setHoveredDrive}
                  enterTransition={MOTION_TOKENS.springs.ring}
                >
                  <RingGrid ticks={4} showSpokes showLabels />
                  {KORUZA_DRIVES.map((drive, idx) => (
                    <Ring
                      key={drive.label}
                      index={idx}
                      lineCap="round"
                      showGlow
                    />
                  ))}
                  <RingCenter
                    defaultLabel="Drive sum"
                    suffix={hoveredDrive === null ? "" : "%"}
                    valueClassName="font-mono text-[22px] font-medium tabular-nums text-[var(--ink)]"
                    labelClassName="text-[11px] text-[var(--ink-3)]"
                  />
                </RingChart>
              </div>

              <div className="min-w-0">
                <Legend
                  items={KORUZA_DRIVES}
                  hoveredIndex={hoveredDrive}
                  onHoverChange={setHoveredDrive}
                  className="grid grid-cols-1 gap-1.5 sm:grid-cols-2"
                >
                  <LegendItem className="border border-transparent hover:border-[var(--line-2)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <LegendMarker className="h-2.5 w-2.5 shrink-0 rounded-full" />
                        <LegendLabel className="truncate text-[13.5px] font-medium text-[var(--ink)]" />
                      </span>
                      <LegendValue
                        showPercentage={false}
                        formatValue={(v) => `${v}%`}
                        className="font-mono text-[13px] tabular-nums text-[var(--ink-2)]"
                      />
                    </div>
                    <LegendProgress height="h-1" trackClassName="mt-1.5" />
                  </LegendItem>
                </Legend>

                <DataTableDisclosure
                  label="Show Koruza's body drives table"
                  headers={["Drive", "Current level", "Biological role"]}
                  rows={KORUZA_DRIVES.map((d) => [d.label, `${d.value}%`, d.note])}
                />
              </div>
            </div>
          </div>

          {/* Personality, Skills, Rank, Family, Friends & Rivals */}
          <div className="grid grid-cols-1 divide-y divide-[var(--line)] md:grid-cols-2 lg:grid-cols-3 lg:divide-y-0">
            <section
              className="grid content-start gap-3 border-[var(--line)] p-5 sm:p-6 lg:border-r lg:border-b"
              aria-label="Mood and personality"
            >
              <h4 className="text-[13.5px] font-medium text-[var(--ink)]">
                Mood &amp; personality
              </h4>
              <p className="text-[13.5px] leading-[1.5] text-[var(--ink-3)]">
                Mood shifts with events. Personality is fixed at birth.
              </p>
              <div className="flex flex-wrap gap-1.5">
                {MOODS.map((m) => (
                  <span
                    key={m.label}
                    className={`inline-flex h-6 items-center rounded-[6px] border px-2 text-[12.5px] ${
                      m.active
                        ? "border-[var(--line-3)] bg-[var(--surface-2)] text-[var(--ink)]"
                        : "border-[var(--line-2)] text-[var(--ink-3)]"
                    }`}
                  >
                    {m.label}
                  </span>
                ))}
              </div>
              <div className="mt-1 grid gap-2">
                {KORUZA_PERSONALITY.map((item) => (
                  <div
                    key={item.label}
                    className="grid grid-cols-[74px_minmax(0,1fr)] items-center gap-2.5 text-[13px] text-[var(--ink-2)]"
                  >
                    <span>{item.label}</span>
                    <div className="relative h-px bg-[var(--line-3)]">
                      <span
                        className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--ink)] ring-[3px] ring-[var(--surface)]"
                        style={{ left: `${item.value * 100}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section
              className="grid content-start gap-3 border-[var(--line)] p-5 sm:p-6 lg:border-r lg:border-b"
              aria-label="Skills"
            >
              <h4 className="text-[13.5px] font-medium text-[var(--ink)]">
                Skills
              </h4>
              <p className="text-[13.5px] leading-[1.5] text-[var(--ink-3)]">
                Grow with practice: play builds climbing, feeding builds
                foraging, hunts build hunting.
              </p>
              <div className="mt-1 grid gap-2.5">
                {KORUZA_SKILLS.map((skill) => (
                  <div
                    key={skill.label}
                    className="grid grid-cols-[74px_minmax(0,1fr)_34px] items-center gap-2.5 text-[13px] text-[var(--ink-2)]"
                  >
                    <span>{skill.label}</span>
                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--line-2)]">
                      <div
                        className="h-full rounded-full bg-[var(--ink-2)]"
                        style={{ width: `${skill.value * 100}%` }}
                      />
                    </div>
                    <span className="text-right font-mono text-[12px] text-[var(--ink-3)] tabular-nums">
                      {Math.round(skill.value * 100)}
                    </span>
                  </div>
                ))}
              </div>
            </section>

            <section
              className="grid content-start gap-3 border-[var(--line)] p-5 sm:p-6 lg:border-b"
              aria-label="Rank"
            >
              <h4 className="text-[13.5px] font-medium text-[var(--ink)]">
                Rank
              </h4>
              <p className="text-[13.5px] leading-[1.5] text-[var(--ink-3)]">
                Males climb by winning contests. The top male is the{" "}
                <strong className="text-[var(--ink-2)]">alpha</strong>.
              </p>
              <ol className="grid gap-1">
                {KORUZA_RANK.map((entry) => (
                  <li
                    key={entry.name}
                    className={`grid h-7 grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-[6px] px-2 text-[13px] ${
                      entry.isMe
                        ? "bg-[var(--surface-2)] text-[var(--ink)] ring-1 ring-inset ring-[var(--line-3)]"
                        : "text-[var(--ink-3)]"
                    }`}
                  >
                    <span className="font-mono text-[12px] tabular-nums">
                      {entry.rank}
                    </span>
                    <span className="truncate">{entry.name}</span>
                    <span className="text-[12px] text-[var(--ink-3)]">
                      {entry.isAlpha ? (
                        <Crown
                          className="h-3.5 w-3.5 text-[var(--gold)]"
                          aria-label="alpha"
                        />
                      ) : (
                        entry.note
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            </section>

            <section
              className="grid content-start gap-3 border-[var(--line)] p-5 sm:p-6 lg:border-r"
              aria-label="Family"
            >
              <h4 className="text-[13.5px] font-medium text-[var(--ink)]">
                Family
              </h4>
              <p className="text-[13.5px] leading-[1.5] text-[var(--ink-3)]">
                Mom and siblings matter most. Genetic sire is tracked by the
                engine, but no chimp knows who its father is.
              </p>
              <svg
                viewBox="0 0 200 104"
                role="img"
                aria-label="Family tree: mother Fumbira, the top-ranked West female, and her three offspring Koruza, Rukaso and Oyaku."
                className="block h-auto w-full max-w-[220px]"
              >
                <g
                  fill="none"
                  stroke="rgba(255,255,255,0.22)"
                  strokeWidth="1.2"
                >
                  <path d="M8 22 V70 M8 44 H96 V70 M96 44 H170 V70" />
                  <path d="M112 14 H150" strokeDasharray="2 4" />
                </g>
                <g fontFamily="var(--sans)" fontSize="13">
                  <circle cx="8" cy="14" r="5.5" fill="#a9a9b0" />
                  <text x="20" y="18.5" fill="#a9a9b0">
                    Fumbira, mom
                  </text>
                  <circle
                    cx="162"
                    cy="14"
                    r="7"
                    fill="#101012"
                    stroke="#87878e"
                    strokeDasharray="2 3"
                  />
                  <text
                    x="162"
                    y="18"
                    textAnchor="middle"
                    fill="#87878e"
                    fontSize="10.5"
                  >
                    ?
                  </text>
                  <text
                    x="162"
                    y="38"
                    textAnchor="middle"
                    fill="#87878e"
                    fontSize="11.5"
                  >
                    dad
                  </text>
                  <circle cx="8" cy="76" r="6" fill="#ea8b60" />
                  <text x="2" y="98" fill="#f2f2f3" fontWeight="500">
                    Koruza
                  </text>
                  <circle cx="96" cy="76" r="5" fill="#a9a9b0" />
                  <text x="96" y="98" fill="#a9a9b0" textAnchor="middle">
                    Rukaso
                  </text>
                  <circle cx="170" cy="76" r="4.5" fill="#a9a9b0" />
                  <text x="170" y="98" fill="#a9a9b0" textAnchor="middle">
                    Oyaku
                  </text>
                </g>
              </svg>
            </section>

            <section
              className="grid content-start gap-3 border-[var(--line)] p-5 sm:p-6 md:col-span-1 lg:col-span-2"
              aria-label="Friends and rivals"
            >
              <h4 className="text-[13.5px] font-medium text-[var(--ink)]">
                Friends &amp; rivals
              </h4>
              <p className="max-w-[60ch] text-[13.5px] leading-[1.5] text-[var(--ink-3)]">
                Grooming and coalition support build bonds. Unreconciled fights
                leave tension that fades over weeks, faster if rivals reconcile.
              </p>
              <ul className="grid gap-3">
                {KORUZA_BONDS.map((rel) => (
                  <li key={rel.name} className="grid gap-1.5 text-[13px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--ink-2)]">
                        {rel.name}
                      </span>
                      <span className="text-[var(--ink-3)]">{rel.role}</span>
                    </div>
                    <div className="flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-[var(--line-2)]">
                      <div
                        className="h-full rounded-full bg-[var(--ink-2)]"
                        style={{ width: `${rel.bond * 100}%` }}
                      />
                      {rel.tension > 0 ? (
                        <div
                          className="h-full rounded-full bg-[var(--rival)]"
                          style={{ width: `${rel.tension * 100}%` }}
                        />
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="flex gap-4 text-[12px] text-[var(--ink-3)]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-1 w-2.5 rounded-full bg-[var(--ink-2)]" />
                  bond
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-1 w-2.5 rounded-full bg-[var(--rival)]" />
                  tension
                </span>
              </div>
            </section>
          </div>

          {/* Memory & LadybugDB Graph Consolidation */}
          <div className="grid gap-4 border-t border-[var(--line)] px-5 py-6 sm:px-6">
            <div className="max-w-[65ch]">
              <h4 className="text-[14px] font-medium text-[var(--ink)]">
                Memory &amp; LadybugDB world model
              </h4>
              <p className="mt-1 text-[13.5px] leading-[1.55] text-[var(--ink-3)]">
                A small model should not have to store &ldquo;that fig tree was
                empty two hours ago&rdquo; inside its weights. In the browser,
                events roll into short summaries. In our{" "}
                <span className="font-mono text-[12.5px]">v8–v10</span> runs,
                each chimp also keeps its own{" "}
                <span className="text-[var(--gold-2)]">LadybugDB</span> graph (
                <span className="font-mono text-[12.5px]">
                  Place · Peer · Episode · PolicyRule
                </span>
                ) that consolidates overnight during sleep.
              </p>
            </div>

            <div className="grid grid-cols-1 items-stretch gap-3 lg:grid-cols-[1fr_20px_1fr_20px_1fr]">
              <div className="about-well grid content-start gap-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-[13.5px] font-medium text-[var(--ink)]">
                    Recent moments
                  </strong>
                  <span className="font-mono text-[11.5px] text-[var(--ink-3)]">
                    live episodes
                  </span>
                </div>
                <ul className="grid gap-1 text-[13px] leading-[1.45] text-[var(--ink-2)]">
                  <li>
                    <span className="text-[var(--ink-3)]">Just now:</span>{" "}
                    started grooming Mbelo
                  </li>
                  <li>
                    <span className="text-[var(--ink-3)]">2 h ago:</span> lost a
                    contest with Sanaki
                  </li>
                  <li>
                    <span className="text-[var(--ink-3)]">5 h ago:</span> heard
                    strangers to the east
                  </li>
                </ul>
              </div>

              <div className="hidden items-center justify-center text-[var(--ink-3)] lg:flex">
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </div>

              <div className="about-well grid content-start gap-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-[13.5px] font-medium text-[var(--ink)]">
                    Monthly summaries
                  </strong>
                  <span className="font-mono text-[11.5px] text-[var(--ink-3)]">
                    rolling year
                  </span>
                </div>
                <p className="text-[13px] leading-[1.45] text-[var(--ink-2)]">
                  <span className="text-[var(--ink-3)]">Last month:</span>{" "}
                  groomed most with Mbelo; backed by Rukaso 6 times; reconciled
                  with Sanaki twice.
                </p>
              </div>

              <div className="hidden items-center justify-center text-[var(--ink-3)] lg:flex">
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </div>

              <div className="about-well grid content-start gap-2 border-[var(--gold-3)]/45 p-4">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-[13.5px] font-medium text-[var(--gold-2)]">
                    LadybugDB graph (v8–v10)
                  </strong>
                  <span className="font-mono text-[11.5px] text-[var(--ink-3)]">
                    Cypher sleep pass
                  </span>
                </div>
                <p className="text-[13px] leading-[1.45] text-[var(--ink-2)]">
                  Updates <span className="font-mono text-[12px]">Place</span>{" "}
                  fruit reliability,{" "}
                  <span className="font-mono text-[12px]">Peer</span> trust &amp;
                  threat edges, and learned{" "}
                  <span className="font-mono text-[12px]">PolicyRule</span>{" "}
                  priors fed directly into{" "}
                  <span className="font-mono text-[12px]">d1-Omni-2B</span>.
                </p>
              </div>
            </div>
          </div>
        </article>

        <p className="max-w-[65ch] text-[14px] text-[var(--ink-3)]">
          When a decision model picks for a chimp, it receives a strict
          first-person slice of this state: internal drives, nearby peers and
          trees, and relevant memory lines.
        </p>
      </div>
    </section>
  );
}
