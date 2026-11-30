#!/usr/bin/env bash
# Free month policy (migration 041 + fsa-agent api/client deploy). For Russ to run:
#   bash /home/debian/fsa-agent/server/scripts/apply-041-free-month.sh
# Run from the main checkout AFTER feat/free-month is merged to master there.
# What it does: refuses to start unless FREE_MONTH_CLAIM_TOKEN and
# FREE_MONTH_POLICY_EFFECTIVE are in fsa-agent/.env; takes a daily backup; applies
# migration 041 (free_month_grants, 3 legacy rows); builds client + api; rebuilds the
# test DB; checks the new endpoints reject anonymous callers.
# Must run BEFORE the fsa-nurture deploy (its sweep reads free_month_grants).
set -euo pipefail
cd /home/debian/fsa-agent
missing=0
for v in FREE_MONTH_CLAIM_TOKEN FREE_MONTH_POLICY_EFFECTIVE; do
  if ! grep -q "^${v}=." .env; then echo "MISSING in fsa-agent/.env: ${v}"; missing=1; fi
done
[ "$missing" = 0 ] || exit 1
# A malformed date silently turns grace off (isGrace treats it as unset): refuse it before the backup.
effective=$(grep -m1 '^FREE_MONTH_POLICY_EFFECTIVE=' .env | cut -d= -f2- | tr -d '"'"'"'\r')
if ! [[ "$effective" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "FREE_MONTH_POLICY_EFFECTIVE must be YYYY-MM-DD, got: '${effective}'"; exit 1
fi
sudo /usr/local/bin/fsa-backup.sh daily | tail -1
docker exec -i fsa-postgres psql -U postgres -d fsa_agent -v ON_ERROR_STOP=1 -q < server/migrations/041_free_month_grants.sql
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT 'free_month_grants rows / legacy: ' || count(*) || ' / ' || count(*) FILTER (WHERE legacy) FROM free_month_grants"
echo "(legacy should be 3 on first run)"
(cd client-v2 && npm run build >/dev/null)
GITHUB_TOKEN=$(gh auth token) docker compose build api >/dev/null
docker compose up -d api
bash server/scripts/rebuild-test-db.sh
sleep 5
curl -s -o /dev/null -w "free-month anonymous: %{http_code} (expect 401)\n" https://learn.fullsteamahead.ca/api/platform/free-month
curl -s -o /dev/null -w "internal/claim no token: %{http_code} (expect 401)\n" -X POST https://learn.fullsteamahead.ca/api/platform/free-month/internal/claim
echo DONE
