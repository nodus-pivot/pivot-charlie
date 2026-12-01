/**
 * Pure helpers for a customer's reply to a ticket email: which ticket it
 * belongs to, and the words they wrote without the quoted history under
 * them. No network, no database, so vitest can check them.
 */

/** "NW260012" from "Re: Your Nodus repair · Sector Deep · Ticket NW260012". */
export function ticketNumberIn(subject: string | null | undefined): string | null {
  const m = /\bticket\s+#?([a-z]{1,5}\d{6})\b/i.exec(subject ?? "");
  return m ? m[1].toUpperCase() : null;
}

/** Message-IDs compare with their angle brackets on, the way they are stored when an email is sent. */
export function messageId(id: string | null | undefined): string | null {
  const bare = id?.trim().replace(/^<|>$/g, "");
  return bare ? `<${bare}>` : null;
}

const QUOTE_STARTS = [
  /^On\b.{0,200}\bwrote:\s*$/i, // Gmail, Apple Mail
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i, // Outlook
  /^_{10,}\s*$/, // Outlook's rule above the headers
  /^From:\s.+/i, // Outlook headers block
  /^Le\b.{0,200}\ba écrit\s*:\s*$/i,
  /^Am\b.{0,200}\bschrieb\b.*:\s*$/i,
];

/** The reply as written: everything above the quoted email, without trailing ">" lines. */
export function replyText(raw: string, max = 10_000): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // Gmail wraps "On <date> <name> <address>" and "wrote:" onto two lines.
    const joined = i + 1 < lines.length ? `${line} ${lines[i + 1].trim()}` : line;
    const starts = QUOTE_STARTS.some((re) => re.test(line)) || (/^On\b/i.test(line) && /^On\b.{0,300}\bwrote:\s*$/i.test(joined));
    // "From:" only counts as Outlook's header block when "Sent:" or "To:" follows it.
    const outlook = /^From:\s/i.test(line) ? /^(Sent|To|Date|Subject):\s/i.test(lines[i + 1]?.trim() ?? "") : true;
    if (starts && outlook && i > 0) {
      end = i;
      break;
    }
  }
  const kept = lines.slice(0, end);
  while (kept.length && /^(>.*|\s*)$/.test(kept[kept.length - 1])) kept.pop();
  const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  // Nothing above the quote (a top-posted forward, or a client that quotes inline): keep it all rather than store an empty reply.
  const out = text || raw.trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** "Dana K <dana@example.com>" for the thread; the address alone when there is no name. */
export function senderLabel(name: string | null | undefined, address: string | null | undefined): string {
  const n = name?.trim();
  const a = address?.trim();
  if (n && a && n.toLowerCase() !== a.toLowerCase()) return `${n} <${a}>`;
  return a || n || "Unknown sender";
}

/** The two halves of a stored sender label. */
export function parseSender(label: string | null | undefined): { name: string | null; address: string | null } {
  const m = /^(.*)<([^<>]+)>\s*$/.exec(label ?? "");
  if (m) return { name: m[1].trim() || null, address: m[2].trim().toLowerCase() };
  const v = label?.trim() || null;
  return v?.includes("@") ? { name: null, address: v.toLowerCase() } : { name: v, address: null };
}

/** Gmail treats dana+x@gmail.com as dana@gmail.com; compare addresses the same way. */
export function sameMailbox(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (x: string | null | undefined) => {
    const v = x?.trim().toLowerCase() ?? "";
    const at = v.lastIndexOf("@");
    return at < 1 ? v : `${v.slice(0, at).split("+")[0]}${v.slice(at)}`;
  };
  return !!a && !!b && norm(a) === norm(b);
}

/**
 * Is this mail, found in the sending mailbox under a ticket's subject or reply address, the customer writing in?
 * Not when the app sent it, not when it is older than the ticket (a deleted ticket's number can be given out
 * again), and not when it is the team writing from the mailbox itself rather than through the ticket. The one
 * exception is a customer whose address is that same mailbox, as on a demo.
 */
export function isCustomerReply(
  mail: { ours: boolean; fromAddress: string | null; date: string | null },
  ticket: { created_at: string; customer_email: string | null },
  mailbox: string,
): boolean {
  if (mail.ours) return false;
  if (mail.date && new Date(mail.date).getTime() < new Date(ticket.created_at).getTime()) return false;
  if (sameMailbox(mail.fromAddress, mailbox) && !sameMailbox(ticket.customer_email, mailbox)) return false;
  return true;
}
