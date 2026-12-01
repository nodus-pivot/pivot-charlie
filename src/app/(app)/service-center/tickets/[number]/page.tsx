import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { syncInbox } from "@/features/mail/inbox";
import { getCurrentUser } from "@/features/auth/queries";
import { SIGN_IN_PATH } from "@/features/auth/redirect";
import { STEPS, canActOn, isAdminOf, type Step } from "@/features/pipeline";
import type { Address } from "@/lib/address";
import { getTicketDetail, messageAuthors } from "@/features/tickets/detail";
import { countTickets } from "@/features/tickets/queries";
import { stepOf } from "@/features/tickets/summary";
import { ServiceCenterTabs } from "@/components/layout/service-center-tabs";
import { StepForm } from "@/features/tickets/components/step-form";
import { TicketFrame } from "@/features/tickets/components/ticket-frame";
import { getShipStationStatus, getWorkspaceContext } from "@/features/workspaces/queries";
import { STUCK_AFTER_MS, money, serviceLabel } from "@/features/labels/rates";
import { formatDate, formatTime } from "@/lib/format";
import { slackChannelName } from "@/lib/slack";

export async function generateMetadata({ params }: PageProps<"/service-center/tickets/[number]">): Promise<Metadata> {
  const { number } = await params;
  return { title: number };
}

/** "due in 6 days" · "due tomorrow" · "due today" · "2 days overdue". */
function dueText(dueAt: string): string {
  const days = Math.ceil((new Date(dueAt).getTime() - Date.now()) / 86_400_000);
  if (days > 1) return `due in ${days} days`;
  if (days === 1) return "due tomorrow";
  if (days === 0) return "due today";
  return `${-days} day${days === -1 ? "" : "s"} overdue`;
}

/** A bought label, a purchase in flight, or one that never finished (it carries an error, or it is too old to still be running). */
function labelStateOf(l: { status: string; error: string | null; created_at: string }): "active" | "creating" | "stuck" {
  if (l.status === "active") return "active";
  return l.error || Date.now() - new Date(l.created_at).getTime() > STUCK_AFTER_MS ? "stuck" : "creating";
}

