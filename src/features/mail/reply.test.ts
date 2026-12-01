import { describe, expect, it } from "vitest";
import { isCustomerReply, messageId, parseSender, replyText, sameMailbox, senderLabel, ticketNumberIn } from "./reply";

describe("ticketNumberIn", () => {
  it("reads the ticket number from a reply's subject", () => {
    expect(ticketNumberIn("Re: Your Nodus repair · Sector Deep · Ticket NW260012")).toBe("NW260012");
    expect(ticketNumberIn("RE: ticket nw260012")).toBe("NW260012");
    expect(ticketNumberIn("Question about my watch")).toBeNull();
    expect(ticketNumberIn(null)).toBeNull();
  });
});

describe("messageId", () => {
  it("always carries its angle brackets", () => {
    expect(messageId("abc@mail.gmail.com")).toBe("<abc@mail.gmail.com>");
    expect(messageId(" <abc@mail.gmail.com> ")).toBe("<abc@mail.gmail.com>");
    expect(messageId("")).toBeNull();
  });
});

describe("replyText", () => {
  it("keeps what the customer wrote and drops the Gmail quote", () => {
    const raw = "That's fine, I only wear it at the desk.\n\nThanks,\nDana\n\nOn Mon, Nov 30, 2026 at 5:02 PM Nodus Service Team <service@example.com> wrote:\n> Hi Dana,\n> During final testing…\n";
    expect(replyText(raw)).toBe("That's fine, I only wear it at the desk.\n\nThanks,\nDana");
  });

  it("handles Gmail wrapping the 'wrote:' line", () => {
    const raw = "Go ahead.\n\nOn Mon, Nov 30, 2026 at 5:02 PM Nodus Service Team <\nservice@example.com> wrote:\n\n> Hi Dana,";
    expect(replyText(raw)).toBe("Go ahead.");
  });

  it("drops an Outlook header block and an Original Message rule", () => {
    expect(replyText("Please ship it.\n\nFrom: Nodus Service Team <service@example.com>\nSent: Monday, November 30, 2026 5:02 PM\nTo: Dana\nSubject: Your Nodus repair")).toBe("Please ship it.");
    expect(replyText("OK\n\n-----Original Message-----\nFrom: x")).toBe("OK");
  });

  it("does not cut at a sentence that merely starts with From:", () => {
    expect(replyText("Two things.\nFrom: my side it is fine.\nShip whenever.")).toBe("Two things.\nFrom: my side it is fine.\nShip whenever.");
  });

  it("never returns an empty reply, and caps the length", () => {
    expect(replyText("On Mon, Nov 30, 2026 Nodus wrote:\n> hello")).not.toBe("");
    // A bottom-posted answer under the quote stays whole.
    expect(replyText("On Mon, Nov 30, 2026 Nodus wrote:\n> hello\n\nYes please.")).toContain("Yes please.");
    expect(replyText("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
  });
});

describe("sender", () => {
  it("labels and parses back", () => {
    expect(senderLabel("Dana K", "dana@example.com")).toBe("Dana K <dana@example.com>");
    expect(senderLabel(null, "dana@example.com")).toBe("dana@example.com");
    expect(parseSender("Dana K <Dana@Example.com>")).toEqual({ name: "Dana K", address: "dana@example.com" });
    expect(parseSender("dana@example.com")).toEqual({ name: null, address: "dana@example.com" });
  });

  it("compares mailboxes ignoring a plus tag and case", () => {
    expect(sameMailbox("Dana+watch@gmail.com", "dana@gmail.com")).toBe(true);
    expect(sameMailbox("dana@gmail.com", "dan@gmail.com")).toBe(false);
    expect(sameMailbox(null, "dana@gmail.com")).toBe(false);
  });
});

describe("isCustomerReply", () => {
  const ticket = { created_at: "2026-12-01T04:59:21Z", customer_email: "dana@example.com" };
  const mail = { ours: false, fromAddress: "dana@example.com", date: "2026-12-01T05:10:00Z" };
  const mailbox = "service@nodus.example";

  it("takes the customer's answer, from any address", () => {
    expect(isCustomerReply(mail, ticket, mailbox)).toBe(true);
    expect(isCustomerReply({ ...mail, fromAddress: "dana.work@example.org" }, ticket, mailbox)).toBe(true);
  });

  it("leaves the app's own email alone", () => {
    expect(isCustomerReply({ ...mail, ours: true, fromAddress: mailbox }, ticket, mailbox)).toBe(false);
  });

  it("leaves mail older than the ticket alone: a deleted ticket's number can come round again", () => {
    expect(isCustomerReply({ ...mail, date: "2026-12-01T03:00:00Z" }, ticket, mailbox)).toBe(false);
  });

  it("leaves the team's own writing from the mailbox alone", () => {
    expect(isCustomerReply({ ...mail, fromAddress: mailbox }, ticket, mailbox)).toBe(false);
  });

  it("but a customer on the sending mailbox itself (a demo) still counts", () => {
    const demo = { ...ticket, customer_email: "max+10@gmail.com" };
    expect(isCustomerReply({ ...mail, fromAddress: "max@gmail.com" }, demo, "max@gmail.com")).toBe(true);
  });
});
