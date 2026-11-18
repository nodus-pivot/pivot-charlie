import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * The one ShipStation client (API V2, https://api.shipstation.com/v2).
 * Each workspace has its own key, kept in Supabase Vault and read back only
 * here, as the service role. The key never leaves the server. Never throws:
 * callers show the error and carry on.
 */

const BASE = "https://api.shipstation.com/v2";

export type ShipStationCheck = { ok: true; carriers: string[] } | { ok: false; error: string };

/** The workspace's key, or null when none is set. */
export async function shipstationKey(workspaceId: string): Promise<string | null> {
  const { data, error } = await createAdminClient().rpc("get_shipstation_key", { p_workspace: workspaceId });
  if (error) throw new Error(error.message);
  return data || null;
}

/**
 * Asks ShipStation for the account's carriers with the given key. Free and
 * read-only, so it doubles as the "is this key good?" test before one is
 * stored and as the Test connection button afterwards.
 */
export async function checkShipStationKey(key: string): Promise<ShipStationCheck> {
  try {
    const res = await fetch(`${BASE}/carriers`, { headers: { "API-Key": key }, cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: "ShipStation didn't accept this key. Use the V2 API key from ShipStation › Settings › Account › API Settings." };
    }
    if (res.status === 429) return { ok: false, error: "ShipStation is rate-limiting requests. Wait a minute and try again." };
    const data = (await res.json().catch(() => null)) as { carriers?: { friendly_name?: string; nickname?: string; carrier_code?: string }[]; errors?: { message?: string }[] } | null;
    if (!res.ok) return { ok: false, error: `ShipStation: ${data?.errors?.[0]?.message ?? `error ${res.status}`}` };
    const carriers = (data?.carriers ?? []).map((c) => c.friendly_name || c.nickname || c.carrier_code || "").filter(Boolean);
    return { ok: true, carriers: [...new Set(carriers)] };
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    return { ok: false, error: timedOut ? "ShipStation did not answer in time. Try again." : "Could not reach ShipStation. Try again." };
  }
}

/* ---------------------------------------------------------------- requests */

/**
 * `failed` is a definite no from ShipStation (nothing happened). `unknown`
 * means the request may or may not have gone through (timeout, dropped
 * connection, a 5xx): for a purchase, treat it as "a label may exist".
 */
export type ShipStationResponse<T> = { ok: true; data: T } | { ok: false; kind: "failed" | "unknown"; error: string };

type ErrorBody = { errors?: { message?: string }[]; message?: string } | null;

async function request<T>(key: string, method: "GET" | "POST" | "PUT", path: string, body?: unknown, timeoutMs = 30000): Promise<ShipStationResponse<T>> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: { "API-Key": key, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    return { ok: false, kind: "unknown", error: timedOut ? "ShipStation did not answer in time." : "Could not reach ShipStation." };
  }
  const data = (await res.json().catch(() => null)) as unknown;
  if (res.ok) return { ok: true, data: data as T };
  const said = (data as ErrorBody)?.errors?.[0]?.message ?? (data as ErrorBody)?.message;
  if (res.status === 401 || res.status === 403) return { ok: false, kind: "failed", error: "ShipStation rejected the saved key. Replace it in Ops › Workspace." };
  if (res.status === 429) return { ok: false, kind: "failed", error: "ShipStation is rate-limiting requests. Wait a minute and try again." };
  return { ok: false, kind: res.status >= 500 ? "unknown" : "failed", error: `ShipStation: ${said ?? `error ${res.status}`}` };
}

