-- One-off for the live database, Nov 30 2026. The baseline already says this.
-- The test results email (tested) may go more than once per ticket: after a send-back the results can change.
begin;
drop index if exists one_email_per_kind;
create unique index one_email_per_kind on ticket_messages (ticket_id, kind) where channel = 'email' and kind in ('received', 'shipped');
commit;
