# Free month policy: deploy checklist

Nothing below has been run. Follow in order, with Russ's go-ahead. Default branch in all five repos is `master` (origin/HEAD is not set; checked via `git branch --show-current`).

## a. Russ approvals first
- All student copy: policy page, terms paragraph, class-page and compare lines, onboarding line, policy-change notice, banked/on emails, Home card messages, the three reminder emails, card texts.
- Usage bar: **approved 2026-12-02 at 12 active days / 60** (as built). Review again in a few months against the number of requests.
- Effective date: **approved 2027-01-01**. The notice (step h) must go out before then, so steps b to h finish by about Dec 18. Changeover is by exam date (Russ, 2026-12-02): an exam written before 2027-01-01 gets the old terms, whoever wrote it; nobody's sign-up date matters.

## b. Merge and push feat/free-month to master
Repos: fsa-website, fsa-agent, fsa-webhook-listener, fsa-customer-support, fsa-nurture. Verify the branch in each main checkout first (other sessions switch branches), merge, then `git push origin master` and confirm against origin.

## c. Secrets and config
Safe append: skips a var already present, and adds a newline first if the file lacks a trailing one. Review any "already present" line by hand rather than overwriting.
```bash
add_var() {  # add_var FILE NAME VALUE
  if grep -q "^$2=" "$1"; then echo "already present in $1: $2 (check it by hand)"; return; fi
  [ -s "$1" ] && [ -n "$(tail -c1 "$1")" ] && printf '\n' >> "$1"
  printf '%s=%s\n' "$2" "$3" >> "$1"
}
T=$(openssl rand -hex 32)
add_var /home/debian/fsa-agent/.env FREE_MONTH_CLAIM_TOKEN "$T"
add_var /home/debian/fsa-customer-support/.env FREE_MONTH_CLAIM_TOKEN "$T"
add_var /home/debian/fsa-customer-support/.env FREE_MONTH_CLAIM_URL https://learn.fullsteamahead.ca/api/platform/free-month/internal/claim
add_var /home/debian/fsa-agent/.env FREE_MONTH_POLICY_EFFECTIVE 2027-01-01
```
If the token was already present in one file, make both files hold the same value. Verify both files (the apply script only checks fsa-agent/.env):
```bash
for f in /home/debian/fsa-agent/.env /home/debian/fsa-customer-support/.env; do
  grep -c '^FREE_MONTH_CLAIM_TOKEN=.' "$f"          # expect 1 each
done
grep -c '^FREE_MONTH_CLAIM_URL=.' /home/debian/fsa-customer-support/.env   # expect 1
grep -c '^FREE_MONTH_POLICY_EFFECTIVE=.' /home/debian/fsa-agent/.env       # expect 1
[ "$(grep '^FREE_MONTH_CLAIM_TOKEN=' /home/debian/fsa-agent/.env)" = "$(grep '^FREE_MONTH_CLAIM_TOKEN=' /home/debian/fsa-customer-support/.env)" ] && echo tokens match
```
These are fsa-agent and fsa-customer-support only; no Worker holds them.

## d. Website first (policy page ships first)
- Bump the "Last Updated" date in `fsa-website/terms-of-use.html` to the deploy date.
- Keep the `#free-month-gap-note` paragraph in `free-month.html` for now.
- Deploy with the `fsa-website-deploy` skill.

## e. Migration and fsa-agent deploy
```bash
bash /home/debian/fsa-agent/server/scripts/apply-041-free-month.sh
```
Expect legacy = 3 on first run, 401 and 401 from the curl checks, then DONE.

## f. Listener, then nurture (nurture strictly after 041)
```bash
docker compose -f /home/debian/fsa-webhook-listener/docker-compose.yml build fsa-webhook-listener && \
docker compose -f /home/debian/fsa-webhook-listener/docker-compose.yml up -d fsa-webhook-listener

cd /home/debian/fsa-nurture && GITHUB_TOKEN=$(gh auth token) \
  docker compose build fsa-nurture && \
docker compose up -d fsa-nurture
```

## g. End-to-end check on russ@ (before the support restart and before any real claim)
fsa-customer-support is not restarted yet, so no real student can produce a claim. Take a backup first: `sudo /usr/local/bin/fsa-backup.sh daily`.

