# ShipStation labels: plan

Status: approved Nov 16, 2026. Rounds 1 to 5 built Nov 17 (see "As built" below). A real purchase and a real void have not been run yet. One round at a time, stop for review after each.

Scope: ShipStation API V2 only, one key per workspace. Pivot buys and voids
labels. It does not touch orders, tags or the "Cleared to Ship" workflow.

## Round 1 · Vault and the workspace key field

Goal: an admin pastes the ShipStation key on Ops › Workspace; the key is
encrypted and never comes back to the browser.

Database
- Supabase Vault (`supabase_vault` extension) holds the key, encrypted at rest.
- The secret is stored under the name `shipstation:<workspace_id>`, so there
  is no id column an admin could point at another workspace's key.
- `workspaces` gets two columns: `shipstation_key_hint text` (last 4
  characters) and `shipstation_key_set_at`. Users cannot update them directly.
- `set_shipstation_key(workspace, key)`: security definer, checks
  `app.is_admin_of(workspace)`, creates or replaces the Vault secret and stores the hint.
- `clear_shipstation_key(workspace)`: same check, deletes the secret.
- `get_shipstation_key(workspace)`: security definer, execute granted to
  `service_role` only. This is the only way the key is ever read.

Server
- `src/lib/shipstation.ts`: server-only client. Loads the key through
  `get_shipstation_key` with the admin client, calls
  `https://api.shipstation.com/v2` with the `API-Key` header.
- Saving a key first calls `GET /v2/carriers` with it. A bad key is rejected
  and never stored.

UI (Integrations section, new ShipStation row)
- Not set: password input + Save.
- Set: "configured" chip, "ends in …XXXX", set date, Replace, Remove,
  and "Test connection" (lists the carriers on the account).
- Replace (rotation): paste the new key → it is tested → swapped in. If the
  test fails the old key stays and keeps working. Order for Wes: create the
  new key in ShipStation, Replace it here, then revoke the old one there.
- Remove: disconnects ShipStation (inline confirm). Labels already bought
  stay on their tickets.

## Round 2 · Schema: `ticket_labels`

One row per label ever bought for a ticket.

| Column | Notes |
|---|---|
| `id`, `ticket_id` | link to the ticket |
| `direction` | enum `inbound` (customer → bench) or `outbound` (bench → customer or Everett) |
| `status` | enum `creating`, `active`, `voided`, `failed` |
| `shipstation_label_id`, `shipstation_shipment_id` | needed to void and to re-fetch the PDF |
| `carrier_id`, `carrier_code`, `service_code`, `service_name` | what was bought |
| `tracking` | |
| `quoted_amount`, `cost`, `currency` | quote picked vs what was charged |
| `ship_from`, `ship_to` | jsonb snapshots at purchase time |
| `signature_required` | |
| `pdf_path` | path in the `shipping_labels` bucket, null until stored |
| `error` | message when `failed` |
| `created_by`, `created_at`, `voided_by`, `voided_at` | |

One live label per direction per ticket, enforced by the database:

```sql
create unique index one_live_label_per_direction
  on ticket_labels (ticket_id, direction)
  where status in ('creating', 'active');
```

How it works
- Before calling ShipStation, the server inserts a `creating` row. That row
  claims the slot. A second click, a second tab or a second person gets a
  unique-violation error and nothing is bought.
- ShipStation answers: the row becomes `active` (with label id, tracking,
  cost) or `failed` (with the error). `failed` and `voided` rows are outside
  the index, so the slot is free again.
- Void flips `active` → `voided`, which frees the slot for a new label.
- This is the same pattern as `one_live_invoice_per_ticket`.

Changes to `tickets`
- Drop `label_url`. Keep `ship_carrier` and `ship_tracking` for tracking
  typed by hand.
- When an outbound label becomes `active`, copy its carrier and tracking onto
  the ticket; when it is voided, clear them.
- Ship gate and `ticket_board.ship_ready`: an active outbound label, or
  tracking entered by hand.

Access
- Read: anyone who can see the ticket.
- Insert and update: server only (service role), after the action checks the
  caller may act on the step.

Also enforced in the database (built Nov 17)
- Status moves one way: creating → active or failed, active → voided.
- An active or voided row must carry the ShipStation label id and tracking.
- A label never changes ticket or direction; none is bought on a closed ticket.
- While an outbound label is active, tracking cannot be retyped by hand.
- `carrier_name` was added (the friendly name copied onto the ticket).

Not handled yet: a `creating` row left behind if the server dies mid-purchase.
Round 4 must detect a stale one and let an admin resolve it.

