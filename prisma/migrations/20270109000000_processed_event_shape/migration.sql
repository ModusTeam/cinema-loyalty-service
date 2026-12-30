-- The existing operation IN (...) checks evaluate to UNKNOWN on a null operation.
ALTER TABLE processed_events ADD CONSTRAINT processed_events_operation_present
  CHECK (operation IS NOT NULL OR
    (user_id IS NULL AND order_id IS NULL AND amount IS NULL AND balance_after IS NULL))
  NOT VALID;
ALTER TABLE processed_events VALIDATE CONSTRAINT processed_events_operation_present;
