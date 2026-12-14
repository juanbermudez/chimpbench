import { ArrowDownRight, ArrowRight } from "lucide-react";
import { FigureFrame, type LightboxImagePayload } from "@/components/media/FigureFrame";
import { ABOUT_IMAGES } from "@/data/assets";
import { HERO_STATS } from "@/data/research-metrics";

interface HeroSectionProps {
  onZoom: (payload: LightboxImagePayload) => void;
}

export function HeroSection({ onZoom }: HeroSectionProps) {
  return (
    <section
      id="top"
      aria-labelledby="h-top"
      className="pt-14 sm:pt-24"
    >
      <div className="grid max-w-[740px] gap-5">
        <p className="font-mono text-[12px] uppercase tracking-[0.11em] text-[var(--gold)]">
          Custom decision model · Per-chimp memory
        </p>

        <h1
          id="h-top"
          className="text-balance font-medium tracking-[-0.034em] text-[var(--ink)]"
          style={{ fontSize: "clamp(2.25rem, 5vw, 3.6rem)", lineHeight: 1.06 }}
        >
          Steering chimps with a custom decision model
        </h1>

        <p className="max-w-[65ch] text-pretty text-[17px] leading-[1.64] text-[var(--ink-2)] sm:text-[18px]">
          We put a population of chimpanzees in a Kibale-like forest and gave
          every adult a{" "}
          <span className="text-[var(--gold-2)]">
            custom-trained decision model
          </span>
          . Each chimp picks its next move from what it feels inside, what it
          sees nearby, and what it remembers.
        </p>

        <p className="max-w-[65ch] text-pretty text-[15.5px] leading-[1.64] text-[var(--ink-3)]">
          Every adult shares one compact policy (
          <span className="text-[var(--ink-2)]">LiquidAI/d1-Omni-2B</span>)
          paired with its own{" "}
          <span className="text-[var(--ink-2)]">LadybugDB</span> memory graph
          that updates overnight while it sleeps. We train the model directly
          from internal needs, then compare the whole group against wild
          chimpanzee field studies.
        </p>

        <div className="mt-2 flex flex-wrap gap-2.5">
          <a
            href="/"
            className="about-btn about-btn-primary inline-flex h-10 items-center gap-2 rounded-[9px] border border-[var(--ink)] bg-[var(--ink)] px-4 text-[14.5px] font-medium text-[var(--bg)] no-underline"
          >
            <span>Open ChimpBench</span>
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </a>

          <a
            href="#decisions"
            className="about-btn about-btn-subtle inline-flex h-10 items-center gap-2 rounded-[9px] border border-[var(--line-2)] bg-[var(--surface)] px-4 text-[14.5px] font-medium text-[var(--ink)] no-underline"
          >
            <span>See how it works</span>
            <ArrowDownRight
              className="h-4 w-4 shrink-0 text-[var(--ink-3)]"
              aria-hidden="true"
            />
          </a>
        </div>
      </div>

      {/* Grounded 4-stat telemetry strip */}
      <dl className="mt-10 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {HERO_STATS.map((stat) => (
          <div
            key={stat.label}
            className="about-panel flex flex-col justify-between gap-1.5 px-4 py-3.5"
          >
            <dt className="text-[12.5px] font-medium text-[var(--ink-3)]">
              {stat.label}
            </dt>
            <dd
              className="font-mono text-[26px] font-medium leading-[1.1] tracking-[-0.02em] tabular-nums"
              style={{ color: stat.accent ?? "var(--ink)" }}
            >
              {stat.value}
            </dd>
            <p className="text-[12.5px] leading-[1.45] text-[var(--ink-2)] break-words">
              {stat.detail}
            </p>
          </div>
        ))}
      </dl>

      <FigureFrame
        className="mt-12 sm:mt-14"
        src={ABOUT_IMAGES.overviewDawn}
        width={1600}
        height={1000}
        priority
        title="Dawn, day one"
        alt="The ChimpBench app at dawn on day one, in the close view. Tavuni, the West alpha, sits in his night nest in a tree crown and pant-hoots; below him Oyaku starts travelling and Yerubi pant-grunts. A pill reads Following Tavuni. On the left are the field log and the range map; on the right, the communities with West selected, its parties, most still nesting, and a grid of its members."
        captionText="A new forest opens on the West alpha in his night nest, with the camera following him. The field log and range map are on the left; communities, parties, and members are on the right. Colors mark West, East, and North."
        caption={
          <>
            A new forest opens on the West alpha in his night nest, with the
            camera following him. The field log and range map are on the left;
            the communities, parties, and members are on the right. Colors mark
            the communities:{" "}
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[var(--ink-2)]">
              <span
                className="inline-block h-2 w-2 rounded-full bg-[var(--west)]"
                aria-hidden="true"
              />
              West
            </span>
            ,{" "}
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[var(--ink-2)]">
              <span
                className="inline-block h-2 w-2 rounded-full bg-[var(--east)]"
                aria-hidden="true"
              />
              East
            </span>
            , and{" "}
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[var(--ink-2)]">
              <span
                className="inline-block h-2 w-2 rounded-full bg-[var(--north)]"
                aria-hidden="true"
              />
              North
            </span>
            .
          </>
        }
        onZoom={onZoom}
      />
    </section>
  );
}
