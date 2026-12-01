"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { ArrowCounterClockwise, ArrowSquareOut, ArrowsClockwise, CaretDown, CaretRight, EnvelopeSimple, PaperPlaneRight, X } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/utils";
import { openEmailThread, resendEmail, sendCustomerEmail } from "../actions";

/**
 * Every email between the team and the customer on one ticket, as one
 * conversation: the automatic emails (folded to a line), what the team
 * wrote (right) and what the customer answered (left), oldest first, with
 * a box at the bottom that sends into the same thread. The dossier shows
 * a short summary and the button that opens it.
 */

export type ThreadItem = {
  id: string;
  /** auto = sent by a step; update = written by the team; reply = from the customer. */
  kind: "auto" | "update" | "reply";
  /** "Testing passed" on an automatic email. */
  label: string;
  /** First name of whoever wrote it. */
  who: string;
  /** A reply's address, when it is not the one on the ticket. */
  otherAddress: string | null;
  day: string;
  time: string;
  status: "logged" | "sent" | "failed";
  error: string | null;
  body: string;
  gmailUrl: string | null;
  unread: boolean;
  canResend: boolean;
};

export type EmailThreadData = {
  customer: string;
  email: string | null;
  items: ThreadItem[];
  /** Emails really go out (MAIL_ENABLED); otherwise they are saved on the ticket only. */
  sending: boolean;
  /** The mailbox is read for replies. */
  replies: boolean;
};

/** Anything on the page can open the thread (the "customer replied" strip does). */
export const OPEN_EMAILS_EVENT = "pivot:open-emails";

