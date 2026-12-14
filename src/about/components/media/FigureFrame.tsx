import { Maximize2 } from "lucide-react";
import type { ReactNode } from "react";

export interface LightboxImagePayload {
  src: string;
  alt: string;
  title: string;
  caption: string;
  width: number;
  height: number;
}

interface FigureFrameProps {
  src: string;
  alt: string;
  width: number;
  height: number;
  title: string;
  caption: ReactNode;
  captionText: string;
  priority?: boolean;
  className?: string;
  onZoom?: (payload: LightboxImagePayload) => void;
}

export function FigureFrame({
  src,
  alt,
  width,
  height,
  title,
  caption,
  captionText,
  priority = false,
  className = "",
  onZoom,
}: FigureFrameProps) {
  const aspectStyle = { aspectRatio: `${width} / ${height}` };

  return (
    <figure className={`grid gap-3 ${className}`}>
      <div
        className="about-frame-zoom relative overflow-hidden rounded-[12px] border border-[var(--line-2)] bg-[#050506] shadow-[0_1px_0_rgba(255,255,255,0.04)_inset,0_24px_60px_-28px_rgba(0,0,0,0.9)]"
        style={aspectStyle}
      >
        <img
          src={src}
          width={width}
          height={height}
          alt={alt}
          loading={priority ? "eager" : "lazy"}
          fetchPriority={priority ? "high" : undefined}
          decoding="async"
          className="block h-full w-full object-cover"
        />
        {onZoom ? (
          <button
            type="button"
            onClick={() =>
              onZoom({
                src,
                alt,
                title,
                caption: captionText,
                width,
                height,
              })
            }
            aria-label={`Inspect larger screenshot: ${title}`}
            className="about-btn absolute inset-0 flex items-end justify-end p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gold)] focus-visible:ring-inset"
          >
            <span className="about-zoom-badge inline-flex items-center gap-1.5 rounded-[8px] border border-[var(--line-3)] bg-[#0a0a0b]/85 px-2.5 py-1 text-[12px] font-medium text-[var(--ink)] opacity-90 backdrop-blur-sm transition-opacity duration-[var(--motion-feedback)] sm:opacity-0">
              <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
              Inspect
            </span>
          </button>
        ) : null}
      </div>
      <figcaption className="max-w-[65ch] text-[13.5px] leading-[1.55] text-[var(--ink-3)]">
        <strong className="font-medium text-[var(--ink-2)]">{title}.</strong>{" "}
        {caption}
      </figcaption>
    </figure>
  );
}
