CREATE TABLE "admin_adjustments" (
    "operation_id" VARCHAR(128) PRIMARY KEY,
    "user_id" UUID NOT NULL,
    "admin_id" TEXT NOT NULL,
    "points" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "balance" INTEGER NOT NULL,
    "tier" "Tier" NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
