# Schema v2 · what changed and why

Baseline migration `supabase/migrations/20261023000000_baseline.sql` (Oct 23, 2026). It replaced
the nine migrations of the first build; the linked database was reset and reseeded. Full column
reference: https://claude.ai/artifact/EuP7YyMAQppYTEt3BKk3CG

## Stages

| Before | After |
|---|---|
| check_in → inspect → supply → **fix** → test → ship → closed | check_in → inspect → supply → **repair** → test → **payment** → ship → closed |

Payment is skipped (marked `skipped`) on tickets without `needs_payment`.

## Tables

| Table | Change | Why |
|---|---|---|
| `tickets` | `watch text` replaces `watch_id` and `customer_model_text`. Loses the four step notes, `received_at`, `payment_received`, `bench_minutes`. Gains `stripe_customer_id`, `ship_carrier`, `ship_tracking`, `label_url` (later replaced by the `ticket_labels` table, see SHIPSTATION-PLAN.md). | Intake data plus the stage pointer. No catalog. |
| `ticket_steps` | **New.** One row per step per ticket: `answer`, `notes`, `done_at`, `done_by`, `skipped`. PK (ticket_id, stage). Created by `create_ticket`. | Every step is the same shape. The rail, the summary, Back and the public status page read this one table. |
| `ticket_messages` | **New.** Every Slack post and email: channel, kind, recipient, subject, body, status (`logged` / `sent` / `failed`), Slack ts in `external_id`, reply_count. | The Slack card needs rows that update. Emails sit here as `logged` until sending is turned on. |
| `ticket_invoices` | **New (round 9).** One row per Stripe invoice: `stripe_invoice_id`, `hosted_url`, `amount`, `status` (`creating` / `open` / `paid` / `void` / `expired` / `failed`), `created_at`, `due_at` (7 days), `paid_at`, `voided_at`, `checked_at`, `error`. A partial unique index allows one `creating` or `open` row per ticket. | Two-step: the row is inserted as `creating` to claim the slot, then Stripe is called and the row becomes `open` (or `failed` with the reason, which frees the slot). The ticket page asks Stripe for the open one's status on load (2-minute throttle). A paid row ticks the payment step through a trigger. Paid, void and expired are final; a new row replaces them. |
| `brands` | Gains `slack_channel_id`. | Channel per brand; the token stays in Vercel. |
| `ticket_tests`, `ticket_events`, `ticket_photos`, `sheet_rows`, `sheet_writebacks`, people tables | Unchanged. | |
| `ticket_findings`, `ticket_parts`, `shipments`, `watches`, `parts`, `watch_parts` | **Dropped.** | Free text everywhere; one shipment per ticket lives on the ticket. |

Step meanings: check_in `answer` = I have the watch, `done` = received · inspect `answer` = issue present
(No parks), `notes` = comments · supply `answer` = have parts (No = list in `notes` + Slack), `done` =
had or received · repair `answer` = complete, `notes` = what you did · test `answer` unused, passes in
`ticket_tests`, `notes` = test notes · payment `answer` = paid, `skipped` = warranty · ship `done` = shipped.

## Enums

Dropped `component`, `finding_condition`, `finding_action`. Added `message_channel` (slack, email),
`message_kind` (parts_needed, cannot_replicate, received, shipped, invoice, tested), `message_status` (logged, sent, failed),
`invoice_status` (open, paid, void, expired).

## Functions and view

- `advance(ticket, override)` replaces `set_stage`. Gate = the current step row plus its rule: check_in
  answer · inspect answer Yes and notes · supply answer Yes or done · repair answer · three passes ·
  payment answer or admin override · tracking or label. Marks the step done, moves one stage, skips
  Payment on warranty, queues the sheet cells (Solution, Repair Completed?, Shipped Back?).
- `send_back(ticket, to)` clears `done_at` from that step on; Test → Repair bumps `test_attempt`.
- `skip_to_ship(ticket)` from Inspect: Supply, Repair, Test (and Payment on warranty) marked skipped.
- `reopen(ticket)` admins only: closed → ship.
- `ticket_board` computes `received_at`, `parked`, `waiting_for_parts`, `awaiting_payment`,
  `payment_received`, `tests_passed`, `ship_ready`, `outcome`, `slack_replies`, and from the latest invoice
  `invoice_sent_at`, `invoice_status`, `invoice_due_at`, `invoice_url`. Nothing is stored as a flag.
- `customer_ticket_status` reads `ticket_steps`; Payment shows as "Awaiting payment" on paid repairs.
- The `Payment Received?` sheet cell follows the payment step's `answer` through a trigger.

## Customer emails

