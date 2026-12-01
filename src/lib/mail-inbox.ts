import "server-only";
import { ImapFlow } from "imapflow";
import PostalMime from "postal-mime";
import { replyAddress, SENT_BY_APP_HEADER } from "./mail";

/**
 * Reads customer replies from the sending mailbox over IMAP (Gmail, same
 * app password as the mailer). It asks the server for two kinds of mail
 * newer than the last one seen: mail addressed to <mailbox>+pivot@…, the
 * Reply-To on ticket emails, and mail whose subject carries the ticket
 * emails' subject line (a mail app that answers the sender instead of the
 * Reply-To, Gmail answering a message from its own mailbox among them).
 * Nothing else in the mailbox is fetched. Read-only: no flags change,
 * nothing is moved. Never throws.
 */

export type InboundMail = {
  uid: number;
  /** Sent by this app (it carries the app's header), not written by a person. */
  ours: boolean;
  to: string[];
  messageId: string | null;
  /** In-Reply-To first, then References: the emails this one answers. */
  answers: string[];
  fromName: string | null;
  fromAddress: string | null;
  subject: string;
  date: string | null;
  text: string;
  attachments: string[];
};

export type InboxResult =
  | { ok: true; uidValidity: number; lastUid: number; mails: InboundMail[] }
  | { ok: false; error: string };

const MAX_PER_SYNC = 40;
const MAX_SOURCE_BYTES = 2_000_000;

export async function fetchReplies(seen: { uidValidity: number | null; lastUid: number }, opts: { subject?: string } = {}): Promise<InboxResult> {
  const user = process.env.MAIL_FROM?.trim();
  const pass = process.env.MAIL_APP_PASSWORD?.replace(/\s+/g, "");
  const address = replyAddress();
  if (!user || !pass || !address) return { ok: false, error: "Email is not configured (MAIL_FROM, MAIL_APP_PASSWORD)." };

  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 25_000,
  });
  // A dropped socket surfaces as an 'error' event; without a listener Node would crash the request.
  client.on("error", () => {});
  try {
    await client.connect();
    // All Mail also holds replies a filter archived; plain IMAP servers only have the inbox.
    const folders = await client.list();
    const folder = folders.find((f) => f.specialUse === "\\All")?.path ?? "INBOX";
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const box = client.mailbox;
      if (!box) return { ok: false, error: `Could not open ${folder}.` };
      const uidValidity = Number(box.uidValidity);
      const newest = Math.max(0, Number(box.uidNext) - 1);
      // A new UIDVALIDITY (or another folder) restarts the numbering.
      const from = (seen.uidValidity === uidValidity ? seen.lastUid : 0) + 1;
      if (from > newest) return { ok: true, uidValidity, lastUid: newest, mails: [] };

      const phrase = opts.subject?.trim().toLowerCase();
      const found = await client.search(phrase ? { uid: `${from}:*`, or: [{ to: address }, { subject: phrase }] } : { to: address, uid: `${from}:*` }, { uid: true });
      // "n:*" always matches the newest message, even below n.
      const uids = (Array.isArray(found) ? found : []).filter((u) => u >= from).sort((a, b) => a - b);
      const batch = uids.slice(0, MAX_PER_SYNC);
      const mails: InboundMail[] = [];
      if (batch.length) {
        for await (const m of client.fetch(batch, { uid: true, envelope: true, internalDate: true, source: { maxLength: MAX_SOURCE_BYTES } }, { uid: true })) {
          const to = [...(m.envelope?.to ?? []), ...(m.envelope?.cc ?? [])].map((a) => a.address?.toLowerCase()).filter((a): a is string => !!a);
          // The server's search is loose (words, not the phrase); hold each hit to the same two rules here.
          const wanted = to.includes(address) || (!!phrase && (m.envelope?.subject ?? "").toLowerCase().includes(phrase));
          if (!wanted || !m.source) continue;
          const mail = await PostalMime.parse(m.source);
          const sender = mail.from ?? null;
          const date = m.internalDate ? new Date(m.internalDate) : mail.date ? new Date(mail.date) : null;
          mails.push({
            uid: m.uid,
            ours: mail.headers.some((h) => h.key.toLowerCase() === SENT_BY_APP_HEADER.toLowerCase()),
            to,
            messageId: mail.messageId?.trim() || m.envelope?.messageId?.trim() || null,
            answers: [mail.inReplyTo, ...(mail.references ?? "").split(/\s+/)].map((x) => x?.trim()).filter((x): x is string => !!x),
            fromName: sender?.name?.trim() || null,
            fromAddress: sender && "address" in sender ? (sender.address?.trim().toLowerCase() ?? null) : null,
            subject: mail.subject?.trim() ?? m.envelope?.subject ?? "",
            date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
            text: mail.text?.trim() || htmlToText(mail.html ?? ""),
            attachments: (mail.attachments ?? []).filter((a) => a.disposition !== "inline").map((a) => a.filename || "file"),
          });
        }
      }
      // More waiting than one pass takes: stop at the last one read so the next pass continues from there.
      const lastUid = uids.length > batch.length ? batch[batch.length - 1] : newest;
      return { ok: true, uidValidity, lastUid, mails };
    } finally {
      lock.release();
    }
  } catch (e) {
    return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/** A reply written in an HTML-only client, as plain lines. */
function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
