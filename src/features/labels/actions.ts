"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getCurrentUser } from "@/features/auth/queries";
import { canActOn } from "@/features/pipeline";
import type { Address } from "@/lib/address";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { createLabel, downloadLabelPdf, estimateRates, getLabel, listCarrierIds, shipstationKey, voidLabel as voidShipStationLabel, type SsAddress, type SsLabel } from "@/lib/shipstation";
import { DEFAULT_PACKAGE, STUCK_AFTER_MS, costDrift, money, serviceLabel, toSsAddress, usableRates, type BenchAddress, type RateOption } from "./rates";

/**
 * Shipping labels through ShipStation, from the Ship step.
 *
 * Buying is two-step so a label is never bought twice: a `creating` row
 * claims the ticket's one live outbound slot (a unique index refuses a
 * second), then ShipStation is called, then the row becomes `active` or
 * `failed`. If ShipStation's answer never arrives the row stays `creating`
 * and blocks another purchase until a person has checked ShipStation.
 *
 * ticket_labels is written with the service role only; every action first
 * checks that the caller owns the Ship step.
 */

export type LabelResult = { ok: true; warning?: string } | { ok: false; error: string };
export type RatesResult =
  | { ok: true; rates: RateOption[]; from: string; to: string; parcel: string }
  | { ok: false; error: string };

const BUCKET = "shipping_labels";

async function loadShipTicket(ticketNumber: string) {
  const user = await getCurrentUser();
  if (!user) return { ok: false as const, error: "You're signed out." };
  const supabase = await createClient();
  const { data: t } = await supabase
    .from("tickets")
    .select("id, number, stage, workspace_id, brand_id, customer_name, customer_phone, ship_to, return_to_everett")
    .eq("number", ticketNumber)
    .maybeSingle();
  if (!t) return { ok: false as const, error: "Ticket not found." };
  if (t.stage !== "ship") return { ok: false as const, error: "The ticket is not at Ship any more. Reload." };
  if (!canActOn(user.grants, "ship", t.workspace_id, t.brand_id)) return { ok: false as const, error: "Your role doesn't own this step." };
  return { ok: true as const, t, supabase, userId: user.id, userName: user.profile.display_name };
}
type Loaded = Extract<Awaited<ReturnType<typeof loadShipTicket>>, { ok: true }>;

function refresh(ticketNumber: string) {
  revalidatePath(`/service-center/tickets/${ticketNumber}`);
  revalidatePath("/service-center");
}

/** Bench → customer (or → Everett for a return-to-fulfillment ticket), in ShipStation's shape. */
async function route(c: Loaded): Promise<{ ok: true; from: SsAddress; to: SsAddress } | { ok: false; error: string }> {
  const { data: ws } = await c.supabase.from("workspaces").select("name, bench_address, fulfillment_address").eq("id", c.t.workspace_id).maybeSingle();
  const bench = (ws?.bench_address as BenchAddress | null) ?? null;
  const from = toSsAddress(bench, { name: bench?.name || ws?.name || "", phone: bench?.phone, what: "The bench address (Ops › Workspace)", residential: "no" });
  if (!from.ok) return from;
  if (c.t.return_to_everett) {
    const everett = (ws?.fulfillment_address as Address | null) ?? null;
    const to = toSsAddress(everett, { name: everett?.name || "Fulfillment", phone: bench?.phone, what: "The fulfillment address (Ops › Workspace)", residential: "no" });
    return to.ok ? { ok: true, from: from.address, to: to.address } : to;
  }
  // Carriers want a phone on the recipient; fall back to the bench's when the customer gave none.
  const to = toSsAddress(c.t.ship_to as Address | null, { name: c.t.customer_name, phone: c.t.customer_phone || bench?.phone, what: "The ship-to address", residential: "unknown" });
  return to.ok ? { ok: true, from: from.address, to: to.address } : to;
}

