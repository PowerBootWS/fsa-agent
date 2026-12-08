#!/usr/bin/env bash
# Fourth Class course, Plans 1-2 (migration 042 + api and ai-service deploy). For Russ to run:
#   bash /home/debian/fsa-agent/server/scripts/apply-042-fourth-class-course.sh
# Run from the main checkout AFTER feat/fourth-class-course is merged to master there.
# What it does: takes a daily backup; applies migration 042 (new course_* tables only,
# additive, idempotent; seeds 24 course_units rows); rebuilds the test DB; builds and
# restarts the api and ai-service; checks the course routes and course media reject
# anonymous callers. Plan 2 adds the course lobby/quiz pages and lets enrolled course
# students into lessons and the tutor, but creates no enrollments and no quiz items:
# nobody sees anything new until an instructor enrols them.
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
docker compose build ai-service >/dev/null
docker compose up -d ai-service
sleep 5
check() { # method path
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -X "$1" https://learn.fullsteamahead.ca"$2")
  echo "anonymous $1 $2 -> ${code} (expect 401)"
  [ "$code" = 401 ] || { echo "UNEXPECTED: $2 did not reject an anonymous caller"; exit 1; }
}
check GET /api/course/C4A/progress
check POST /api/course/C4A/attempts
check GET /media/C4A-1-1/slide-000.mp3
echo "Done."
