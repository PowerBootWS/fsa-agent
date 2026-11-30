#!/usr/bin/env node
/**
 * Free-month policy: Russ's overrides on a student's free month (spec: "override
 * via script"). Database only: no Stripe change, no email, no card.
 *
 *   free-month-override.js <email> extend <months>   push expires_at out (banked / activation_requested)
 *   free-month-override.js <email> reinstate         expired / forfeited / declined -> banked,
 *                                                    expires 12 months from now
 *   free-month-override.js <email> forfeit           banked / activation_requested -> forfeited
 *
 * Writes to the database the container points at (production). Run it in the api
 * container without copying it in:
 *
 *   docker exec -i -e FSA_AGENT_SRC=/app/src fsa-agent-api-1 node - a@b.c extend 3 \
 *     < /home/debian/fsa-agent/server/scripts/free-month-override.js
 */
const path = require('path');

const SRC = process.env.FSA_AGENT_SRC || path.join(__dirname, '..', 'src');
const USAGE = 'usage: free-month-override.js <email> extend <months>|reinstate|forfeit';
const EXPIRY_MONTHS = 12; // as RULES.EXPIRY_MONTHS in services/freeMonth.js

function parseArgs(argv) {
  const [email, action, n, ...rest] = argv;
  if (!email || rest.length) throw new Error(USAGE);
  if (action === 'extend') {
    if (!/^\d{1,2}$/.test(n || '') || Number(n) < 1) throw new Error(`extend needs a whole number of months (1-99). ${USAGE}`);
    return { email, action, months: Number(n) };
  }
  if ((action === 'reinstate' || action === 'forfeit') && n === undefined) return { email, action };
  throw new Error(USAGE);
}

const fmt = d => (d ? new Date(d).toISOString().slice(0, 10) : 'none');

async function main(argv, { pool, log = console.log } = {}) {
  const args = parseArgs(argv);
  pool = pool || require(path.join(SRC, 'services', 'database')).pool;
  const { rows: [g] } = await pool.query(
    `SELECT g.* FROM free_month_grants g JOIN platform_users pu ON pu.id = g.user_id
      WHERE lower(pu.email) = lower($1) ORDER BY pu.id LIMIT 1`, [args.email.trim()]);
  if (!g) { log(`No free month on file for ${args.email}.`); return 1; }

  let sql;
  let params = [g.id];
  let from;
  if (args.action === 'extend') {
    from = ['banked', 'activation_requested'];
    sql = `UPDATE free_month_grants SET expires_at = expires_at + make_interval(months => $2), updated_at = now()
            WHERE id = $1 AND status = ANY($3) AND expires_at IS NOT NULL RETURNING *`;
    params = [g.id, args.months, from];
  } else if (args.action === 'reinstate') {
    from = ['expired', 'forfeited', 'declined'];
    // Back to a clean banked month: no pending activation, activation and expiry reminders can go again.
    sql = `UPDATE free_month_grants SET status = 'banked', decision = 'approve', decision_reason = 'reinstated by Russ',
                  decided_at = now(), approved_at = COALESCE(approved_at, now()),
                  expires_at = now() + make_interval(months => ${EXPIRY_MONTHS}),
                  activation_requested_at = NULL, exam_date = NULL,
                  reminders = reminders - 'activation_card_at' - 'activate_sent_at' - 'expiring_sent_at',
                  updated_at = now()
            WHERE id = $1 AND status = ANY($2) RETURNING *`;
    params = [g.id, from];
  } else {
    from = ['banked', 'activation_requested'];
    sql = `UPDATE free_month_grants SET status = 'forfeited', updated_at = now()
            WHERE id = $1 AND status = ANY($2) RETURNING *`;
    params = [g.id, from];
  }
  const { rows: [after] } = await pool.query(sql, params);
  if (!after) {
    log(`Nothing changed: ${args.email}'s free month (grant ${g.id}, ${g.paper}) is ${g.status}; `
      + `${args.action} works on ${from.join(' / ')}.`);
    return 1;
  }
  if (args.action === 'extend') {
    log(`Extended ${args.email}'s free month (grant ${g.id}, ${g.paper}) by ${args.months} month(s): `
      + `expires ${fmt(g.expires_at)} -> ${fmt(after.expires_at)}.`);
  } else if (args.action === 'reinstate') {
    log(`Reinstated ${args.email}'s free month (grant ${g.id}, ${g.paper}): ${g.status} -> banked, `
      + `expires ${fmt(after.expires_at)}.`);
  } else {
    log(`Forfeited ${args.email}'s free month (grant ${g.id}, ${g.paper}): ${g.status} -> forfeited.`
      + (g.status === 'activation_requested' ? ' It was waiting on Apply: ignore that card.' : ''));
  }
  return 0;
}

if (require.main === module || module.id === '[stdin]') {
  main(process.argv.slice(2))
    .then(code => { process.exitCode = code; })
    .catch(err => { console.error(err.message); process.exitCode = 1; })
    .finally(async () => {
      try { await require(path.join(SRC, 'services', 'database')).pool.end(); } catch { /* not opened */ }
    });
}

module.exports = { main, parseArgs };
