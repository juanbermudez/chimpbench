import { ArrowRight, Volume2, VolumeX } from "lucide-react";

interface TopNavProps {
  soundSupported: boolean;
  soundOn: boolean;
  onToggleSound: () => void;
}

export function TopNav({
  soundSupported,
  soundOn,
  onToggleSound,
}: TopNavProps) {
  return (
    <header className="no-print sticky top-0 z-40 flex h-[54px] items-center justify-between gap-4 border-b border-[var(--line)] bg-[#0a0a0b]/85 px-4 backdrop-blur-md sm:px-6 lg:px-[max(24px,calc((100vw-1160px)/2+32px))]">
      <a
        href="#top"
        aria-label="About ChimpBench, back to top"
        className="flex min-w-0 items-center gap-3 text-[13.5px] text-[var(--ink-3)] no-underline"
      >
        <strong className="font-semibold tracking-[0.16em] text-[13px] text-[var(--ink)] uppercase">
          ChimpBench
        </strong>
        <span
          className="hidden h-3.5 w-px bg-[var(--line-3)] sm:inline-block"
          aria-hidden="true"
        />
        <span className="hidden sm:inline">About</span>
      </a>

      <div className="flex shrink-0 items-center gap-2">
        {soundSupported ? (
          <button
            type="button"
            onClick={onToggleSound}
            aria-pressed={soundOn}
            aria-label={soundOn ? "Forest sound on" : "Forest sound off"}
            title={soundOn ? "Forest sound on" : "Forest sound off"}
            className="about-btn about-btn-subtle touch-target-44 inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--line-2)] bg-[var(--surface)] px-2.5 text-[13px] font-medium text-[var(--ink-2)]"
          >
            {soundOn ? (
              <Volume2
                className="h-4 w-4 shrink-0 text-[var(--gold)]"
                aria-hidden="true"
              />
            ) : (
              <VolumeX
                className="h-4 w-4 shrink-0 text-[var(--ink-3)]"
                aria-hidden="true"
              />
            )}
            <span className="hidden sm:inline">
              {soundOn ? "Forest on" : "Forest sound"}
            </span>
          </button>
        ) : null}

        <a
          href="/"
          className="about-btn about-btn-subtle inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-[var(--line-2)] bg-[var(--surface)] px-3 text-[13.5px] font-medium text-[var(--ink)] no-underline"
        >
          <span>Open ChimpBench</span>
          <ArrowRight
            className="h-3.5 w-3.5 shrink-0 text-[var(--ink-3)]"
            aria-hidden="true"
          />
        </a>
      </div>
    </header>
  );
}
