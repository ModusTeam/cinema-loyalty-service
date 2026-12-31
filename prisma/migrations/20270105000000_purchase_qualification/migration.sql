-- Always derive the anniversary from registration (Feb 29 returns in leap years).
CREATE FUNCTION qualification_year(registered timestamptz, instant timestamptz)
RETURNS integer LANGUAGE sql STABLE STRICT AS $$
 WITH dates AS (SELECT (registered AT TIME ZONE 'Europe/Kyiv')::date AS origin,
   (instant AT TIME ZONE 'Europe/Kyiv')::date AS day),
 years AS (SELECT *, extract(year FROM day)::int AS y FROM dates)
 SELECT y - (day < origin + make_interval(years => y - extract(year FROM origin)::int))::int
 FROM years WHERE instant >= registered
$$;

CREATE INDEX purchases_session_users ON purchase_composition_facts(session_id,user_id) WHERE snapshot_id IS NOT NULL;
CREATE TABLE reward_entitlements (
 user_id uuid NOT NULL REFERENCES loyalty_profiles(user_id),
 entitlement text NOT NULL,
 order_id uuid UNIQUE REFERENCES purchase_composition_facts(order_id),
 source_id uuid UNIQUE REFERENCES points_transactions(id),
 amount integer NOT NULL CHECK (amount BETWEEN 0 AND 200),
 revoked_at timestamptz,
 PRIMARY KEY(user_id,entitlement),
 CHECK ((amount=0)=(source_id IS NULL)),
 CHECK ((order_id IS NOT NULL AND entitlement=order_id::text)
   OR (order_id IS NULL AND entitlement IN ('VISITS_12','VISITS_24')))
);

CREATE VIEW qualifying_purchases AS
 SELECT p.user_id,p.order_id,p.session_id,p.paid_amount,p.vip_ticket_count,p.ticket_count,
   qualification_year(c.registered_at_utc,s.completed_at_utc::timestamptz) AS period,
   r.reward
 FROM purchase_composition_facts p
 JOIN customer_facts_projections c ON c.user_id=p.user_id
 JOIN session_completion_facts s ON s.session_id=p.session_id AND s.revision=1
 JOIN reward_snapshots r ON r.snapshot_id=p.snapshot_id AND r.user_id=p.user_id
   AND r.order_id=p.order_id AND r.session_id=p.session_id
 WHERE r.started_at IS NOT NULL AND r.released_at IS NULL AND p.paid_amount*100=r.cash_minor
   AND c.applied_revision>=r.customer_revision AND c.registered_at_utc<=s.completed_at_utc::timestamptz
   AND NOT EXISTS (SELECT FROM refund_confirmed_facts f WHERE f.order_id=p.order_id
     AND f.user_id=p.user_id AND f.session_id=p.session_id AND f.purchase_id=p.event_id
     AND f.paid_amount=p.paid_amount AND (f.currency IS NULL OR f.currency=r.currency));

-- One visit survives as long as any qualifying order remains on this session.
CREATE VIEW qualifying_visits AS
 SELECT user_id,session_id,period,sum(paid_amount) AS spending,
   bool_or(vip_ticket_count>0) AS vip,count(*) FILTER (WHERE ticket_count>=4)::int AS bulk,
   sum(reward) AS points
 FROM qualifying_purchases GROUP BY user_id,session_id,period;

CREATE VIEW qualification_periods AS
 SELECT user_id,period,count(*)::int AS visits,sum(spending) AS spending,
   sum(points)::int AS points,count(*) FILTER (WHERE vip)::int AS vip,sum(bulk)::int AS bulk,
   CASE WHEN count(*)>=24 OR sum(spending)>=7200 THEN 2
        WHEN count(*)>=12 OR sum(spending)>=3600 THEN 1 ELSE 0 END AS earned
 FROM qualifying_visits GROUP BY user_id,period;
