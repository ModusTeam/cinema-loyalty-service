ALTER TABLE reward_snapshots ADD COLUMN birthday_gift boolean NOT NULL DEFAULT false;
ALTER TABLE reward_snapshots ADD CONSTRAINT birthday_gift_eligibility
  CHECK (NOT birthday_gift OR (birthday_eligible AND birthday_day IS NOT NULL AND cash_minor >= 15000));
CREATE UNIQUE INDEX birthday_gift_per_year ON reward_snapshots(user_id, left(birthday_day,4))
  WHERE released_at IS NULL AND birthday_gift;

-- The purchase and its birthday gift have separate ledger sources and reversal histories.
ALTER TABLE reward_entitlements DROP CONSTRAINT reward_entitlements_check1,
  ADD CONSTRAINT reward_entitlement_kind CHECK (
    (order_id IS NOT NULL AND entitlement=order_id::text)
    OR (order_id IS NULL AND (entitlement IN ('VISITS_12','VISITS_24')
        OR (entitlement ~ '^BIRTHDAY:[0-9]{4}$' AND amount=25)))
  );
