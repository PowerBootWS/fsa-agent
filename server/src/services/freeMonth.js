// Free-month policy (2026-11-30, spec docs/superpowers/specs/2026-11-30-free-month-policy-design.md).
//
// A 2nd/3rd Class student who wrote a paper and didn't pass can claim one free
// month, once ever. The claim lands as an `under_review` grant with a usage
// scorecard snapshot; Russ decides; an approved month is banked for 12 months
// and the student activates it when their exam is 1-45 days away.
//
//   under_review --approve--> banked --requestActivation--> activation_requested --markApplied--> active --sweep--> used
//        |  \--approve_now (grace only)------------------------^
//        \--decline--> declined        banked --sweep (expires_at)--> expired
//                                      banked/activation_requested --forfeit--> forfeited
//
// Every UPDATE sets updated_at explicitly: free_month_grants has no trigger.

const { TZ } = require('./coaching');
const { PAPERS_BY_CLASS } = require('../config/papersForClass');

const RULES = { MIN_ACTIVE_DAYS: 12, WINDOW_DAYS: 60, MIN_PAPER_DAYS: 1, EXPIRY_MONTHS: 12, ACTIVATE_MAX_DAYS: 45, GRACE_DAYS: 30 };

const ELIGIBLE_CLASSES = ['second', 'third'];
const FORFEIT_REASONS = ['passed', 'other_paper'];
const DAY = 86400 * 1000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// 'YYYY-MM-DD' for a moment, in Edmonton time (same as fsa-nurture checkins.js).
function localDate(when) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(when));
}

function dayNumber(isoDate) {
  return Math.floor(Date.parse(`${isoDate}T00:00:00Z`) / DAY);
}

