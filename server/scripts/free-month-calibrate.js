#!/usr/bin/env node
/**
 * Free-month policy calibration (Task 12). READ-ONLY and SCRATCH-ONLY.
 *
 * Scores every 2nd/3rd Class subscriber against the provisional usage bar
 * (RULES in src/services/freeMonth.js) with examWrittenOn = today, then re-scores
 * the three legacy claimants with their real exam dates. Performs no writes and
 * refuses to run unless the database has the scratch-only `_scratch_meta` table.
 *
 *   cd server && POSTGRES_HOST=localhost POSTGRES_PORT=5434 POSTGRES_DB=fsa_agent_scratch \
 *     POSTGRES_USER=postgres POSTGRES_PASSWORD=... node scripts/free-month-calibrate.js
 */
const { Pool } = require('pg');
const { computeScorecard, RULES } = require('../src/services/freeMonth');

// Legacy claimants (all approved by Russ). Exam dates: only Courtney's is recorded (coaching_profiles.target_date,
// date_is_exact); for the others the date their claim was handled in wiki/log.md is used.
const LEGACY = [
  { userId: 316, name: 'Ian Rogers', paper: '2A3', examDate: '2026-11-17', source: 'claim date (exam date unknown)' },
  { userId: 285, name: 'Katelyn Fournell', paper: '2B1', examDate: '2026-11-25', source: 'claim date (exam date unknown)' },
  { userId: 318, name: 'Courtney Kennedy', paper: '2B1', examDate: '2026-11-23', source: 'coaching_profiles.target_date (exact, booked)' },
];

const pad = (v, n) => String(v ?? '').padEnd(n);
const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(p * (a.length - 1) + 0.5))] : null;

(async () => {
  const pool = new Pool({
    host: process.env.POSTGRES_HOST, port: process.env.POSTGRES_PORT,
    database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });
  try {
    try { await pool.query('SELECT 1 FROM _scratch_meta LIMIT 1'); }
    catch (e) {
      console.error(`REFUSING TO RUN: _scratch_meta not found in db "${process.env.POSTGRES_DB}" (${e.message}). Scratch only.`);
      process.exit(2);
    }
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton' }).format(new Date());
    console.log(`RULES: ${JSON.stringify(RULES)}\nexamWrittenOn = ${today} (today)\n`);

    // One row per user: prefer an active sub, else the latest.
    const { rows: subs } = await pool.query(
      `SELECT DISTINCT ON (user_id) user_id, class_code, active_paper, status
         FROM subscriptions WHERE class_code IN ('second','third')
        ORDER BY user_id, (status = 'active') DESC, activated_at DESC NULLS LAST, id DESC`);
    console.log(`Subscribers (2nd/3rd, any status): ${subs.length}`);
    console.log([pad('user', 6), pad('class', 7), pad('paper', 6), pad('status', 10), pad('days60', 7), pad('wks8', 5),
      pad('paperD', 7), pad('pracEx', 7), pad('goal', 22), pad('texts', 6), 'verdict'].join(' '));
    const days = []; let meets = 0, low = 0; const byStatus = {};
    for (const s of subs) {
      let paper = s.active_paper;
      if (!paper) {
        const { rows: [r] } = await pool.query(
          `SELECT paper FROM coaching_profiles WHERE user_id = $1`, [s.user_id]);
        paper = r && r.paper;
      }
      if (!paper) { console.log(`${pad(s.user_id, 6)} ${pad(s.class_code, 7)} (no paper)  ${s.status}`); continue; }
      const c = await computeScorecard(pool, s.user_id, paper, today);
      const goal = c.coaching.goalSetAt ? `${c.coaching.goalSetAt.slice(0, 10)}/${c.coaching.goalPaper || '-'}` : 'no';
      console.log([pad(s.user_id, 6), pad(s.class_code, 7), pad(paper, 6), pad(s.status, 10), pad(c.activeDays60, 7),
        pad(c.activeWeeks8, 5), pad(c.paperDays, 7), pad(c.practiceExams, 7), pad(goal, 22),
        pad(c.coaching.textOptIn ? 'yes' : 'no', 6), c.verdict].join(' '));
      days.push(c.activeDays60);
      c.verdict === 'meets' ? meets++ : low++;
      (byStatus[s.status] ||= { meets: 0, low_use: 0 })[c.verdict]++;
    }
    days.sort((a, b) => a - b);
    console.log(`\nSummary: meets=${meets} low_use=${low} total=${meets + low}`);
    console.log(`By sub status: ${JSON.stringify(byStatus)}`);
    console.log(`activeDays60: min=${days[0]} median=${pct(days, 0.5)} p75=${pct(days, 0.75)} max=${days[days.length - 1]}`);

    console.log('\nLegacy claimants (real exam date as examWrittenOn)');
    console.log([pad('user', 6), pad('name', 18), pad('paper', 6), pad('examWrittenOn', 14), pad('days60', 7), pad('wks8', 5),
      pad('paperD', 7), pad('pracEx', 7), pad('verdict', 8), 'date source'].join(' '));
    for (const l of LEGACY) {
      const c = await computeScorecard(pool, l.userId, l.paper, l.examDate);
      console.log([pad(l.userId, 6), pad(l.name, 18), pad(l.paper, 6), pad(l.examDate, 14), pad(c.activeDays60, 7),
        pad(c.activeWeeks8, 5), pad(c.paperDays, 7), pad(c.practiceExams, 7), pad(c.verdict, 8), l.source].join(' '));
    }
  } finally { await pool.end(); }
})().catch(e => { console.error(e); process.exit(1); });