Confirm russ@ has a 2nd Class `subscriptions` row first, or the claim returns 422 (`not_eligible`):
```bash
docker exec fsa-postgres psql -U postgres -d fsa_agent -Atc "SELECT id, class_code, status, active_paper FROM subscriptions WHERE user_id=(SELECT id FROM platform_users WHERE email='russ@fullsteamahead.ca') AND class_code IN ('second','third')"
```

Create the claim (token from the fsa-agent .env, extracted with a targeted grep, never sourced):
```bash
TOKEN=$(grep -m1 '^FREE_MONTH_CLAIM_TOKEN=' /home/debian/fsa-agent/.env | cut -d= -f2-)
curl -s -X POST https://learn.fullsteamahead.ca/api/platform/free-month/internal/claim \
  -H "x-free-month-token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"email":"russ@fullsteamahead.ca","paper":"2B1","exam_written_on":"<YYYY-MM-DD within the last 30 days>","evidence_ref":"e2e test"}'
```
- Coach-bot card arrives on Telegram; tap Approve; the Home card appears for russ@.
- Do NOT tap Apply on a real Stripe subscription.
- Confirm no real student was emailed: the banked/approve email goes only to russ@ (check the russ@ inbox: it comes From support@ with Olivia's sign-off, not from russ@; and nothing else appears). Check `docker compose -f /home/debian/fsa-agent/docker-compose.yml logs api --since 15m` (use `rtk proxy docker compose ... logs` if output must be trustworthy) for `free-month banked email` lines naming only russ@, and the `nurture.sends` table for no new `free_month*` rows to anyone else.
- Delete the test grant (never bare psql: port 5432 is another business's database):
```bash
docker exec fsa-postgres psql -U postgres -d fsa_agent -c "DELETE FROM free_month_grants WHERE user_id=(SELECT id FROM platform_users WHERE email='russ@fullsteamahead.ca')"
```

## h. Policy-change notice (after the nurture deploy)
Deviation from the planned order: `send-free-month-policy-notice.js` and its template are baked into the nurture image (Dockerfile does `COPY . .`), so it can only run after nurture is rebuilt, and nurture must follow 041. The script does not read `free_month_grants`. Same form as the leveled-exams send on 2026-11-23:
```bash
docker exec fsa-nurture node scripts/send-free-month-policy-notice.js --effective-date 2027-01-01 --dry-run
docker exec fsa-nurture node scripts/send-free-month-policy-notice.js --effective-date 2027-01-01 --to russ@fullsteamahead.ca
docker exec fsa-nurture node scripts/send-free-month-policy-notice.js --effective-date 2027-01-01 --live
```
Check the russ@ copy (From, Reply-To, List-Unsubscribe) before `--live`. Re-run safe.

## h2. Courtney Kennedy (user 318): only if she chose "save it for later"
Russ's offer (email draft in the copy review): keep the free month starting Dec 25 as set up, or save it and switch it on later. The 041 backfill records her month as used, which is right if she keeps Dec 25.
If she chose to save it, with Russ's go-ahead:
1. **Before her Dec 25 renewal**, remove coupon `TbSulM67` from `sub_1UUVEUPIu0moGqy4unfeBNY1`. Ask her first whether she wants her plan running over the holidays; if not, set it to end Dec 25 (cancel at period end), and her saved month restarts her later through Apply.
2. **After step e**, make her month a saved one for 2B1 (backup first):
```bash
docker exec fsa-postgres psql -U postgres -d fsa_agent -c "UPDATE free_month_grants SET status='banked', paper='2B1', decision='approve', decision_reason='Moved to save-for-later at her choice (Russ)', decided_at='2026-11-30', approved_at='2026-11-30', expires_at='2027-11-30', updated_at=now() WHERE user_id=318 AND legacy AND status='used' RETURNING id, status, expires_at"
```
Expect one row. Her Home card then shows the saved month and the reminder emails start.

## i. Support pipeline (only after g passes)
```bash
sudo systemctl restart fsa-customer-support
```
Why a restart: the new pipeline code is live from the merge in step b (pipeline.py is spawned fresh per trigger, so it runs the merged code at once), but `FREE_MONTH_CLAIM_URL` / `FREE_MONTH_CLAIM_TOKEN` only reach it through the systemd unit's `EnvironmentFile`, which is read on restart. Between the merge and this step, a flagged claim is held with a "not configured" note and nothing is filed, so Russ files any that come in by hand (see "Hand tools" below).

## Hand tools (CLI scripts)
Both live in `server/scripts/` (not in the api image). They run inside the api container, which has the database and coach-bot config, by piping the file in; nothing is copied into the container. Both write to production: take a backup first for anything unusual.
- File a claim by hand (same path as the support pipeline: createClaim, then Russ's Approve/Decline card). `--paper` defaults to the student's current 2nd/3rd Class paper; `--written` defaults to today and the card says "exam date not given".
```bash
docker exec -i -e FSA_AGENT_SRC=/app/src fsa-agent-api-1 node - --email <e> [--paper 2B1] [--written YYYY-MM-DD] \
  < /home/debian/fsa-agent/server/scripts/free-month-claim.js
```
- Override a student's month (database only: no Stripe change, no email, no card):
```bash
docker exec -i -e FSA_AGENT_SRC=/app/src fsa-agent-api-1 node - <email> extend <months> \
  < /home/debian/fsa-agent/server/scripts/free-month-override.js
```
  `extend <months>` pushes `expires_at` out (banked / waiting on Apply). `reinstate` turns expired / forfeited / declined back into a banked month expiring 12 months from now (reason "reinstated by Russ"). `forfeit` gives up a banked or waiting month. Each prints what it changed, or why it changed nothing.

## j. Remove the gap note
Delete the `#free-month-gap-note` paragraph from `fsa-website/free-month.html`, redeploy the website.

## k. First real Apply
Preview the Stripe invoice right after (expect $0). Watch `cancel_at` together with `cancel_at_period_end:false`, and that a redeemed once-coupon is not re-sent.

## l. Wiki
Update `wiki/projects/fsa-agent.md`, `fsa-nurture.md`, `fsa-customer-support.md`, `fsa-website.md`; append `## [YYYY-MM-DD] feature | Free month policy live` to `wiki/log.md`.

## m. Known deferred items
- Minor parked for Russ (copy): class-page "I'll give you an extra month" still reads unconditional; "If I say no, I'll tell you why" commitment.
- Notice rewritten 2026-12-02 (positive tone, exam-date changeover). Parked minor: send-before-record crash window in notice script (same pattern as sibling leveled-exams script; one-off run, low risk).
- Task 4: complete (fsa-agent 25dad23..012db1f, review clean; minors parked: SQL interpolation of whitelisted values, forfeit reason not stored, sweep test counts loose).
- Task 5: minor (deferred): applied-but-never-used (student cancels before renewal) still swept as used; consider listener alert.
- Task 5: minor (deferred): pre-check active same-class row before comp create to avoid orphan free sub.
- Task 5: minor (deferred): verify cancel_at + cancel_at_period_end:false and re-sending redeemed once-coupon against real Stripe on first live Apply.
- Task 5: minor (deferred): cancel_at within 60s slack not snapped to period end (seconds-long proration edge).
- Task 5: minor (deferred): re-banking keeps stale stripe_refs.cancel_at in a narrow failure window.
- Task 5: minor (deferred): comp resume path doesn't check comp sub still active.
- Task 6: minor (deferred): activation-card gate by ms timestamp equality (use transitioned flag).
- Task 6: minor (deferred): approve_now low-use grace stores reason 'Old terms (grace)' automatically - Russ to confirm.
- Task 6: minor (deferred): Apply button re-added on non-retryable refusals.
- Task 6: minor (deferred): activation card overwrites bot_message_id; loadGrant interpolates column name; decide holds pooled client during Stripe; jest exit noise (pre-existing).
- Task 6: minor (deferred): notifyOwner fallback not deduped per failed attempt.
- Task 8: complete (fsa-agent a5d9a28..ad98d32, review clean). minor (deferred): no test for failed-GET render-nothing and fetch-rejection on activate; button flicker on forfeit confirm.
- Task 9: complete (listener a9a1e4c..0d5f48c, review clean). minor (deferred): no fetch timeout to fsa-agent; slow Apply can lose the toast (card edit is source of truth).
- Task 10: complete (support d0c0434..d621a2f, review clean). minor (deferred): access_problem early-return skips claim; owner email lacks claim outcome (Telegram has it); ledger reason lacks claim outcome.
- Task 11: complete (nurture 0561114..bb5e937, review clean). minor (deferred): missing-table sweep throws every 30 min if nurture deploys before 041 (mitigated by deploy order in T13); recordSend step key per epoch-day; send-before-mark double-send window; expiring then activate_now 30 min apart untested.
- Task 12: complete (fsa-agent ad98d32..603a87b, review clean). minor (deferred): upper-median for even n; tenure column not printed.
