import { ArrowUpRight, BookOpen, FileText, Layers } from "lucide-react";
import { SectionHeader } from "@/components/ui/SectionHeader";

const DOC_LINKS = [
  {
    href: "/docs/sources.html",
    icon: Layers,
    title: "Credits & sources",
    desc: "All field datasets, audio attributions, model licences, and cited primatology studies.",
  },
  {
    href: "/docs/simulation.md",
    icon: FileText,
    title: "simulation.md",
    desc: "Mechanism-by-mechanism reference for physiology, foraging, parties, dominance, and patrols.",
  },
  {
    href: "/docs/research.md",
    icon: BookOpen,
    title: "research.md",
    desc: "The published evidence behind each behavior and how strongly each parameter is anchored.",
  },
] as const;

export function CreditsDocsSection() {
  return (
    <section
      id="sources"
      aria-labelledby="h-sources"
      className="mt-20 scroll-mt-[54px] border-t border-[var(--line)] pt-16 sm:mt-26 sm:pt-20"
    >
      <SectionHeader
        id="h-sources"
        eyebrow="Sources & references"
        title="Credits and docs"
        lead="ChimpBench stands on decades of field primatology and open research in homeostatic RL and agent memory. Every dataset, licence, and cited study lives below."
      />

      <ul className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {DOC_LINKS.map((doc) => {
          const Icon = doc.icon;
          return (
            <li key={doc.href}>
              <a
                href={doc.href}
                className="about-panel about-btn about-btn-subtle flex h-full flex-col justify-between gap-3 p-5 no-underline"
              >
                <div className="grid gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <Icon
                      className="h-4 w-4 shrink-0 text-[var(--gold)]"
                      aria-hidden="true"
                    />
                    <ArrowUpRight
                      className="h-4 w-4 shrink-0 text-[var(--ink-3)]"
                      aria-hidden="true"
                    />
                  </div>
                  <h3 className="text-[15.5px] font-medium text-[var(--ink)]">
                    {doc.title}
                  </h3>
                  <p className="text-[13.5px] leading-[1.55] text-[var(--ink-2)]">
                    {doc.desc}
                  </p>
                </div>
                <span className="font-mono text-[12px] text-[var(--ink-3)]">
                  {doc.href}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
