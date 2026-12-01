"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { Eyebrow } from "@/components/ui/eyebrow";
import { Segmented } from "@/components/ui/segmented";
import { CountrySelect } from "@/components/ui/country-select";
import { addressInline, type Address } from "@/lib/address";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { updateTicketDetails, type DetailsInput } from "../actions";
import { Comments, type TicketComment } from "./comments";
import { EmailThread, type EmailThreadData } from "./email-thread";
import { PhotoStrip } from "./photo-strip";

export type DossierData = {
  number: string;
  customer_name: string;
  customer_email: string | null;
  customer_phone: string | null;
  ship_to: Address | null;
  watch: string;
  serial: string | null;
  coverage: "warranty" | "paid" | null;
  received_at: string | null;
  issue: string | null;
  bench_note: string | null;
  photos: { id: string; path: string; kind: "customer" | "bench" }[];
  comments: TicketComment[];
  /** Every email to and from the customer on this ticket, oldest first. */
  thread: EmailThreadData;
};

type Fields = DetailsInput;

function fieldsFrom(d: DossierData): Fields {
  return {
    customerName: d.customer_name,
    customerEmail: d.customer_email ?? "",
    customerPhone: d.customer_phone ?? "",
    shipTo: {
      line1: d.ship_to?.line1 ?? "",
      line2: d.ship_to?.line2 ?? "",
      city: d.ship_to?.city ?? "",
      state: d.ship_to?.state ?? "",
      postal_code: d.ship_to?.postal_code ?? "",
      country: d.ship_to?.country ?? "US",
    },
    watch: d.watch,
    serial: d.serial ?? "",
    coverage: d.coverage,
  };
}

/**
 * The left column of every ticket page. Who the customer is, the emails
 * with them and the team's comments stay open; every other fact is one
 * line (label and value) that opens on a click. At Check in the facts are
 * editable in place and save on blur.
 */
export function Dossier({ data, editable, canComment }: { data: DossierData; editable: boolean; canComment: boolean }) {
  const router = useRouter();
  const [fields, setFields] = useState<Fields>(() => fieldsFrom(data));
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [, start] = useTransition();

  function patch(p: Partial<Fields>) {
    setFields((f) => ({ ...f, ...p }));
  }

  function save(next?: Partial<Fields>) {
    const payload = { ...fields, ...next };
    setSaveState("saving");
    setSaveError(null);
    start(async () => {
      const r = await updateTicketDetails(data.number, payload);
      if (!r.ok) {
        setSaveState("error");
        setSaveError(r.error);
        return;
      }
      setSaveState("saved");
      router.refresh();
    });
  }

  const coverageText = fields.coverage === "paid" ? "Out of warranty · billable" : "Warranty";
  const customerPhotos = data.photos.filter((p) => p.kind === "customer");
  const benchPhotos = data.photos.filter((p) => p.kind === "bench");
  const shipTo = editable ? addressInline(fields.shipTo.line1 || fields.shipTo.city || fields.shipTo.postal_code ? fields.shipTo : null) : addressInline(data.ship_to);
  const photoCount = (n: number) => `${n} photo${n === 1 ? "" : "s"}`;

  return (
    <aside className="flex w-full flex-none flex-col border-b border-rule px-4 pb-8 pt-8 sm:px-8 lg:w-[380px] lg:border-b-0 lg:border-r lg:pl-12 lg:pr-9">
      <div className="flex items-center justify-between gap-3">
        <Eyebrow>No. {data.number}</Eyebrow>
        {editable ? (
          <span className={cn("text-[11px] uppercase tracking-label", saveState === "error" ? "text-coral" : saveState === "saving" ? "text-ink-3" : "text-green")}>
            {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : saveState === "error" ? "Not saved" : ""}
          </span>
        ) : null}
      </div>
      {saveError ? <p role="alert" className="mt-2 text-xs text-coral">{saveError}</p> : null}

      <div className="mt-5 flex flex-1 flex-col">
        <Row label="Customer">
          {editable ? <Text value={fields.customerName} onChange={(v) => patch({ customerName: v })} onBlur={() => save()} /> : <Value>{data.customer_name}</Value>}
        </Row>
        <Row label="Email">
          {editable ? <Text value={fields.customerEmail ?? ""} onChange={(v) => patch({ customerEmail: v })} onBlur={() => save()} placeholder="Missing" type="email" /> : <Value muted={!data.customer_email}>{data.customer_email ?? "Missing"}</Value>}
        </Row>
        <Row label="Customer emails">
          <EmailThread number={data.number} data={data.thread} />
        </Row>
        {editable || data.customer_phone ? (
          <Fold label="Phone" summary={(editable ? fields.customerPhone : data.customer_phone) || "None"} muted={!(editable ? fields.customerPhone : data.customer_phone)} fixed={!editable}>
            <Text value={fields.customerPhone ?? ""} onChange={(v) => patch({ customerPhone: v })} onBlur={() => save()} placeholder="Optional" />
          </Fold>
        ) : null}
        <Fold label="Ship to" summary={shipTo || "No address yet"} muted={!shipTo}>
          {editable ? (
            <div className="grid gap-1.5">
              <Text value={fields.shipTo.line1 ?? ""} onChange={(v) => patch({ shipTo: { ...fields.shipTo, line1: v } })} onBlur={() => save()} placeholder="Street" />
              <Text value={fields.shipTo.line2 ?? ""} onChange={(v) => patch({ shipTo: { ...fields.shipTo, line2: v } })} onBlur={() => save()} placeholder="Apt, suite" />
              <div className="grid grid-cols-[1fr_56px_72px] gap-1.5">
                <Text value={fields.shipTo.city ?? ""} onChange={(v) => patch({ shipTo: { ...fields.shipTo, city: v } })} onBlur={() => save()} placeholder="City" />
                <Text value={fields.shipTo.state ?? ""} onChange={(v) => patch({ shipTo: { ...fields.shipTo, state: v } })} onBlur={() => save()} placeholder="ST" />
                <Text value={fields.shipTo.postal_code ?? ""} onChange={(v) => patch({ shipTo: { ...fields.shipTo, postal_code: v } })} onBlur={() => save()} placeholder="ZIP" />
              </div>
              <CountrySelect value={fields.shipTo.country ?? ""} onChange={(v) => { patch({ shipTo: { ...fields.shipTo, country: v } }); save({ shipTo: { ...fields.shipTo, country: v } }); }} className="h-7 w-full text-base text-ink" />
            </div>
          ) : (
            <Value muted={!data.ship_to}>{data.ship_to ? addressInline(data.ship_to) : "No address yet"}</Value>
          )}
        </Fold>
        <Fold label="Watch" summary={editable ? fields.watch : data.watch} fixed={!editable}>
          <Text value={fields.watch} onChange={(v) => patch({ watch: v })} onBlur={() => save()} placeholder="Model" />
        </Fold>
        <Fold label="Serial" summary={(editable ? fields.serial : data.serial) || "—"} muted={!(editable ? fields.serial : data.serial)} mono fixed={!editable}>
          <Text value={fields.serial ?? ""} onChange={(v) => patch({ serial: v })} onBlur={() => save()} placeholder="Optional" mono />
        </Fold>
        <Fold label="Coverage" summary={coverageText} fixed={!editable}>
          <Segmented size="sm" value={fields.coverage} options={[{ value: "warranty", label: "Warranty" }, { value: "paid", label: "Billable" }]} onChange={(v) => { patch({ coverage: v }); save({ coverage: v }); }} aria-label="Coverage" />
        </Fold>
        {data.received_at ? <Fold label="Received" summary={formatDate(data.received_at)} fixed /> : null}
        <Fold label="Customer said" summary={data.issue || "Nothing recorded"} muted={!data.issue} extra={customerPhotos.length ? photoCount(customerPhotos.length) : undefined}>
          <p className="text-sm leading-relaxed text-ink-2">{data.issue || <span className="text-ink-3">Nothing recorded.</span>}</p>
          <PhotoStrip number={data.number} kind="customer" photos={customerPhotos} canEdit={canComment} />
        </Fold>
        {canComment || benchPhotos.length ? (
          <Fold label="From the bench" summary={benchPhotos.length ? photoCount(benchPhotos.length) : "No photos"} muted={!benchPhotos.length}>
            <PhotoStrip number={data.number} kind="bench" photos={benchPhotos} canEdit={canComment} />
          </Fold>
        ) : null}
        {data.bench_note ? (
          <Fold label="Note to the bench" summary={data.bench_note}>
            <p className="text-sm leading-relaxed text-ink-2">{data.bench_note}</p>
          </Fold>
        ) : null}

        <Comments number={data.number} customer={data.customer_name} watch={data.watch} comments={data.comments} canComment={canComment} />
      </div>
    </aside>
  );
}

