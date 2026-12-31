-- AlterTable
ALTER TABLE "purchase_composition_facts" ADD COLUMN     "paid_amount" DECIMAL(18,2),
ADD COLUMN     "snapshot_id" UUID;

-- CreateTable
CREATE TABLE "reward_snapshots" (
    "snapshot_id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "cash_minor" BIGINT NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "points_used" INTEGER NOT NULL,
    "event_type" VARCHAR(16) NOT NULL,
    "gold" BOOLEAN NOT NULL,
    "policy_version" VARCHAR(64) NOT NULL,
    "tier" "Tier" NOT NULL,
    "rate_bps" INTEGER NOT NULL,
    "promo_bps" INTEGER NOT NULL,
    "birthday_eligible" BOOLEAN NOT NULL,
    "birthday_day" VARCHAR(10),
    "birthday_extra" INTEGER NOT NULL,
    "customer_revision" INTEGER NOT NULL,
    "reward" INTEGER NOT NULL,
    "fixed_at" TIMESTAMPTZ(3) NOT NULL,
    "start_deadline" TIMESTAMPTZ(3) NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "released_at" TIMESTAMPTZ(3),

    CONSTRAINT "reward_snapshots_pkey" PRIMARY KEY ("snapshot_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reward_snapshots_attempt_id_key" ON "reward_snapshots"("attempt_id");

-- CreateIndex
CREATE INDEX "reward_snapshots_user_id_birthday_day_idx" ON "reward_snapshots"("user_id", "birthday_day");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_composition_facts_snapshot_id_key" ON "purchase_composition_facts"("snapshot_id");
CREATE UNIQUE INDEX reward_snapshot_active_order ON reward_snapshots(order_id) WHERE released_at IS NULL;
ALTER TABLE reward_snapshots ADD CONSTRAINT reward_window CHECK (
  start_deadline = fixed_at + interval '15 minutes'
  AND (started_at IS NULL OR (started_at >= fixed_at AND started_at < start_deadline))
  AND birthday_extra BETWEEN 0 AND 100 AND reward BETWEEN 0 AND 200 AND cash_minor >= 0
);