const preview = (text: string, n = 96) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1).trimEnd()}…` : one;
};

export function EmailThread({ number, data }: { number: string; data: EmailThreadData }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  /** What was unread, and what was there at all, when the thread was opened: anything else that turns up is new. */
  const [fresh, setFresh] = useState<string[]>([]);
  const [before, setBefore] = useState<string[] | null>(null);
  const [note, setNote] = useState<{ text: string; tone: "ok" | "warn" | "bad" } | null>(null);
  const [checking, check] = useTransition();
  const [sending, send] = useTransition();

  const { items } = data;
  const unread = items.filter((i) => i.unread).length;
  const last = items[items.length - 1];
  const first = data.customer.trim().split(/\s+/)[0] || "the customer";

  function lookForReplies() {
    check(async () => {
      const r = await openEmailThread(number);
      if (r.ok && r.inbox === "error") setNote({ text: `Could not check the mailbox: ${r.inboxError ?? "unknown error"}`, tone: "bad" });
      router.refresh();
    });
  }

  function show() {
    setFresh(items.filter((i) => i.unread).map((i) => i.id));
    setBefore(items.map((i) => i.id));
    setNote(null);
    setOpen(true);
    lookForReplies();
  }

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // showModal focuses the first button (Close); put focus on the thread so arrow keys scroll it.
      scroller.current?.focus();
    }
    if (!open && d.open) d.close();
    document.body.style.overflow = open ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [open]);

  useEffect(() => {
    const onOpen = () => show();
    window.addEventListener(OPEN_EMAILS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EMAILS_EVENT, onOpen);
  });

  // The newest email is what you came for: start at the bottom, and follow new ones down.
  useEffect(() => {
    if (open && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [open, items.length]);

  function submit() {
    const text = draft.trim();
    if (!text || sending || !data.email) return;
    setNote(null);
    send(async () => {
      const r = await sendCustomerEmail(number, text);
      if (!r.ok) setNote({ text: r.error, tone: "bad" });
      else {
        setDraft("");
        setNote(r.delivery === "sent" ? { text: `Sent to ${data.email}.`, tone: "ok" } : { text: "Saved on the ticket. Sending is switched off on this server, so nothing went out.", tone: "warn" });
      }
      router.refresh();
    });
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        {items.length ? (
          <button type="button" onClick={show} className="flex flex-col gap-1 text-left">
            <span className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
              {items.length} email{items.length === 1 ? "" : "s"}
              {unread ? <Chip tone="gold">{unread} new repl{unread === 1 ? "y" : "ies"}</Chip> : null}
            </span>
            {last ? (
              <span className="text-xs leading-relaxed text-ink-3">
                <span className="text-ink-2">{last.kind === "reply" ? `${last.who} replied` : last.kind === "update" ? `${last.who} wrote` : last.label}</span> · {last.day}
                {last.kind !== "auto" ? <> · “{preview(last.body, 70)}”</> : null}
              </span>
            ) : null}
          </button>
        ) : (
          <span className="text-sm text-ink-3">{data.email ? "No emails yet." : "Add the customer's email to write to them."}</span>
        )}
        {data.email || items.length ? (
          <span>
            <Button size="sm" variant={unread ? "primary" : "secondary"} onClick={show}>
              <EnvelopeSimple size={14} aria-hidden /> {unread ? "Read the reply" : items.length ? "Open emails" : `Email ${first}`}
            </Button>
          </span>
        ) : null}
      </div>

      <dialog
        ref={dialog}
        aria-labelledby="email-thread-title"
        onClose={() => setOpen(false)}
        onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
        className="m-auto h-dvh max-h-none w-full max-w-none border-0 bg-ground p-0 text-ink backdrop:bg-[#060c12]/75 sm:h-[min(860px,92dvh)] sm:max-w-[720px] sm:rounded-xs sm:border sm:border-border-strong"
      >
        {open ? (
          <div className="flex h-full flex-col">
            <header className="flex items-start gap-4 border-b border-rule px-5 pb-4 pt-5 sm:px-7">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-[11px] uppercase tracking-label text-gold">Emails · {number}</span>
                <h2 id="email-thread-title" className="truncate font-display text-[28px] leading-none font-semibold tracking-[-0.02em] text-ink">{data.customer}</h2>
                <span className="truncate text-[13px] text-ink-3">{data.email ?? "No email address on the ticket"}</span>
              </div>
              {data.replies ? (
                <button type="button" onClick={lookForReplies} disabled={checking} className="mt-1 inline-flex shrink-0 items-center gap-1.5 text-[13px] text-ink-2 transition-colors hover:text-ink disabled:opacity-60">
                  <ArrowsClockwise size={14} className={cn(checking && "animate-spin")} aria-hidden /> {checking ? "Checking…" : "Check for replies"}
                </button>
              ) : null}
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="-mr-1.5 mt-0.5 shrink-0 p-1.5 text-ink-2 transition-colors hover:text-ink">
                <X size={18} aria-hidden />
              </button>
            </header>

            <div ref={scroller} tabIndex={-1} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-5 outline-none sm:px-7">
              {items.length === 0 ? (
                <p className="m-auto max-w-[380px] text-center text-sm leading-relaxed text-ink-3">
                  No emails on this ticket yet. The automatic ones go out when a step is finished: watch received, testing passed, payment request, shipped. Anything you write below starts the same thread.
                </p>
              ) : null}
              {items.map((item, i) => (
                <div key={item.id} className="flex flex-col gap-4">
                  {i === 0 || items[i - 1].day !== item.day ? (
                    <div className="flex items-center gap-3 text-[11px] uppercase tracking-label text-ink-3">
                      <span className="h-px flex-1 bg-rule" /> {item.day} <span className="h-px flex-1 bg-rule" />
                    </div>
                  ) : null}
                  <Message number={number} item={item} isNew={item.kind === "reply" && (fresh.includes(item.id) || (!!before && !before.includes(item.id)))} customer={first} />
                </div>
              ))}
            </div>

            <form className="flex flex-col gap-2.5 border-t border-rule bg-panel px-5 pb-5 pt-4 sm:px-7" onSubmit={(e) => { e.preventDefault(); submit(); }}>
              {data.email ? (
                <>
                  <label htmlFor="email-thread-draft" className="text-[11px] uppercase tracking-label text-ink-3">
                    Write to {first} · <span className="normal-case tracking-normal">{data.email}</span>
                  </label>
                  <textarea
                    id="email-thread-draft"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}
                    disabled={sending}
                    rows={4}
                    maxLength={5000}
                    placeholder={`Your message. It opens with “Hi ${first},” and is signed with your name.`}
                    className="max-h-[38dvh] min-h-[104px] w-full resize-y rounded-xs border border-border-strong bg-ground px-3.5 py-3 text-[15px] leading-[1.6] text-ink outline-none placeholder:text-ink-3 focus:border-gold focus-visible:outline-none"
                  />
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <span role="status" className={cn("min-w-0 flex-1 text-[13px]", note ? (note.tone === "bad" ? "text-coral" : note.tone === "warn" ? "text-amber" : "text-green") : "text-ink-3")}>
                      {note?.text ?? (data.sending ? "Goes out in the same email thread as the ones above." : "Sending is switched off on this server: this will be saved on the ticket, not sent.")}
                    </span>
                    <Button type="submit" variant="primary" disabled={sending || !draft.trim()} className="shrink-0">
                      {sending ? "Sending…" : "Send email"} <PaperPlaneRight size={14} aria-hidden />
                    </Button>
                  </div>
                </>
              ) : (
                <p className="text-[13px] text-ink-3">This ticket has no email address for the customer. Add one under Email to write to them.</p>
              )}
            </form>
          </div>
        ) : null}
      </dialog>
    </>
  );
}

function Message({ number, item, isNew, customer }: { number: string; item: ThreadItem; isNew: boolean; customer: string }) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const statusTone = item.status === "sent" ? "text-green" : item.status === "failed" ? "text-coral" : "text-ink-3";
  const statusWord = item.status === "sent" ? "sent" : item.status === "failed" ? "not sent" : "saved, not sent";

  const footer = (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
      {item.kind !== "reply" ? <span className={statusTone}>{statusWord}</span> : null}
      {item.gmailUrl ? (
        <a href={item.gmailUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 transition-colors hover:text-ink">
          <ArrowSquareOut size={12} aria-hidden /> Open in Gmail
        </a>
      ) : null}
      {item.canResend ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => { setError(null); start(async () => { const r = await resendEmail(number, item.id); if (!r.ok) setError(r.error); router.refresh(); }); }}
          className="inline-flex items-center gap-1 text-ink-2 transition-colors hover:text-ink disabled:opacity-60"
        >
          <ArrowCounterClockwise size={12} aria-hidden /> {pending ? "Sending…" : "Send again"}
        </button>
      ) : null}
    </span>
  );
  const problem = error ?? (item.status === "failed" ? item.error : null);

  if (item.kind === "auto") {
    return (
      <div className="flex flex-col gap-2">
        <button type="button" onClick={() => setExpanded((x) => !x)} aria-expanded={expanded} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-left text-[13px] text-ink-3 transition-colors hover:text-ink-2">
          {expanded ? <CaretDown size={12} aria-hidden /> : <CaretRight size={12} aria-hidden />}
          <EnvelopeSimple size={14} aria-hidden />
          <span className="text-ink-2">{item.label}</span>
          <span>automatic email · {item.time}</span>
          <span className={statusTone}>· {statusWord}</span>
        </button>
        {expanded ? (
          <div className="ml-[22px] flex flex-col gap-2.5 rounded-xs border border-rule bg-panel px-4 py-3">
            <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{item.body}</p>
            {footer}
          </div>
        ) : item.canResend ? <span className="ml-[22px]">{footer}</span> : null}
        {problem ? <span role="alert" className="ml-[22px] text-xs text-coral">{problem}</span> : null}
      </div>
    );
  }

  const mine = item.kind === "update";
  return (
    <div className={cn("flex max-w-[88%] flex-col gap-1.5", mine ? "items-end self-end" : "items-start self-start")}>
      <span className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <span className="text-ink-2">{mine ? item.who : (item.who || customer)}</span> {item.time}
        {isNew ? <Chip tone="gold">New</Chip> : null}
      </span>
      <div className={cn("flex flex-col gap-2 rounded-xs px-4 py-3", mine ? "border border-border-strong" : "border-l-2 border-gold bg-panel")}>
        <p className="whitespace-pre-wrap text-[15px] leading-[1.6] text-ink [overflow-wrap:anywhere]">{item.body}</p>
        {item.otherAddress ? <span className="text-xs text-amber">Sent from {item.otherAddress}, not the address on the ticket.</span> : null}
      </div>
      {footer}
      {problem ? <span role="alert" className="text-xs text-coral">{problem}</span> : null}
    </div>
  );
}