Four emails, one `ticket_messages` row each: `received` (Check in → Received), `tested` (Test → Tests passed),
`invoice` (Payment → Send invoice, with the Stripe pay link) and `shipped` (Ship → Shipped). Templates in
`features/mail/templates.ts` (pure, tested); `features/mail/send.ts` writes the row as `logged`, then sends through
`lib/mail.ts` (Gmail SMTP: `MAIL_FROM` + `MAIL_APP_PASSWORD`) and marks it `sent` or `failed`. `MAIL_ENABLED`
must be true for anything to leave; a failed send never blocks a step, and the ticket's dossier shows each email (to, when,
subject, text, Open in Gmail by message id) with Send again. A partial unique index keeps `received`, `tested` and `shipped`
to one row per ticket, so a second trip through a step never emails twice; `invoice` is one per invoice.
While testing, every customer address is a plus-address of one inbox (`scripts/plus-address-emails.mjs`).
Slack posts go to the one channel in `SLACK_CHANNEL_ID`; reply counts need the `channels:history` scope and a reinstall.

## Stripe

The restricted key lives in `STRIPE_API` (Vercel and `.env.local`). It needs Customers, Invoices and Invoice items
write access. Invoices use `collection_method: send_invoice` with `days_until_due: 7` and are never emailed by
Stripe: Pivot logs the pay link as an `invoice` email and shows it on the Payment step. No webhook yet; the ticket
page polls `invoices.retrieve` for the open invoice.

## Nov 30, 2026 · Repair and Test are one step

Six steps: check_in → inspect → supply → **repair** (shown as "Repair & test") → payment → ship → closed.
The live database was changed in place with `supabase/delta-2026-11-30-repair-and-test.sql`; the baseline
carries the same end state for a fresh reset.

- `stage` enum loses `test`. Tickets that sat at Test moved to Repair & test with their results; the
  `repair` step row took over Test's `done_at` / `done_by`, and the old repair → test moves left the timeline.
- `ticket_tests` holds the latest result of each check: unique (ticket_id, kind), no `attempt`, no `note`.
  `tickets.test_attempt` is gone; `tickets.test_notes` holds the notes under the checks.
- `advance()` on repair needs a result for all three checks, pass or fail. A fail does not hold the
  ticket. It sets the repair row's `answer` to "all three passed", and the "Testing passed" email goes
  out only then. `send_back()` keeps the results. `skip_to_ship()` skips Supply and Repair & test.
- `ticket_board` gains `tests_failed`; `tests_passed` + `tests_failed` is how far the checks are.

## Nov 30, 2026 · One email thread per ticket, with replies

- Every email on a ticket goes out under one subject (`Your Nodus repair · <watch> · Ticket <number>`,
  `threadSubject` in `features/mail/templates.ts`) as a reply to the emails before it (`In-Reply-To` /
  `References` from the stored Message-IDs in `ticket_messages.external_id`), so the customer's mail app
  shows one conversation. What each email says moved from the subject to its headline and preview line.
  Emails sent before this keep their old subjects; a ticket threads from its next email on.
- `message_kind` gains `update` (written by someone on the team from the ticket page; `body` holds the
  words typed) and `reply` (from the customer). `ticket_messages` gains `sender` and `read_at` for replies,
  and a partial unique index on `external_id` for emails so a reply is stored once.
- Replies: ticket emails carry `Reply-To: <mailbox>+pivot@…`. `lib/mail-inbox.ts` reads the sending
  mailbox over IMAP (same app password), asking only for mail to that address newer than the last one
  seen, read-only. `features/mail/inbox.ts` matches each to a ticket (the email it answers, else the
  ticket number in its subject), strips the quoted history and stores it. `mail_sync` (service role only)
  remembers where it stopped. It runs behind the bench and ticket pages at most every two minutes, and
  when someone opens a ticket's emails. `MAIL_INBOX=off` turns the reading and the Reply-To off.
- Same day, later: the `tested` email is now the test results. It goes out whenever a ticket leaves Repair & test,
  pass or fail, and lists the three checks (Passed / Did not pass) and nothing else from the step: no notes. Its
  headline says "Testing passed" only when all three did. `one_email_per_kind` no longer covers `tested`
  (`supabase/delta-2026-11-30-test-results-email.sql`): a ticket sent back and moved on with different results
  emails the new ones, and one moved on unchanged emails nothing (`unlessUnchanged` in `send.ts`).
- Same day, later: the reader also takes mail whose subject carries `Your Nodus repair` (the ticket
  subject). Some mail apps answer the sender, not the Reply-To; Gmail does when the email came from its
  own mailbox, which is every demo ticket (customer addresses are `+n` aliases of the sender). To keep
  that from pulling in the wrong mail, every email the app sends carries an `X-Pivot-Mail` header and is
  never stored as a reply, and `isCustomerReply` (`features/mail/reply.ts`) drops mail older than its
  ticket (a deleted ticket's number is given out again) and mail the team wrote from the mailbox itself.
- `ticket_board.unread_replies` counts replies nobody has opened; the bench tags the row "Customer replied"
  and the ticket page shows a strip. Opening the thread marks them read.
- Anyone who can see a ticket can write to its customer (`sendCustomerEmail`), at any step. The only
  emails Pivot sends by itself are still the four step emails; "Testing passed" needs all three checks passed.
