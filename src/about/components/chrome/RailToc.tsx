import { ChevronDown } from "lucide-react";
import { useRef } from "react";

export interface TocSection {
  id: string;
  label: string;
  accent?: boolean;
}

export const TOC_SECTIONS: readonly TocSection[] = [
  { id: "background", label: "The stage" },
  { id: "chimp", label: "Inside a chimp" },
  { id: "routine", label: "Daily routine" },
  { id: "decisions", label: "Steering loop", accent: true },
  { id: "society", label: "Society" },
  { id: "experiments", label: "Field experiments" },
  { id: "results", label: "v2–v10 results", accent: true },
  { id: "field-data", label: "Field data" },
  { id: "sources", label: "Credits & docs" },
] as const;

interface RailTocProps {
  activeId: string;
}

export function DesktopRailToc({ activeId }: RailTocProps) {
  return (
    <nav
      aria-label="About sections"
      className="no-print hidden xl:sticky xl:top-[54px] xl:block xl:self-start xl:pt-24 xl:pb-10"
    >
      <ol className="grid gap-0.5 border-l border-[var(--line)]">
        {TOC_SECTIONS.map((sec) => {
          const isCurrent = activeId === sec.id;
          return (
            <li key={sec.id}>
              <a
                href={`#${sec.id}`}
                aria-current={isCurrent ? "true" : undefined}
                className={`-ml-px block border-l py-1.5 pl-3.5 text-[13.5px] leading-[1.4] no-underline transition-colors duration-[var(--motion-feedback)] ${
                  isCurrent
                    ? sec.accent
                      ? "border-[var(--gold)] font-medium text-[var(--ink)]"
                      : "border-[var(--ink)] font-medium text-[var(--ink)]"
                    : "border-transparent text-[var(--ink-3)] hover:text-[var(--ink)]"
                }`}
              >
                {sec.label}
              </a>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function MobileJumpNav() {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);

  return (
    <details
      ref={detailsRef}
      className="no-print group mt-12 rounded-[10px] border border-[var(--line-2)] bg-[var(--surface)] xl:hidden"
    >
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between px-3.5 text-[14.5px] font-medium text-[var(--ink)] select-none">
        <span>Jump to a section</span>
        <ChevronDown
          className="h-4 w-4 shrink-0 text-[var(--ink-3)] transition-transform duration-[var(--motion-feedback)] group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <ol className="grid grid-cols-1 gap-0.5 px-1.5 pb-2 pt-1 sm:grid-cols-2">
        {TOC_SECTIONS.map((sec) => (
          <li key={sec.id}>
            <a
              href={`#${sec.id}`}
              onClick={() => {
                if (detailsRef.current) detailsRef.current.open = false;
              }}
              className="block rounded-[6px] px-2.5 py-2 text-[14px] text-[var(--ink-2)] no-underline hover:bg-[var(--surface-2)] hover:text-[var(--ink)]"
            >
              {sec.label}
            </a>
          </li>
        ))}
      </ol>
    </details>
  );
}
