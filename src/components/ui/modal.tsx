"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/utils";

/**
 * The one modal: a native <dialog> opened with showModal(), so Escape, the
 * focus trap and the backdrop come from the browser. Full screen on a
 * phone, a centred sheet from `sm` up (the caller sets its size there). A
 * click on the backdrop closes it, and the page behind does not scroll.
 * Children render only while it is open.
 */
export function Modal({
  open,
  onClose,
  labelledBy,
  focus,
  className,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** id of the heading inside. */
  labelledBy: string;
  /** What takes focus on opening; showModal would give it to the first button (Close). */
  focus?: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      focus?.current?.focus();
    }
    if (!open && d.open) d.close();
    document.body.style.overflow = open ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [open, focus]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={labelledBy}
      onClose={onClose}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      className={cn("m-auto h-dvh max-h-none w-full max-w-none border-0 bg-ground p-0 text-ink backdrop:bg-[#060c12]/75 sm:rounded-xs sm:border sm:border-border-strong", className)}
    >
      {open ? children : null}
    </dialog>
  );
}
