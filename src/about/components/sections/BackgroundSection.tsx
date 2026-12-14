import { CloudRain, Droplets, Leaf, Users } from "lucide-react";
import { FigureFrame, type LightboxImagePayload } from "@/components/media/FigureFrame";
import { SectionHeader } from "@/components/ui/SectionHeader";
import { ABOUT_IMAGES } from "@/data/assets";

interface BackgroundSectionProps {
  onZoom: (payload: LightboxImagePayload) => void;
}

export function BackgroundSection({ onZoom }: BackgroundSectionProps) {
  return (
    <section
      id="background"
      aria-labelledby="h-background"
      className="scroll-mt-[54px] pt-16 sm:pt-24"
    >
      <SectionHeader
        id="h-background"
        eyebrow="The forest · Kibale, Uganda"
        title="A forest that pushes back"
        lead="A decision model is only interesting when the world pushes back. This 8 km forest is modeled on Kibale National Park in Uganda, using real tree species, rainfall, and 150 published wild-chimp field targets."
      />

      <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:gap-12">
        <figure className="about-panel p-6">
          <svg
            viewBox="0 0 360 250"
            role="img"
            aria-label="Sketch of Kibale National Park, a long north-south forest, with the Kanyawara research site in the north and Ngogo in the middle, 12 kilometres apart, just north of the equator."
            className="mx-auto block h-auto w-full max-w-[380px]"
          >
            <defs>
              <pattern
                id="about-treedots"
                width="11"
                height="11"
                patternUnits="userSpaceOnUse"
              >
                <circle cx="3" cy="3" r="1" fill="#87878e" opacity="0.32" />
              </pattern>
            </defs>
            <path
              d="M150,14 C196,10 228,34 234,70 C240,108 258,134 252,172 C246,204 214,220 180,217 C142,214 122,190 120,158 C118,130 102,104 106,70 C110,36 122,18 150,14Z"
              fill="#131315"
              stroke="rgba(255,255,255,0.18)"
              strokeWidth="1"
            />
            <path
              d="M150,14 C196,10 228,34 234,70 C240,108 258,134 252,172 C246,204 214,220 180,217 C142,214 122,190 120,158 C118,130 102,104 106,70 C110,36 122,18 150,14Z"
              fill="url(#about-treedots)"
            />
            <path
              d="M162,66 L206,152"
              stroke="#a9a9b0"
              strokeWidth="1.2"
              strokeDasharray="2 5"
              strokeLinecap="round"
              fill="none"
            />
            <text
              x="193"
              y="104"
              fontFamily="var(--sans)"
              fontSize="12.5"
              fontWeight="500"
              fill="#f2f2f3"
            >
              12 km
            </text>
            <circle cx="162" cy="66" r="4.5" fill="#f2f2f3" />
            <circle
              cx="162"
              cy="66"
              r="10"
              fill="none"
              stroke="#f2f2f3"
              strokeOpacity="0.25"
            />
            <text
              x="146"
              y="70"
              textAnchor="end"
              fontFamily="var(--sans)"
              fontSize="13.5"
              fontWeight="500"
              fill="#f2f2f3"
            >
              Kanyawara
            </text>
            <circle cx="206" cy="152" r="4.5" fill="#f2f2f3" />
            <circle
              cx="206"
              cy="152"
              r="10"
              fill="none"
              stroke="#f2f2f3"
              strokeOpacity="0.25"
            />
            <text
              x="222"
              y="156"
              fontFamily="var(--sans)"
              fontSize="13.5"
              fontWeight="500"
              fill="#f2f2f3"
            >
              Ngogo
            </text>
            <path
              d="M0,238 H360"
              stroke="#87878e"
              strokeOpacity="0.6"
              strokeDasharray="4 5"
              fill="none"
            />
            <text
              x="360"
              y="230"
              textAnchor="end"
              fontFamily="var(--sans)"
              fontSize="11.5"
              fill="#87878e"
            >
              equator
            </text>
            <g
              transform="translate(330 30)"
              fill="none"
              stroke="#87878e"
              strokeWidth="1.3"
              strokeLinecap="round"
            >
              <path d="M0,14 V-8 M-4,-3 L0,-8 L4,-3" />
            </g>
            <text
              x="330"
              y="60"
              textAnchor="middle"
              fontFamily="var(--sans)"
              fontSize="11.5"
              fill="#87878e"
            >
              N
            </text>
          </svg>
        </figure>

        <ul className="grid divide-y divide-[var(--line)]">
          <li className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-4 gap-y-1 pb-5">
            <Users
              className="mt-1 h-[18px] w-[18px] shrink-0 text-[var(--ink-3)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h3 className="text-[15px] font-medium text-[var(--ink)]">
                Unevenly matched communities
              </h3>
              <p className="mt-1 text-[14.5px] leading-[1.6] text-[var(--ink-2)]">
                One community starts with more grown males than its neighbors.
                That edge mirrors Ngogo, an unusually large community that
                expanded its territory after a decade of lethal raids (
                <a
                  className="about-cite"
                  href="https://doi.org/10.1016/j.cub.2010.04.021"
                >
                  Mitani, Watts &amp; Amsler 2010
                </a>
                ).
              </p>
            </div>
          </li>

          <li className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-4 gap-y-1 py-5">
            <Leaf
              className="mt-1 h-[18px] w-[18px] shrink-0 text-[var(--ink-3)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h3 className="text-[15px] font-medium text-[var(--ink)]">
                Kibale&rsquo;s trees
              </h3>
              <p className="mt-1 text-[14.5px] leading-[1.6] text-[var(--ink-2)]">
                Ngogo and Kanyawara sit 12 km apart yet grow noticeably
                different food trees (
                <a
                  className="about-cite"
                  href="https://doi.org/10.1111/j.1365-2656.2009.01578.x"
                >
                  Potts, Chapman &amp; Lwanga 2009
                </a>
                ). The simulated forest grows several of those recorded species,
                giant figs included.
              </p>
            </div>
          </li>

          <li className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-4 gap-y-1 py-5">
            <CloudRain
              className="mt-1 h-[18px] w-[18px] shrink-0 text-[var(--ink-3)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h3 className="text-[15px] font-medium text-[var(--ink)]">
                Kibale&rsquo;s weather and light
              </h3>
              <p className="mt-1 text-[14.5px] leading-[1.6] text-[var(--ink-2)]">
                Two rainy seasons, afternoon thunderstorms, cool dawns and warm
                afternoons, and an equatorial sun and moon.
              </p>
            </div>
          </li>

          <li className="grid grid-cols-[18px_minmax(0,1fr)] gap-x-4 gap-y-1 pt-5">
            <Droplets
              className="mt-1 h-[18px] w-[18px] shrink-0 text-[var(--ink-3)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h3 className="text-[15px] font-medium text-[var(--ink)]">
                A stream
              </h3>
              <p className="mt-1 text-[14.5px] leading-[1.6] text-[var(--ink-2)]">
                Chimps drink from it during dry spells and cross it only at
                shallow fords.
              </p>
            </div>
          </li>
        </ul>
      </div>

      <FigureFrame
        className="mt-10"
        src={ABOUT_IMAGES.mapScale}
        width={1600}
        height={1000}
        title="The whole forest"
        alt="The whole simulated forest seen from above: three outlined community ranges, West, North and East, with party markers and labels inside them, a stream crossing the map and a scale bar marking 500 m. The communities panel is on the right."
        captionText="The three community ranges on the 8 km map, with each party marked and a stream running through. The scale bar marks 500 m."
        caption="The three community ranges on the 8 km map, with each party marked and a stream running through. The bar marks 500 m."
        onZoom={onZoom}
      />
    </section>
  );
}