function addDays(isoDate, n) {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/**
 * Usage scorecard for a claim. The window is the 60 Edmonton dates strictly
 * before the exam (exam day itself is not preparation).
 *   active day = a login_events or usage_events row that date (fsa-nurture checkins.js)
 *   paper day  = an assessment_attempts row on course_id = paper, or a
 *                learner_sessions row whose lesson_code starts with `${paper}-`
 */
async function computeScorecard(pool, userId, paper, examWrittenOn) {
  const from = addDays(examWrittenOn, -RULES.WINDOW_DAYS);
  const to = addDays(examWrittenOn, -1);

  const { rows: [user] } = await pool.query(`SELECT email FROM platform_users WHERE id = $1`, [userId]);
  const email = user ? user.email : null;

  const active = await pool.query(
    `SELECT DISTINCT d FROM (
        SELECT to_char(logged_in_at AT TIME ZONE $2, 'YYYY-MM-DD') AS d FROM login_events WHERE user_id = $1
        UNION
        SELECT to_char(occurred_at AT TIME ZONE $2, 'YYYY-MM-DD') FROM usage_events WHERE user_id = $1
     ) x WHERE d BETWEEN $3 AND $4`,
    [userId, TZ, from, to]);
  const activeDates = active.rows.map(r => r.d);

  // Paper activity: an attempt's day is when it finished (or started, if unfinished);
  // a lesson session counts on the day it was opened and the day it was last touched.
  const paperRes = await pool.query(
    `SELECT DISTINCT d FROM (
        SELECT to_char(COALESCE(finished_at, started_at) AT TIME ZONE $3, 'YYYY-MM-DD') AS d
          FROM assessment_attempts WHERE user_email = $1 AND course_id = $2
        UNION
        SELECT to_char(created_at AT TIME ZONE $3, 'YYYY-MM-DD')
          FROM learner_sessions WHERE learner_id = $1 AND left(lesson_code, length($2) + 1) = $2 || '-'
        UNION
        SELECT to_char(updated_at AT TIME ZONE $3, 'YYYY-MM-DD')
          FROM learner_sessions WHERE learner_id = $1 AND left(lesson_code, length($2) + 1) = $2 || '-'
     ) x WHERE d BETWEEN $4 AND $5`,
    [email, paper, TZ, from, to]);

  const practice = await pool.query(
    `SELECT count(*)::int AS n FROM assessment_attempts
      WHERE user_email = $1 AND course_id = $2 AND kind = 'practice_exam' AND finished_at IS NOT NULL
        AND to_char(finished_at AT TIME ZONE $3, 'YYYY-MM-DD') BETWEEN $4 AND $5`,
    [email, paper, TZ, from, to]);

  const { rows: [cp] } = await pool.query(
    `SELECT goal_set_at, paper, text_opt_in_at, text_opt_out_at FROM coaching_profiles WHERE user_id = $1`, [userId]);

  const { rows: [ten] } = await pool.query(
    `SELECT min(activated_at) AS first FROM subscriptions WHERE user_id = $1`, [userId]);

  // Weeks of the last 8 (7-day buckets counting back from the day before the exam) with any activity.
  const examN = dayNumber(examWrittenOn);
  const weeks = new Set();
  for (const d of activeDates) {
    const back = examN - dayNumber(d); // 1 = the day before the exam
    if (back >= 1 && back <= 56) weeks.add(Math.floor((back - 1) / 7));
  }

  const activeDays60 = activeDates.length;
  const paperDays = paperRes.rows.length;
  return {
    activeDays60,
    activeWeeks8: weeks.size,
    paperDays,
    practiceExams: practice.rows[0].n,
    coaching: {
      goalSetAt: cp && cp.goal_set_at ? new Date(cp.goal_set_at).toISOString() : null,
      goalPaper: cp ? cp.paper : null,
      textOptIn: !!(cp && cp.text_opt_in_at
        && (!cp.text_opt_out_at || new Date(cp.text_opt_out_at) < new Date(cp.text_opt_in_at))),
    },
    // Subscription tenure up to the exam: first activation to the exam date.
    tenureDays: ten && ten.first ? examN - dayNumber(localDate(ten.first)) : null,
    verdict: activeDays60 >= RULES.MIN_ACTIVE_DAYS && paperDays >= RULES.MIN_PAPER_DAYS ? 'meets' : 'low_use',
  };
}

/**
 * Old terms (approve and apply now) for a subscription that started before the
 * policy took effect, when the exam was written within GRACE_DAYS after it.
 */
function isGrace(sub, examWrittenOn, effective = process.env.FREE_MONTH_POLICY_EFFECTIVE) {
  if (!effective || !ISO_DATE.test(String(effective).trim())) return false;
  if (!sub || !sub.activated_at || !examWrittenOn) return false;
  const eff = String(effective).trim();
  return localDate(sub.activated_at) < eff && examWrittenOn <= addDays(eff, RULES.GRACE_DAYS);
}

async function grantForUser(pool, userId) {
  const { rows: [g] } = await pool.query(`SELECT * FROM free_month_grants WHERE user_id = $1`, [userId]);
  return g || null;
}

function conflict(grant) {
  return { status: 409, grant, reason: grant.legacy || grant.status === 'used' ? 'already_used' : 'already_claimed' };
}

/**
 * Record a claim as an under_review grant with a scorecard snapshot.
 * 404 no user · 409 a grant already exists · 422 not eligible (no 2nd/3rd sub ever,
 * paper outside their class, no paper given and none on file, or a malformed date).
 *
 * paper and examWrittenOn may be null (Ruling 16): a missing paper is the
 * student's current 2nd/3rd Class paper (scorecard.paper_assumed); a missing date
 * is today in Edmonton (scorecard.date_unknown), shown on Russ's card.
 */
async function createClaim(pool, { email, paper = null, examWrittenOn = null, evidenceRef = null }, now = new Date()) {
  const { rows: [user] } = await pool.query(
    `SELECT id, email FROM platform_users WHERE lower(email) = lower($1) ORDER BY id LIMIT 1`, [String(email || '').trim()]);
  if (!user) return { status: 404, reason: 'no_user' };

  const existing = await grantForUser(pool, user.id);
  if (existing) return conflict(existing);

  const dateUnknown = examWrittenOn == null || String(examWrittenOn).trim() === '';
  const written = dateUnknown ? localDate(now) : String(examWrittenOn).trim();
  if (!ISO_DATE.test(written)) return { status: 422, reason: 'bad_date' };

  const { rows: subs } = await pool.query(
    `SELECT * FROM subscriptions WHERE user_id = $1 AND class_code = ANY($2) ORDER BY activated_at NULLS LAST, id`,
    [user.id, ELIGIBLE_CLASSES]);
  if (subs.length === 0) return { status: 422, reason: 'not_eligible' };

  let code = String(paper || '').trim().toUpperCase();
  const paperAssumed = !code;
  if (paperAssumed) {
    // The paper they're on now: a live sub first, then the newest.
    const current = [...subs].reverse().sort((a, b) => (b.status === 'active') - (a.status === 'active'));
    const cur = current.find(s => s.active_paper && PAPERS_BY_CLASS[s.class_code].includes(String(s.active_paper).toUpperCase()));
    if (!cur) return { status: 422, reason: 'no_paper' };
    code = String(cur.active_paper).toUpperCase();
  }
  const sub = subs.find(s => PAPERS_BY_CLASS[s.class_code].includes(code));
  if (!sub) return { status: 422, reason: 'paper_not_in_class' };

  const scorecard = await computeScorecard(pool, user.id, code, written);
  if (dateUnknown) scorecard.date_unknown = true;
  if (paperAssumed) scorecard.paper_assumed = true;
  const { rows: [grant] } = await pool.query(
    `INSERT INTO free_month_grants (user_id, class_code, paper, status, grace, exam_written_on, evidence_ref, scorecard)
     VALUES ($1, $2, $3, 'under_review', $4, $5, $6, $7)
     ON CONFLICT (user_id) DO NOTHING RETURNING *`,
    [user.id, sub.class_code, code, isGrace(sub, written), written, evidenceRef, scorecard]);
  if (!grant) return conflict(await grantForUser(pool, user.id)); // lost a race with a concurrent claim
  return { status: 201, grant };
}

/**
 * Russ's decision. Only an under_review grant changes; anything else is returned
 * as-is so a double tap or a Telegram retry is a no-op. approve_now is only for
 * grace claims (throws code 'not_grace' otherwise) and goes straight to
 * activation_requested so Apply can run on the same tap.
 */
async function decide(pool, grantId, action, reason = null, now = new Date()) {
  if (!['approve', 'approve_now', 'decline'].includes(action)) {
    const err = new Error(`unknown action ${action}`); err.code = 'bad_action'; throw err;
  }
  const { rows: [g] } = await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [grantId]);
  if (!g) return null;
  if (g.status !== 'under_review') return g;
  if (action === 'approve_now' && !g.grace) {
    const err = new Error('approve_now is only for grace claims'); err.code = 'not_grace'; throw err;
  }

  const override = (g.scorecard && g.scorecard.verdict) === 'low_use' && action !== 'decline';
  let sql;
  if (action === 'decline') {
    sql = `UPDATE free_month_grants SET status = 'declined', decision = 'decline', decision_reason = $2,
             decided_at = $3, updated_at = now()
            WHERE id = $1 AND status = 'under_review' RETURNING *`;
  } else {
    const status = action === 'approve' ? 'banked' : 'activation_requested';
    sql = `UPDATE free_month_grants SET status = '${status}', decision = '${action}', decision_reason = $2,
             decided_at = $3, approved_at = $3,
             expires_at = $3::timestamptz + make_interval(months => ${RULES.EXPIRY_MONTHS}),
             override = ${override},
             ${action === 'approve_now' ? 'activation_requested_at = $3,' : ''}
             updated_at = now()
            WHERE id = $1 AND status = 'under_review' RETURNING *`;
  }
  const { rows: [updated] } = await pool.query(sql, [grantId, reason, now]);
  if (updated) return updated;
  const { rows: [cur] } = await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [grantId]);
  return cur; // someone else decided between our read and write
}

