import { describe, expect, it } from "vitest";
import type { SsRate } from "@/lib/shipstation";
import { costDrift, rateTotal, serviceLabel, toSsAddress, usableRates } from "./rates";

const usd = (amount: number) => ({ currency: "usd", amount });

function rate(over: Partial<SsRate>): SsRate {
  return {
    carrier_id: "se-1",
    carrier_code: "usps",
    carrier_friendly_name: "USPS",
    service_code: "usps_ground_advantage",
    service_type: "USPS Ground Advantage",
    package_type: "package",
    shipping_amount: usd(7.43),
    insurance_amount: usd(0),
    confirmation_amount: usd(0),
    other_amount: usd(0),
    delivery_days: 3,
    validation_status: "unknown",
    error_messages: [],
    ...over,
  };
}

describe("rateTotal", () => {
  it("adds fuel and delivery-area fees to the shipping amount", () => {
    expect(rateTotal(rate({ shipping_amount: usd(8.28), other_amount: usd(6.67) }))).toBe(14.95);
  });
  it("counts the signature fee", () => {
    expect(rateTotal(rate({ shipping_amount: usd(7.43), confirmation_amount: usd(3.7) }))).toBe(11.13);
  });
});

describe("usableRates", () => {
  it("sorts by total price, not by the shipping amount alone", () => {
    const out = usableRates([
      rate({ carrier_id: "se-2", carrier_friendly_name: "FedEx", service_code: "fedex_home_delivery", service_type: "FedEx Home Delivery", shipping_amount: usd(6), other_amount: usd(6.67) }),
      rate({}),
    ]);
    expect(out.map((r) => r.serviceCode)).toEqual(["usps_ground_advantage", "fedex_home_delivery"]);
    expect(out[1].amount).toBe(12.67);
  });

  it("keeps one row per carrier and service, for a plain box", () => {
    const out = usableRates([
      rate({ package_type: "thick_envelope" }),
      rate({ package_type: "package" }),
      rate({ service_code: "usps_priority_mail", service_type: "USPS Priority Mail", package_type: "flat_rate_envelope", shipping_amount: usd(10.77) }),
      rate({ service_code: "usps_priority_mail", service_type: "USPS Priority Mail", package_type: "package", shipping_amount: usd(11.5) }),
      rate({ carrier_id: "se-3", carrier_friendly_name: "UPS", service_code: "ups_ground", service_type: "UPS Ground", package_type: null, shipping_amount: usd(7.67), other_amount: usd(0.5) }),
    ]);
    expect(out.map((r) => `${r.carrierName} ${r.serviceCode} ${r.amount}`)).toEqual([
      "USPS usps_ground_advantage 7.43",
      "UPS ups_ground 8.17",
      "USPS usps_priority_mail 11.5",
    ]);
  });

  it("drops rates the carrier could not price and Media Mail", () => {
    const out = usableRates([
      rate({ carrier_friendly_name: "DHL Express", service_code: null, service_type: null, shipping_amount: null, validation_status: "invalid", error_messages: ["DHL Express can only be used for international shipments."] }),
      rate({ service_code: "usps_media_mail", service_type: "USPS Media Mail", shipping_amount: usd(4.39) }),
      rate({}),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].serviceCode).toBe("usps_ground_advantage");
  });

  it("treats two accounts with the same carrier as separate rows", () => {
    const out = usableRates([
      rate({ carrier_id: "se-10", carrier_friendly_name: "FedEx", service_code: "fedex_2day", service_type: "FedEx 2Day", shipping_amount: usd(21.47) }),
      rate({ carrier_id: "se-11", carrier_friendly_name: "FedEx One Balance", service_code: "fedex_2day", service_type: "FedEx 2Day", shipping_amount: usd(14.05) }),
    ]);
    expect(out.map((r) => r.key)).toEqual(["se-11:fedex_2day", "se-10:fedex_2day"]);
  });
});

describe("toSsAddress", () => {
  const good = { line1: "18 Linden Way", city: "Portland", state: "or", postal_code: "97214", country: "US" };
  const opts = { name: "Michael Becker", phone: "(714) 391-1806", what: "The ship-to address", residential: "unknown" as const };

  it("maps a complete US address", () => {
    const r = toSsAddress(good, opts);
    expect(r).toEqual({
      ok: true,
      address: { name: "Michael Becker", phone: "7143911806", address_line1: "18 Linden Way", city_locality: "Portland", state_province: "OR", postal_code: "97214", country_code: "US", address_residential_indicator: "unknown" },
    });
  });
  it("names what is missing", () => {
    const r = toSsAddress({ ...good, city: "", postal_code: null }, opts);
    expect(r).toEqual({ ok: false, error: "The ship-to address is missing its city, ZIP." });
  });
  it("needs a phone number", () => {
    expect(toSsAddress(good, { ...opts, phone: null })).toEqual({ ok: false, error: "The ship-to address needs a phone number." });
  });
  it("refuses international for now", () => {
    const r = toSsAddress({ ...good, country: "GB" }, opts);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/outside the US/);
  });
  it("treats a blank country as the US", () => {
    expect(toSsAddress({ ...good, country: null }, opts).ok).toBe(true);
  });
});

describe("costDrift", () => {
  it("ignores small differences", () => {
    expect(costDrift(7.43, 7.9)).toBeNull();
  });
  it("reports a charge more than a dollar off", () => {
    expect(costDrift(7.43, 9.2)).toBe(1.77);
    expect(costDrift(12, 9)).toBe(-3);
  });
});

describe("serviceLabel", () => {
  it("leaves the carrier off when the service names it", () => {
    expect(serviceLabel("USPS", "USPS Ground Advantage")).toBe("USPS Ground Advantage");
  });
  it("keeps the account name when it adds something", () => {
    expect(serviceLabel("FedEx One Balance", "FedEx 2Day")).toBe("FedEx One Balance · FedEx 2Day");
  });
  it("copes with a missing half", () => {
    expect(serviceLabel(null, "UPS Ground")).toBe("UPS Ground");
    expect(serviceLabel("UPS", null)).toBe("UPS");
  });
});
