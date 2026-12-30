-- Run with psql from a directory containing the reviewed annual-periods.csv.
-- No balances or ledger entries are modified. Reject incomplete or stale input.
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE annual_periods (
  user_id uuid PRIMARY KEY,
  stats_year integer NOT NULL,
  expected_points integer NOT NULL,
  expected_visits integer NOT NULL
) ON COMMIT DROP;
\copy annual_periods FROM 'annual-periods.csv' WITH (FORMAT csv, HEADER true)
LOCK TABLE loyalty_profiles IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM annual_periods a LEFT JOIN loyalty_profiles p USING (user_id)
    WHERE p.user_id IS NULL OR p.stats_year IS NOT NULL
      OR p.year_points IS DISTINCT FROM a.expected_points
      OR p.year_visits IS DISTINCT FROM a.expected_visits
      OR a.stats_year < EXTRACT(YEAR FROM p.created_at AT TIME ZONE 'UTC')
      OR a.stats_year > EXTRACT(YEAR FROM CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  ) THEN
    RAISE EXCEPTION 'Annual reconciliation contains invalid or stale profile data';
  END IF;
  UPDATE loyalty_profiles p SET stats_year=a.stats_year
  FROM annual_periods a WHERE p.user_id=a.user_id AND p.stats_year IS NULL;
  IF EXISTS (SELECT FROM loyalty_profiles WHERE stats_year IS NULL) THEN
    RAISE EXCEPTION 'Annual reconciliation is incomplete';
  END IF;
END $$;
COMMIT;
