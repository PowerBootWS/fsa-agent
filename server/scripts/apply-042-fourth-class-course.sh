#!/usr/bin/env bash
# Fourth Class course, Plan 1 (migration 042 + fsa-agent api deploy). For Russ to run:
#   bash /home/debian/fsa-agent/server/scripts/apply-042-fourth-class-course.sh
# Run from the main checkout AFTER feat/fourth-class-course is merged to master there.
# What it does: takes a daily backup; applies migration 042 (new course_* tables only,
# additive, idempotent; seeds 24 course_units rows); rebuilds the test DB; builds and
# restarts the api; checks the new route rejects anonymous callers.
# Nothing student-visible: no UI, no enrollments are created.
set -euo pipefail
cd /home/debian/fsa-agent
sudo /usr/local/bin/fsa-backup.sh daily | tail -1
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q < server/migrations/042_fourth_class_course.sql
echo "course_units per course (expect C4A|12 and C4B|12):"
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT course_code, count(*) FROM course_units GROUP BY 1 ORDER BY 1"
bash server/scripts/rebuild-test-db.sh
(cd client-v2 && npm run build >/dev/null)
GITHUB_TOKEN=$(gh auth token) docker compose build api >/dev/null
docker compose up -d api
sleep 5
code=$(curl -s -o /dev/null -w '%{http_code}' https://learn.fullsteamahead.ca/api/course/C4A/progress)
echo "anonymous GET /api/course/C4A/progress -> ${code} (expect 401)"
[ "$code" = 401 ] || { echo "UNEXPECTED: route did not reject an anonymous caller"; exit 1; }
echo "Done."
