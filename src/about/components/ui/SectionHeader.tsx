import type { ReactNode } from "react";

interface SectionHeaderProps {
  id: string;
  eyebrow?: string;
  title: string;
  lead: ReactNode;
}

export function SectionHeader({
  id,
  eyebrow,
  title,
  lead,
}: SectionHeaderProps) {
  return (
    <header className="mb-10 grid max-w-[65ch] gap-3 sm:mb-12">
      {eyebrow ? (
        <span className="font-mono text-[12px] uppercase tracking-[0.12em] text-[var(--gold)]">
          {eyebrow}
        </span>
      ) : null}
      <h2
        id={id}
        className="text-balance font-medium tracking-[-0.026em] text-[var(--ink)]"
        style={{ fontSize: "clamp(1.65rem, 3vw, 2.125rem)", lineHeight: 1.15 }}
      >
        {title}
      </h2>
      <p className="text-pretty text-[16.5px] leading-[1.65] text-[var(--ink-2)] sm:text-[17px]">
        {lead}
      </p>
    </header>
  );
}
