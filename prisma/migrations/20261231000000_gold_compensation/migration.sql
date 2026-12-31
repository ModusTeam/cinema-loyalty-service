-- CreateTable
CREATE TABLE "gold_compensations" (
    "compensation_id" VARCHAR(128) NOT NULL,
    "user_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "admin_id" VARCHAR(128) NOT NULL,
    "points" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "balance_after" INTEGER NOT NULL,
    "tier" "Tier" NOT NULL,
    "points_transaction_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gold_compensations_pkey" PRIMARY KEY ("compensation_id"),
    CONSTRAINT "gold_compensations_points_positive_check" CHECK ("points" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "gold_compensations_order_id_key" ON "gold_compensations"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "gold_compensations_points_transaction_id_key" ON "gold_compensations"("points_transaction_id");

-- CreateIndex
CREATE INDEX "gold_compensations_user_id_idx" ON "gold_compensations"("user_id");
