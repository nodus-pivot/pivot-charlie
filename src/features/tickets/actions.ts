"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getCurrentUser } from "@/features/auth/queries";
import { STEPS, TEST_KINDS, TEST_LABELS, canActOn, isAdminOf, type Step, type TestKind, type TestResult } from "@/features/pipeline";
import { createClient } from "@/lib/supabase/server";
import { drainQuietly } from "@/features/intake/writebacks";
import { countryField } from "@/features/intake/schema";
import { photoPathBelongsTo } from "@/lib/photos";
import { appUrl, mrkdwn, postSlack } from "@/lib/slack";
import { invoiceMemo } from "@/features/tickets/invoice";
import { createInvoice, fetchInvoice, findOrCreateCustomer, stripeConfigured, stripeError, voidStripeInvoice } from "@/lib/stripe";
import { resendTicketEmail, sendTicketEmail, statusUrl } from "@/features/mail/send";
import { syncInbox } from "@/features/mail/inbox";
import type { EmailKind, TicketEmailData } from "@/features/mail/templates";

export type ActionResult = { ok: true } | { ok: false; error: string };

async function load(ticketNumber: string) {
  const user = await getCurrentUser();
  if (!user) return { ok: false as const, error: "You're signed out." };
  const supabase = await createClient();
  const { data: t } = await supabase.from("tickets").select("id, stage, workspace_id, brand_id, number, needs_payment").eq("number", ticketNumber).maybeSingle();
  if (!t) return { ok: false as const, error: "Ticket not found." };
  return { ok: true as const, ...t, grants: user.grants, supabase, userId: user.id, userName: user.profile.display_name };
}
type Loaded = Extract<Awaited<ReturnType<typeof load>>, { ok: true }>;

function refresh(ticketNumber: string) {
  revalidatePath(`/service-center/tickets/${ticketNumber}`);
  revalidatePath("/service-center");
}

/** Clean the database's own gate messages for the UI. */
function message(e: { message: string }): string {
  return e.message.replace(/^.*?:\s(?=[a-z])/i, "").replace(/\s*\(SQLSTATE.*\)$/, "");
}

function mayEdit(t: Loaded): boolean {
  return canActOn(t.grants, t.stage, t.workspace_id, t.brand_id) || isAdminOf(t.grants, t.workspace_id);
}

const stepEnum = z.enum(STEPS as [Step, ...Step[]]);
const optional = z.preprocess((v) => (typeof v === "string" ? v.trim() : ""), z.string().max(500)).transform((v) => v || null);

/* ---------------------------------------------------------------- dossier */

const detailsInput = z.object({
  customerName: z.string().trim().min(1, "The customer needs a name.").max(200),
  customerEmail: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""), z.string().max(200)).transform((v) => v || null).pipe(z.email("Enter a valid email address.").nullable()),
  customerPhone: optional,
  shipTo: z.object({ line1: optional, line2: optional, city: optional, state: optional, postal_code: optional, country: countryField }),
  watch: z.string().trim().min(1, "Which watch is it?").max(120),
  serial: optional,
  coverage: z.enum(["warranty", "paid"]).nullable(),
});
export type DetailsInput = {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shipTo: { line1: string; line2: string; city: string; state: string; postal_code: string; country: string };
  watch: string;
  serial: string;
  coverage: "warranty" | "paid" | null;
};

