-- One-off delta for the live database, Nov 30 2026: Repair and Test become
-- one step, and ticket emails become one thread with replies. The baseline
-- migration carries the same end state for a fresh reset.
-- Run first, on its own:  alter type message_kind add value if not exists 'update';
--                         alter type message_kind add value if not exists 'reply';
begin;

-- ---------------------------------------------------------------- additive
alter table tickets add column test_notes text;
alter table ticket_messages add column sender text, add column read_at timestamptz;
create unique index one_row_per_email_id on ticket_messages (external_id) where channel = 'email' and external_id is not null;
create table mail_sync (
  mailbox text primary key,
  uid_validity bigint,
  last_uid bigint not null default 0,
  checked_at timestamptz,
  error text
);
alter table mail_sync enable row level security;
revoke all on mail_sync from anon, authenticated;

-- ---------------------------------------------------------------- everything that holds the old stage type
drop view ticket_board;
drop function advance(uuid, boolean);
drop function skip_to_ship(uuid);
drop function send_back(uuid, stage);
drop function app.mark_step_done(uuid, stage, boolean);
drop function app.can_act_on(stage, uuid, uuid);
drop function app.stage_order();

-- ---------------------------------------------------------------- fold Test into Repair
update tickets t set test_notes = s.notes
  from ticket_steps s
 where s.ticket_id = t.id and s.stage = 'test' and nullif(btrim(s.notes), '') is not null;

-- The combined step is done when Test was done, by whoever finished Test.
update ticket_steps r
   set done_at = x.done_at, done_by = x.done_by,
       answer = case when x.done_at is not null and not x.skipped then true end
  from ticket_steps x
 where x.ticket_id = r.ticket_id and r.stage = 'repair' and x.stage = 'test';
delete from ticket_steps where stage = 'test';

delete from ticket_events
 where (type = 'stage_changed' and from_stage = 'repair' and to_stage = 'test')
    or (type = 'sent_back' and from_stage = 'test' and to_stage = 'repair');
update ticket_events set from_stage = 'repair' where from_stage = 'test';
update ticket_events set to_stage = 'repair' where to_stage = 'test';
alter table tickets disable trigger tickets_updated_at;
update tickets set stage = 'repair' where stage = 'test';
alter table tickets enable trigger tickets_updated_at;

-- ---------------------------------------------------------------- one result per check, no attempts
delete from ticket_tests x using tickets t where t.id = x.ticket_id and x.attempt <> t.test_attempt;
alter table ticket_tests drop column attempt, drop column note;
alter table ticket_tests add constraint ticket_tests_ticket_id_kind_key unique (ticket_id, kind);
alter table tickets drop column test_attempt;

-- ---------------------------------------------------------------- the stage type without 'test'
alter table ticket_steps drop constraint ticket_steps_open_stage;
alter table tickets alter column stage drop default;
alter type stage rename to stage_old;
create type stage as enum ('check_in', 'inspect', 'supply', 'repair', 'payment', 'ship', 'closed');
alter table tickets alter column stage type stage using stage::text::stage;
alter table tickets alter column stage set default 'check_in';
alter table ticket_steps alter column stage type stage using stage::text::stage;
alter table ticket_steps add constraint ticket_steps_open_stage check (stage <> 'closed');
alter table ticket_events
  alter column from_stage type stage using from_stage::text::stage,
  alter column to_stage type stage using to_stage::text::stage;
drop type stage_old;

-- ---------------------------------------------------------------- functions and view, as in the baseline
-- Stage ownership. Admins: everything. Watchmakers: every bench step.
-- Brand reps: Check in only. Reopen (closed) is owner/admin.
create or replace function app.can_act_on(p_stage stage, p_workspace uuid, p_brand uuid) returns boolean
language sql stable as $$
  select app.is_admin_of(p_workspace)
      or (p_brand = any(app.bench_brand_ids()) and p_stage <> 'closed')
      or (p_brand = any(app.rep_brand_ids()) and p_stage in ('check_in'))
$$;

-- ================================================================ stage machine
-- Four doors to tickets.stage: advance, send_back, skip_to_ship, reopen.
-- Scope, ownership and every gate live here; the UI only mirrors them.

create or replace function app.stage_order() returns stage[]
language sql immutable as $$
  select '{check_in,inspect,supply,repair,payment,ship,closed}'::stage[]
$$;

