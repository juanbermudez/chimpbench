import {
  AlertTriangle,
  Apple,
  CloudLightning,
  Crown,
  FlaskConical,
  Sun,
  TreePine,
  Volume2,
} from "lucide-react";
import { Bar } from "@/components/charts/bar";
import { BarChart } from "@/components/charts/bar-chart";
import { BarXAxis } from "@/components/charts/bar-x-axis";
import { ChartCallout } from "@/components/charts/chart-callout";
import { Grid } from "@/components/charts/grid";
import { PatternPreset } from "@/components/charts/pattern-preset";
import { ChartTooltip } from "@/components/charts/tooltip/chart-tooltip";
import { YAxis } from "@/components/charts/y-axis";
import { FigureFrame, type LightboxImagePayload } from "@/components/media/FigureFrame";
import { DataTableDisclosure } from "@/components/ui/DataTableDisclosure";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { ABOUT_IMAGES } from "@/data/assets";
import { THREAT_ECOLOGY, type ThreatEcologyRow } from "@/data/research-metrics";
import { MOTION_TOKENS } from "@/lib/motion-tokens";

interface SocietyExperimentsSectionProps {
  onZoom: (payload: LightboxImagePayload) => void;
}

export function SocietyExperimentsSection({
  onZoom,
}: SocietyExperimentsSectionProps) {
  return (
    <>
      {/* Society Section */}
      <section
        id="society"
        aria-labelledby="h-society"
        className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
      >
        <SectionHeader
          id="h-society"
          eyebrow="Group behavior"
          title="What happens when the whole group runs"
          lead="Every chimp acts on its own internal state and memory, with no central planner. Dominance ladders, alliances, fission-fusion parties, and border retreats unfold as the whole population interacts in the same forest."
        />

        <ul className="grid grid-cols-1 gap-x-10 md:grid-cols-2">
          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <g fill="rgba(255,255,255,0.12)">
                <rect x="46" y="16" width="118" height="11" rx="5.5" />
                <rect x="46" y="38" width="98" height="11" rx="5.5" />
                <rect x="46" y="60" width="78" height="11" rx="5.5" />
                <rect x="46" y="82" width="58" height="11" rx="5.5" />
              </g>
              <g fill="#a9a9b0">
                <circle cx="57" cy="21.5" r="3.5" />
                <circle cx="57" cy="65.5" r="3.5" />
                <circle cx="57" cy="87.5" r="3.5" />
              </g>
              <circle cx="57" cy="43.5" r="4" fill="#ea8b60" />
              <path
                d="m20 17 4 3.5 4-6 4 6 4-3.5-1.6 9h-12.8Z"
                fill="none"
                stroke="#e2bf79"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />
              <path
                d="M180 60 V30 M174 36 l6-6 6 6"
                fill="none"
                stroke="#87878e"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Rank and alphas
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              Males rise by winning contests scored with Elo ratings (
              <a
                className="about-cite"
                href="https://doi.org/10.1016/j.anbehav.2011.07.016"
              >
                Neumann et al. 2011
              </a>
              ), and subordinates greet superiors with a{" "}
              <strong className="text-[var(--ink)]">pant-grunt</strong>. Females
              queue by age and tenure (
              <a
                className="about-cite"
                href="https://pmc.ncbi.nlm.nih.gov/articles/PMC5064376/"
              >
                Foerster et al. 2016
              </a>
              ).
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <path
                d="M56 30 L100 78 L142 30 Z"
                fill="none"
                stroke="#a9a9b0"
                strokeWidth="3"
                strokeLinejoin="round"
              />
              <path
                d="M142 30 L178 74"
                stroke="#ef7266"
                strokeWidth="1.6"
                strokeDasharray="4 4"
                strokeLinecap="round"
              />
              <g fill="#ea8b60">
                <circle cx="56" cy="30" r="8" />
                <circle cx="100" cy="78" r="8" />
                <circle cx="142" cy="30" r="8" />
                <circle cx="178" cy="74" r="6" opacity="0.7" />
              </g>
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Alliances
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              Chimps who groom each other, back each other up, and share meat
              become <strong className="text-[var(--ink)]">allies</strong>. When
              a friend gets charged, allies can intervene—letting a smaller male
              topple a stronger rival.
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <g fill="none" stroke="rgba(255,255,255,0.18)">
                <circle cx="36" cy="52" r="20" />
                <circle cx="100" cy="52" r="20" />
                <circle cx="164" cy="52" r="20" />
              </g>
              <g
                transform="translate(24 40)"
                fill="none"
                stroke="#ef7266"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M13 2 4 14h7l-1 8 9-12h-7Z" />
              </g>
              <g
                transform="translate(88 40)"
                fill="none"
                stroke="#87878e"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 9l7 7 7-7" />
                <path d="M5 4l7 7 7-7" opacity="0.5" />
              </g>
              <g
                transform="translate(152 40)"
                fill="none"
                stroke="#f2f2f3"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 20s-7.5-4.6-9-9.3C2 7.4 4.3 4.5 7.4 4.5c2 0 3.4 1.2 4.6 2.8 1.2-1.6 2.6-2.8 4.6-2.8 3.1 0 5.4 2.9 4.4 6.2-1.5 4.7-9 9.3-9 9.3Z" />
              </g>
              <g
                fill="none"
                stroke="#6f6f76"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M61 52h13m-4-4 4 4-4 4M125 52h13m-4-4 4 4-4 4" />
              </g>
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Fights and making up
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              Most conflicts are charges and bluffs. Afterwards, rivals often
              reconcile and bystanders console the loser (
              <a
                className="about-cite"
                href="https://doi.org/10.1007/s10329-004-0082-z"
              >
                Kutsukake &amp; Castles 2004
              </a>
              ). Unpatched fights leave tension modeled on relationship value
              and compatibility (
              <a
                className="about-cite"
                href="https://doi.org/10.1111/j.1439-0310.2008.01527.x"
              >
                Fraser, Schino &amp; Aureli 2008
              </a>
              ).
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <circle
                cx="58"
                cy="52"
                r="38"
                fill="rgba(234,139,96,0.08)"
                stroke="#ea8b60"
                strokeWidth="1.4"
              />
              <circle
                cx="156"
                cy="36"
                r="27"
                fill="rgba(119,182,225,0.08)"
                stroke="#77b6e1"
                strokeWidth="1.4"
              />
              <circle
                cx="150"
                cy="84"
                r="16"
                fill="rgba(226,141,174,0.08)"
                stroke="#e28dae"
                strokeWidth="1.4"
              />
              <path
                d="M84 22 C100 36 102 60 90 80"
                fill="none"
                stroke="#f2f2f3"
                strokeWidth="1.4"
                strokeDasharray="1 6"
                strokeLinecap="round"
              />
              <g fill="#f2f2f3">
                <circle cx="93" cy="36" r="2.8" />
                <circle cx="97" cy="46" r="2.8" />
                <circle cx="98" cy="56" r="2.8" />
              </g>
              <g
                fill="none"
                stroke="#77b6e1"
                strokeWidth="1.8"
                strokeLinecap="round"
              >
                <path d="M122 42 q-5 6 0 12" />
                <path d="M116 38 q-8 10 0 20" opacity="0.6" />
              </g>
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Territories and patrols
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              Every few weeks, a silent line of males patrols the border (
              <a
                className="about-cite"
                href="https://sites.lsa.umich.edu/mitani/wp-content/uploads/sites/152/2014/08/watts_and_mitani_2001.pdf"
              >
                Watts &amp; Mitani 2001
              </a>
              ). Meeting strangers, they weigh numerical odds; most encounters
              are auditory only (
              <a
                className="about-cite"
                href="https://doi.org/10.1016/j.anbehav.2011.11.004"
              >
                Wilson et al. 2012
              </a>
              ).
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <path
                d="M0 30 C20 22 36 34 56 26 C76 18 92 32 112 24 C132 16 150 30 170 22 C184 18 194 22 200 24"
                fill="none"
                stroke="rgba(255,255,255,0.2)"
                strokeWidth="1.4"
              />
              <g fill="#a9a9b0">
                <ellipse cx="124" cy="18" rx="8" ry="5" />
                <circle cx="133" cy="13" r="3.6" />
              </g>
              <path
                d="M116 19 C108 24 106 34 110 42"
                fill="none"
                stroke="#a9a9b0"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <g fill="#ea8b60">
                <circle cx="56" cy="86" r="6" />
                <circle cx="104" cy="92" r="6" />
                <circle cx="160" cy="84" r="6" />
              </g>
              <g fill="none" stroke="#6f6f76" strokeWidth="1.8" strokeLinecap="round">
                <path d="M62 80 L112 40M105 84 L120 44M156 78 L130 42" />
              </g>
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Hunting and sharing
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              When several males spot red colobus monkeys, a hunt can start.
              More hunters lift capture odds, matching Ngogo (
              <a
                className="about-cite"
                href="https://sites.lsa.umich.edu/mitani/wp-content/uploads/sites/152/2014/08/mitani_and_watts_1999.pdf"
              >
                Mitani &amp; Watts 1999
              </a>
              ). Meat is shared with allies and kin who beg.
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <g fill="none" stroke="rgba(255,255,255,0.22)" strokeWidth="1.2">
                <path d="M100 24 V42 H44 V60 M100 42 V60 M100 42 H156 V60" />
              </g>
              <circle cx="100" cy="18" r="7.5" fill="#77b6e1" />
              <g fill="#77b6e1">
                <circle cx="44" cy="68" r="6.5" />
                <circle cx="100" cy="68" r="5" />
                <circle cx="156" cy="68" r="3.8" />
              </g>
              <g fill="none" stroke="#6f6f76" strokeWidth="1.8" strokeLinecap="round">
                <path d="M52 84 H92 M108 84 H148" />
              </g>
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Babies and families
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              Infants nurse until age 4–5, with ~5-year interbirth intervals (
              <a
                className="about-cite"
                href="https://pubmed.ncbi.nlm.nih.gov/9155740/"
              >
                Wallis 1997
              </a>
              ). Age-specific mortality follows Ngogo (
              <a
                className="about-cite"
                href="https://pmc.ncbi.nlm.nih.gov/articles/PMC5526083/"
              >
                Wood et al. 2017
              </a>
              ), and older siblings can adopt orphans.
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <circle
                cx="52"
                cy="54"
                r="36"
                fill="rgba(226,141,174,0.08)"
                stroke="#e28dae"
                strokeWidth="1.4"
              />
              <circle
                cx="150"
                cy="54"
                r="36"
                fill="rgba(119,182,225,0.08)"
                stroke="#77b6e1"
                strokeWidth="1.4"
              />
              <path
                d="M58 44 C86 18 118 18 140 44"
                fill="none"
                stroke="#f2f2f3"
                strokeWidth="1.4"
                strokeDasharray="3 5"
                strokeLinecap="round"
              />
              <path
                d="M132 40 l8 4 -1 -9"
                fill="none"
                stroke="#f2f2f3"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="56" cy="50" r="4.5" fill="#e28dae" />
              <circle cx="144" cy="58" r="4.5" fill="#e28dae" />
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Females change communities
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              In adolescence, most young females disperse to a neighboring
              community and start at the bottom of the female queue. Males
              remain in their natal community for life.
            </p>
          </li>

          <li className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-5 gap-y-1 border-t border-[var(--line)] py-6 sm:grid-cols-[126px_minmax(0,1fr)]">
            <svg
              viewBox="0 0 200 104"
              aria-hidden="true"
              className="row-span-2 block h-auto w-full rounded-[9px] border border-[var(--line)] bg-[var(--well)]"
            >
              <circle cx="60" cy="36" r="26" fill="rgba(255,255,255,0.09)" />
              <path
                d="M60 62 V80"
                stroke="rgba(255,255,255,0.18)"
                strokeWidth="3"
              />
              <g fill="#a9a9b0">
                <circle cx="48" cy="30" r="2.2" />
                <circle cx="62" cy="24" r="2.2" />
                <circle cx="72" cy="36" r="2.2" />
                <circle cx="54" cy="44" r="2.2" />
                <circle cx="68" cy="48" r="2.2" />
              </g>
              <g fill="#ea8b60">
                <circle cx="30" cy="88" r="4.5" />
                <circle cx="44" cy="92" r="4.5" />
                <circle cx="58" cy="88" r="4.5" />
                <circle cx="72" cy="92" r="4.5" />
                <circle cx="86" cy="88" r="4.5" />
                <circle cx="96" cy="94" r="3.5" />
              </g>
              <circle cx="152" cy="52" r="14" fill="rgba(255,255,255,0.09)" />
              <path
                d="M152 66 V80"
                stroke="rgba(255,255,255,0.18)"
                strokeWidth="3"
              />
              <g fill="#ea8b60">
                <circle cx="144" cy="90" r="4.5" />
                <circle cx="162" cy="90" r="4.5" />
              </g>
              <g
                transform="translate(140 6)"
                fill="none"
                stroke="#9aadc2"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M7 14h10.5a4 4 0 0 0 .6-8A6 6 0 0 0 6.6 7.2 3.5 3.5 0 0 0 7 14Z" />
                <path d="m8 17-1 3M12 17l-1 3M16 17l-1 3" />
              </g>
            </svg>
            <h3 className="text-[15px] font-medium text-[var(--ink)]">
              Food and weather
            </h3>
            <p className="text-[14px] leading-[1.6] text-[var(--ink-2)]">
              Communities split into{" "}
              <strong className="text-[var(--ink)]">parties</strong>—temporary
              subgroups that merge and fission all day around ripe crowns and
              allies. Heavy storms send chimps into sheltered rest.
            </p>
          </li>
        </ul>

        <div className="mt-10 grid grid-cols-1 gap-6 md:grid-cols-2">
          <FigureFrame
            src={ABOUT_IMAGES.societyKinship}
            width={1600}
            height={1000}
            title="Kinship"
            alt="The Society overlay, Kinship view: each West and East matriline drawn as a small tree, such as Fumbira's line with Koruza, Rukaso and Oyaku, plus founders and lone immigrants. A dashed line traces the genetic sire links of the alpha, Tavuni."
            captionText="Every matriline drawn as a tree; dashed lines trace genetic sires."
            caption="Every matriline as a tree; dashed lines trace genetic sires."
            onZoom={onZoom}
          />
          <FigureFrame
            src={ABOUT_IMAGES.societyDominance}
            width={1600}
            height={1000}
            title="Dominance"
            alt="The Society overlay, Dominance view: male and female ladders for West, East and North, each chimp with an Elo score bar; Tavuni tops West's males, followed by Mbelo, Koruza and Sanaki."
            captionText="Male and female ladders by Elo score, per community. Press T in the app."
            caption={
              <>
                Male and female ladders by Elo score, per community. Press{" "}
                <strong className="text-[var(--ink)]">T</strong> in the app.
              </>
            }
            onZoom={onZoom}
          />
        </div>
      </section>

      {/* Field Experiments Section */}
      <section
        id="experiments"
        aria-labelledby="h-experiments"
        className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
      >
        <SectionHeader
          id="h-experiments"
          eyebrow="Live tests"
          title="Field experiments"
          lead="Field scientists test wild chimps by hiding speakers in the bush or putting a fake snake on a trail. ChimpBench runs those same tests so you can watch how a custom decision model reacts in real time."
        />

        <ul className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
          {[
            {
              icon: Volume2,
              title: "Stranger call playback",
              desc: (
                <>
                  A hidden speaker plays an unfamiliar male&rsquo;s pant-hoot.
                  Do they advance, call back, or retreat? (
                  <a
                    className="about-cite"
                    href="https://doi.org/10.1006/anbe.2000.1706"
                  >
                    Wilson, Hauser &amp; Wrangham 2001
                  </a>
                  )
                </>
              ),
            },
            {
              icon: AlertTriangle,
              title: "Snake model",
              desc: (
                <>
                  A model viper placed on a travel path. Who spots it, keeps
                  distance, and gives alarm hoos? (
                  <a
                    className="about-cite"
                    href="https://doi.org/10.1016/j.cub.2011.11.053"
                  >
                    Crockford et al. 2012
                  </a>
                  )
                </>
              ),
            },
            {
              icon: Apple,
              title: "Fig feast",
              desc: "A large fig crop ripens at once for three days. Which parties converge on it first?",
            },
            {
              icon: CloudLightning,
              title: "Storm",
              desc: "An immediate downpour hits the forest. Most chimps shelter; a few males perform rain displays.",
            },
            {
              icon: Sun,
              title: "Drought",
              desc: "Three days of sharp fruit scarcity. Do foraging parties fragment?",
            },
            {
              icon: Crown,
              title: "Remove the alpha",
              desc: "The top male disappears. Watch coalitions reorganize to contest rank 1.",
            },
            {
              icon: TreePine,
              title: "Monkeys arrive",
              desc: (
                <>
                  A red colobus troop moves overhead, opening a hunting window. (
                  <a
                    className="about-cite"
                    href="https://sites.lsa.umich.edu/mitani/wp-content/uploads/sites/152/2014/08/watts_and_mitani_2002.pdf"
                  >
                    Watts &amp; Mitani 2002
                  </a>
                  )
                </>
              ),
            },
            {
              icon: FlaskConical,
              title: "Before and after",
              desc: "The Mind tab logs the decision distribution immediately before and after every perturbation.",
            },
          ].map((exp) => {
            const Icon = exp.icon;
            return (
              <li
                key={exp.title}
                className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-4 gap-y-1 border-t border-[var(--line)] py-5"
              >
                <Icon
                  className="mt-1 h-[18px] w-[18px] shrink-0 text-[var(--ink-2)]"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <h3 className="text-[15px] font-medium text-[var(--ink)]">
                    {exp.title}
                  </h3>
                  <p className="mt-1 text-[14.5px] leading-[1.6] text-[var(--ink-2)]">
                    {exp.desc}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>

        <FigureFrame
          className="mt-10"
          src={ABOUT_IMAGES.experimentShift}
          width={1600}
          height={1000}
          title="Stranger playback, before and after"
          alt="A stranger pant-hoot playback, following Tavuni, who is labelled fleeing. The experiment card reads Before: Forage, fig, 35%; After: Flee 100%. Below it, the Mind tab's latest decision shows what Tavuni sensed, a stranger male pant-hooting from the north about 300 m away, one stranger heard and fruit nearby; of five options the decision model picked Flee at 100%, and the rules agreed."
          captionText="Tavuni was foraging at a fig (35%). After a stranger's call from 300 m away, the model shifts to Flee at 100%, matching field playbacks where small parties back off and larger male parties advance."
          caption={
            <>
              In this run, Tavuni was foraging at a fig (35%). After a
              stranger&rsquo;s call from ~300 m away, the model shifts to{" "}
              <strong className="text-[var(--ink)]">Flee 100%</strong>—matching
              field playbacks where small parties retreat while larger male
              parties advance (
              <a
                className="about-cite"
                href="https://blog.michael-lawrence-wilson.com/wp-content/uploads/2014/01/04.-Wilson-et-al.-2001-Playbacks.pdf"
              >
                Wilson, Hauser &amp; Wrangham 2001
              </a>
              ).
            </>
          }
          onZoom={onZoom}
        />

        {/* Recipe 3: Live 15-Minute Threat Ecology Grouped BarChart */}
        <figure className="about-panel mt-10 p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-[65ch]">
              <span className="font-mono text-[11.5px] uppercase tracking-[0.1em] text-[var(--gold)]">
                Closed-loop threat benchmark · 72 live 15-min episodes · 165
                subjects
              </span>
              <figcaption className="mt-1 text-[17px] font-medium tracking-[-0.015em] text-[var(--ink)]">
                Live 15-minute threat ecology: snake safety vs small-party
                retreat
              </figcaption>
              <p className="mt-1 text-[14px] leading-[1.55] text-[var(--ink-2)]">
                Model size changes how much memory guidance helps. The{" "}
                <span className="font-mono text-[13px]">600M</span> model needs
                always-on graph fusion (
                <span className="font-mono text-[13px]">48.7%</span> snake
                safe). <span className="font-mono text-[13px]">d1-Omni-2B</span>{" "}
                does best reading memory freely during calm life (λ = 0) and
                adding a threat nudge (λ = 0.95) only for vipers or
                strangers—hitting{" "}
                <strong className="text-[var(--ink)]">68.4%</strong> snake
                safety,{" "}
                <strong className="text-[var(--ink)]">100.0%</strong>{" "}
                small-party retreat, and{" "}
                <strong className="text-[var(--ink)]">92.3%</strong>{" "}
                large-party confront in{" "}
                <span className="font-mono text-[13px]">v10-hc1</span> with 0
                deaths.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-[var(--ink-2)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--gold)]" />
                Snake safe (%)
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--east)]" />
                Small-party retreat (%, dotted)
              </span>
            </div>
          </div>

          <div className="about-well min-w-0 p-3">
            <div className="overflow-x-auto">
              <div className="min-w-[580px]">
                <BarChart
                  data={THREAT_ECOLOGY}
                  xDataKey="label"
                  aspectRatio="16 / 9"
                  barGap={0.24}
                  margin={{ top: 44, right: 20, bottom: 38, left: 46 }}
                  animationDuration={MOTION_TOKENS.durations.chartMs}
                >
                  <PatternPreset
                    id="about-retreat-dots"
                    preset="diagonal-dots-up"
                    color="#0a0a0b"
                    opacity={0.4}
                  />
                  <Grid
                    horizontal
                    numTicksRows={5}
                    highlightRowValues={[32.9]}
                    highlightRowStroke="var(--ink-3)"
                    highlightRowStrokeDasharray="4 4"
                    highlightRowStrokeOpacity={0.75}
                  />
                  <Bar
                    dataKey="snakeSafe"
                    fill="var(--gold)"
                    lineCap="round"
                    showValue
                    valueLabelFormatter={(v) => `${v.toFixed(0)}%`}
                    valueLabelColor="#0a0a0b"
                  />
                  <Bar
                    dataKey="smallRetreat"
                    fill="var(--east)"
                    pattern="url(#about-retreat-dots)"
                    lineCap="round"
                  />
                  <ChartCallout
                    x="v10-hc1"
                    y={100}
                    label="100% retreat · 68.4% snake"
                    direction="up-left"
                    flip
                    marker="circle"
                    filled
                    color="var(--gold)"
                  />
                  <BarXAxis showAllLabels />
                  <YAxis numTicks={5} formatValue={(v) => `${Math.round(v)}%`} />
                  <ChartTooltip
                    showCrosshair={false}
                    rows={(point) => {
                      const row = point as unknown as ThreatEcologyRow;
                      return [
                        {
                          color: "var(--gold)",
                          label: "Snake safe",
                          value: `${row.snakeSafe.toFixed(1)}%`,
                        },
                        {
                          color: "var(--east)",
                          label: "Small retreat",
                          value: `${row.smallRetreat.toFixed(1)}%`,
                        },
                        {
                          color: "var(--ink-3)",
                          label: row.label,
                          value: `${row.deaths} deaths`,
                        },
                      ];
                    }}
                  />
                </BarChart>
              </div>
            </div>
          </div>

          <p className="mt-3 text-[12.5px] text-[var(--ink-3)]">
            Dashed line marks M6-W50 handcrafted rule snake baseline (32.9%).
            Every bar above represents 72 live 15-minute closed-loop episodes
            with 0 deaths.
          </p>

          <DataTableDisclosure
            label="Show live threat ecology numbers"
            headers={[
              "Policy",
              "Regime",
              "Snake safe",
              "Small retreat",
              "Snake Δ vs 2B v8a",
              "Deaths",
            ]}
            rows={THREAT_ECOLOGY.map((r) => [
              r.fullName,
              r.regime,
              `${r.snakeSafe.toFixed(1)}%`,
              `${r.smallRetreat.toFixed(1)}%`,
              r.deltaSnakeVsV8a,
              String(r.deaths),
            ])}
          />
        </figure>
      </section>
    </>
  );
}
