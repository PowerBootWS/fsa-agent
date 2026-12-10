#!/usr/bin/env bash
# Fourth Class course, phase 4: instructor preview + syllabus unit titles (migration 044).
# For Russ to run:
#   bash /home/debian/fsa-agent/server/scripts/apply-course-instructor-preview.sh
# Run from the main checkout AFTER feat/course-instructor-preview is merged to master there.
# What it does: takes a daily backup; applies 044 (renames the 24 course units to the
# SOPEEC syllabus titles, idempotent); rebuilds the test DB; builds the client and the api
# and restarts the api; checks the course routes still reject anonymous callers.
# Effect: anyone on ADMIN_EMAILS can open any C4A/C4B lesson for review without an
# enrollment. Students see no change except unit and chapter titles in the course lobby.
set -euo pipefail
cd /home/debian/fsa-agent
[ "$(git branch --show-current)" = master ] && git diff --quiet HEAD -- server client-v2/src || {
  echo "STOP: /home/debian/fsa-agent must be on master with no local edits under server/ or client-v2/src."; exit 1; }
git merge-base --is-ancestor feat/course-instructor-preview master || {
  echo "STOP: feat/course-instructor-preview is not merged into master yet."; exit 1; }
sudo /usr/local/bin/fsa-backup.sh daily | tail -1
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q < server/migrations/044_course_unit_titles.sql
echo "unit 1 titles (expect C4A|Elementary Mechanics and Dynamics, C4B|Lubrication):"
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT course_code, title FROM course_units WHERE unit_num = 1 ORDER BY 1"
bash server/scripts/rebuild-test-db.sh
(cd client-v2 && npm run build >/dev/null)
GITHUB_TOKEN=$(gh auth token) docker compose build api >/dev/null
docker compose up -d api
sleep 5
expect() { # method path code
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -X "$1" https://learn.fullsteamahead.ca"$2")
  echo "anonymous $1 $2 -> ${code} (expect $3)"
  [ "$code" = "$3" ] || { echo "UNEXPECTED: $2 answered ${code}"; exit 1; }
}
expect GET /api/course/C4A/progress 401
expect GET /media/C4A-1-1/slide-000.mp3 401
expect GET /api/v2/course/C4A/outline 401
echo "Done."
