import { describe, expect, it } from "vitest";
import { isThreadSubject, renderTicketEmail, threadSubject, trackingUrl } from "./templates";

const base = { number: "NW260022", watch: "TrailTrekker", customerName: "Michael Powell", statusUrl: "https://pivot-charlie.vercel.app/status" };
// Every email on a ticket shares this subject so mail apps keep them in one conversation.
const SUBJECT = "Your Nodus repair · TrailTrekker · Ticket NW260022";

describe("renderTicketEmail", () => {
  it("received: subject, issue box and the three steps", () => {
    const e = renderTicketEmail("received", { ...base, issue: "Bezel insert is the wrong one." });
    expect(e.subject).toBe(SUBJECT);
    expect(e.text).toContain("Your TrailTrekker has arrived and is now in diagnostics.");
    expect(e.html).toContain("Issue flagged");
    expect(e.html).toContain("Bezel insert is the wrong one.");
    expect(e.html).toContain("What happens next");
    expect(e.text).toContain("Hi Michael,");
    expect(e.text).toContain("3. Testing &amp; return".replace("&amp;", "&"));
  });

  it("tested: mentions the payment request on paid repairs only", () => {
    expect(renderTicketEmail("tested", { ...base, needsPayment: true }).text).toContain("payment request");
    expect(renderTicketEmail("tested", { ...base, needsPayment: false }).text).not.toContain("payment request");
    expect(renderTicketEmail("tested", base).subject).toBe(SUBJECT);
    expect(renderTicketEmail("tested", base).text).toContain("Testing passed — your TrailTrekker will be sent home soon.");
  });

  it("tested: lists the three results, and does not say passed when one did not", () => {
    const pass = { label: "Timekeeping", result: "pass" as const };
    const all = renderTicketEmail("tested", { ...base, tests: [pass, { label: "Water resistance", result: "pass" }, { label: "Condition", result: "pass" }] });
    expect(all.text).toContain("Testing passed");
    expect(all.text).toContain("Test results\nTimekeeping: Passed\nWater resistance: Passed\nCondition: Passed");
    const one = renderTicketEmail("tested", { ...base, tests: [pass, { label: "Water resistance", result: "fail" }, { label: "Condition", result: "pass" }] });
    expect(one.text).not.toContain("Testing passed");
    expect(one.text).toContain("Repair and testing are complete on your TrailTrekker.");
    expect(one.text).toContain("Water resistance: Did not pass");
    expect(one.html).toContain("Water resistance: Did not pass");
    expect(one.text).toContain("questions about these results");
  });

  it("invoice: amount, what it covers, pay button", () => {
    const e = renderTicketEmail("invoice", { ...base, amount: 2, payUrl: "https://invoice.stripe.com/i/x", memo: "Replaced the bezel insert.\nCleaned and relubricated the bezel.", dueAt: "2026-10-31T12:00:00Z" });
    expect(e.subject).toBe(SUBJECT);
    expect(e.html).toContain("<strong>$2.00</strong>");
    expect(e.html).toContain("What this covers");
    expect(e.text).toContain("Replaced the bezel insert.\nCleaned and relubricated the bezel.");
    const bare = renderTicketEmail("invoice", { ...base, amount: 2, payUrl: "https://invoice.stripe.com/i/x" });
    expect(bare.html).not.toContain("What this covers");
    expect(e.html).toContain('href="https://invoice.stripe.com/i/x"');
    expect(e.text).toContain("Pay now: https://invoice.stripe.com/i/x");
    expect(e.text).toContain("good until October 31");
  });

  it("shipped: tracking box and carrier link", () => {
    const e = renderTicketEmail("shipped", { ...base, carrier: "USPS", tracking: "9405 5501 0615 1065 7804 86" });
    expect(e.subject).toBe(SUBJECT);
    expect(e.html).toContain("USPS · Tracking number");
    expect(e.html).toContain("tools.usps.com/go/TrackConfirmAction?tLabels=9405550106151065780486");
    const none = renderTicketEmail("shipped", { ...base, carrier: null, tracking: null });
    expect(none.html).not.toContain("Track your package");
  });

  it("escapes customer text", () => {
    const e = renderTicketEmail("received", { ...base, issue: "<script>alert(1)</script> & co" });
    expect(e.html).not.toContain("<script>");
    expect(e.html).toContain("&lt;script&gt;");
  });
});

describe("one thread per ticket", () => {
  it("gives every kind the same subject and puts what happened in the preview line", () => {
    expect(threadSubject(base)).toBe(SUBJECT);
    for (const kind of ["received", "tested", "invoice", "shipped", "update"] as const) {
      expect(renderTicketEmail(kind, { ...base, amount: 5, message: "Hello" }).subject).toBe(SUBJECT);
    }
    expect(renderTicketEmail("shipped", base).html).toMatch(/display:none[^>]*>Your TrailTrekker has shipped\.</);
  });

  it("tells the shared subject from the older per-email ones", () => {
    expect(isThreadSubject(SUBJECT)).toBe(true);
    expect(isThreadSubject("Your TrailTrekker has shipped — Ticket NW260022")).toBe(false);
    expect(isThreadSubject(null)).toBe(false);
  });
});

describe("update: a message someone wrote", () => {
  it("greets, keeps the line breaks and signs with the writer's first name", () => {
    const e = renderTicketEmail("update", { ...base, message: "During final testing your watch held to 50 m, not 200 m.\n\nIs that all right for how you wear it?", senderName: "Rane (demo)" });
    expect(e.text).toContain("Hi Michael,");
    expect(e.text).toContain("held to 50 m, not 200 m.\n\nIs that all right");
    expect(e.text).toContain("— Rane, Nodus Service Team");
    expect(e.html).toContain("white-space:pre-line");
    expect(e.html).not.toContain("What happens next");
  });

  it("does not greet twice, and escapes what was typed", () => {
    const e = renderTicketEmail("update", { ...base, message: "Hi Michael,\n<b>Quick</b> question.", senderName: null });
    expect(e.text.match(/Hi Michael,/g)).toHaveLength(1);
    expect(e.html).toContain("&lt;b&gt;Quick&lt;/b&gt;");
    expect(e.text).toContain("— Nodus Service Team");
  });
});

describe("trackingUrl", () => {
  it("picks the carrier from the name or the number shape", () => {
    expect(trackingUrl("UPS", "1Z 999 AA1 01 2345 6784")).toContain("ups.com/track?tracknum=1Z999AA10123456784");
    expect(trackingUrl(null, "1Z999AA10123456784")).toContain("ups.com");
    expect(trackingUrl("FedEx", "7489 2231 0001")).toContain("fedex.com");
    expect(trackingUrl(null, "9400 1108 4007 2231 0001")).toContain("usps.com");
    expect(trackingUrl("Courier", "ABC")).toBeNull();
    expect(trackingUrl("USPS", "")).toBeNull();
  });
});
