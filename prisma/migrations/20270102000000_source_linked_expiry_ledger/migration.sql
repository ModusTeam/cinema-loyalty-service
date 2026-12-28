BEGIN;

-- Insert-only origin: updating an old ledger row must not manufacture provenance.
ALTER TABLE points_transactions ADD COLUMN source_expiry_entry_id uuid UNIQUE
  REFERENCES point_expiry_entries(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT points_transactions_expiry_identity CHECK (source_expiry_entry_id IS NULL OR source_expiry_entry_id=id);

-- Empty, optional bindings; do not infer ledger history for standalone expiry.
CREATE TABLE point_expiry_applications (
  application_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  user_id uuid NOT NULL, operation_id uuid NOT NULL,
  balance_before integer NOT NULL CHECK (balance_before >= 0),
  balance_after integer NOT NULL CHECK (balance_after >= 0 AND balance_after <= balance_before),
  PRIMARY KEY (user_id, operation_id),
  FOREIGN KEY (user_id, operation_id) REFERENCES point_expiry_operations(user_id, operation_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX point_expiry_applications_user_id_application_sequence_idx ON point_expiry_applications(user_id, application_sequence);
CREATE TABLE point_expiry_entry_applications (
  entry_id uuid PRIMARY KEY REFERENCES point_expiry_entries(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  user_id uuid NOT NULL, operation_id uuid NOT NULL,
  profile_debit integer NOT NULL CHECK (profile_debit >= 0),
  balance_after integer NOT NULL CHECK (balance_after >= 0),
  CONSTRAINT point_expiry_entry_applications_ledger_fkey FOREIGN KEY (entry_id) REFERENCES points_transactions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (user_id, operation_id) REFERENCES point_expiry_applications(user_id, operation_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX point_expiry_entry_applications_user_id_operation_id_idx ON point_expiry_entry_applications(user_id, operation_id);
-- The ledger is inserted before its binding, but a marked origin may never
-- commit without that application. Legacy NULL origins remain independent.
ALTER TABLE points_transactions ADD CONSTRAINT points_transactions_expiry_origin_application_fkey
  FOREIGN KEY (source_expiry_entry_id) REFERENCES point_expiry_entry_applications(entry_id)
  ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION point_expiry_application_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE operation_transaction text; actual_balance integer; prior_sequence bigint;
BEGIN
  IF NEW.application_sequence IS DISTINCT FROM currval(pg_get_serial_sequence('point_expiry_applications','application_sequence')) THEN
    RAISE EXCEPTION 'Expiry application sequence must be generated';
  END IF;
  SELECT balance INTO actual_balance FROM loyalty_profiles WHERE user_id=NEW.user_id FOR UPDATE;
  IF NEW.balance_before IS DISTINCT FROM actual_balance THEN
    RAISE EXCEPTION 'Expiry application balance before mismatch';
  END IF;
  SELECT application_sequence INTO prior_sequence FROM point_expiry_applications
    WHERE user_id=NEW.user_id ORDER BY application_sequence DESC LIMIT 1;
  IF prior_sequence IS NOT NULL AND NEW.application_sequence<=prior_sequence THEN
    RAISE EXCEPTION 'Expiry application sequence must increase';
  END IF;
  SELECT xmin::text INTO operation_transaction FROM point_expiry_operations WHERE user_id=NEW.user_id AND operation_id=NEW.operation_id;
  -- The retirement and its financial application must originate in this transaction.
  -- This is not a historical binding/backfill API, even for a saved zero decision.
  IF operation_transaction IS DISTINCT FROM (txid_current() % 4294967296)::text THEN
    RAISE EXCEPTION 'Expiry application requires a new retirement in the same transaction';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER point_expiry_applications_insert BEFORE INSERT ON point_expiry_applications FOR EACH ROW EXECUTE FUNCTION point_expiry_application_guard();
CREATE TRIGGER point_expiry_applications_immutable BEFORE UPDATE OR DELETE ON point_expiry_applications FOR EACH ROW EXECUTE FUNCTION point_allocation_immutable();

CREATE FUNCTION point_expiry_entry_application_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entry point_expiry_entries%ROWTYPE; ledger points_transactions%ROWTYPE;
  uncredited numeric; watermark bigint;
BEGIN
  SELECT * INTO entry FROM point_expiry_entries WHERE id=NEW.entry_id FOR SHARE;
  SELECT * INTO ledger FROM points_transactions WHERE id=NEW.entry_id FOR SHARE;
  IF entry.id IS NULL OR ledger.id IS NULL OR entry.user_id IS DISTINCT FROM NEW.user_id
    OR entry.operation_id IS DISTINCT FROM NEW.operation_id OR ledger.user_id IS DISTINCT FROM NEW.user_id
    OR ledger.type IS DISTINCT FROM 'EXPIRE' OR ledger.points::bigint IS DISTINCT FROM -entry.amount::bigint
    OR ledger.balance_after IS DISTINCT FROM NEW.balance_after OR ledger.order_id IS NOT NULL
    OR ledger.source_expiry_entry_id IS DISTINCT FROM NEW.entry_id
    OR NEW.profile_debit > entry.amount OR (entry.bucket='ORIGINAL' AND NEW.profile_debit<>entry.amount) THEN
    RAISE EXCEPTION 'Expiry ledger binding mismatch';
  END IF;
  IF entry.bucket='EXTENDED' THEN
    SELECT extended_restored INTO watermark FROM point_sources WHERE user_id=entry.user_id AND source_id=entry.source_id;
    SELECT coalesce((SELECT sum(f.amount::numeric) FROM point_restoration_splits f JOIN point_restorations h USING(user_id,restoration_id)
      WHERE f.user_id=entry.user_id AND f.source_id=entry.source_id AND h.refund_ledger_id IS NOT NULL AND h.restored_at>=f.expires_at),0)
      -coalesce((SELECT sum(e.amount::numeric-a.profile_debit::numeric) FROM point_expiry_entries e JOIN point_expiry_entry_applications a ON a.entry_id=e.id
        WHERE e.user_id=entry.user_id AND e.source_id=entry.source_id AND e.bucket='EXTENDED'),0) INTO uncredited;
    IF watermark IS DISTINCT FROM entry.credit_watermark OR uncredited<0 OR uncredited>entry.amount
      OR NEW.profile_debit::numeric IS DISTINCT FROM entry.amount::numeric-uncredited THEN
      RAISE EXCEPTION 'Expiry ledger binding mismatch';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER point_expiry_entry_applications_insert BEFORE INSERT ON point_expiry_entry_applications FOR EACH ROW EXECUTE FUNCTION point_expiry_entry_application_guard();
CREATE TRIGGER point_expiry_entry_applications_immutable BEFORE UPDATE OR DELETE ON point_expiry_entry_applications FOR EACH ROW EXECUTE FUNCTION point_allocation_immutable();

CREATE FUNCTION point_expiry_application_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header point_expiry_applications%ROWTYPE;
BEGIN
  SELECT * INTO header FROM point_expiry_applications WHERE user_id=NEW.user_id AND operation_id=NEW.operation_id;
  IF header.operation_id IS NULL THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM point_expiry_entries e LEFT JOIN point_expiry_entry_applications a ON a.entry_id=e.id
      WHERE e.user_id=NEW.user_id AND e.operation_id=NEW.operation_id AND a.entry_id IS NULL)
    OR header.balance_before::bigint-header.balance_after::bigint IS DISTINCT FROM
      (SELECT coalesce(sum(profile_debit::bigint),0) FROM point_expiry_entry_applications WHERE user_id=NEW.user_id AND operation_id=NEW.operation_id)
    OR EXISTS (SELECT 1 FROM (
      SELECT a.balance_after, header.balance_before::bigint-sum(a.profile_debit::bigint) OVER (ORDER BY e.bucket ROWS UNBOUNDED PRECEDING) AS expected
      FROM point_expiry_entry_applications a JOIN point_expiry_entries e ON e.id=a.entry_id
      WHERE a.user_id=NEW.user_id AND a.operation_id=NEW.operation_id
    ) balances WHERE balance_after::bigint<>expected) THEN
    RAISE EXCEPTION 'Expiry financial application incomplete';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER point_expiry_applications_complete AFTER INSERT ON point_expiry_applications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION point_expiry_application_complete();
CREATE CONSTRAINT TRIGGER point_expiry_entry_applications_complete AFTER INSERT ON point_expiry_entry_applications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION point_expiry_application_complete();

CREATE FUNCTION point_expiry_projection_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last_sequence bigint; projected numeric; invalid boolean; actual integer;
BEGIN
  -- All deferred events observe the same final state. Aggregate source history
  -- once per profile, not once for every entry in a 500-source page.
  SELECT application_sequence INTO last_sequence FROM point_expiry_applications
    WHERE user_id=NEW.user_id
    ORDER BY application_sequence DESC LIMIT 1;
  IF NEW.application_sequence<>last_sequence THEN RETURN NULL; END IF;
  WITH late AS (
    SELECT f.source_id,sum(f.amount::numeric) AS amount FROM point_restoration_splits f JOIN point_restorations h USING(user_id,restoration_id)
    WHERE f.user_id=NEW.user_id AND h.refund_ledger_id IS NOT NULL AND h.restored_at>=f.expires_at GROUP BY f.source_id
  ), retired AS (
    SELECT e.source_id,sum(e.amount::numeric-a.profile_debit::numeric) AS amount
    FROM point_expiry_entries e JOIN point_expiry_entry_applications a ON a.entry_id=e.id
    WHERE e.user_id=NEW.user_id AND e.bucket='EXTENDED' GROUP BY e.source_id
  ), state AS (
    SELECT s.remaining,s.extended_remaining,coalesce(l.amount,0)-coalesce(r.amount,0) AS uncredited
    FROM point_sources s LEFT JOIN late l USING(source_id) LEFT JOIN retired r USING(source_id) WHERE s.user_id=NEW.user_id
  ) SELECT coalesce(sum(remaining::numeric-uncredited),0),coalesce(bool_or(uncredited<0 OR uncredited>extended_remaining),false)
    INTO projected,invalid FROM state;
  SELECT balance INTO actual FROM loyalty_profiles WHERE user_id=NEW.user_id;
  IF invalid OR actual::numeric IS DISTINCT FROM projected THEN RAISE EXCEPTION 'Expiry projection end state mismatch'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER point_expiry_projection_complete AFTER INSERT ON point_expiry_applications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION point_expiry_projection_complete();

CREATE FUNCTION point_expiry_linked_ledger_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.source_expiry_entry_id IS DISTINCT FROM OLD.source_expiry_entry_id THEN
    RAISE EXCEPTION 'Expiry ledger origin is insert-only';
  END IF;
  IF EXISTS (SELECT 1 FROM point_expiry_entry_applications WHERE entry_id=OLD.id)
    AND (TG_OP='DELETE' OR to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'Linked expiry ledger facts are immutable';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER point_expiry_linked_ledger_guard BEFORE UPDATE OR DELETE ON points_transactions FOR EACH ROW EXECUTE FUNCTION point_expiry_linked_ledger_guard();
COMMIT;
