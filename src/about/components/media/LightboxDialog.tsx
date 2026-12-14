import { X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { LightboxImagePayload } from "./FigureFrame";

interface LightboxDialogProps {
  image: LightboxImagePayload | null;
  onClose: () => void;
}

export function LightboxDialog({ image, onClose }: LightboxDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (image) {
      triggerRef.current = document.activeElement as HTMLElement | null;
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
      triggerRef.current?.focus();
    }
  }, [image]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    dialog.addEventListener("cancel", handleCancel);
    return () => dialog.removeEventListener("cancel", handleCancel);
  }, [onClose]);

  return (
    <dialog
      ref={dialogRef}
      aria-label={image ? image.title : "Screenshot preview"}
      className="about-lightbox"
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {image ? (
        <div className="flex max-h-[92vh] flex-col">
          <div className="flex items-center justify-between gap-4 border-b border-[var(--line)] bg-[var(--surface)] px-4 py-3">
            <span className="min-w-0 truncate text-[14px] font-medium text-[var(--ink)]">
              {image.title}
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close screenshot preview"
              className="about-btn about-btn-subtle touch-target-44 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] border border-[var(--line-2)] bg-[var(--well)] text-[var(--ink-2)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="flex-1 overflow-auto bg-[#050506] p-2 sm:p-4">
            <img
              src={image.src}
              alt={image.alt}
              width={image.width}
              height={image.height}
              className="mx-auto max-h-[72vh] w-auto rounded-[8px] object-contain"
            />
          </div>
          <p className="border-t border-[var(--line)] bg-[var(--surface)] px-4 py-3 text-[13.5px] leading-[1.55] text-[var(--ink-2)]">
            {image.caption}
          </p>
        </div>
      ) : null}
    </dialog>
  );
}
