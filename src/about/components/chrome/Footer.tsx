export function Footer() {
  return (
    <footer className="mx-auto mt-24 flex w-[calc(100%-32px)] max-w-[1096px] flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-[var(--line)] pt-6 pb-10 text-[13px] text-[var(--ink-3)] sm:w-[calc(100%-64px)]">
      <span>
        © 2026{" "}
        <a
          href="https://x.com/jbermudez5"
          target="_blank"
          rel="noopener noreferrer"
          className="about-link text-[var(--ink-2)] underline decoration-[var(--line-3)] underline-offset-[3px]"
        >
          Juan Bermudez
        </a>
      </span>

      <a
        href="https://x.com/jbermudez5"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Juan Bermudez on X"
        title="Juan Bermudez on X"
        className="about-btn about-btn-subtle inline-flex h-9 w-9 items-center justify-center rounded-[6px] text-[var(--ink-3)]"
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.64 7.584H.47l8.6-9.835L0 1.154h7.594l5.243 6.932zM17.61 20.644h2.039L6.486 3.24H4.298z" />
        </svg>
      </a>
    </footer>
  );
}
