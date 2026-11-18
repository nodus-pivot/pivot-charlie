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
