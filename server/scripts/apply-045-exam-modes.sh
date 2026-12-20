#!/usr/bin/env bash
# One-off (2026-12-20): practice exam modes (Guided / Exam-Level / Challenge).
# Run BEFORE the ai-service + api deploy of branch feat/exam-modes: the new ai-service
# writes assessment_attempts.exam_mode and leveled_exam_sittings.mode. Old code keeps
# working against the new schema (both columns have safe defaults). Replay-safe.
# Production writes: two columns, two constraints, and student_topic_levels 4 -> 3
# (guided now tops out at Exam-Level).
set -euo pipefail
cd /home/debian/fsa-agent

# 1. Backup
sudo /usr/local/bin/fsa-backup.sh daily | tail -1

# 2. Before
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT 'topic levels at Max before: ' || count(*) FROM student_topic_levels WHERE level = 4"

# 3. Migration
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q < server/migrations/045_practice_exam_modes.sql

# 3b. The live "what's new" announcement (until 2026-12-23) still says "reach Max".
#     Same body as server/src/announcements/2026-11-leveled-exams.json.
BODY=$(python3 -c "import json; print(json.load(open('server/src/announcements/2026-11-leveled-exams.json'))['body'])")
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q -v body="$BODY" <<'SQL'
UPDATE announcements SET body = :'body' WHERE slug = '2026-11-leveled-exams';
SQL

# 4. Verify
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT 'new columns: ' || count(*) || '/2' FROM information_schema.columns WHERE (table_name, column_name) IN (('leveled_exam_sittings','mode'), ('assessment_attempts','exam_mode'))"
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT 'topic levels at Max after: ' || count(*) || ' (want 0)' FROM student_topic_levels WHERE level = 4"
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT 'length check: ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'leveled_exam_sittings_length_check'"

docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT 'announcement mentions Max: ' || (body LIKE '%Max%') || ' (want false)' FROM announcements WHERE slug = '2026-11-leveled-exams'"

# 5. Test DB picks up the new schema
bash server/scripts/rebuild-test-db.sh
echo DONE