async function defaultGetPeriodEnd(stripeSubId) {
  const Stripe = require('stripe');
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  const sub = await stripe.subscriptions.retrieve(stripeSubId);
  const end = (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end)
    || sub.current_period_end || null;
  return end ? new Date(end * 1000) : null;
}

/**
 * Student taps Activate. Requires a goal on the grant's paper with an exact date
 * 1-45 days out (Edmonton dates), the same class still (if any sub is live), and
 * not already covered by a renewing subscription's current period.
 */
async function requestActivation(pool, user, now = new Date(), { getPeriodEnd = defaultGetPeriodEnd } = {}) {
  const g = await grantForUser(pool, user.id);
  if (!g) return { ok: false, code: 'none' };
  if (g.status === 'activation_requested') return { ok: true, grant: g };
  if (g.status === 'expired') return { ok: false, code: 'expired' };
  if (g.status !== 'banked') return { ok: false, code: 'none' };
  if (g.expires_at && new Date(g.expires_at) <= now) return { ok: false, code: 'expired' };

  const { rows: [cp] } = await pool.query(
    `SELECT paper, to_char(target_date, 'YYYY-MM-DD') AS target_date, date_is_exact, goal_set_at
       FROM coaching_profiles WHERE user_id = $1`, [user.id]);
  if (!cp || !cp.goal_set_at) return { ok: false, code: 'not_opted_in' };
  if (cp.paper !== g.paper) return { ok: false, code: 'paper_mismatch' };
  if (!cp.date_is_exact || !cp.target_date) return { ok: false, code: 'no_exact_date' };

  const daysOut = dayNumber(cp.target_date) - dayNumber(localDate(now));
  if (daysOut <= 0) return { ok: false, code: 'past' };
  if (daysOut > RULES.ACTIVATE_MAX_DAYS) return { ok: false, code: 'too_far' };

  const { rows: live } = await pool.query(
    `SELECT * FROM subscriptions WHERE user_id = $1 AND status = 'active' ORDER BY activated_at DESC NULLS LAST, id DESC`,
    [user.id]);
  if (live.length > 0) {
    const same = live.find(s => s.class_code === g.class_code);
    if (!same) return { ok: false, code: 'class_changed' };
    if (!same.cancel_at && same.stripe_subscription_id) {
      const end = await getPeriodEnd(same.stripe_subscription_id);
      if (end && localDate(end) >= cp.target_date) return { ok: false, code: 'covered' };
    }
  }

  const { rows: [updated] } = await pool.query(
    `UPDATE free_month_grants SET status = 'activation_requested', activation_requested_at = $2,
            exam_date = $3, updated_at = now()
      WHERE id = $1 AND status = 'banked' RETURNING *`,
    [g.id, now, cp.target_date]);
  if (updated) return { ok: true, grant: updated };
  return requestActivation(pool, user, now, { getPeriodEnd }); // state moved under us; re-evaluate
}