/** The dossier's editable fields. Allowed at Check in for anyone who can act there, and for admins at any stage. */
export async function updateTicketDetails(ticketNumber: string, raw: unknown): Promise<ActionResult> {
  const parsed = detailsInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the fields." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const allowed = isAdminOf(t.grants, t.workspace_id) || (t.stage === "check_in" && canActOn(t.grants, "check_in", t.workspace_id, t.brand_id));
  if (!allowed) return { ok: false, error: "Details can only be changed at Check in." };
  const d = parsed.data;
  const hasAddress = Object.values(d.shipTo).some(Boolean);
  const { error } = await t.supabase
    .from("tickets")
    .update({
      customer_name: d.customerName,
      customer_email: d.customerEmail,
      customer_phone: d.customerPhone,
      ship_to: hasAddress ? d.shipTo : null,
      watch: d.watch,
      serial: d.serial,
      coverage: d.coverage,
      needs_payment: d.coverage === "paid" ? true : undefined,
    })
    .eq("id", t.id);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

const flagsInput = z.object({ priority: z.boolean(), needsPayment: z.boolean(), returnToEverett: z.boolean() });

export async function setFlags(ticketNumber: string, raw: z.infer<typeof flagsInput>): Promise<ActionResult> {
  const parsed = flagsInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Check the flags." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (!mayEdit(t)) return { ok: false, error: "Your role can't change this ticket." };
  const { error } = await t.supabase
    .from("tickets")
    .update({ priority: parsed.data.priority, needs_payment: parsed.data.needsPayment, return_to_everett: parsed.data.returnToEverett })
    .eq("id", t.id);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

export async function addComment(ticketNumber: string, body: string): Promise<ActionResult> {
  const text = body.trim();
  if (!text) return { ok: false, error: "Write something first." };
  if (text.length > 2000) return { ok: false, error: "Keep it under 2000 characters." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const { error } = await t.supabase.from("ticket_events").insert({ ticket_id: t.id, type: "comment", actor_id: t.userId, body: text });
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/* ---------------------------------------------------------------- steps */

async function loadForStep(ticketNumber: string, stage: Step) {
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (t.stage !== stage) return { ok: false as const, error: `The ticket is not at ${stage.replace("_", " ")} any more. Reload.` };
  if (!canActOn(t.grants, stage, t.workspace_id, t.brand_id)) return { ok: false as const, error: "Your role doesn't own this step." };
  return t;
}

/** The step's Yes / No (or the big tick). On Inspect, No parks the ticket; anyone in scope may pick Yes to unpark. */
export async function setStepAnswer(ticketNumber: string, stage: Step, answer: boolean | null): Promise<ActionResult> {
  const parsed = stepEnum.safeParse(stage);
  if (!parsed.success) return { ok: false, error: "Unknown step." };
  const t = await unparkOr(ticketNumber, parsed.data, answer);
  if (!t.ok) return t;
  // Changing the Supply answer forgets an earlier "parts received".
  const patch = parsed.data === "supply" && answer !== false ? { answer, done_at: null, done_by: null } : { answer };
  const { error } = await t.supabase.from("ticket_steps").update(patch).eq("ticket_id", t.id).eq("stage", parsed.data);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/** Unparking (Inspect answered No, now Yes) is open to anyone who can see the ticket; everything else needs the step's owner. */
async function unparkOr(ticketNumber: string, stage: Step, answer: boolean | null) {
  if (stage !== "inspect" || answer !== true) return loadForStep(ticketNumber, stage);
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (t.stage !== "inspect") return { ok: false as const, error: "The ticket is not at Inspect any more. Reload." };
  if (canActOn(t.grants, "inspect", t.workspace_id, t.brand_id)) return t;
  const { data: s } = await t.supabase.from("ticket_steps").select("answer").eq("ticket_id", t.id).eq("stage", "inspect").maybeSingle();
  if (s?.answer === false) return t;
  return { ok: false as const, error: "Your role doesn't own this step." };
}

/** The step's free text: inspection comments, parts list, what you did, the customer memo on Payment. Saved on blur. */
export async function setStepNotes(ticketNumber: string, stage: Step, notes: string): Promise<ActionResult> {
  const parsed = stepEnum.safeParse(stage);
  if (!parsed.success) return { ok: false, error: "Unknown step." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (!mayEdit(t)) return { ok: false, error: "Your role can't edit this ticket." };
  const { error } = await t.supabase.from("ticket_steps").update({ notes: notes.trim().slice(0, 4000) || null }).eq("ticket_id", t.id).eq("stage", parsed.data);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/** Supply: "Parts received" ticks the step done without advancing. */
export async function setPartsReceived(ticketNumber: string, received: boolean): Promise<ActionResult> {
  const t = await loadForStep(ticketNumber, "supply");
  if (!t.ok) return t;
  const { error } = await t.supabase
    .from("ticket_steps")
    .update(received ? { done_at: new Date().toISOString(), done_by: t.userId } : { done_at: null, done_by: null })
    .eq("ticket_id", t.id)
    .eq("stage", "supply");
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/**
 * Forward one step. The database enforces the gate. Three steps send their
 * customer email on the way out: Check in, Repair & test (the three test
 * results, pass or fail) and Ship.
 */
export async function advanceTicket(ticketNumber: string, opts: { override?: boolean } = {}): Promise<ActionResult> {
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const from = t.stage;
  const { error } = await t.supabase.rpc("advance", { p_ticket: t.id, p_override: !!opts.override });
  if (error) return { ok: false, error: message(error) };
  if (from === "check_in") await emailTicket(t, "received");
  if (from === "repair") await emailTicket(t, "tested");
  if (from === "ship") await emailTicket(t, "shipped");
  await drainQuietly(t.id);
  refresh(ticketNumber);
  return { ok: true };
}

export async function sendBack(ticketNumber: string, to: Step, note?: string): Promise<ActionResult> {
  const parsed = stepEnum.safeParse(to);
  if (!parsed.success) return { ok: false, error: "Unknown step." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const { error } = await t.supabase.rpc("send_back", { p_ticket: t.id, p_to: parsed.data });
  if (error) return { ok: false, error: message(error) };
  if (note?.trim()) {
    await t.supabase.from("ticket_events").insert({ ticket_id: t.id, type: "comment", actor_id: t.userId, body: note.trim() });
  }
  refresh(ticketNumber);
  return { ok: true };
}

/** Inspect: "Nothing wrong · skip to Ship". */
export async function skipToShip(ticketNumber: string): Promise<ActionResult> {
  const t = await loadForStep(ticketNumber, "inspect");
  if (!t.ok) return t;
  const { error } = await t.supabase.rpc("skip_to_ship", { p_ticket: t.id });
  if (error) return { ok: false, error: message(error) };
  await drainQuietly(t.id);
  refresh(ticketNumber);
  return { ok: true };
}

/** Closed → Ship, owners and admins only (the database checks too). */
export async function reopenTicket(ticketNumber: string): Promise<ActionResult> {
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (t.stage !== "closed") return { ok: false, error: "Only a closed ticket can be reopened." };
  if (!isAdminOf(t.grants, t.workspace_id)) return { ok: false, error: "Reopen is for owners and admins." };
  const { error } = await t.supabase.rpc("reopen", { p_ticket: t.id });
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/* ---------------------------------------------------------------- messages: Slack and email */

/** Everything the customer emails can mention, read fresh from the ticket. */
async function emailData(t: Loaded, extra?: { url: string; amount: number; dueAt: string }): Promise<{ to: string; data: TicketEmailData } | null> {
  const [{ data: ticket }, { data: paymentStep }, { data: tests }] = await Promise.all([
    t.supabase.from("tickets").select("customer_name, customer_email, watch, issue, ship_tracking, ship_carrier, needs_payment, payment_amount").eq("id", t.id).single(),
    t.supabase.from("ticket_steps").select("notes").eq("ticket_id", t.id).eq("stage", "payment").maybeSingle(),
    t.supabase.from("ticket_tests").select("kind, result").eq("ticket_id", t.id),
  ]);
  if (!ticket?.customer_email) return null;
  return {
    to: ticket.customer_email,
    data: {
      number: t.number,
      watch: ticket.watch,
      customerName: ticket.customer_name,
      issue: ticket.issue,
      memo: invoiceMemo(paymentStep?.notes),
      amount: extra?.amount ?? ticket.payment_amount,
      payUrl: extra?.url ?? null,
      dueAt: extra?.dueAt ?? null,
      carrier: ticket.ship_carrier,
      tracking: ticket.ship_tracking,
      needsPayment: ticket.needs_payment,
      tests: TEST_KINDS.flatMap((k) => {
        const r = tests?.find((x) => x.kind === k)?.result;
        return r ? [{ label: TEST_LABELS[k], result: r }] : [];
      }),
      statusUrl: statusUrl(),
    },
  };
}

/**
 * Received and shipped go once per ticket; every invoice gets its own email. The test results go again only when
 * they changed: a ticket sent back to Repair & test and moved on untouched does not email the customer twice.
 */
async function emailTicket(t: Loaded, kind: EmailKind, extra?: { url: string; amount: number; dueAt: string }) {
  const e = await emailData(t, extra);
  if (!e) return;
  await sendTicketEmail(t.supabase, t.id, kind, e.to, e.data, t.userId, { oncePerTicket: kind === "received" || kind === "shipped", unlessUnchanged: kind === "tested" });
}

/**
 * "Send again" on a failed (or logged) email row. Re-reads the ticket so the words are current; invoices keep
 * their pay link and a written message keeps its words. A written message can be re-sent by anyone who sees the ticket.
 */
export async function resendEmail(ticketNumber: string, messageId: string): Promise<ActionResult> {
  if (!z.uuid().safeParse(messageId).success) return { ok: false, error: "Reload and try again." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const { data: m } = await t.supabase.from("ticket_messages").select("id, kind, body, status, created_at").eq("id", messageId).eq("ticket_id", t.id).eq("channel", "email").maybeSingle();
  if (!m || m.kind === "reply") return { ok: false, error: "That email is gone." };
  if (m.status === "sent") return { ok: false, error: "That email already went out." };
  if (m.kind !== "update" && !mayEdit(t)) return { ok: false, error: "Your role can't send emails." };
  const kind = m.kind as EmailKind;
  let extra: { url: string; amount: number; dueAt: string } | undefined;
  if (kind === "invoice") {
    const { data: inv } = await t.supabase.from("ticket_invoices").select("hosted_url, amount, due_at").eq("ticket_id", t.id).not("hosted_url", "is", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!inv?.hosted_url || !inv.due_at) return { ok: false, error: "No invoice to send." };
    extra = { url: inv.hosted_url, amount: inv.amount, dueAt: inv.due_at };
  }
  const e = await emailData(t, extra);
  if (!e) return { ok: false, error: "The customer needs an email address first." };
  const r = await resendTicketEmail(t.supabase, m.id, t.id, kind, e.to, kind === "update" ? { ...e.data, message: m.body, senderName: t.userName } : e.data);
  refresh(ticketNumber);
  if (r.status === "failed") return { ok: false, error: r.error ?? "Sending failed." };
  if (r.status === "logged") return { ok: false, error: "Sending is switched off (MAIL_ENABLED); the email was logged only." };
  return { ok: true };
}

const customerEmailInput = z.string().trim().min(1, "Write something first.").max(5000, "Keep it under 5000 characters.");

/**
 * Write to the customer from the ticket. Open to anyone who can see the
 * ticket (watchmaker, brand rep, admins) at any step, closed included. It
 * goes out in the same conversation as the ticket's other emails.
 */
export async function sendCustomerEmail(ticketNumber: string, body: string): Promise<ActionResult & { delivery?: "sent" | "logged" }> {
  const parsed = customerEmailInput.safeParse(body);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the message." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const e = await emailData(t);
  if (!e) return { ok: false, error: "The customer needs an email address first." };
  const r = await sendTicketEmail(t.supabase, t.id, "update", e.to, { ...e.data, message: parsed.data, senderName: t.userName }, t.userId);
  refresh(ticketNumber);
  if (!r || r.status === "failed") return { ok: false, error: `It is saved on the ticket but did not send: ${r?.error ?? "unknown error"}. Use “Send again” on it.` };
  return { ok: true, delivery: r.status };
}

/**
 * Opening the ticket's email thread: look for new replies in the mailbox
 * (at most every 15 seconds), then mark the ticket's replies as read.
 */
export async function openEmailThread(ticketNumber: string): Promise<ActionResult & { inbox?: "off" | "fresh" | "ok" | "error"; inboxError?: string }> {
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const sync = await syncInbox(15_000);
  await t.supabase.from("ticket_messages").update({ read_at: new Date().toISOString() }).eq("ticket_id", t.id).eq("channel", "email").eq("kind", "reply").is("read_at", null);
  refresh(ticketNumber);
  return { ok: true, inbox: sync.status, inboxError: sync.error };
}

export type SlackPostResult = ActionResult & { slack?: { ok: boolean; error?: string } };

/**
 * Post to the brand's Slack channel and record the row. Two kinds: a parts
 * list from Supply, or a cannot-replicate note from Inspect. A Slack failure
 * never undoes anything: the row is kept with status failed and the error.
 */
export async function postToSlack(ticketNumber: string, kind: "parts_needed" | "cannot_replicate"): Promise<SlackPostResult> {
  const parsed = z.enum(["parts_needed", "cannot_replicate"]).safeParse(kind);
  if (!parsed.success) return { ok: false, error: "Unknown message." };
  const stage: Step = parsed.data === "parts_needed" ? "supply" : "inspect";
  const t = await loadForStep(ticketNumber, stage);
  if (!t.ok) return t;
  const [{ data: ticket }, { data: steps }] = await Promise.all([
    t.supabase.from("tickets").select("customer_name, watch, issue").eq("id", t.id).single(),
    t.supabase.from("ticket_steps").select("stage, notes, answer").eq("ticket_id", t.id).in("stage", ["inspect", "supply"]),
  ]);
  const inspect = steps?.find((s) => s.stage === "inspect");
  const supply = steps?.find((s) => s.stage === "supply");
  if (parsed.data === "parts_needed" && !supply?.notes?.trim()) return { ok: false, error: "List the parts you need first." };
  if (parsed.data === "cannot_replicate" && !inspect?.notes?.trim()) return { ok: false, error: "Add your inspection comments first." };

  const title = parsed.data === "parts_needed" ? "Parts needed" : "Cannot replicate reported issue";
  const head = `${title} · ${t.number} · ${ticket?.watch ?? ""} · ${ticket?.customer_name ?? ""}`;
  const link = `${appUrl()}/service-center/tickets/${t.number}`;
  const lines: string[] = [];
  if (parsed.data === "parts_needed") {
    lines.push(...(supply!.notes!.split("\n").map((l) => l.trim()).filter(Boolean)));
    if (inspect?.notes) lines.push(`Inspection: ${inspect.notes}`);
  } else {
    lines.push(`Reported: ${ticket?.issue ?? ""}`, `${t.userName.split(/\s+/)[0]}: ${inspect!.notes}`);
  }
  const body = [head, ...lines].join("\n");
  const slackText = [`*${mrkdwn(head)}*`, ...lines.map(mrkdwn), "", `Open the ticket: ${link}`].join("\n");
  const slack = await postSlack(slackText);

  const { error } = await t.supabase.from("ticket_messages").insert({
    ticket_id: t.id,
    channel: "slack",
    kind: parsed.data,
    body,
    status: slack.ok ? "sent" : "failed",
    external_id: slack.ok ? slack.ts : null,
    error: slack.ok ? null : slack.error,
    created_by: t.userId,
  });
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true, slack: slack.ok ? { ok: true } : { ok: false, error: slack.error } };
}

/* ---------------------------------------------------------------- repair & test */

const testKind = z.enum(TEST_KINDS);
const testResult = z.enum(["pass", "fail"]).nullable();

/** One check's result on Repair & test: pass, fail, or null to clear it. A fail does not hold the ticket. */
export async function setTestResult(ticketNumber: string, kind: TestKind, result: TestResult | null): Promise<ActionResult> {
  const parsed = z.object({ kind: testKind, result: testResult }).safeParse({ kind, result });
  if (!parsed.success) return { ok: false, error: "Unknown check." };
  const t = await loadForStep(ticketNumber, "repair");
  if (!t.ok) return t;
  const { error } = parsed.data.result
    ? await t.supabase.from("ticket_tests").upsert({ ticket_id: t.id, kind: parsed.data.kind, result: parsed.data.result, created_by: t.userId, created_at: new Date().toISOString() }, { onConflict: "ticket_id,kind" })
    : await t.supabase.from("ticket_tests").delete().eq("ticket_id", t.id).eq("kind", parsed.data.kind);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/** Readings and anything that failed, typed under the checks. Saved on blur. */
export async function setTestNotes(ticketNumber: string, notes: string): Promise<ActionResult> {
  const t = await loadForStep(ticketNumber, "repair");
  if (!t.ok) return t;
  const { error } = await t.supabase.from("tickets").update({ test_notes: notes.trim().slice(0, 4000) || null }).eq("id", t.id);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/* ---------------------------------------------------------------- payment */

const amountInput = z.number().nonnegative().max(100000).nullable();

/** The repair cost, typed on the Payment step. Anyone who can edit the ticket. */
export async function setPaymentAmount(ticketNumber: string, raw: unknown): Promise<ActionResult> {
  const parsed = amountInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Check the amount." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (!mayEdit(t)) return { ok: false, error: "Your role can't record payments." };
  const { error } = await t.supabase.from("tickets").update({ payment_amount: parsed.data }).eq("id", t.id);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/**
 * Send a Stripe invoice for the repair cost: find or create the customer,
 * create and finalize the invoice (due in 7 days), keep the row, log the
 * email with the pay link. Refused while an open invoice exists.
 */
export async function sendInvoice(ticketNumber: string): Promise<ActionResult> {
  const t = await loadForStep(ticketNumber, "payment");
  if (!t.ok) return t;
  if (!stripeConfigured()) return { ok: false, error: "Stripe isn't set up on this server yet." };
  const [{ data: ticket }, { data: paymentStep }] = await Promise.all([
    t.supabase.from("tickets").select("customer_name, customer_email, watch, payment_amount, stripe_customer_id").eq("id", t.id).single(),
    t.supabase.from("ticket_steps").select("notes").eq("ticket_id", t.id).eq("stage", "payment").maybeSingle(),
  ]);
  if (!ticket) return { ok: false, error: "Ticket not found." };
  const memo = invoiceMemo(paymentStep?.notes);
  if (!ticket.customer_email) return { ok: false, error: "The customer needs an email address first." };
  if (ticket.payment_amount == null || ticket.payment_amount <= 0) return { ok: false, error: "Enter the repair cost first." };
  // Step one: claim the ticket's one live invoice slot. The partial unique index
  // (creating, open) turns a double click or a second person into a clean refusal
  // before Stripe is ever called.
  const { data: row, error: claimError } = await t.supabase
    .from("ticket_invoices")
    .insert({ ticket_id: t.id, amount: ticket.payment_amount, stripe_customer_id: ticket.stripe_customer_id, status: "creating", created_by: t.userId })
    .select("id")
    .single();
  if (claimError || !row) {
    if (claimError?.code === "23505") return { ok: false, error: "There's already an open invoice on this ticket." };
    return { ok: false, error: claimError ? message(claimError) : "Could not start the invoice." };
  }

  // Step two: Stripe. On refusal the row stays as `failed` with the reason and frees the slot.
  let customer = ticket.stripe_customer_id;
  let created: Awaited<ReturnType<typeof createInvoice>>;
  try {
    customer ??= await findOrCreateCustomer(ticket.customer_name, ticket.customer_email);
    created = await createInvoice(customer, ticket.payment_amount, `${ticket.watch} repair`, t.number, memo);
  } catch (e) {
    const reason = stripeError(e);
    await t.supabase.from("ticket_invoices").update({ status: "failed", error: reason, checked_at: new Date().toISOString() }).eq("id", row.id);
    refresh(ticketNumber);
    return { ok: false, error: `Stripe refused: ${reason}` };
  }
  if (customer !== ticket.stripe_customer_id) await t.supabase.from("tickets").update({ stripe_customer_id: customer }).eq("id", t.id);
  const { error } = await t.supabase
    .from("ticket_invoices")
    .update({ status: "open", stripe_customer_id: customer, stripe_invoice_id: created.id, hosted_url: created.url, due_at: created.dueAt, checked_at: new Date().toISOString(), error: null })
    .eq("id", row.id);
  if (error) return { ok: false, error: message(error) };
  await emailTicket(t, "invoice", { url: created.url, amount: ticket.payment_amount, dueAt: created.dueAt });
  refresh(ticketNumber);
  return { ok: true };
}

/** Void the open invoice at Stripe and here. The amount unlocks and "Send a new invoice" appears. */
export async function voidInvoice(ticketNumber: string): Promise<ActionResult> {
  const t = await loadForStep(ticketNumber, "payment");
  if (!t.ok) return t;
  if (!stripeConfigured()) return { ok: false, error: "Stripe isn't set up on this server yet." };
  const { data: open } = await t.supabase.from("ticket_invoices").select("id, stripe_invoice_id").eq("ticket_id", t.id).eq("status", "open").maybeSingle();
  if (!open?.stripe_invoice_id) return { ok: false, error: "There's no open invoice to void. Reload." };
  if (!open.stripe_invoice_id.startsWith("in_seed")) {
    try {
      await voidStripeInvoice(open.stripe_invoice_id);
    } catch (e) {
      // Already void at Stripe (voided from the dashboard, or a retry): just record it.
      const now = await fetchInvoice(open.stripe_invoice_id).catch(() => null);
      if (now?.status !== "void") return { ok: false, error: `Stripe refused: ${stripeError(e)}` };
    }
  }
  const now = new Date().toISOString();
  const { error } = await t.supabase.from("ticket_invoices").update({ status: "void", voided_at: now, checked_at: now, error: null }).eq("id", open.id);
  if (error) return { ok: false, error: message(error) };
  await t.supabase.from("ticket_events").insert({ ticket_id: t.id, type: "invoice_voided", actor_id: t.userId, body: "Invoice voided" });
  refresh(ticketNumber);
  return { ok: true };
}

/** "Payment received": the payment step's answer. Queues the sheet cell through the database trigger. */
export async function setPaymentReceived(ticketNumber: string, received: boolean): Promise<ActionResult> {
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (!mayEdit(t)) return { ok: false, error: "Your role can't record payments." };
  const { error } = await t.supabase.from("ticket_steps").update({ answer: received }).eq("ticket_id", t.id).eq("stage", "payment");
  if (error) return { ok: false, error: message(error) };
  await drainQuietly(t.id);
  refresh(ticketNumber);
  return { ok: true };
}

/* ---------------------------------------------------------------- ship */

const shipInput = z.object({
  carrier: optional,
  tracking: optional,
});
export type ShipInput = { carrier: string; tracking: string };

/** Carrier and tracking typed by hand; autosaved from the Ship step. The database refuses this while a label is active. */
export async function saveShipping(ticketNumber: string, raw: unknown): Promise<ActionResult> {
  const parsed = shipInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Check the tracking." };
  const t = await loadForStep(ticketNumber, "ship");
  if (!t.ok) return t;
  const { error } = await t.supabase
    .from("tickets")
    .update({ ship_carrier: parsed.data.carrier, ship_tracking: parsed.data.tracking })
    .eq("id", t.id);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

const addressOnly = z.object({ line1: optional, line2: optional, city: optional, state: optional, postal_code: optional, country: countryField });

/** Edit the customer's ship-to address from the Ship step. */
export async function updateShipTo(ticketNumber: string, raw: unknown): Promise<ActionResult> {
  const parsed = addressOnly.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Check the address." };
  const t = await loadForStep(ticketNumber, "ship");
  if (!t.ok) return t;
  const hasAddress = Object.values(parsed.data).some(Boolean);
  const { error } = await t.supabase.from("tickets").update({ ship_to: hasAddress ? parsed.data : null }).eq("id", t.id);
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

/* ---------------------------------------------------------------- customer address requests */

/** Accept or decline the latest address change the customer asked for from Check a repair. */
export async function resolveAddressRequest(ticketNumber: string, eventId: string, accept: boolean): Promise<ActionResult> {
  if (!z.uuid().safeParse(eventId).success) return { ok: false, error: "Unknown request." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (!mayEdit(t)) return { ok: false, error: "Your role can't change the address." };
  const { data: ev } = await t.supabase.from("ticket_events").select("id, payload").eq("id", eventId).eq("ticket_id", t.id).eq("type", "address_update_requested").maybeSingle();
  if (!ev) return { ok: false, error: "That request is gone." };
  if (accept) {
    const { error } = await t.supabase.from("tickets").update({ ship_to: ev.payload }).eq("id", t.id);
    if (error) return { ok: false, error: message(error) };
  }
  await t.supabase.from("ticket_events").insert({
    ticket_id: t.id,
    type: accept ? "address_update_accepted" : "address_update_declined",
    actor_id: t.userId,
    body: accept ? "Return address updated at the customer's request" : "Customer's address change declined",
    payload: ev.payload,
  });
  refresh(ticketNumber);
  return { ok: true };
}

/* ---------------------------------------------------------------- photos */

const photoInput = z.object({ path: z.string().min(1).max(200), kind: z.enum(["customer", "bench"]) });

/** Record a photo the browser already put in Storage under tickets/<id>/. */
export async function addTicketPhoto(ticketNumber: string, raw: unknown): Promise<ActionResult> {
  const parsed = photoInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "That photo didn't upload." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  if (!photoPathBelongsTo(parsed.data.path, "tickets", t.id)) return { ok: false, error: "That photo belongs to another ticket." };
  const { count } = await t.supabase.from("ticket_photos").select("id", { count: "exact", head: true }).eq("ticket_id", t.id).eq("kind", parsed.data.kind);
  const { error } = await t.supabase.from("ticket_photos").insert({ ticket_id: t.id, kind: parsed.data.kind, storage_path: parsed.data.path, sort: count ?? 0, uploaded_by: t.userId });
  if (error) return { ok: false, error: message(error) };
  refresh(ticketNumber);
  return { ok: true };
}

export async function removeTicketPhoto(ticketNumber: string, photoId: string): Promise<ActionResult> {
  if (!z.uuid().safeParse(photoId).success) return { ok: false, error: "Reload and try again." };
  const t = await load(ticketNumber);
  if (!t.ok) return t;
  const { data: photo } = await t.supabase.from("ticket_photos").select("id, storage_path").eq("id", photoId).eq("ticket_id", t.id).maybeSingle();
  if (!photo) return { ok: false, error: "That photo is already gone." };
  const { error } = await t.supabase.from("ticket_photos").delete().eq("id", photo.id);
  if (error) return { ok: false, error: message(error) };
  await t.supabase.storage.from("photos").remove([photo.storage_path]);
  refresh(ticketNumber);
  return { ok: true };
}
