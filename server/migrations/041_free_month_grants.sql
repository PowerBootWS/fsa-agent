-- 041: free-month policy grants (one per student, ever) + legacy backfill.
-- Idempotent.
CREATE TABLE IF NOT EXISTS free_month_grants (
  id                      serial PRIMARY KEY,
  user_id                 integer NOT NULL UNIQUE REFERENCES platform_users(id) ON DELETE CASCADE,
  class_code              text NOT NULL CHECK (class_code IN ('second','third')),
  paper                   text NOT NULL,
  status                  text NOT NULL CHECK (status IN
    ('under_review','banked','activation_requested','active','used','declined','expired','forfeited')),
  grace                   boolean NOT NULL DEFAULT false,
  legacy                  boolean NOT NULL DEFAULT false,
  claim_received_at       timestamptz NOT NULL DEFAULT now(),
  exam_written_on         date,
  evidence_ref            text,
  scorecard               jsonb NOT NULL DEFAULT '{}',
  decision                text CHECK (decision IN ('approve','approve_now','decline')),
  decision_reason         text,
  override                boolean NOT NULL DEFAULT false,
  decided_at              timestamptz,
  approved_at             timestamptz,
  expires_at              timestamptz,
  activation_requested_at timestamptz,
  exam_date               date,
  applied_at              timestamptz,
  stripe_method           text CHECK (stripe_method IN ('renewal_coupon','extend_cancel_at','comp_subscription')),
  stripe_refs             jsonb NOT NULL DEFAULT '{}',
  period_start            timestamptz,
  period_end              timestamptz,
  reminders               jsonb NOT NULL DEFAULT '{}',
  bot_message_id          bigint,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- Legacy hand-comped students (guarded so schema-only DBs stay valid).
INSERT INTO free_month_grants (user_id, class_code, paper, status, legacy, decision, decision_reason)
SELECT v.id, 'second', v.paper, 'used', true, 'approve', 'comped by hand before the policy'
  FROM (VALUES (316, '2A3'), (285, '2B1'), (318, '2B1')) AS v(id, paper)
 WHERE EXISTS (SELECT 1 FROM platform_users WHERE id = v.id)
ON CONFLICT (user_id) DO NOTHING;
