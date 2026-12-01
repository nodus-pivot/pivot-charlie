import "server-only";
import { fetchReplies, type InboundMail } from "@/lib/mail-inbox";
import { inboxEnabled, replyAddress } from "@/lib/mail";
import { createAdminClient } from "@/lib/supabase/admin";
import { isCustomerReply, messageId, replyText, sameMailbox, senderLabel, ticketNumberIn } from "./reply";
import { THREAD_SUBJECT_PHRASE } from "./templates";

/**
 * Brings customer replies onto their tickets. One pass: ask the mailbox for
 * mail to the +pivot address or under the ticket subject, newer than the
 * last one seen (lib/mail-inbox), match each to a ticket, and store it as
 * a `reply` row in ticket_messages.
 *
 * A reply belongs to the ticket whose email it answers (In-Reply-To /
 * References against the stored Message-IDs); failing that, to the ticket
 * numbered in its subject. Anything else is left alone and never stored,
 * and so is the app's own mail and the team's (isCustomerReply).
 *
 * Runs with the service role: the mailbox belongs to the whole workspace,
 * not to whoever happened to open a page. Throttled through mail_sync so
 * page loads never queue up on Gmail. Never throws.
 */

export type InboxSync = { status: "off" | "fresh" | "ok" | "error"; added: number; error?: string };

export const INBOX_TTL_MS = 2 * 60_000;

/** For Ops › Workspace: is the mailbox read for replies, where they are addressed, and how the last look went. */
export async function inboxStatus(): Promise<{ reading: boolean; replyTo: string | null; checkedAt: string | null; error: string | null }> {
  const mailbox = process.env.MAIL_FROM?.trim().toLowerCase();
  if (!inboxEnabled() || !mailbox) return { reading: false, replyTo: null, checkedAt: null, error: null };
  const { data } = await createAdminClient().from("mail_sync").select("checked_at, error").eq("mailbox", mailbox).maybeSingle();
  return { reading: true, replyTo: replyAddress(), checkedAt: data?.checked_at ?? null, error: data?.error ?? null };
}

export async function syncInbox(maxAgeMs: number = INBOX_TTL_MS): Promise<InboxSync> {
  const mailbox = process.env.MAIL_FROM?.trim().toLowerCase();
  if (!inboxEnabled() || !mailbox) return { status: "off", added: 0 };
  try {
    const admin = createAdminClient();
    const { data: state } = await admin.from("mail_sync").select("*").eq("mailbox", mailbox).maybeSingle();
    const now = new Date();
    if (state?.checked_at && now.getTime() - new Date(state.checked_at).getTime() < maxAgeMs) return { status: "fresh", added: 0 };
    // Stamp first: a second page load in the same moment sees a fresh check and skips.
    await admin.from("mail_sync").upsert({ mailbox, checked_at: now.toISOString() });

    const r = await fetchReplies({ uidValidity: state?.uid_validity ?? null, lastUid: state?.last_uid ?? 0 }, { subject: THREAD_SUBJECT_PHRASE });
    if (!r.ok) {
      await admin.from("mail_sync").update({ error: r.error }).eq("mailbox", mailbox);
      return { status: "error", added: 0, error: r.error };
    }
    const added = await store(admin, r.mails, mailbox);
    await admin.from("mail_sync").update({ uid_validity: r.uidValidity, last_uid: r.lastUid, error: null }).eq("mailbox", mailbox);
    return { status: "ok", added };
  } catch (e) {
    return { status: "error", added: 0, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}

async function store(admin: ReturnType<typeof createAdminClient>, mails: InboundMail[], mailbox: string): Promise<number> {
  const incoming = mails.map((m) => ({ ...m, id: messageId(m.messageId), answers: m.answers.map(messageId).filter((x): x is string => !!x) })).filter((m) => m.id);
  if (!incoming.length) return 0;

  // One lookup for every Message-ID in play: the new mails' own (already stored, or one of ours) and the ones they answer.
  const ids = [...new Set(incoming.flatMap((m) => [m.id!, ...m.answers]))];
  const { data: known } = await admin.from("ticket_messages").select("ticket_id, external_id").eq("channel", "email").in("external_id", ids);
  const ticketOf = new Map((known ?? []).map((k) => [k.external_id!, k.ticket_id]));

  const numbers = [...new Set(incoming.map((m) => ticketNumberIn(m.subject)).filter((x): x is string => !!x))];
  const { data: tickets } = numbers.length ? await admin.from("tickets").select("id, number").in("number", numbers) : { data: [] };
  const ticketNumbered = new Map((tickets ?? []).map((t) => [t.number, t.id]));
  const candidates = [...new Set([...ticketOf.values(), ...ticketNumbered.values()])];
  const { data: rows } = candidates.length ? await admin.from("tickets").select("id, created_at, customer_email").in("id", candidates) : { data: [] };
  const ticketById = new Map((rows ?? []).map((t) => [t.id, t]));

  let added = 0;
  for (const m of incoming) {
    if (ticketOf.has(m.id!)) continue; // already stored, or an email we sent
    const answered = m.answers.find((a) => ticketOf.has(a));
    const ticketId = (answered && ticketOf.get(answered)) ?? ticketNumbered.get(ticketNumberIn(m.subject) ?? "");
    const ticket = ticketId ? ticketById.get(ticketId) : undefined;
    if (!ticketId || !ticket || !isCustomerReply(m, ticket, mailbox)) continue;
    const files = m.attachments.length ? `\n\n[${m.attachments.length} attachment${m.attachments.length === 1 ? "" : "s"}: ${m.attachments.join(", ")}. Open the email in Gmail to see ${m.attachments.length === 1 ? "it" : "them"}.]` : "";
    const { error } = await admin.from("ticket_messages").insert({
      ticket_id: ticketId,
      channel: "email",
      kind: "reply",
      recipient: m.to.find((a) => sameMailbox(a, mailbox)) ?? replyAddress(),
      sender: senderLabel(m.fromName, m.fromAddress),
      subject: m.subject.slice(0, 300),
      body: `${replyText(m.text) || "(no text)"}${files}`,
      status: "sent",
      external_id: m.id,
      created_at: m.date && new Date(m.date).getTime() <= Date.now() ? m.date : new Date().toISOString(),
    });
    // 23505: another pass stored it a moment ago (one_row_per_email_id).
    if (!error) {
      added++;
      ticketOf.set(m.id!, ticketId);
    }
  }
  return added;
}
