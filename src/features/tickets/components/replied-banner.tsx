"use client";

import { EnvelopeSimple } from "@phosphor-icons/react";
import { OPEN_EMAILS_EVENT } from "./email-thread";

/** The strip under the band while a customer's email reply is unread. Its button opens the thread in the dossier. */
export function RepliedBanner({ customer, count }: { customer: string; count: number }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-gold/40 bg-gold/10 px-4 py-2 text-[13px] text-gold-light sm:px-8 lg:px-12">
      <EnvelopeSimple size={15} aria-hidden />
      {customer} replied by email{count > 1 ? ` · ${count} new` : ""}.
      <button type="button" onClick={() => window.dispatchEvent(new Event(OPEN_EMAILS_EVENT))} className="underline underline-offset-2 transition-colors hover:text-ink">
        Read the reply
      </button>
    </p>
  );
}