create or replace function app.mark_step_done(p_ticket uuid, p_stage stage, p_skipped boolean default false)
returns void language sql security definer set search_path = public as $$
  update ticket_steps
     set done_at = coalesce(done_at, now()),
         done_by = coalesce(done_by, auth.uid()),
         skipped = p_skipped
   where ticket_id = p_ticket and stage = p_stage
$$;

-- Forward one step. The gate is the current step's row plus its own rule.
-- Repair & test → Payment skips straight to Ship on a warranty ticket.
create or replace function advance(p_ticket uuid, p_override boolean default false)
returns stage language plpgsql security definer set search_path = public as $$
declare
  t tickets%rowtype;
  s ticket_steps%rowtype;
  v_order stage[] := app.stage_order();
  v_ix int;
  v_to stage;
  v_results int;
  v_passes int;
  v_payload jsonb := null;
begin
  select * into t from tickets where id = p_ticket for update;
  if t.id is null then raise exception 'ticket not found'; end if;
  if not app.in_scope(t.workspace_id, t.brand_id) then raise exception 'ticket not in your scope'; end if;
  if t.stage = 'closed' then raise exception 'the ticket is closed; reopen it first'; end if;
  if not app.can_act_on(t.stage, t.workspace_id, t.brand_id) then raise exception 'your role does not own the % step', t.stage; end if;

  select * into s from ticket_steps where ticket_id = p_ticket and stage = t.stage;
  if s.ticket_id is null then raise exception 'step row missing for %', t.stage; end if;

  if t.stage = 'check_in' then
    if not coalesce(s.answer, false) then raise exception 'tick "I have the watch" first'; end if;
  elsif t.stage = 'inspect' then
    if s.answer is null then raise exception 'answer "Is the reported issue present?" first'; end if;
    if not s.answer then raise exception 'parked: pick Yes to continue, or skip to Ship'; end if;
  elsif t.stage = 'supply' then
    if s.answer is null then raise exception 'answer "Do you have the parts?" first'; end if;
    if not s.answer and s.done_at is null then raise exception 'tick "Parts received" once everything is on the bench'; end if;
  elsif t.stage = 'repair' then
    -- Every check needs a result. A Fail does not hold the ticket.
    select count(*), count(*) filter (where x.result = 'pass') into v_results, v_passes
      from ticket_tests x where x.ticket_id = p_ticket;
    if v_results < 3 then raise exception 'mark each check Pass or Fail first'; end if;
    update ticket_steps set answer = (v_passes = 3) where ticket_id = p_ticket and stage = 'repair';
  elsif t.stage = 'payment' then
    if t.needs_payment and not coalesce(s.answer, false) then
      if not (p_override and app.is_admin_of(t.workspace_id)) then raise exception 'payment has not been received'; end if;
      v_payload := '{"payment_override": true}'::jsonb;
    end if;
  elsif t.stage = 'ship' then
    if coalesce(trim(t.ship_tracking), '') = ''
       and not exists (select 1 from ticket_labels l where l.ticket_id = p_ticket and l.direction = 'outbound' and l.status = 'active') then
      raise exception 'generate a label or enter the tracking number';
    end if;
  end if;

  v_ix := array_position(v_order, t.stage);
  v_to := v_order[v_ix + 1];
  perform app.mark_step_done(p_ticket, t.stage, false);

  -- Warranty tickets never stop at Payment.
  if v_to = 'payment' and not t.needs_payment then
    perform app.mark_step_done(p_ticket, 'payment', true);
    v_to := 'ship';
  end if;

  update tickets set stage = v_to, closed_at = case when v_to = 'closed' then now() end where id = p_ticket;
  insert into ticket_events (ticket_id, type, actor_id, from_stage, to_stage, payload)
  values (p_ticket, 'stage_changed', auth.uid(), t.stage, v_to, v_payload);
  if v_payload is not null then
    insert into ticket_events (ticket_id, type, actor_id, body) values (p_ticket, 'payment_override', auth.uid(), 'Shipped unpaid on an owner override');
  end if;

  if t.stage = 'inspect' then
    if coalesce(trim(s.notes), '') <> '' then perform app.queue_writeback(p_ticket, 'Solution', left(s.notes, 2000)); end if;
  elsif t.stage = 'repair' then
    perform app.queue_writeback(p_ticket, 'Repair Completed?', 'TRUE');
  elsif t.stage = 'ship' then
    perform app.queue_writeback(p_ticket, 'Shipped Back?', 'TRUE');
  end if;
  return v_to;
