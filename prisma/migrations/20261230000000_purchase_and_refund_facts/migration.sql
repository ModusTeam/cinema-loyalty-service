-- CreateTable
CREATE TABLE "purchase_composition_facts" (
    "event_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID,
    "schema_version" INTEGER NOT NULL,
    "ticket_count" INTEGER NOT NULL,
    "vip_ticket_count" INTEGER NOT NULL,
    "purchased_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_composition_facts_pkey" PRIMARY KEY ("event_id"),
    CONSTRAINT "purchase_composition_facts_counts_check" CHECK ("ticket_count" > 0 AND "vip_ticket_count" >= 0 AND "vip_ticket_count" <= "ticket_count")
);

-- CreateTable
CREATE TABLE "refund_confirmed_facts" (
    "event_id" UUID NOT NULL,
    "refund_operation_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "purchase_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "schema_version" INTEGER NOT NULL,
    "paid_amount" DECIMAL(18,2) NOT NULL,
    "currency" VARCHAR(3),
    "confirmed_at_utc" TIMESTAMPTZ(3) NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "purchase_known" BOOLEAN NOT NULL DEFAULT false,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refund_confirmed_facts_pkey" PRIMARY KEY ("event_id"),
    CONSTRAINT "refund_confirmed_facts_money_check" CHECK (
        "paid_amount" >= 0
        AND (("paid_amount" = 0 AND "currency" IS NULL) OR ("paid_amount" > 0 AND "currency" IS NOT NULL))
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_composition_facts_order_id_key" ON "purchase_composition_facts"("order_id");

-- CreateIndex
CREATE INDEX "purchase_composition_facts_user_id_session_id_idx" ON "purchase_composition_facts"("user_id", "session_id");

-- CreateIndex
CREATE UNIQUE INDEX "refund_confirmed_facts_refund_operation_id_key" ON "refund_confirmed_facts"("refund_operation_id");

-- CreateIndex
CREATE INDEX "refund_confirmed_facts_order_id_idx" ON "refund_confirmed_facts"("order_id");

-- CreateIndex
CREATE INDEX "refund_confirmed_facts_user_id_session_id_idx" ON "refund_confirmed_facts"("user_id", "session_id");