/** The ticket page. The frame is shared; the open step's form renders under its title in the rail. */
export default async function TicketPage({ params, searchParams }: PageProps<"/service-center/tickets/[number]">) {
  const [{ number }, sp, user, ws] = await Promise.all([params, searchParams, getCurrentUser(), getWorkspaceContext()]);
  if (!user) redirect(SIGN_IN_PATH);
  const [detail, totals] = await Promise.all([getTicketDetail(number), ws.current ? countTickets(ws.current.id) : Promise.resolve(null)]);
  if (!detail) notFound();
  // Look for customer replies once the page is out (at most every two minutes); they show on the next load, or at once when the thread is opened.
  after(() => syncInbox());
  const t = detail.ticket;
  const canAct = canActOn(user.grants, t.stage, t.workspace_id, t.brand_id);
  // The step form keeps optimistic local state; remount it whenever the server data it started from changes.
  // Text saved on blur (step notes, test notes, carrier and tracking typed by hand) is left out, or saving one box would
  // reset the next one mid-typing. A bought or voided label also rewrites the tracking, so the live label stands in for it.
  const revision = [JSON.stringify({ ...t, test_notes: null, ship_carrier: null, ship_tracking: null, updated_at: null }), ...detail.steps.map((s) => `${s.answer}${s.done_at}`), detail.tests.map((x) => `${x.kind}${x.result}`).join(","), detail.messages.length, detail.events.length, detail.invoices.map((i) => `${i.id}${i.status}`).join(","), detail.labels.filter((l) => l.status === "active").map((l) => l.id).join(",")].join("|");

  let step: React.ReactNode = null;
  if (t.stage !== "closed") {
    const stage = t.stage as Step;
    const s = stepOf(detail, stage);
    const authors = messageAuthors(detail);
    const slackKind = stage === "supply" ? "parts_needed" : "cannot_replicate";
    const post = [...detail.messages].reverse().find((m) => m.channel === "slack" && m.kind === slackKind);
    // Back goes to the last step actually worked, never into a skipped one.
    const backTo = [...STEPS].slice(0, STEPS.indexOf(stage)).reverse().find((x) => !stepOf(detail, x)?.skipped) ?? null;
    const shippedEmail = detail.messages.find((m) => m.channel === "email" && m.kind === "shipped") ?? null;
    // The live invoice (open, or still being created), else the newest one (paid, expired, voided or failed).
    const invoice = detail.invoices.find((i) => i.status === "open" || i.status === "creating") ?? detail.invoices[0] ?? null;
    // The ticket's one live outbound label: bought, or a purchase still in flight (or one that never finished).
    const outbound = detail.labels.filter((l) => l.direction === "outbound");
    const liveLabel = outbound.find((l) => l.status === "active" || l.status === "creating") ?? null;
    const labelState = liveLabel ? labelStateOf(liveLabel) : null;
    const voidedLabels = outbound.filter((l) => l.status === "voided").map((l) => `Voided ${formatDate(l.voided_at ?? l.created_at)} · ${serviceLabel(l.carrier_name, l.service_name)}${l.cost != null ? ` · ${money(l.cost)}` : ""} · ${l.tracking ?? ""}`);
    const labelsReady = stage === "ship" ? (await getShipStationStatus(t.workspace_id)).configured : false;
    const shipTo = t.return_to_everett ? (ws.current?.fulfillment_address as Address | null) : t.ship_to;
    step = (
      <StepForm
        key={revision}
        number={t.number}
        stage={stage}
        answer={s?.answer ?? null}
        notes={s?.notes ?? ""}
        doneAt={s?.done_at ?? null}
        answeredAt={s?.answer != null ? s.updated_at : null}
        canUnpark={stage === "inspect" && s?.answer === false}
        backTo={backTo}
        needsPayment={t.needs_payment}
        issue={t.issue}
        inspectNotes={stepOf(detail, "inspect")?.notes ?? null}
        repairNotes={stepOf(detail, "repair")?.notes ?? null}
        payment={{ amount: t.payment_amount, invoice: invoice ? { status: invoice.status, url: invoice.hosted_url, sentAt: invoice.created_at, dueAt: invoice.due_at, paidAt: invoice.paid_at, voidedAt: invoice.voided_at, error: invoice.error, dueText: invoice.due_at ? dueText(invoice.due_at) : "" } : null }}
        tests={{ results: Object.fromEntries(detail.tests.map((x) => [x.kind, x.result])), notes: t.test_notes ?? "" }}
        ship={{ carrier: t.ship_carrier ?? "", tracking: t.ship_tracking ?? "", label: liveLabel && labelState ? { id: liveLabel.id, state: labelState, generatedAt: `${formatDate(liveLabel.created_at)} · ${formatTime(liveLabel.created_at)}`, carrier: liveLabel.carrier_name, service: liveLabel.service_name, tracking: liveLabel.tracking, cost: liveLabel.cost, quoted: liveLabel.quoted_amount, hasPdf: !!liveLabel.pdf_path, note: liveLabel.error } : null, voidedLabels, labelsReady, shipTo, everett: t.return_to_everett, email: t.customer_email, shippedEmailAt: shippedEmail ? `${formatDate(shippedEmail.created_at)} · ${formatTime(shippedEmail.created_at)}` : null }}
        customer={t.customer_name}
        watch={t.watch}
        slackChannel={slackChannelName()}
        slack={post ? { postedAt: `${formatDate(post.created_at)} · ${formatTime(post.created_at)}`, by: ((post.created_by && authors.get(post.created_by)) || "Pivot").split(/\s+/)[0], body: post.body, replies: post.reply_count, lastReply: post.last_reply, failed: post.status === "failed" ? (post.error ?? "unknown error") : null, repliesError: post.replies_error ?? null } : null}
        benchPhotos={detail.photos.filter((x) => x.kind === "bench").map((x) => ({ id: x.id, path: x.storage_path }))}
        canAct={canAct}
        isAdmin={isAdminOf(user.grants, t.workspace_id)}
      />
    );
  }

  return (
    <>
      <ServiceCenterTabs active={t.stage === "closed" ? "closed" : "bench"} counts={{ bench: totals?.open ?? null, incoming: null, closed: totals?.closed ?? null }} />
      <TicketFrame detail={detail} user={user} workspaceName={ws.current?.name ?? "Pivot"} moveFailed={sp.move === "failed"}>
        {step}
      </TicketFrame>
    </>
  );
}