/** Give up an unused month (passed the paper, or set a goal on another paper). Returns the grant or null. */
async function forfeit(pool, userId, why) {
  if (!FORFEIT_REASONS.includes(why)) throw new Error(`forfeit: unknown reason ${why}`);
  const { rows: [g] } = await pool.query(
    `UPDATE free_month_grants SET status = 'forfeited', updated_at = now()
      WHERE user_id = $1 AND status IN ('banked', 'activation_requested') RETURNING *`, [userId]);
  return g || null;
}

/** Record a Stripe apply. Only an activation_requested grant moves; otherwise returns it unchanged. */
async function markApplied(pool, grantId, { method, refs = {}, periodStart = null, periodEnd = null }) {
  const { rows: [g] } = await pool.query(
    `UPDATE free_month_grants SET status = 'active', applied_at = now(), stripe_method = $2,
            stripe_refs = stripe_refs || $3::jsonb, period_start = $4, period_end = $5, updated_at = now()
      WHERE id = $1 AND status = 'activation_requested' RETURNING *`,
    [grantId, method, JSON.stringify(refs || {}), periodStart, periodEnd]);
  if (g) return g;
  const { rows: [cur] } = await pool.query(`SELECT * FROM free_month_grants WHERE id = $1`, [grantId]);
  return cur || null;
}

/** Hourly: banked past expires_at -> expired; active past period_end -> used. */
async function sweep(pool, now = new Date()) {
  const expired = await pool.query(
    `UPDATE free_month_grants SET status = 'expired', updated_at = now()
      WHERE status = 'banked' AND expires_at IS NOT NULL AND expires_at <= $1`, [now]);
  const used = await pool.query(
    `UPDATE free_month_grants SET status = 'used', updated_at = now()
      WHERE status = 'active' AND period_end IS NOT NULL AND period_end <= $1`, [now]);
  return { expired: expired.rowCount, used: used.rowCount };
}

module.exports = {
  RULES, computeScorecard, isGrace, createClaim, decide, requestActivation, forfeit, sweep, markApplied,
  localDate, addDays,
};