export type SsAddress = {
  name: string;
  phone: string;
  company_name?: string;
  address_line1: string;
  address_line2?: string;
  city_locality: string;
  state_province: string;
  postal_code: string;
  country_code: string;
  address_residential_indicator: "yes" | "no" | "unknown";
};
export type SsPackage = { weight: { value: number; unit: "pound" | "ounce" }; dimensions: { unit: "inch"; length: number; width: number; height: number } };
type Money = { currency?: string; amount?: number } | null;
export type SsRate = {
  carrier_id: string;
  carrier_code: string | null;
  carrier_friendly_name: string | null;
  service_code: string | null;
  service_type: string | null;
  package_type: string | null;
  shipping_amount: Money;
  insurance_amount: Money;
  confirmation_amount: Money;
  other_amount: Money;
  delivery_days: number | null;
  validation_status: string | null;
  error_messages: string[] | null;
};
export type SsLabel = {
  label_id: string;
  status: string;
  shipment_id: string | null;
  tracking_number: string | null;
  shipment_cost: Money;
  carrier_id: string | null;
  carrier_code: string | null;
  service_code: string | null;
  label_download: { pdf?: string; href?: string } | null;
  voided?: boolean;
};

export async function listCarrierIds(key: string): Promise<ShipStationResponse<string[]>> {
  const r = await request<{ carriers?: { carrier_id: string }[] }>(key, "GET", "/carriers", undefined, 15000);
  return r.ok ? { ok: true, data: (r.data.carriers ?? []).map((c) => c.carrier_id).filter(Boolean) } : r;
}

/**
 * Price estimates for every service the given carriers offer on this lane.
 * Free, and unlike POST /v2/rates it creates nothing on the ShipStation
 * account. Estimates carry no rate id: a label is bought by carrier + service.
 */
export async function estimateRates(key: string, input: { carrierIds: string[]; from: SsAddress; to: SsAddress; pkg: SsPackage; signature: boolean }): Promise<ShipStationResponse<SsRate[]>> {
  return request<SsRate[]>(key, "POST", "/rates/estimate", {
    carrier_ids: input.carrierIds,
    from_country_code: input.from.country_code,
    from_postal_code: input.from.postal_code,
    from_city_locality: input.from.city_locality,
    from_state_province: input.from.state_province,
    to_country_code: input.to.country_code,
    to_postal_code: input.to.postal_code,
    to_city_locality: input.to.city_locality,
    to_state_province: input.to.state_province,
    weight: input.pkg.weight,
    dimensions: input.pkg.dimensions,
    confirmation: input.signature ? "signature" : "none",
    address_residential_indicator: input.to.address_residential_indicator,
  });
}

/** Buys a label. This charges the workspace's ShipStation account. */
export async function createLabel(key: string, input: { carrierId: string; serviceCode: string; from: SsAddress; to: SsAddress; pkg: SsPackage; signature: boolean; reference: string }): Promise<ShipStationResponse<SsLabel>> {
  return request<SsLabel>(key, "POST", "/labels", {
    shipment: {
      carrier_id: input.carrierId,
      service_code: input.serviceCode,
      external_order_id: input.reference,
      ship_to: input.to,
      ship_from: input.from,
      confirmation: input.signature ? "signature" : "none",
      packages: [input.pkg],
    },
    label_format: "pdf",
    label_layout: "4x6",
  }, 45000);
}

export async function getLabel(key: string, labelId: string): Promise<ShipStationResponse<SsLabel>> {
  return request<SsLabel>(key, "GET", `/labels/${encodeURIComponent(labelId)}`, undefined, 15000);
}

export async function voidLabel(key: string, labelId: string): Promise<ShipStationResponse<{ approved: boolean; message: string | null }>> {
  return request<{ approved: boolean; message: string | null }>(key, "PUT", `/labels/${encodeURIComponent(labelId)}/void`);
}

/** The label PDF's bytes. The key is only sent to ShipStation's own host. */
export async function downloadLabelPdf(key: string, url: string): Promise<Uint8Array | null> {
  try {
    const host = new URL(url).hostname;
    const headers: Record<string, string> = host === "api.shipstation.com" ? { "API-Key": key } : {};
    const res = await fetch(url, { headers, cache: "no-store", signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    // %PDF
    if (bytes.length < 5 || bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) return null;
    return bytes;
  } catch {
    return null;
  }
}