end $$;

-- Back to an earlier open step. Clears done_at from that step on. The check
-- results stay; they can be changed again once the ticket is back on Repair & test.
create or replace function send_back(p_ticket uuid, p_to stage)
returns void language plpgsql security definer set search_path = public as $$
declare
  t tickets%rowtype;
  v_order stage[] := app.stage_order();
  v_from_ix int;
  v_to_ix int;
begin
  select * into t from tickets where id = p_ticket for update;
  if t.id is null then raise exception 'ticket not found'; end if;
  if not app.in_scope(t.workspace_id, t.brand_id) then raise exception 'ticket not in your scope'; end if;
  if t.stage = 'closed' then raise exception 'reopen a closed ticket instead'; end if;
  if not app.can_act_on(t.stage, t.workspace_id, t.brand_id) then raise exception 'your role does not own the % step', t.stage; end if;
  v_from_ix := array_position(v_order, t.stage);
  v_to_ix := array_position(v_order, p_to);
  if v_to_ix is null or v_to_ix >= v_from_ix then raise exception 'send back must move to an earlier step'; end if;

  update ticket_steps set done_at = null, done_by = null, skipped = false
   where ticket_id = p_ticket and array_position(v_order, stage) >= v_to_ix;
  update tickets set stage = p_to where id = p_ticket;
  insert into ticket_events (ticket_id, type, actor_id, from_stage, to_stage)
  values (p_ticket, 'sent_back', auth.uid(), t.stage, p_to);
end $$;

-- "Nothing wrong · skip to Ship" from Inspect. Supply and Repair & test are
-- marked skipped; Payment too unless the ticket needs payment.
create or replace function skip_to_ship(p_ticket uuid)
returns stage language plpgsql security definer set search_path = public as $$
declare
  t tickets%rowtype;
  s ticket_steps%rowtype;
  v_to stage := 'ship';
begin
  select * into t from tickets where id = p_ticket for update;
  if t.id is null then raise exception 'ticket not found'; end if;
  if not app.in_scope(t.workspace_id, t.brand_id) then raise exception 'ticket not in your scope'; end if;
  if t.stage <> 'inspect' then raise exception 'skip to Ship is only offered on Inspect'; end if;
  if not app.can_act_on('inspect', t.workspace_id, t.brand_id) then raise exception 'your role does not own the inspect step'; end if;
  select * into s from ticket_steps where ticket_id = p_ticket and stage = 'inspect';

  perform app.mark_step_done(p_ticket, 'inspect', false);
  perform app.mark_step_done(p_ticket, 'supply', true);
  perform app.mark_step_done(p_ticket, 'repair', true);
  if t.needs_payment then v_to := 'payment'; else perform app.mark_step_done(p_ticket, 'payment', true); end if;

  update tickets set stage = v_to where id = p_ticket;
  insert into ticket_events (ticket_id, type, actor_id, from_stage, to_stage, body)
  values (p_ticket, 'skipped', auth.uid(), 'inspect', v_to, 'Nothing wrong: skipped Supply and Repair & test');
  perform app.queue_writeback(p_ticket, 'Solution', rtrim('Nothing wrong. ' || coalesce(left(s.notes, 1900), '')));
  perform app.queue_writeback(p_ticket, 'Repair Completed?', 'TRUE');
  return v_to;
end $$;

-- Closed → Ship, owners and admins only.
create or replace function reopen(p_ticket uuid)
returns void language plpgsql security definer set search_path = public as $$
declare t tickets%rowtype;
begin
  select * into t from tickets where id = p_ticket for update;
  if t.id is null then raise exception 'ticket not found'; end if;
  if t.stage <> 'closed' then raise exception 'only a closed ticket can be reopened'; end if;
  if not app.is_admin_of(t.workspace_id) then raise exception 'reopen is for owners and admins'; end if;
  update ticket_steps set done_at = null, done_by = null where ticket_id = p_ticket and stage = 'ship';
  update tickets set stage = 'ship', closed_at = null where id = p_ticket;
  insert into ticket_events (ticket_id, type, actor_id, from_stage, to_stage)
  values (p_ticket, 'reopened', auth.uid(), 'closed', 'ship');
end $$;