async function keyFor(workspaceId: string): Promise<{ ok: true; key: string } | { ok: false; error: string }> {
  try {
    const key = await shipstationKey(workspaceId);
    return key ? { ok: true, key } : { ok: false, error: "No ShipStation key is saved for this workspace. An admin adds one in Ops › Workspace." };
  } catch {
    return { ok: false, error: "Could not read the ShipStation key. Try again." };
  }
}

async function quote(key: string, from: SsAddress, to: SsAddress, signature: boolean): Promise<{ ok: true; rates: RateOption[] } | { ok: false; error: string }> {
  const carriers = await listCarrierIds(key);
  if (!carriers.ok) return carriers;
  if (!carriers.data.length) return { ok: false, error: "No carriers are connected on the ShipStation account." };
  const est = await estimateRates(key, { carrierIds: carriers.data, from, to, pkg: DEFAULT_PACKAGE, signature });
  if (!est.ok) return est;
  const rates = usableRates(Array.isArray(est.data) ? est.data : []);
  if (!rates.length) return { ok: false, error: "ShipStation returned no rates for this address. Check the ship-to address." };
  return { ok: true, rates };
}

const place = (a: SsAddress) => `${a.name} · ${a.city_locality}, ${a.state_province} ${a.postal_code}`;
const PARCEL = `${DEFAULT_PACKAGE.weight.value} lb · ${DEFAULT_PACKAGE.dimensions.length}×${DEFAULT_PACKAGE.dimensions.width}×${DEFAULT_PACKAGE.dimensions.height} in`;

/** Price estimates for every carrier on the account, cheapest first. Free; nothing is bought or created. */
export async function getLabelRates(ticketNumber: string, opts: { signature: boolean }): Promise<RatesResult> {
  const c = await loadShipTicket(ticketNumber);
  if (!c.ok) return c;
  const k = await keyFor(c.t.workspace_id);
  if (!k.ok) return k;
  const r = await route(c);
  if (!r.ok) return r;
  const q = await quote(k.key, r.from, r.to, !!opts.signature);
  if (!q.ok) return q;
  return { ok: true, rates: q.rates, from: place(r.from), to: place(r.to), parcel: PARCEL };
}

const buyInput = z.object({ rateKey: z.string().min(3).max(200), signature: z.boolean() });

