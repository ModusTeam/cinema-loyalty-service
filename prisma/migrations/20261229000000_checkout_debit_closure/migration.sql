-- Allow explicit atomic closure of an absent checkout debit so a delayed
-- debit with the same idempotency key can never commit after cancellation.
ALTER TABLE "processed_events"
  DROP CONSTRAINT "processed_events_command_result_check";

ALTER TABLE "processed_events" ADD CONSTRAINT "processed_events_command_result_check"
  CHECK (
    ("operation" IS NULL AND "user_id" IS NULL AND "order_id" IS NULL
      AND "amount" IS NULL AND "balance_after" IS NULL)
    OR ("operation" IN ('DEDUCT', 'REFUND')
      AND "user_id" IS NOT NULL AND "order_id" IS NOT NULL
      AND "amount" IS NOT NULL AND "amount" > 0 AND "balance_after" IS NOT NULL)
    OR ("operation" = 'DEDUCT_CLOSED'
      AND "user_id" IS NOT NULL AND "order_id" IS NOT NULL
      AND "amount" IS NOT NULL AND "amount" > 0 AND "balance_after" IS NULL)
  );
