ALTER TABLE "loyalty_profiles" ADD COLUMN "stats_year" INTEGER;

-- Only assign a period when no earlier contributions can be present.
-- Mixed historical counters remain NULL until reconciled before activation.
UPDATE "loyalty_profiles"
SET "stats_year" = EXTRACT(YEAR FROM CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::integer
WHERE ("year_points" = 0 AND "year_visits" = 0)
   OR "created_at" >= date_trunc('year', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

ALTER TABLE "loyalty_profiles" ALTER COLUMN "stats_year"
  SET DEFAULT EXTRACT(YEAR FROM CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::integer;
