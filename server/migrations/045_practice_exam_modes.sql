-- 045: practice exam modes (2026-12-20). Guided (the leveled exam, now capped at
-- Exam-Level), Exam-Level (every question level 3) and Challenge (every question Max,
-- outside the progression). Replay-safe.
ALTER TABLE leveled_exam_sittings ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'guided';
ALTER TABLE leveled_exam_sittings DROP CONSTRAINT IF EXISTS leveled_exam_sittings_mode_check;
ALTER TABLE leveled_exam_sittings ADD CONSTRAINT leveled_exam_sittings_mode_check
  CHECK (mode IN ('guided', 'exam', 'challenge'));

-- Challenge sittings can be 25 questions.
ALTER TABLE leveled_exam_sittings DROP CONSTRAINT IF EXISTS leveled_exam_sittings_length_check;
ALTER TABLE leveled_exam_sittings ADD CONSTRAINT leveled_exam_sittings_length_check
  CHECK (length IN (25, 50, 100));

-- The attempt row carries the mode so history can label it and stats can leave
-- Challenge out. NULL = an ordinary (guided or adaptive) exam, or not an exam.
ALTER TABLE assessment_attempts ADD COLUMN IF NOT EXISTS exam_mode text;
ALTER TABLE assessment_attempts DROP CONSTRAINT IF EXISTS assessment_attempts_exam_mode_check;
ALTER TABLE assessment_attempts ADD CONSTRAINT assessment_attempts_exam_mode_check
  CHECK (exam_mode IS NULL OR exam_mode IN ('guided', 'exam', 'challenge'));

-- Guided now tops out at Exam-Level: existing Max topic levels come down to 3.
UPDATE student_topic_levels SET level = 3, updated_at = now() WHERE level = 4;
