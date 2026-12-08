-- Fourth Class course, Plan 3: final exam (invigilators, sittings, paid rewrites)
-- and the form lifecycle. Additive and idempotent.
-- Plan: docs/superpowers/plans/2026-12-08-fourth-class-course-plan3-final-exam.md

ALTER TABLE course_forms
  ADD COLUMN IF NOT EXISTS time_limit_minutes int NOT NULL DEFAULT 180 CHECK (time_limit_minutes BETWEEN 10 AND 600),
  ADD COLUMN IF NOT EXISTS change_note   text,
  ADD COLUMN IF NOT EXISTS created_by    text,
  ADD COLUMN IF NOT EXISTS retired_at    timestamptz,
  ADD COLUMN IF NOT EXISTS retired_by    text,
  ADD COLUMN IF NOT EXISTS retire_reason text;

-- Invigilators are nominated by the student and approved by the instructor (manual App. C).
CREATE TABLE IF NOT EXISTS course_invigilators (
  id            serial PRIMARY KEY,
  enrollment_id int  NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE,
  name          text NOT NULL,
  organization  text NOT NULL,
  email         text NOT NULL,
  phone         text,
  address       text,
  status        text NOT NULL DEFAULT 'nominated' CHECK (status IN ('nominated','approved','rejected')),
  decided_by    text,
  decided_at    timestamptz,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_course_invigilators_enrollment ON course_invigilators (enrollment_id);

-- One booked sitting of the final. The release code and attestation token are
-- stored only as hashes; the code goes to the invigilator by email.
CREATE TABLE IF NOT EXISTS course_final_sittings (
  id                serial PRIMARY KEY,
  enrollment_id     int  NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE,
  invigilator_id    int  NOT NULL REFERENCES course_invigilators(id) ON DELETE CASCADE,
  sitting_date      date NOT NULL,
  status            text NOT NULL DEFAULT 'booked'
                    CHECK (status IN ('booked','in_progress','submitted','locked','accepted','flagged','voided','cancelled')),
  code_hash         text NOT NULL,
  code_failures     int  NOT NULL DEFAULT 0,
  attempt_id        int  REFERENCES course_attempts(id) ON DELETE SET NULL,
  attest_token_hash text NOT NULL,
  attested_at       timestamptz,
  attestation       jsonb,
  decided_by        text,
  decided_at        timestamptz,
  decision_note     text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_final_sitting_live
  ON course_final_sittings (enrollment_id) WHERE status IN ('booked','in_progress','submitted','locked');
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_final_sitting_token ON course_final_sittings (attest_token_hash);

-- Each row is one extra final attempt: paid through Stripe or granted by the instructor.
CREATE TABLE IF NOT EXISTS course_final_rewrites (
  id                serial PRIMARY KEY,
  enrollment_id     int  NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE,
  source            text NOT NULL CHECK (source IN ('stripe','instructor')),
  stripe_session_id text UNIQUE,
  granted_by        text,
  reason            text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'stripe') = (stripe_session_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_course_final_rewrites_enrollment ON course_final_rewrites (enrollment_id);