function Row({ label, trailing, children }: { label: string; trailing?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-rule py-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] uppercase tracking-label text-ink-3">{label}</span>
        {trailing}
      </div>
      {children}
    </div>
  );
}

/**
 * A fact kept to one line: its label, and its value cut short on the right. A click opens it to the whole value (or
 * the fields that edit it). `fixed` is a line with nothing more to show.
 */
function Fold({ label, summary, extra, muted, mono, fixed, children }: { label: string; summary: string; extra?: string; muted?: boolean; mono?: boolean; fixed?: boolean; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const line = (
    <>
      <span className="shrink-0 text-[11px] uppercase tracking-label text-ink-3">{label}</span>
      <span className="flex min-w-0 flex-1 justify-end gap-1.5 text-sm">
        {open ? null : (
          <>
            <span className={cn("truncate", mono && "font-mono", muted ? "text-ink-3" : "text-ink-2")}>{summary}</span>
            {extra ? <span className="shrink-0 text-ink-3">· {extra}</span> : null}
          </>
        )}
      </span>
    </>
  );
  if (fixed) return <div className="flex min-h-10 items-center gap-3 border-t border-rule pr-[22px]">{line}</div>;
  return (
    <div className="border-t border-rule">
      <button type="button" onClick={() => setOpen((x) => !x)} aria-expanded={open} className="group flex min-h-10 w-full items-center gap-3 text-left">
        {line}
        <span className="shrink-0 text-ink-3 transition-colors group-hover:text-ink-2">{open ? <CaretDown size={10} aria-hidden /> : <CaretRight size={10} aria-hidden />}</span>
      </button>
      {open ? <div className="flex flex-col gap-1.5 pb-3.5">{children}</div> : null}
    </div>
  );
}

function Value({ children, mono, muted }: { children: ReactNode; mono?: boolean; muted?: boolean }) {
  return <span className={cn("text-base", mono && "font-mono", muted ? "text-ink-3" : "text-ink")}>{children}</span>;
}

function Text({ value, onChange, onBlur, placeholder, type = "text", mono }: { value: string; onChange: (v: string) => void; onBlur: () => void; placeholder?: string; type?: string; mono?: boolean }) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
      placeholder={placeholder}
      className={cn("w-full border-b border-transparent bg-transparent text-base text-ink outline-none transition-colors placeholder:text-ink-3 hover:border-rule focus:border-gold focus-visible:outline-none", mono && "font-mono")}
    />
  );
}