create view ticket_board with (security_invoker = true) as
select
  t.id, t.number, t.workspace_id, t.brand_id, t.stage, t.source,
  t.customer_name, t.watch, t.priority, t.needs_payment, t.payment_amount,
  inv.created_at as invoice_sent_at, inv.status as invoice_status, inv.due_at as invoice_due_at, inv.hosted_url as invoice_url,
  t.return_to_everett, t.coverage, t.created_at, t.closed_at,
  ci.done_at as received_at,
  coalesce(e.entered_at, t.created_at) as stage_entered_at,
  (t.stage = 'inspect' and ins.answer = false) as parked,
  (t.stage = 'supply' and sup.answer = false and sup.done_at is null and pm.requested_at is not null) as waiting_for_parts,
  pm.requested_at as parts_requested_at,
  sup.notes as parts_list,
  (t.stage = 'payment' and t.needs_payment and pay.answer is distinct from true) as awaiting_payment,
  coalesce(pay.answer, false) as payment_received,
  (select count(*) from ticket_tests x where x.ticket_id = t.id and x.result = 'pass')::int as tests_passed,
  (select count(*) from ticket_tests x where x.ticket_id = t.id and x.result = 'fail')::int as tests_failed,
  -- Customer replies nobody on the team has opened yet.
  (select count(*) from ticket_messages m where m.ticket_id = t.id and m.channel = 'email' and m.kind = 'reply' and m.read_at is null)::int as unread_replies,
  (coalesce(trim(t.ship_tracking), '') <> '' or exists (select 1 from ticket_labels l where l.ticket_id = t.id and l.direction = 'outbound' and l.status = 'active')) as ship_ready,
  case when rep.skipped then 'nothing wrong' else nullif(trim(rep.notes), '') end as outcome,
  lm.reply_count as slack_replies,
  lm.kind as slack_kind,
  (select ph.storage_path from ticket_photos ph where ph.ticket_id = t.id order by (ph.kind = 'bench') desc, ph.sort, ph.created_at limit 1) as bench_photo_path,
  (select p.display_name from ticket_steps sh join profiles p on p.id = sh.done_by where sh.ticket_id = t.id and sh.stage = 'ship') as shipped_by
from tickets t
left join ticket_steps ci on ci.ticket_id = t.id and ci.stage = 'check_in'
left join ticket_steps ins on ins.ticket_id = t.id and ins.stage = 'inspect'
left join ticket_steps sup on sup.ticket_id = t.id and sup.stage = 'supply'
left join ticket_steps rep on rep.ticket_id = t.id and rep.stage = 'repair'
left join ticket_steps pay on pay.ticket_id = t.id and pay.stage = 'payment'
left join lateral (
  select max(m.created_at) as requested_at from ticket_messages m
   where m.ticket_id = t.id and m.kind = 'parts_needed' and m.channel = 'slack'
) pm on true
left join lateral (
  select m.reply_count, m.kind from ticket_messages m
   where m.ticket_id = t.id and m.channel = 'slack'
   order by m.created_at desc limit 1
) lm on true
left join lateral (
  select i.created_at, i.status, i.due_at, i.hosted_url from ticket_invoices i
   where i.ticket_id = t.id
   order by (i.status = 'open') desc, i.created_at desc limit 1
) inv on true
left join lateral (
  select ev.created_at as entered_at from ticket_events ev
   where ev.ticket_id = t.id and ev.to_stage = t.stage and ev.type in ('stage_changed', 'sent_back', 'skipped', 'reopened', 'created')
   order by ev.created_at desc limit 1
) e on true;

-- ---------------------------------------------------------------- privileges
select app.grant_columns_except('tickets', 'update',
  array['stage', 'closed_at', 'number', 'workspace_id', 'brand_id', 'source', 'sheet_row_id', 'created_by', 'created_at', 'updated_at', 'search']);
select app.grant_columns_except('ticket_messages', 'update', array['id', 'ticket_id', 'channel', 'kind', 'sender', 'created_by', 'created_at']);
grant execute on function app.stage_order() to authenticated;
grant execute on function app.can_act_on(stage, uuid, uuid) to authenticated;
revoke execute on function app.mark_step_done(uuid, stage, boolean) from authenticated;
grant execute on function advance(uuid, boolean) to authenticated;
grant execute on function send_back(uuid, stage) to authenticated;
grant execute on function skip_to_ship(uuid) to authenticated;
grant execute on function reopen(uuid) to authenticated;
grant select on ticket_board to authenticated;

commit;
