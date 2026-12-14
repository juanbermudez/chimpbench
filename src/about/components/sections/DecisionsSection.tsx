import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { SectionHeader } from "@/components/ui/SectionHeader";

const LOOP_STEPS = [
  {
    num: 1,
    title: "Sees and hears",
    desc: "Only nearby trees, peers, and calls—no peeking at the whole map",
    x: 280,
    y: 70,
  },
  {
    num: 2,
    title: "Remembers",
    desc: "Friends, fights, fruit trees, water, and LadybugDB priors",
    x: 444,
    y: 160,
  },
  {
    num: 3,
    title: "Lists options",
    desc: "Concrete moves physically possible right now",
    x: 444,
    y: 340,
  },
  {
    num: 4,
    title: "Picks one",
    desc: "d1-Omni-2B + that chimp's LadybugDB memory",
    x: 280,
    y: 430,
  },
  {
    num: 5,
    title: "Acts",
    desc: "Forages, grooms, travels, flees, charges, or nests",
    x: 116,
    y: 340,
  },
  {
    num: 6,
    title: "World changes",
    desc: "Drives, bonds, Elo ranks, and nearby chimps update",
    x: 116,
    y: 160,
  },
] as const;

const ARCHITECTURE_LAYERS = [
  {
    badge: "Step 1 · What it sees",
    title: "Local perception & current options",
    body: "Each chimp sees only its immediate surroundings—nearby fruit trees, water, allies, rivals, and distant calls—turned into a concrete list of moves possible right here and now.",
  },
  {
    badge: "Step 2 · What it feels",
    title: "Internal needs & custom policy (d1-Omni-2B)",
    body: "Ten live internal needs—like energy, gut fill, thirst, sleep, stress, and loneliness—shape the moment. One shared 2B model is trained directly from those needs and steers every adult chimp one choice at a time.",
  },
  {
    badge: "Step 3 · What it remembers",
    title: "Per-chimp LadybugDB memory + threat focus",
    body: "Each chimp logs its own places, friends, rivals, and learned habits in a LadybugDB graph updated during overnight sleep. In calm life, the model reads that memory as context (λ = 0). Around snakes or strangers, hazard memories push harder toward escape or group defense (λ = 0.95).",
  },
  {
    badge: "Step 4 · What happens next",
    title: "The forest responds",
    body: "Once a chimp picks a move, the forest plays it out. If a rival charges, a storm hits, or a tree runs dry, the action stops, body needs update, and the real outcome goes straight back into memory.",
  },
] as const;

