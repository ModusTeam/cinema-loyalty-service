CREATE TABLE reward_reversals (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL,
 entitlement text NOT NULL,
 debit_id uuid UNIQUE REFERENCES points_transactions(id),
 debt_id uuid UNIQUE REFERENCES point_debts(id),
 revoked_at timestamptz NOT NULL,
 restored_at timestamptz,
 debt_cancelled integer NOT NULL DEFAULT 0 CHECK(debt_cancelled>=0),
 FOREIGN KEY (user_id,entitlement) REFERENCES reward_entitlements(user_id,entitlement)
);
CREATE UNIQUE INDEX one_active_reward_reversal ON reward_reversals(user_id,entitlement) WHERE restored_at IS NULL;