/** Buy the outbound label for the picked carrier + service. Charges the workspace's ShipStation account. */
export async function buyLabel(ticketNumber: string, raw: { rateKey: string; signature: boolean }): Promise<LabelResult> {
  const parsed = buyInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Pick a rate first." };
  const c = await loadShipTicket(ticketNumber);
  if (!c.ok) return c;
  const k = await keyFor(c.t.workspace_id);
  if (!k.ok) return k;
  const r = await route(c);
  if (!r.ok) return r;
  // Price it again here: the carrier, service and estimate come from ShipStation, never from the browser.
  const q = await quote(k.key, r.from, r.to, parsed.data.signature);
  if (!q.ok) return q;
  const rate = q.rates.find((x) => x.key === parsed.data.rateKey);
  if (!rate) return { ok: false, error: "That rate is no longer offered. Get rates again." };

  const admin = createAdminClient();
  const claim = await admin
    .from("ticket_labels")
    .insert({
      ticket_id: c.t.id,
      direction: "outbound",
      carrier_id: rate.carrierId,
      carrier_code: rate.carrierCode,
      carrier_name: rate.carrierName,
      service_code: rate.serviceCode,
      service_name: rate.serviceName,
      quoted_amount: rate.amount,
      ship_from: r.from,
      ship_to: r.to,
      signature_required: parsed.data.signature,
      created_by: c.userId,
    })
    .select("id")
    .single();
  if (claim.error || !claim.data) {
    if (claim.error?.code === "23505") return { ok: false, error: "This ticket already has a label, or one is being bought right now. Reload." };
    return { ok: false, error: claim.error?.message ?? "Could not start the purchase." };
  }
  const rowId = claim.data.id;

  const bought = await createLabel(k.key, {
    carrierId: rate.carrierId,
    serviceCode: rate.serviceCode,
    from: r.from,
    to: r.to,
    pkg: DEFAULT_PACKAGE,
    signature: parsed.data.signature,
    reference: `${c.t.number}-${rowId.slice(0, 8)}`,
  });

  if (!bought.ok) {
    if (bought.kind === "failed") {
      await admin.from("ticket_labels").update({ status: "failed", error: bought.error }).eq("id", rowId);
      refresh(ticketNumber);
      return { ok: false, error: `${bought.error} Nothing was bought.` };
    }
    // No clear answer: the slot stays claimed so nobody buys a second label blind.
    await admin.from("ticket_labels").update({ error: bought.error }).eq("id", rowId);
    refresh(ticketNumber);
    return { ok: false, error: `${bought.error} A label may or may not have been bought. Check ShipStation before trying again.` };
  }

  const label = bought.data;
  const tracking = (label.tracking_number ?? "").trim();
  if (!label.label_id || !tracking || label.status === "error") {
    const note = `ShipStation answered without a usable label (status ${label.status ?? "unknown"}${label.label_id ? `, label ${label.label_id}` : ""}).`;
    await admin.from("ticket_labels").update({ error: note, shipstation_label_id: label.label_id || null }).eq("id", rowId);
    refresh(ticketNumber);
    return { ok: false, error: `${note} Check ShipStation before trying again.` };
  }

  const cost = typeof label.shipment_cost?.amount === "number" ? label.shipment_cost.amount : null;
  const saved = await admin
    .from("ticket_labels")
    .update({
      status: "active",
      shipstation_label_id: label.label_id,
      shipstation_shipment_id: label.shipment_id,
      carrier_code: label.carrier_code ?? rate.carrierCode,
      tracking,
      cost,
      currency: (label.shipment_cost?.currency ?? "usd").toLowerCase(),
      error: null,
    })
    .eq("id", rowId);
  if (saved.error) {
    // The money is spent but the row could not be marked active. It stays `creating`, so no second label is bought.
    console.error("[labels] bought but not saved", { ticket: c.t.number, row: rowId, label: label.label_id, tracking, error: saved.error.message });
    refresh(ticketNumber);
    return { ok: false, error: `The label WAS bought (tracking ${tracking}, ShipStation label ${label.label_id}) but Pivot could not save it: ${saved.error.message}. Don't buy another; tell an admin.` };
  }

  await storePdf(admin, k.key, { id: rowId, ticketId: c.t.id }, label);
  await c.supabase.from("ticket_events").insert({
    ticket_id: c.t.id,
    type: "label_bought",
    actor_id: c.userId,
    body: `Label bought · ${serviceLabel(rate.carrierName, rate.serviceName)} · ${money(cost ?? rate.amount)} · ${tracking}`,
    payload: { label_id: rowId, shipstation_label_id: label.label_id, cost, quoted: rate.amount },
  });
  refresh(ticketNumber);
  const drift = costDrift(rate.amount, cost);
  return drift == null ? { ok: true } : { ok: true, warning: `The estimate was ${money(rate.amount)} but ShipStation charged ${money(cost)}.` };
}

type Admin = ReturnType<typeof createAdminClient>;

/** Copy the PDF into our private bucket. A failure here never undoes the label: the card offers to fetch it again. */
async function storePdf(admin: Admin, key: string, row: { id: string; ticketId: string }, label: SsLabel): Promise<boolean> {
  const url = label.label_download?.pdf ?? label.label_download?.href;
  if (!url) return false;
  const bytes = await downloadLabelPdf(key, url);
  if (!bytes) return false;
  const path = `tickets/${row.ticketId}/${row.id}.pdf`;
  const up = await admin.storage.from(BUCKET).upload(path, bytes, { contentType: "application/pdf", upsert: true });
  if (up.error) return false;
  const { error } = await admin.from("ticket_labels").update({ pdf_path: path }).eq("id", row.id);
  return !error;
}

const idInput = z.uuid();

async function loadLabel(c: Loaded, labelId: string) {
  if (!idInput.safeParse(labelId).success) return null;
  const { data } = await createAdminClient().from("ticket_labels").select("*").eq("id", labelId).eq("ticket_id", c.t.id).maybeSingle();
  return data;
}