export function DecisionsSection() {
  const [activeStep, setActiveStep] = useState<number>(1);

  return (
    <section
      id="decisions"
      aria-labelledby="h-decisions"
      className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
    >
      <SectionHeader
        id="h-decisions"
        eyebrow="How choices happen"
        title="State, perception, and memory steer every move"
        lead="Every chimp makes its own decision, one moment at a time. The forest handles weather, fruit, movement, and encounters—while our custom-trained decision model and per-chimp memory graph steer what each chimp chooses to do next."
      />

      <div className="grid grid-cols-1 items-center gap-10 xl:grid-cols-[540px_minmax(0,1fr)]">
        {/* 6-step decision loop (interactive focus/hover, responsive vertical stack on small screens) */}
        <div className="mx-auto w-full max-w-[540px]">
          <div className="relative hidden h-[490px] w-[540px] md:block">
            <svg
              viewBox="0 0 560 500"
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <path
                d="M280,70 A190,180 0 1,1 279.9,70"
                fill="none"
                stroke="var(--line-3)"
                strokeWidth="1"
                strokeDasharray="2 6"
                strokeLinecap="round"
              />
              <g
                fill="none"
                stroke="var(--ink-3)"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path
                  transform="translate(375 94) rotate(28.7)"
                  d="M-4,-5 L3,0 L-4,5"
                />
                <path
                  transform="translate(470 250) rotate(90)"
                  d="M-4,-5 L3,0 L-4,5"
                />
                <path
                  transform="translate(375 406) rotate(151.3)"
                  d="M-4,-5 L3,0 L-4,5"
                />
                <path
                  transform="translate(185 406) rotate(208.7)"
                  d="M-4,-5 L3,0 L-4,5"
                />
                <path
                  transform="translate(90 250) rotate(270)"
                  d="M-4,-5 L3,0 L-4,5"
                />
                <path
                  transform="translate(185 94) rotate(331.3)"
                  d="M-4,-5 L3,0 L-4,5"
                />
              </g>
            </svg>

            <ol
              aria-label="The six-step decision loop"
              className="absolute inset-0"
            >
              {LOOP_STEPS.map((step) => {
                const isActive = activeStep === step.num;
                return (
                  <li
                    key={step.num}
                    style={{
                      left: `${(step.x / 560) * 100}%`,
                      top: `${(step.y / 500) * 100}%`,
                    }}
                    className="absolute -translate-x-1/2 -translate-y-1/2"
                  >
                    <button
                      type="button"
                      onMouseEnter={() => setActiveStep(step.num)}
                      onFocus={() => setActiveStep(step.num)}
                      onClick={() => setActiveStep(step.num)}
                      aria-pressed={isActive}
                      className={`grid w-[172px] gap-1 rounded-[10px] border px-3 py-2.5 text-left transition-[border-color,background-color,transform] duration-[var(--motion-feedback)] ${
                        isActive
                          ? "border-[var(--gold)] bg-[var(--surface-2)] shadow-[0_0_0_3px_rgba(226,191,121,0.08)]"
                          : "border-[var(--line-2)] bg-[var(--surface)]"
                      }`}
                    >
                      <span className="flex items-center gap-2 text-[14px] font-medium text-[var(--ink)]">
                        <span
                          className={`font-mono text-[11px] tabular-nums ${
                            isActive
                              ? "text-[var(--gold)]"
                              : "text-[var(--ink-3)]"
                          }`}
                        >
                          {step.num}
                        </span>
                        <span>{step.title}</span>
                      </span>
                      <span className="text-[12.5px] leading-[1.4] text-[var(--ink-3)]">
                        {step.desc}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>

            <div className="pointer-events-none absolute top-1/2 left-1/2 w-[184px] -translate-x-1/2 -translate-y-1/2 text-center">
              <strong className="block text-[15.5px] font-medium tracking-[-0.01em] text-[var(--ink)]">
                Every chimp, all day
              </strong>
              <span className="mt-0.5 block text-[13px] text-[var(--ink-3)]">
                Step {activeStep} of 6 · loops continuously
              </span>
            </div>
          </div>

          {/* Mobile vertical flow */}
          <div className="grid gap-3 md:hidden">
            <ol aria-label="The six-step decision loop" className="grid gap-2.5">
              {LOOP_STEPS.map((step) => (
                <li
                  key={step.num}
                  className="about-panel flex items-start gap-3 px-4 py-3"
                >
                  <span className="mt-0.5 font-mono text-[12px] font-medium text-[var(--gold)] tabular-nums">
                    {step.num}
                  </span>
                  <div className="min-w-0">
                    <strong className="block text-[14.5px] font-medium text-[var(--ink)]">
                      {step.title}
                    </strong>
                    <span className="text-[13.5px] text-[var(--ink-3)]">
                      {step.desc}
                    </span>
                  </div>
                </li>
              ))}
            </ol>
            <p className="flex items-center gap-2 text-[13.5px] text-[var(--ink-3)]">
              <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Repeats on completion or interruption.
            </p>
          </div>
        </div>

        {/* Updated 4-layer architecture stack */}
        <ul
          aria-label="Decision model architecture"
          className="grid divide-y divide-[var(--line)] border-y border-[var(--line)]"
        >
          {ARCHITECTURE_LAYERS.map((layer) => (
            <li key={layer.title} className="grid gap-1.5 py-5">
              <span className="font-mono text-[11.5px] uppercase tracking-[0.08em] text-[var(--gold)]">
                {layer.badge}
              </span>
              <h3 className="text-[15.5px] font-medium text-[var(--ink)]">
                {layer.title}
              </h3>
              <p className="max-w-[65ch] text-[14.5px] leading-[1.6] text-[var(--ink-2)]">
                {layer.body}
              </p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
