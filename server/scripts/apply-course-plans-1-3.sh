#!/usr/bin/env bash
# Fourth Class course, Plans 1-3 (migrations 042 + 043, api + ai-service + webhook-listener deploy).
# For Russ to run:
#   bash /home/debian/fsa-agent/server/scripts/apply-course-plans-1-3.sh
# Run from the main checkout AFTER feat/fourth-class-course is merged to master there AND
# fsa-webhook-listener's feat/course-final-rewrite is merged to its master.
# What it does: refuses to start unless the rewrite Stripe price id is set and the listener
# has the rewrite branch; takes a daily backup; applies 042 (course_* tables, 24 units
# seeded) and 043 (final exam: forms metadata, invigilators, sittings, rewrites), both
# additive and idempotent; rebuilds the test DB; builds and restarts the api, ai-service and
# webhook-listener; checks the course routes reject anonymous callers. Nothing is visible to
# students until an instructor enrols them.
set -euo pipefail
cd /home/debian/fsa-agent
grep -q '^STRIPE_PRICE_COURSE_FINAL_REWRITE_ID=.' /home/debian/fsa-agent/.env || {
  echo "STOP: STRIPE_PRICE_COURSE_FINAL_REWRITE_ID is not set in /home/debian/fsa-agent/.env."
  echo "Create the rewrite product and price in Stripe and add its price id there first."; exit 1; }
# The listener image is built from its working tree, so check that tree is master and has the branch.
L=/home/debian/fsa-webhook-listener
[ "$(git -C "$L" branch --show-current)" = master ] && git -C "$L" diff --quiet HEAD -- src/handlers/stripe.js \
  && git -C "$L" show master:src/handlers/stripe.js | grep -q "course_final_rewrite" || {
  echo "STOP: fsa-webhook-listener must be on master, with feat/course-final-rewrite merged and no local edits to stripe.js."
  exit 1; }
sudo /usr/local/bin/fsa-backup.sh daily | tail -1
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q < server/migrations/042_fourth_class_course.sql
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q < server/migrations/043_course_final_exam.sql
echo "course_units per course (expect C4A|12 and C4B|12):"
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT course_code, count(*) FROM course_units GROUP BY 1 ORDER BY 1"
echo "final exam sitting and rewrite tables (expect 2):"
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE 'course_final_%'"
bash server/scripts/rebuild-test-db.sh
(cd client-v2 && npm run build >/dev/null)
GITHUB_TOKEN=$(gh auth token) docker compose build api >/dev/null
docker compose up -d api
docker compose build ai-service >/dev/null
docker compose up -d ai-service
GITHUB_TOKEN=$(gh auth token) docker compose -f /home/debian/fsa-webhook-listener/docker-compose.yml build fsa-webhook-listener >/dev/null
docker compose -f /home/debian/fsa-webhook-listener/docker-compose.yml up -d fsa-webhook-listener
sleep 5
expect() { # method path code
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -X "$1" https://learn.fullsteamahead.ca"$2")
  echo "anonymous $1 $2 -> ${code} (expect $3)"
  [ "$code" = "$3" ] || { echo "UNEXPECTED: $2 answered ${code}"; exit 1; }
}
expect GET /api/course/C4A/progress 401
expect POST /api/course/C4A/attempts 401
expect GET /media/C4A-1-1/slide-000.mp3 401
expect GET /api/course/C4A/final 401
expect GET /api/course/admin/forms 401
expect GET /api/invigilate/0000 404
echo "Done."
