"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { ChatText, X } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { cn } from "@/lib/utils";
import { addComment } from "../actions";

/**
 * The team's own notes on a ticket; the customer never sees them. The
 * dossier shows the last two and a button; the modal has every comment,
 * oldest first, and a box to write the next one.
 */

export type TicketComment = { id: string; actor: string; day: string; time: string; body: string };

const SHOWN = 2;

export function Comments({ number, customer, watch, comments, canComment }: { number: string; customer: string; watch: string; comments: TicketComment[]; canComment: boolean }) {
  const router = useRouter();
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [posting, post] = useTransition();

  const latest = comments.slice(-SHOWN);
  const earlier = comments.length - latest.length;

  // The newest comment is at the bottom, next to the box: start there, and follow new ones down.
  useEffect(() => {
    if (open && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [open, comments.length]);

  function submit() {
    const text = draft.trim();
    if (!text || posting) return;
    setError(null);
    post(async () => {
      const r = await addComment(number, text);
      if (!r.ok) setError(r.error);
      else setDraft("");
      router.refresh();
    });
  }

  return (
    <>
      <div className="flex flex-col gap-3 border-t border-rule py-3.5">
        <span className="text-[11px] uppercase tracking-label text-ink-3">Comments · <span className="normal-case tracking-normal">internal</span></span>
        {comments.length === 0 ? <p className="text-sm text-ink-3">No comments yet.</p> : null}
        {earlier > 0 ? (
          <button type="button" onClick={() => setOpen(true)} className="self-start text-xs text-ink-3 underline underline-offset-2 transition-colors hover:text-ink-2">
            {earlier} earlier comment{earlier === 1 ? "" : "s"}
          </button>
        ) : null}
        {latest.map((c) => (
          <div key={c.id} className="flex flex-col gap-0.5">
            <span className="text-xs text-ink-3"><span className="text-ink-2">{c.actor}</span> · {c.day}</span>
            <p className="line-clamp-4 whitespace-pre-wrap text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{c.body}</p>
          </div>
        ))}
        {canComment || comments.length ? (
          <span>
            <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
              <ChatText size={14} aria-hidden /> {!comments.length ? "Add a comment" : canComment ? "Open comments" : "Read comments"}
            </Button>
          </span>
        ) : null}
      </div>

      <Modal open={open} onClose={() => setOpen(false)} labelledBy="comments-title" focus={canComment ? box : scroller} className="sm:h-[min(760px,90dvh)] sm:max-w-[640px]">
        <div className="flex h-full flex-col">
          <header className="flex items-start gap-4 border-b border-rule px-5 pb-4 pt-5 sm:px-7">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-[11px] uppercase tracking-label text-gold">Comments · {number}</span>
              <h2 id="comments-title" className="truncate font-display text-[28px] leading-none font-semibold tracking-[-0.02em] text-ink">{customer}</h2>
              <span className="truncate text-[13px] text-ink-3">{watch} · internal, the customer never sees these</span>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="-mr-1.5 mt-0.5 shrink-0 p-1.5 text-ink-2 transition-colors hover:text-ink">
              <X size={18} aria-hidden />
            </button>
          </header>

          <div ref={scroller} tabIndex={-1} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-5 outline-none sm:px-7">
            {comments.length === 0 ? (
              <p className="m-auto max-w-[360px] text-center text-sm leading-relaxed text-ink-3">
                No comments on this ticket yet. Leave a note for the team: what you tried, what you are waiting on, what the next person should know.
              </p>
            ) : null}
            {comments.map((c, i) => (
              <div key={c.id} className="flex flex-col gap-5">
                {i === 0 || comments[i - 1].day !== c.day ? (
                  <div className="flex items-center gap-3 text-[11px] uppercase tracking-label text-ink-3">
                    <span className="h-px flex-1 bg-rule" /> {c.day} <span className="h-px flex-1 bg-rule" />
                  </div>
                ) : null}
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-ink-3"><span className="text-ink-2">{c.actor}</span> · {c.time}</span>
                  <p className="whitespace-pre-wrap text-[15px] leading-[1.6] text-ink [overflow-wrap:anywhere]">{c.body}</p>
                </div>
              </div>
            ))}
          </div>

          {canComment ? (
            <form className="flex flex-col gap-2.5 border-t border-rule bg-panel px-5 pb-5 pt-4 sm:px-7" onSubmit={(e) => { e.preventDefault(); submit(); }}>
              <label htmlFor="comment-draft" className="text-[11px] uppercase tracking-label text-ink-3">Add a comment</label>
              <textarea
                id="comment-draft"
                ref={box}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}
                readOnly={posting}
                rows={3}
                maxLength={2000}
                placeholder="A note for the team."
                className="max-h-[38dvh] min-h-[88px] w-full resize-y rounded-xs border border-border-strong bg-ground px-3.5 py-3 text-[15px] leading-[1.6] text-ink outline-none placeholder:text-ink-3 focus:border-gold focus-visible:outline-none"
              />
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span role="status" className={cn("min-w-0 flex-1 text-[13px]", error ? "text-coral" : "text-ink-3")}>{error ?? "Only the team sees this."}</span>
                <Button type="submit" variant="primary" disabled={posting || !draft.trim()} className="shrink-0">
                  {posting ? "Posting…" : "Post comment"}
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
