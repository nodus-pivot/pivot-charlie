"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { CheckCircle, Warning } from "@phosphor-icons/react";
import { Button, buttonClasses } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { buyLabel, clearStuckLabel, getLabelRates, refetchLabelPdf, voidLabel, type RatesResult } from "../actions";
import { money, serviceLabel, type RateOption } from "../rates";

/** The ticket's live outbound label, as the Ship step shows it. */
export type ShipLabel = {
  id: string;
  /** active = bought · creating = a purchase is in flight · stuck = a purchase never finished. */
  state: "active" | "creating" | "stuck";
  generatedAt: string;
  carrier: string | null;
  service: string | null;
  tracking: string | null;
  cost: number | null;
  quoted: number | null;
  hasPdf: boolean;
  note: string | null;
};

type Rates = Extract<RatesResult, { ok: true }>;

/**
 * The Label card on the Ship step: the bought label (print, void), a purchase
 * that needs a person to look at ShipStation, or the way to get one: rates
 * for every carrier on the account, cheapest first, then Buy. `byHand` is the
 * carrier + tracking inputs, shown while there is no label.
 */
export function LabelCard({
  number,
  label,
  voidedLabels,
  ready,
  byHand,
  disabled,
}: {
  number: string;
  label: ShipLabel | null;
  /** Earlier labels on this ticket that were voided, newest first. */
  voidedLabels: string[];
  /** The workspace has a ShipStation key. */
  ready: boolean;
  byHand: ReactNode;
  disabled: boolean;
}) {
  const router = useRouter();
  const [rates, setRates] = useState<Rates | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [signature, setSignature] = useState(false);
  const [open, setOpen] = useState(false);
  const [confirmVoid, setConfirmVoid] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, load] = useTransition();
  const [working, work] = useTransition();
  const busy = loading || working;

  function fetchRates(sig: boolean) {
    setError(null);
    setOpen(true);
    load(async () => {
      const r = await getLabelRates(number, { signature: sig });
      if (!r.ok) {
        setRates(null);
        setError(r.error);
        return;
      }
      setRates(r);
      setPicked((was) => (was && r.rates.some((x) => x.key === was) ? was : (r.rates[0]?.key ?? null)));
    });
  }

  function act(fn: () => Promise<{ ok: true; warning?: string } | { ok: false; error: string }>, done?: () => void) {
    setError(null);
    setNotice(null);
    work(async () => {
      const r = await fn();
      if (!r.ok) setError(r.error);
      else {
        if (r.warning) setNotice(r.warning);
        done?.();
      }
      // Either way the server may have changed the label row: show what is true now.
      router.refresh();
    });
  }

  const chosen = rates?.rates.find((r) => r.key === picked) ?? null;
  const history = voidedLabels.length ? (
    <ul className="flex flex-col gap-0.5 border-t border-rule pt-2 text-[12px] text-ink-3">
      {voidedLabels.map((v, i) => <li key={i}>{v}</li>)}
    </ul>
  ) : null;
  const messages = (
    <>
      {error ? <p role="alert" className="text-[13px] text-coral">{error}</p> : null}
      {notice ? <p role="status" className="text-[13px] text-amber">{notice}</p> : null}
    </>
  );

  if (label?.state === "active") {
    const drift = label.cost != null && label.quoted != null && Math.abs(label.cost - label.quoted) > 1;
    return (
      <>
        <span className="flex items-center gap-2 text-[15px] text-ink">
          <CheckCircle size={16} className="shrink-0 text-green" aria-hidden /> Generated {label.generatedAt}
        </span>
        <span className="text-[14px] text-ink-2">
          {serviceLabel(label.carrier, label.service)}
          {label.cost != null ? ` · ${money(label.cost)}` : ""}
          {drift ? <span className="text-amber"> (estimate {money(label.quoted)})</span> : null}
        </span>
        {label.tracking ? <span className="font-mono text-[13px] text-ink-2">{label.tracking}</span> : null}
        {confirmVoid ? (
          <div className="mt-1 flex flex-col gap-2 border-t border-rule pt-2.5">
            <p className="text-[13px] text-ink-2">Void this label with ShipStation? It can&apos;t be used after that, and you can then generate a new one.</p>
            <div className="flex gap-2">
              <Button size="sm" variant="primary" disabled={disabled || busy} onClick={() => act(() => voidLabel(number, label.id), () => setConfirmVoid(false))}>{working ? "Voiding…" : "Void label"}</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmVoid(false)}>Keep it</Button>
            </div>
          </div>
        ) : (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {label.hasPdf ? (
              <a href={`/api/label?id=${label.id}`} target="_blank" rel="noreferrer" className={buttonClasses("primary", "sm")}>Print label</a>
            ) : (
              <Button size="sm" variant="primary" disabled={disabled || busy} onClick={() => act(() => refetchLabelPdf(number, label.id))}>{working ? "Fetching…" : "Fetch the PDF"}</Button>
            )}
            <Button size="sm" disabled={disabled || busy} onClick={() => { setError(null); setConfirmVoid(true); }}>Void</Button>
          </div>
        )}
        {!label.hasPdf && !confirmVoid ? <span className="text-[12px] text-ink-3">The label was bought, but its PDF hasn&apos;t been copied over yet.</span> : null}
        {messages}
        {history}
      </>
    );
  }

  if (label?.state === "creating") {
    return (
      <>
        <span className="text-[15px] text-ink">Buying the label…</span>
        <span className="text-[13px] text-ink-3">{serviceLabel(label.carrier, label.service)}. This takes a few seconds; reload if it doesn&apos;t change.</span>
        {history}
      </>
    );
  }

  if (label?.state === "stuck") {
    return (
      <>
        <span className="flex items-center gap-2 text-[15px] text-amber">
          <Warning size={16} className="shrink-0" aria-hidden /> A label purchase didn&apos;t finish
        </span>
        <span className="text-[13px] text-ink-2">
          {serviceLabel(label.carrier, label.service)} · started {label.generatedAt}. {label.note ?? "ShipStation never answered."}
        </span>
        <span className="text-[13px] text-ink-3">Look in ShipStation for a label for {number}. If there is one, void it there. Then clear this to try again.</span>
        <div className="mt-1">
          <Button size="sm" disabled={disabled || busy} onClick={() => act(() => clearStuckLabel(number, label.id))}>{working ? "Clearing…" : "I checked · clear it"}</Button>
        </div>
        {messages}
        {history}
      </>
    );
  }

  return (
    <>
      {byHand}
      {open ? (
        <div className="mt-1 flex flex-col gap-2.5 border-t border-rule pt-3">
          {loading && !rates ? <span className="text-[13px] text-ink-3">Getting rates from ShipStation…</span> : null}
          {rates ? (
            <>
              <span className="text-[12px] text-ink-3">{rates.from} → {rates.to} · {rates.parcel}</span>
              <div role="radiogroup" aria-label="Shipping rates" className={cn("flex max-h-[264px] flex-col overflow-y-auto border-y border-rule", loading && "opacity-60")}>
                {rates.rates.map((r) => <RateRow key={r.key} rate={r} picked={picked === r.key} onPick={() => setPicked(r.key)} disabled={disabled || busy} />)}
              </div>
              <label className="flex items-center gap-2 text-[13px] text-ink-2">
                <input type="checkbox" checked={signature} disabled={disabled || busy} onChange={(e) => { setSignature(e.target.checked); fetchRates(e.target.checked); }} className="size-3.5 accent-[var(--color-gold)]" />
                Signature on delivery
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" disabled={disabled || busy || !chosen} onClick={() => chosen && act(() => buyLabel(number, { rateKey: chosen.key, signature }))}>
                  {working ? "Buying…" : chosen ? `Buy label · ${money(chosen.amount)}` : "Buy label"}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setOpen(false); setRates(null); setError(null); }}>Cancel</Button>
              </div>
              <span className="text-[12px] text-ink-3">Charged to this workspace&apos;s ShipStation account. Prices are estimates; the final charge can differ a little.</span>
            </>
          ) : null}
          {!rates && !loading ? <div><Button size="sm" disabled={disabled} onClick={() => fetchRates(signature)}>Try again</Button></div> : null}
        </div>
      ) : (
        <span className="flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
          {ready ? (
            <><Button size="sm" variant="primary" disabled={disabled || busy} onClick={() => fetchRates(signature)}>Generate label</Button> or enter tracking by hand</>
          ) : (
            <>Enter tracking by hand. To generate labels here, an admin adds a ShipStation key in Ops › Workspace.</>
          )}
        </span>
      )}
      {messages}
      {history}
    </>
  );
}

function RateRow({ rate, picked, onPick, disabled }: { rate: RateOption; picked: boolean; onPick: () => void; disabled: boolean }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={picked}
      disabled={disabled}
      onClick={onPick}
      className={cn(
        "grid grid-cols-[14px_1fr_auto] items-center gap-2.5 border-b border-rule px-1.5 py-2 text-left transition-colors last:border-b-0 disabled:pointer-events-none",
        picked ? "bg-gold/10" : "hover:bg-panel",
      )}
    >
      <span className={cn("size-3 rounded-pill border", picked ? "border-gold bg-gold" : "border-border-strong")} aria-hidden />
      <span className="flex min-w-0 flex-col">
        <span className={cn("truncate text-[14px]", picked ? "text-ink" : "text-ink-2")}>{rate.serviceName}</span>
        <span className="truncate text-[12px] text-ink-3">{rate.carrierName}{rate.days != null ? ` · ${rate.days} day${rate.days === 1 ? "" : "s"}` : ""}</span>
      </span>
      <span className={cn("font-mono text-[14px]", picked ? "text-gold-light" : "text-ink-2")}>{money(rate.amount)}</span>
    </button>
  );
}
