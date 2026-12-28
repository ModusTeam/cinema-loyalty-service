-- CreateTable
CREATE TABLE "point_debts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "origin_ref" VARCHAR(128) NOT NULL,
    "amount" INTEGER NOT NULL,
    "settled" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "point_debts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "point_debt_settlements" (
    "debt_id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "amount" INTEGER NOT NULL,

    CONSTRAINT "point_debt_settlements_pkey" PRIMARY KEY ("debt_id","transaction_id")
);

-- CreateIndex
CREATE INDEX "point_debts_user_id_created_at_id_idx" ON "point_debts"("user_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "point_debts_user_id_origin_ref_key" ON "point_debts"("user_id", "origin_ref");

-- AddForeignKey
ALTER TABLE "point_debt_settlements" ADD CONSTRAINT "point_debt_settlements_debt_id_fkey" FOREIGN KEY ("debt_id") REFERENCES "point_debts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "point_debt_settlements" ADD CONSTRAINT "point_debt_settlements_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "points_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE point_debts ADD CONSTRAINT valid_debt CHECK (amount > 0 AND settled BETWEEN 0 AND amount);
ALTER TABLE point_debt_settlements ADD CONSTRAINT positive_settlement CHECK (amount > 0);
CREATE TRIGGER point_debt_settlements_immutable BEFORE UPDATE OR DELETE ON point_debt_settlements FOR EACH ROW EXECUTE FUNCTION point_allocation_immutable();
