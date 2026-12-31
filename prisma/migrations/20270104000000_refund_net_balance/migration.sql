ALTER TABLE processed_events ADD COLUMN refund_net_balance integer,
  ADD CONSTRAINT refund_net_balance_valid CHECK (
    refund_net_balance IS NULL OR
    (operation IS NOT DISTINCT FROM 'REFUND' AND balance_after IS NOT NULL
      AND refund_net_balance BETWEEN 0 AND balance_after)
  );

CREATE FUNCTION protect_refund_net_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Refund result is immutable';
END;
$$;

CREATE TRIGGER refund_net_balance_immutable BEFORE UPDATE ON processed_events
  FOR EACH ROW WHEN (OLD.refund_net_balance IS DISTINCT FROM NEW.refund_net_balance)
  EXECUTE FUNCTION protect_refund_net_balance();
