# Free month policy: deploy checklist

Nothing below has been run. Follow in order, with Russ's go-ahead. Default branch in all five repos is `master` (origin/HEAD is not set; checked via `git branch --show-current`).

## a. Russ approvals first
- All student copy: policy page, terms paragraph, class-page and compare lines, onboarding line, policy-change notice, banked/on emails, Home card messages, the three reminder emails, card texts.
- The usage bar (calibration in `/home/debian/.superpowers/sdd/2026-11-30-free-month-policy/task-12-report.md`).
- The effective date (YYYY-MM-DD).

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
add_var /home/debian/fsa-agent/.env FREE_MONTH_POLICY_EFFECTIVE <YYYY-MM-DD>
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

Create the claim (token from the fsa-agent .env, extracted with a targeted grep, never sourced):
```bash
TOKEN=$(grep -m1 '^FREE_MONTH_CLAIM_TOKEN=' /home/debian/fsa-agent/.env | cut -d= -f2-)
curl -s -X POST https://learn.fullsteamahead.ca/api/platform/free-month/internal/claim \
  -H "x-free-month-token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"email":"russ@fullsteamahead.ca","paper":"2B1","exam_written_on":"<YYYY-MM-DD within the last 30 days>","evidence_ref":"e2e test"}'
```
- Coach-bot card arrives on Telegram; tap Approve; the Home card appears for russ@.
- Do NOT tap Apply on a real Stripe subscription.
- Confirm no real student was emailed: the banked/approve email goes only to russ@ (check the russ@ inbox, From russ@, and that nothing else appears). Check `docker compose -f /home/debian/fsa-agent/docker-compose.yml logs api --since 15m` (use `rtk proxy docker compose ... logs` if output must be trustworthy) for `free-month banked email` lines naming only russ@, and the `nurture.sends` table for no new `free_month*` rows to anyone else.
- Delete the test grant (never bare psql: port 5432 is another business's database):
```bash
docker exec fsa-postgres psql -U postgres -d fsa_agent -c "DELETE FROM free_month_grants WHERE user_id=(SELECT id FROM platform_users WHERE email='russ@fullsteamahead.ca')"
```

## h. Policy-change notice (after the nurture deploy)
Deviation from the planned order: `send-free-month-policy-notice.js` and its template are baked into the nurture image (Dockerfile does `COPY . .`), so it can only run after nurture is rebuilt, and nurture must follow 041. The script does not read `free_month_grants`. Same form as the leveled-exams send on 2026-11-23:
```bash
docker exec fsa-nurture node scripts/send-free-month-policy-notice.js --effective-date <date> --dry-run
docker exec fsa-nurture node scripts/send-free-month-policy-notice.js --effective-date <date> --to russ@fullsteamahead.ca
docker exec fsa-nurture node scripts/send-free-month-policy-notice.js --effective-date <date> --live
```
Check the russ@ copy (From, Reply-To, List-Unsubscribe) before `--live`. Re-run safe.

## i. Support pipeline (only after g passes)
```bash
sudo systemctl restart fsa-customer-support
```

## j. Remove the gap note
Delete the `#free-month-gap-note` paragraph from `fsa-website/free-month.html`, redeploy the website.

## k. First real Apply
Preview the Stripe invoice right after (expect $0). Watch `cancel_at` together with `cancel_at_period_end:false`, and that a redeemed once-coupon is not re-sent.

## l. Wiki
Update `wiki/projects/fsa-agent.md`, `fsa-nurture.md`, `fsa-customer-support.md`, `fsa-website.md`; append `## [YYYY-MM-DD] feature | Free month policy live` to `wiki/log.md`.

## m. Known deferred items
- Minor parked for Russ (copy): class-page "I'll give you an extra month" still reads unconditional; "If I say no, I'll tell you why" commitment.
- Task 2 review: Approved. Minor fixed via resume: overstated grace line in notice template. Parked minor: send-before-record crash window in notice script (same pattern as sibling leveled-exams script; one-off run, low risk).
- Task 2: complete (nurture 846210e..0561114, support bc997e6..d0c0434). Parked for Russ copy review: notice says "send your result within 30 days" vs spec "exam written within 30 days".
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
