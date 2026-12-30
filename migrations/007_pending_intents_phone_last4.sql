-- 007_pending_intents_phone_last4.sql
--
-- Order lookup now also asks for the last 4 digits of the phone number on the
-- order (a third check next to order number + email). The chat remembers what
-- the customer has given so far in pending_intents, so it needs one more
-- column.
--
-- ONLY the last 4 digits are stored, never the full number. The classifier
-- cuts a full number down to 4 digits before anything is saved.
--
-- Safe to run more than once. Run it BEFORE importing/pasting the updated
-- "Load Pending Intent" and "Save Pending Intent" queries: they reference
-- this column and will fail without it.
--
-- The row is deleted when the lookup finishes ("Clear Pending Intent") and by
-- the daily cleanup after 7 days, exactly like order_number and email.

alter table pending_intents
  add column if not exists phone_last4 text;