Pre-launch rule still applies: edit the baseline migration, reset, reseed.

## Round 3 · Storing the label PDF

- New private bucket `shipping_labels`: PDF only, 2 MB limit.
- Path: `tickets/<ticket_id>/<label_id>.pdf`.
- Right after a purchase the server downloads the PDF from ShipStation's
  `label_download.pdf` URL and uploads it with the service role, then sets
  `pdf_path`.
- Reading: `GET /api/label?id=<label_id>`. The route reads the `ticket_labels`
  row as the signed-in user (so RLS decides), then streams the PDF. No public
  URL, because a label carries the customer's name and address.
- If the upload fails the label still stands: `pdf_path` stays null and the
  card offers "Fetch PDF again" (re-download through `GET /v2/labels/{id}`).

The old app used a public URL in the photos bucket. Not carried over.

## Round 4 · Rates, then buy (outbound, Ship step)

1. "Generate label" opens a panel. Server calls `GET /v2/carriers` for the
   account's carriers.
2. Server calls `POST /v2/rates` with the shipment (ship from = bench address,
   ship to = ticket's ship-to or Everett, package weight and size, signature
   option) and every carrier id. Getting rates is free.
3. The panel lists one row per rate: carrier, service, days, total price
   (shipping + confirmation + insurance + other), cheapest first.
4. Pick a row → Buy. Server inserts the `creating` row, then buys that exact
   quote (`POST /v2/labels/rates/{rate_id}`; fallback is `POST /v2/labels`
   with the chosen carrier and service, which is what the old app did).
5. Save label id, tracking, cost; store the PDF (round 3); mark `active`.
6. If the charge differs from the quote by more than $1, show a warning
   (the old app did this).

Card after purchase: carrier · service · cost · tracking · Print label · Void.

To confirm at build time: exact request and response shapes for rates and
buy-from-rate in the current V2 reference.

## Round 5 · Void and replace

- Void → `PUT /v2/labels/{label_id}/void`, row becomes `voided`, ticket
  tracking cleared, "Generate label" returns.
- Allowed while the ticket is open. If ShipStation refuses (already scanned,
  too old), show its message and change nothing.
- Voided labels stay listed under the card as history.

## As built (rounds 3 to 5, Nov 17)

Differences from the plan above, and decisions taken while building:

- **Rates are estimates.** The list comes from `POST /v2/rates/estimate`, not
  `POST /v2/rates`. The full rates call creates a shipment on the ShipStation
  account for every lookup, which could show up in Nodus's order queue. The
  estimate creates nothing. The label is then bought by carrier + service
  (`POST /v2/labels`), which is what the old app did. The card warns when the
  charge is more than $1 off the estimate.
- **Void was built with buy** (round 5), because a test purchase cannot be
  undone in Pivot without it.
- **Package** is fixed at 1 lb, 8×6×4 in (the old app's numbers):
  `DEFAULT_PACKAGE` in `src/features/labels/rates.ts`.
- **Who may buy and void:** anyone who owns the Ship step (watchmakers of the
  brand, admins).
- **US only.** A ship-to outside the US is refused with a message; customs
  forms are still "Later".
- **Sender phone.** Carriers require one, so the bench address has a Phone
  field in Ops › Workspace. No phone, no label.
- **Listed services:** one row per carrier account + service for a plain box.
  Flat-rate envelopes and boxes, Media Mail and anything the carrier could not
  price are left out.
- **Unfinished purchase.** If ShipStation never answers, the `creating` row
  stays and blocks another purchase. The card says to check ShipStation and
  offers "I checked · clear it" (marks the row failed).
- **PDF:** private bucket `shipping_labels`, no storage policies; served by
  `/api/label?id=<label row id>` after an RLS-checked read of the row.
- Code: `src/lib/shipstation.ts`, `src/features/labels/` (rates.ts, actions.ts,
  components/label-card.tsx), `src/app/api/label/route.ts`.

## Round 6 · Inbound label (Check in)

- "Send prepaid label" on Check in: ship from = customer, ship to = bench.
- Same rates → buy → store flow with `direction = inbound`.
- Emails the customer the PDF (new email kind).

## Later

- International: customs lines on the outbound label.
- Tracking updates and auto-close on delivery.

## Testing

ShipStation web-app accounts have no sandbox or `TEST_` keys. Rates cost
nothing. For buys: cheapest service, void straight away, confirm the refund
with Wes on the first one.

## Open decisions

1. Package weight and size: one default per workspace, or typed each time?
2. Who may buy and void: everyone who owns the Ship step, or admins only?
3. Inbound label: in scope now, or after outbound is live?