/** Fetch the PDF from ShipStation again when the first copy did not land. */
export async function refetchLabelPdf(ticketNumber: string, labelId: string): Promise<LabelResult> {
  const c = await loadShipTicket(ticketNumber);
  if (!c.ok) return c;
  const row = await loadLabel(c, labelId);
  if (!row || row.status !== "active" || !row.shipstation_label_id) return { ok: false, error: "There is no active label to fetch." };
  const k = await keyFor(c.t.workspace_id);
  if (!k.ok) return k;
  const got = await getLabel(k.key, row.shipstation_label_id);
  if (!got.ok) return { ok: false, error: got.error };
  const ok = await storePdf(createAdminClient(), k.key, { id: row.id, ticketId: c.t.id }, got.data);
  if (!ok) return { ok: false, error: "ShipStation did not hand over the PDF. Try again, or print it from ShipStation." };
  refresh(ticketNumber);
  return { ok: true };
}

/** Void the active outbound label with ShipStation, which frees the ticket for a new one. */
export async function voidLabel(ticketNumber: string, labelId: string): Promise<LabelResult> {
  const c = await loadShipTicket(ticketNumber);
  if (!c.ok) return c;
  const row = await loadLabel(c, labelId);
  if (!row || row.status !== "active" || !row.shipstation_label_id) return { ok: false, error: "There is no active label to void. Reload." };
  const k = await keyFor(c.t.workspace_id);
  if (!k.ok) return k;
  const res = await voidShipStationLabel(k.key, row.shipstation_label_id);
  let voided = res.ok && res.data.approved;
  let why = res.ok ? (res.data.message ?? "ShipStation did not approve the void.") : res.error;
  if (!voided) {
    // Someone may have voided it in ShipStation already: ask before giving up.
    const now = await getLabel(k.key, row.shipstation_label_id);
    if (now.ok && (now.data.status === "voided" || now.data.voided === true)) voided = true;
    else if (!res.ok && res.kind === "unknown") why = `${res.error} The label may or may not have been voided. Check ShipStation.`;
  }
  if (!voided) return { ok: false, error: why.startsWith("ShipStation") ? why : `ShipStation: ${why}` };
  const { error } = await createAdminClient().from("ticket_labels").update({ status: "voided", voided_by: c.userId }).eq("id", row.id);
  if (error) return { ok: false, error: `ShipStation voided the label, but Pivot could not record it: ${error.message}` };
  await c.supabase.from("ticket_events").insert({
    ticket_id: c.t.id,
    type: "label_voided",
    actor_id: c.userId,
    body: `Label voided · ${serviceLabel(row.carrier_name, row.service_name)} · ${row.tracking ?? ""}`,
    payload: { label_id: row.id, shipstation_label_id: row.shipstation_label_id },
  });
  refresh(ticketNumber);
  return { ok: true };
}

/**
 * Release a purchase that never finished, after a person has checked
 * ShipStation and found no label. Only a `creating` row that is old or
 * carries an error qualifies, so a purchase in flight cannot be cleared.
 */
export async function clearStuckLabel(ticketNumber: string, labelId: string): Promise<LabelResult> {
  const c = await loadShipTicket(ticketNumber);
  if (!c.ok) return c;
  const row = await loadLabel(c, labelId);
  if (!row || row.status !== "creating") return { ok: false, error: "Nothing to clear. Reload." };
  const old = Date.now() - new Date(row.created_at).getTime() > STUCK_AFTER_MS;
  if (!old && !row.error) return { ok: false, error: "That purchase is still in progress. Wait a moment." };
  const note = `${row.error ? `${row.error} ` : ""}Cleared by ${c.userName} after checking ShipStation.`;
  const { error } = await createAdminClient().from("ticket_labels").update({ status: "failed", error: note }).eq("id", row.id).eq("status", "creating");
  if (error) return { ok: false, error: error.message };
  refresh(ticketNumber);
  return { ok: true };
}
