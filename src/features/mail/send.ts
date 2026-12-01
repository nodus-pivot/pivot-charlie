import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { inboxEnabled, mailEnabled, replyAddress, sendMail } from "@/lib/mail";
import { appUrl } from "@/lib/slack";
import { INLINE_IMAGE_DATA } from "./images";
import { INLINE_IMAGES, isThreadSubject, renderTicketEmail, type EmailKind, type TicketEmailData } from "./templates";

type DB = SupabaseClient<Database>;

/**
 * One path for every customer email. The row is written first as
 * `logged`; when sending is on it goes out and the row becomes `sent`
 * (with Gmail's message id) or `failed` (with the reason). Nothing here
 * throws: a missed email never blocks a step.
 *
 * Every email on a ticket is one conversation: it goes out under the
 * ticket's shared subject as a reply to the emails before it (theirs and
 * ours), and replies come back to the +pivot address.
 */
export async function sendTicketEmail(
  supabase: DB,
  ticketId: string,
  kind: EmailKind,
  to: string,
  data: TicketEmailData,
  by: string | null,
  opts: { oncePerTicket?: boolean; unlessUnchanged?: boolean } = {},
): Promise<{ status: "sent" | "failed" | "logged"; error?: string } | null> {
  if (opts.oncePerTicket) {
    const { data: already } = await supabase.from("ticket_messages").select("id").eq("ticket_id", ticketId).eq("channel", "email").eq("kind", kind).limit(1);
    if (already?.length) return null;
  }
  const thread = await threadOf(supabase, ticketId);
  const rendered = inThread(renderTicketEmail(kind, data), thread);
  if (opts.unlessUnchanged) {
    // The same words as the last one of this kind: the customer already has them.
    const { data: last } = await supabase.from("ticket_messages").select("body").eq("ticket_id", ticketId).eq("channel", "email").eq("kind", kind).order("created_at", { ascending: false }).limit(1);
    if (last?.[0]?.body === rendered.text) return null;
  }
  const { data: row, error } = await supabase
    .from("ticket_messages")
    .insert({ ticket_id: ticketId, channel: "email", kind, recipient: to, subject: rendered.subject, body: storedBody(kind, data, rendered), status: "logged", created_by: by })
    .select("id")
    .single();
  if (error || !row) return { status: "failed", error: error?.message ?? "could not record the email" };
  if (!mailEnabled()) return { status: "logged" };
  return deliver(supabase, row.id, to, rendered, thread.ids);
}

/** Send a recorded email (again). Used by "Send again" on a failed row. */
export async function resendTicketEmail(supabase: DB, messageId: string, ticketId: string, kind: EmailKind, to: string, data: TicketEmailData) {
  const thread = await threadOf(supabase, ticketId, messageId);
  const rendered = inThread(renderTicketEmail(kind, data), thread);
  await supabase.from("ticket_messages").update({ recipient: to, subject: rendered.subject, body: storedBody(kind, data, rendered) }).eq("id", messageId);
  if (!mailEnabled()) return { status: "logged" as const };
  return deliver(supabase, messageId, to, rendered, thread.ids);
}

/** A written message is kept as the words typed; an automatic email as its full text. */
function storedBody(kind: EmailKind, data: TicketEmailData, rendered: { text: string }): string {
  return kind === "update" ? (data.message ?? "").trim() : rendered.text;
}

type Thread = { ids: string[]; subject: string | null };

/**
 * The ticket's conversation so far: the Message-IDs of every email sent or
 * received (oldest first), and the subject it runs under. The subject is
 * taken from the thread itself so renaming the watch never splits it.
 */
async function threadOf(supabase: DB, ticketId: string, exceptId?: string): Promise<Thread> {
  const { data } = await supabase.from("ticket_messages").select("id, external_id, subject, kind").eq("ticket_id", ticketId).eq("channel", "email").order("created_at");
  const rows = (data ?? []).filter((m) => m.id !== exceptId);
  const ids = rows.map((m) => m.external_id).filter((x): x is string => !!x);
  // References stays short: the first email and the most recent ones.
  return { ids: ids.length > 12 ? [ids[0], ...ids.slice(-11)] : ids, subject: rows.find((m) => m.kind !== "reply" && isThreadSubject(m.subject))?.subject ?? null };
}

function inThread<T extends { subject: string }>(rendered: T, thread: Thread): T {
  return thread.subject ? { ...rendered, subject: thread.subject } : rendered;
}

async function deliver(supabase: DB, messageId: string, to: string, rendered: { subject: string; text: string; html: string }, thread: string[]) {
  const r = await sendMail({
    to,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    replyTo: inboxEnabled() ? (replyAddress() ?? undefined) : undefined,
    thread,
    attachments: INLINE_IMAGES.map((i) => ({ filename: i.file, content: Buffer.from(INLINE_IMAGE_DATA[i.cid], "base64"), cid: i.cid })),
  });
  await supabase
    .from("ticket_messages")
    .update(r.ok ? { status: "sent", external_id: r.id, error: null } : { status: "failed", error: r.error })
    .eq("id", messageId);
  return r.ok ? { status: "sent" as const } : { status: "failed" as const, error: r.error };
}

/** The public Check a repair page; the customer types the ticket number and email there. */
export function statusUrl(): string {
  return `${appUrl()}/status`;
}
