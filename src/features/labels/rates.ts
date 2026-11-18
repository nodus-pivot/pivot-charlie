import type { Address } from "@/lib/address";
import type { SsAddress, SsPackage, SsRate } from "@/lib/shipstation";

/**
 * Pure helpers for shipping labels: addresses in ShipStation's shape, the
 * package every repair ships in, and turning ShipStation's raw estimates
 * into the short list a person picks from. No I/O; covered by rates.test.ts.
 */

/** One watch in its box. The old Pivot shipped every repair with these numbers. */
export const DEFAULT_PACKAGE: SsPackage = {
  weight: { value: 1, unit: "pound" },
  dimensions: { unit: "inch", length: 8, width: 6, height: 4 },
};

/** A bench address may carry the phone number carriers require on the sender. */
export type BenchAddress = Address & { phone?: string | null };

export type RateOption = {
  /** carrier id + service code: what a purchase is made with. */
  key: string;
  carrierId: string;
  carrierCode: string | null;
  carrierName: string;
  serviceCode: string;
  serviceName: string;
  /** Shipping + confirmation + insurance + other fees, in dollars. */
  amount: number;
  days: number | null;
};

const clean = (v: string | null | undefined) => (v ?? "").trim();

/**
 * An address ShipStation will accept, or the reason it won't. Labels are
 * US-only for now: international needs a customs form.
 */
export function toSsAddress(
  a: Address | null | undefined,
  opts: { name: string; phone: string | null | undefined; what: string; residential: SsAddress["address_residential_indicator"] },
): { ok: true; address: SsAddress } | { ok: false; error: string } {
  if (!a) return { ok: false, error: `${opts.what} is missing.` };
  const country = (clean(a.country) || "US").toUpperCase();
  if (country !== "US") return { ok: false, error: `${opts.what} is outside the US. International labels need a customs form, which Pivot doesn't do yet: buy it in ShipStation and enter the tracking by hand.` };
  const missing = [
    !clean(a.line1) && "street",
    !clean(a.city) && "city",
    !clean(a.state) && "state",
    !clean(a.postal_code) && "ZIP",
  ].filter(Boolean);
  if (missing.length) return { ok: false, error: `${opts.what} is missing its ${missing.join(", ")}.` };
  const phone = clean(opts.phone).replace(/[^\d+]/g, "");
  if (phone.replace(/\D/g, "").length < 10) return { ok: false, error: `${opts.what} needs a phone number.` };
  if (!clean(opts.name)) return { ok: false, error: `${opts.what} needs a name.` };
  return {
    ok: true,
    address: {
      name: clean(opts.name).slice(0, 100),
      phone,
      address_line1: clean(a.line1),
      ...(clean(a.line2) ? { address_line2: clean(a.line2) } : {}),
      city_locality: clean(a.city),
      state_province: clean(a.state).toUpperCase(),
      postal_code: clean(a.postal_code),
      country_code: country,
      address_residential_indicator: opts.residential,
    },
  };
}

const amount = (m: { amount?: number } | null | undefined) => (typeof m?.amount === "number" && Number.isFinite(m.amount) ? m.amount : 0);

/** What a rate costs in total: carriers split fuel and delivery-area fees into `other`. */
export function rateTotal(r: Pick<SsRate, "shipping_amount" | "insurance_amount" | "confirmation_amount" | "other_amount">): number {
  return Math.round((amount(r.shipping_amount) + amount(r.insurance_amount) + amount(r.confirmation_amount) + amount(r.other_amount)) * 100) / 100;
}

/** Services that are not for a watch in a box. Media Mail is books and recordings only. */
const NOT_FOR_WATCHES = new Set(["usps_media_mail", "usps_library_mail"]);

/**
 * The pickable list: one row per carrier + service for a plain box, cheapest
 * first. Drops what the carrier could not price, flat-rate envelopes and
 * boxes (a different package), and services a watch cannot ship by.
 */
export function usableRates(raw: SsRate[]): RateOption[] {
  const best = new Map<string, RateOption>();
  for (const r of raw) {
    if (!r.carrier_id || !r.service_code || !r.shipping_amount) continue;
    if (r.validation_status === "invalid" || (r.error_messages?.length ?? 0) > 0) continue;
    if (r.package_type && r.package_type !== "package") continue;
    if (NOT_FOR_WATCHES.has(r.service_code)) continue;
    const total = rateTotal(r);
    if (total <= 0) continue;
    const key = `${r.carrier_id}:${r.service_code}`;
    const option: RateOption = {
      key,
      carrierId: r.carrier_id,
      carrierCode: r.carrier_code,
      carrierName: clean(r.carrier_friendly_name) || clean(r.carrier_code) || "Carrier",
      serviceCode: r.service_code,
      serviceName: clean(r.service_type) || r.service_code,
      amount: total,
      days: typeof r.delivery_days === "number" ? r.delivery_days : null,
    };
    const had = best.get(key);
    if (!had || option.amount < had.amount) best.set(key, option);
  }
  return [...best.values()].sort((a, b) => a.amount - b.amount || (a.days ?? 99) - (b.days ?? 99) || a.serviceName.localeCompare(b.serviceName));
}

/** A charge more than a dollar off the estimate is worth a second look. */
export function costDrift(quoted: number | null, cost: number | null): number | null {
  if (quoted == null || cost == null) return null;
  const drift = Math.round((cost - quoted) * 100) / 100;
  return Math.abs(drift) > 1 ? drift : null;
}

/** "USPS Ground Advantage", "FedEx One Balance · FedEx 2Day": the carrier is left off when the service already names it. */
export function serviceLabel(carrier: string | null | undefined, service: string | null | undefined): string {
  const c = clean(carrier), s = clean(service);
  if (!c || !s) return c || s;
  return s.toLowerCase().includes(c.toLowerCase()) ? s : `${c} · ${s}`;
}

export function money(n: number | null | undefined): string {
  return n == null ? "" : `$${n.toFixed(2)}`;
}

/** A `creating` row this old is no longer mid-purchase: the request died. */
export const STUCK_AFTER_MS = 2 * 60 * 1000;
