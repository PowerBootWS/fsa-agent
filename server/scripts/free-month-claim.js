#!/usr/bin/env node
/**
 * Free-month policy: file a claim by hand (e.g. a student who asked by phone, or
 * a support email the pipeline didn't flag). Same path as the support pipeline's
 * POST /api/platform/free-month/internal/claim: createClaim, then Russ's coach-bot
 * card with Approve / Decline (services/freeMonthCards.js fileClaim).
 *
 *   free-month-claim.js --email <e> [--paper <p>] [--written YYYY-MM-DD]
 *
 * --paper defaults to the student's current 2nd/3rd Class paper; --written
 * defaults to today (Edmonton), shown on the card as "exam date not given".
 * Writes to the database the container points at (production). It reads its
 * config from the api container, so run it there without copying it in:
 *
 *   docker exec -i -e FSA_AGENT_SRC=/app/src fsa-agent-api-1 node - --email a@b.c --paper 2B1 --written 2026-11-20 \
 *     < /home/debian/fsa-agent/server/scripts/free-month-claim.js
 */
const path = require('path');

const SRC = process.env.FSA_AGENT_SRC || path.join(__dirname, '..', 'src');
const USAGE = 'usage: free-month-claim.js --email <e> [--paper <p>] [--written YYYY-MM-DD]';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!['--email', '--paper', '--written'].includes(k) || argv[i + 1] == null) throw new Error(USAGE);
    out[k.slice(2)] = argv[++i];
  }
  if (!out.email) throw new Error(USAGE);
  if (out.written && !/^\d{4}-\d{2}-\d{2}$/.test(out.written)) throw new Error(`--written must be YYYY-MM-DD. ${USAGE}`);
  return out;
}

const REASONS = {
  no_user: 'no account with that email',
  already_claimed: 'they already have a free month on file',
  already_used: 'they already used their free month',
  not_eligible: 'no 2nd or 3rd Class subscription on file',
  paper_not_in_class: 'that paper is not in their class',
  no_paper: 'no paper given and none on file; pass --paper',
  bad_date: 'the exam date is not a valid date',
};

async function main(argv, { log = console.log } = {}) {
  const args = parseArgs(argv);
  const { fileClaim } = require(path.join(SRC, 'services', 'freeMonthCards'));
  const { status, body } = await fileClaim({
    email: args.email, paper: args.paper || null, examWrittenOn: args.written || null, evidenceRef: 'cli' });
  if (status === 201) {
    log(`Claim filed for ${args.email}: grant ${body.id}, ${body.paper}, verdict ${body.verdict}`
      + `${body.grace ? ', grace' : ''}${body.dateUnknown ? ', exam date not given (used today)' : ''}. `
      + (body.carded ? 'Card sent to Russ.' : 'Card NOT sent (see the error above); re-run to resend.'));
    return 0;
  }
  log(`Not filed (${status} ${body.reason}): ${REASONS[body.reason] || body.reason}.`
    + (body.id ? ` Existing grant ${body.id} is ${body.status}; card ${body.carded ? 'sent' : 'not sent'}.` : ''));
  return 1;
}

if (require.main === module || module.id === '[stdin]') {
  let pool;
  main(process.argv.slice(2))
    .then(code => { process.exitCode = code; })
    .catch(err => { console.error(err.message); process.exitCode = 1; })
    .finally(async () => {
      try { ({ pool } = require(path.join(SRC, 'services', 'database'))); await pool.end(); } catch { /* not opened */ }
    });
}

module.exports = { main, parseArgs };
