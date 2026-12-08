-- 042: ABSA-accepted Fourth Class course (C4A / C4B). Idempotent, additive only.
-- Spec: /home/debian/docs/superpowers/specs/2026-12-07-fourth-class-course-design.md
-- Graded ("secure") items live in course_items, never in questions, so no
-- existing selection path can serve them (guarded by tests/courseIsolation.test.js).

CREATE TABLE IF NOT EXISTS course_units (
  course_code   text NOT NULL CHECK (course_code IN ('C4A','C4B')),
  unit_num      int  NOT NULL CHECK (unit_num BETWEEN 1 AND 12),
  title         text NOT NULL,
  first_chapter int  NOT NULL,
  last_chapter  int  NOT NULL,
  PRIMARY KEY (course_code, unit_num),
  CHECK (first_chapter <= last_chapter)
);

INSERT INTO course_units (course_code, unit_num, title, first_chapter, last_chapter) VALUES
  ('C4A', 1, 'Mechanics', 1, 9),
  ('C4A', 2, 'Elementary Principles', 10, 13),
  ('C4A', 3, 'Codes and Legislation', 14, 16),
  ('C4A', 4, 'Plant Safety', 17, 21),
  ('C4A', 5, 'Environment', 22, 24),
  ('C4A', 6, 'Materials and Welding', 25, 27),
  ('C4A', 7, 'Piping and Valves', 28, 29),
  ('C4A', 8, 'Electrotechnology', 30, 35),
  ('C4A', 9, 'Instrumentation and Controls', 36, 41),
  ('C4A', 10, 'Communication and Drawings', 42, 44),
  ('C4A', 11, 'Boiler Design', 45, 50),
  ('C4A', 12, 'Boiler Systems', 51, 56),
  ('C4B', 1, 'Lubrication', 1, 2),
  ('C4B', 2, 'Pumps and Compressors', 3, 6),
  ('C4B', 3, 'Boiler Safety Devices', 7, 11),
  ('C4B', 4, 'Plant Operation', 12, 17),
  ('C4B', 5, 'Maintenance', 18, 21),
  ('C4B', 6, 'Water Treatment', 22, 26),
  ('C4B', 7, 'Prime Movers and Engines', 27, 31),
  ('C4B', 8, 'Building Systems', 32, 34),
  ('C4B', 9, 'Refrigeration', 35, 41),
  ('C4B', 10, 'HVAC', 42, 47),
  ('C4B', 11, 'Heating and Cooling Systems', 48, 53),
  ('C4B', 12, 'Industrial Plant Types', 54, 55)
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS course_enrollments (
  id                serial PRIMARY KEY,
  user_id           integer NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  course_code       text NOT NULL CHECK (course_code IN ('C4A','C4B')),
  status            text NOT NULL CHECK (status IN ('applied','active','completed','expired','withdrawn')),
  intake_date       date NOT NULL,
  access_expires_at timestamptz NOT NULL,
  id_verified_at    timestamptz,
  completed_at      timestamptz,
  certificate_id    uuid UNIQUE,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_enrollment_live
  ON course_enrollments (user_id, course_code) WHERE status IN ('applied','active');

CREATE TABLE IF NOT EXISTS course_items (
  id             serial PRIMARY KEY,
  course_code    text NOT NULL CHECK (course_code IN ('C4A','C4B')),
  unit_num       int  NOT NULL CHECK (unit_num BETWEEN 1 AND 12),
  chapter_num    int,
  use            text NOT NULL CHECK (use IN ('chapter_quiz','unit_test','final')),
  question_text  text NOT NULL,
  options        jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) >= 2),
  correct_answer int  NOT NULL CHECK (correct_answer >= 0),
  explanation    text,
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  version        int  NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (use <> 'chapter_quiz' OR chapter_num IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_course_items_target ON course_items (course_code, use, unit_num, chapter_num);

CREATE TABLE IF NOT EXISTS course_forms (
  id          serial PRIMARY KEY,
  course_code text NOT NULL CHECK (course_code IN ('C4A','C4B')),
  kind        text NOT NULL CHECK (kind IN ('unit_test','final')),
  unit_num    int,
  form_label  text NOT NULL,
  version     int  NOT NULL DEFAULT 1,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','frozen','retired')),
  blueprint   jsonb NOT NULL DEFAULT '{}',
  frozen_at   timestamptz,
  frozen_by   text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_code, kind, unit_num, form_label, version),
  CHECK ((kind = 'unit_test') = (unit_num IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS course_form_items (
  form_id  int NOT NULL REFERENCES course_forms(id) ON DELETE CASCADE,
  position int NOT NULL,
  item_id  int NOT NULL REFERENCES course_items(id),
  PRIMARY KEY (form_id, position),
  UNIQUE (form_id, item_id)
);

CREATE TABLE IF NOT EXISTS course_attempts (
  id            serial PRIMARY KEY,
  enrollment_id int  NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('chapter_quiz','unit_test','final')),
  chapter_num   int,
  unit_num      int,
  attempt_no    int  NOT NULL CHECK (attempt_no >= 1),
  form_id       int REFERENCES course_forms(id),
  item_ids      int[],
  started_at    timestamptz NOT NULL DEFAULT now(),
  submitted_at  timestamptz,
  score_pct     numeric(5,2) CHECK (score_pct BETWEEN 0 AND 100),
  -- Each kind names exactly its own target, so the gating tally can never miss a row.
  CHECK ((kind = 'chapter_quiz' AND chapter_num IS NOT NULL AND unit_num IS NULL)
      OR (kind = 'unit_test'    AND unit_num IS NOT NULL AND chapter_num IS NULL)
      OR (kind = 'final'        AND chapter_num IS NULL AND unit_num IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_attempt_no
  ON course_attempts (enrollment_id, kind, COALESCE(chapter_num, 0), COALESCE(unit_num, 0), attempt_no);

CREATE TABLE IF NOT EXISTS course_attempt_answers (
  attempt_id int NOT NULL REFERENCES course_attempts(id) ON DELETE CASCADE,
  position   int NOT NULL,
  item_id    int NOT NULL REFERENCES course_items(id),
  chosen     int,
  correct    boolean,
  PRIMARY KEY (attempt_id, position)
);

CREATE TABLE IF NOT EXISTS course_attempt_grants (
  id            serial PRIMARY KEY,
  enrollment_id int  NOT NULL REFERENCES course_enrollments(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('chapter_quiz','unit_test')),
  chapter_num   int,
  unit_num      int,
  extra         int  NOT NULL CHECK (extra BETWEEN 1 AND 3),
  granted_by    text NOT NULL,
  reason        text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'chapter_quiz' AND chapter_num IS NOT NULL AND unit_num IS NULL)
      OR (kind = 'unit_test'    AND unit_num IS NOT NULL AND chapter_num IS NULL))
);
